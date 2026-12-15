/**
 * L1 积压/重试账本（可持久化）。
 *
 * 背景：L1 抽取的失败分支过去只在内存里"下轮再说"。线程/进程重启、或 API
 * 长时间不可用时，积压段没有落盘证据，恢复后也不会自动续跑；极端情况下
 * 空的抽取结果还会被当成"合法空"把游标直接推过未处理区间。
 *
 * 本模块把"未消费掉的 L0 区间"写成 <dataDir>/.metadata/l1_backlog.json：
 *   - 游标未推进时，区间一定有记录；
 *   - 每次失败 attempts+1，并写 next_retry_at（指数退避，封顶 30 分钟）；
 *   - attempts 达到上限标记 stalled，停止自动重试（避免死循环），
 *     但保留 pending 区间——新会话或内核重启/LLM 恢复后仍会重试；
 *   - 成功消费后标记 resolved；重试多次仍为空则 accepted_empty（留档可审计）。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../../utils/atomic-write.js";

export type L1BacklogStatus = "pending" | "stalled" | "resolved" | "accepted_empty";

export interface L1BacklogEntry {
  session_key: string;
  /** 失败批次的起点（旧游标，不含）。 */
  from_cursor: number;
  /** 失败批次的最大 recorded_at（含）。 */
  to_cursor: number;
  message_ids: string[];
  message_count: number;
  attempts: number;
  first_failed_at: string;
  last_attempt_at: string;
  /** 下一次自动重试时间；stalled 时为 null。 */
  next_retry_at: string | null;
  last_error: string;
  reason: string;
  status: L1BacklogStatus;
  resolved_at?: string;
  resolution?: string;
}

interface BacklogFile {
  version: 1;
  updated_at: string;
  entries: L1BacklogEntry[];
}

export interface BacklogLogger {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  debug?: (msg: string) => void;
}

/** 自动重试次数上限（超过后停止自动重试，等待新触发/重启）。 */
export const L1_BACKLOG_MAX_AUTO_RETRIES = 8;

const BACKOFF_STEPS_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];
const MAX_MESSAGE_IDS = 200;
const FILE_NAME = "l1_backlog.json";

function backoffMs(attempts: number): number {
  const idx = Math.max(0, Math.min(attempts - 1, BACKOFF_STEPS_MS.length - 1));
  return BACKOFF_STEPS_MS[idx]!;
}

function filePath(dataDir: string): string {
  return path.join(dataDir, ".metadata", FILE_NAME);
}

export class L1BacklogStore {
  readonly dataDir: string;
  private readonly logger?: BacklogLogger;

  constructor(dataDir: string, logger?: BacklogLogger) {
    this.dataDir = dataDir;
    this.logger = logger;
  }

  async read(): Promise<L1BacklogEntry[]> {
    try {
      const raw = await fs.readFile(filePath(this.dataDir), "utf8");
      const parsed = JSON.parse(raw) as Partial<BacklogFile>;
      if (!Array.isArray(parsed.entries)) return [];
      return parsed.entries.filter((e): e is L1BacklogEntry => !!e && typeof e.session_key === "string");
    } catch {
      return [];
    }
  }

  async get(sessionKey: string): Promise<L1BacklogEntry | undefined> {
    return (await this.read()).find((e) => e.session_key === sessionKey && e.status !== "resolved");
  }

  /**
   * 记录一次失败/可疑空批次：同 session 只保留一条未完成条目（天然去重，
   * 不会每轮堆一个新条目）。
   */
  async recordAttempt(input: {
    sessionKey: string;
    fromCursor: number;
    toCursor: number;
    messageIds: string[];
    messageCount: number;
    reason: string;
    lastError: string;
    /** true=可疑空（empty_scenes）而非硬失败。 */
    softEmpty?: boolean;
  }): Promise<L1BacklogEntry> {
    const entries = await this.read();
    const now = new Date();
    const nowIso = now.toISOString();
    let entry = entries.find((e) => e.session_key === input.sessionKey && (e.status === "pending" || e.status === "stalled"));

    if (entry) {
      entry.attempts += 1;
      entry.to_cursor = Math.max(entry.to_cursor || 0, input.toCursor || 0);
      entry.message_count = Math.max(entry.message_count || 0, input.messageCount || 0);
      const ids = new Set([...(entry.message_ids || []), ...(input.messageIds || [])]);
      entry.message_ids = [...ids].slice(-MAX_MESSAGE_IDS);
      entry.last_attempt_at = nowIso;
      entry.last_error = String(input.lastError || "").slice(0, 400);
      entry.reason = input.reason;
      entry.status = entry.attempts > L1_BACKLOG_MAX_AUTO_RETRIES ? "stalled" : "pending";
      entry.next_retry_at = entry.status === "stalled"
        ? null
        : new Date(now.getTime() + backoffMs(entry.attempts)).toISOString();
    } else {
      entry = {
        session_key: input.sessionKey,
        from_cursor: input.fromCursor || 0,
        to_cursor: input.toCursor || 0,
        message_ids: (input.messageIds || []).slice(-MAX_MESSAGE_IDS),
        message_count: input.messageCount || 0,
        attempts: 1,
        first_failed_at: nowIso,
        last_attempt_at: nowIso,
        next_retry_at: new Date(now.getTime() + backoffMs(1)).toISOString(),
        last_error: String(input.lastError || "").slice(0, 400),
        reason: input.reason,
        status: "pending",
      };
      entries.push(entry);
    }

    await this.write(entries);
    this.logger?.warn?.(
      `[l1-backlog] ${input.sessionKey}: 记录积压 attempts=${entry.attempts} ` +
      `区间(${entry.from_cursor}, ${entry.to_cursor}] 条数=${entry.message_count} ` +
      `reason=${input.reason}${entry.status === "stalled" ? "（已达自动重试上限，等待新触发）" : ""}`,
    );
    return entry;
  }

  async markResolved(sessionKey: string, resolution: string): Promise<void> {
    const entries = await this.read();
    const entry = entries.find((e) => e.session_key === sessionKey && e.status !== "resolved");
    if (!entry) return;
    entry.status = "resolved";
    entry.resolved_at = new Date().toISOString();
    entry.resolution = resolution;
    entry.next_retry_at = null;
    await this.write(entries);
    this.logger?.info?.(`[l1-backlog] ${sessionKey}: 积压已消费（attempts=${entry.attempts}，${resolution}）`);
  }

  async markAcceptedEmpty(sessionKey: string, resolution: string): Promise<void> {
    const entries = await this.read();
    const entry = entries.find((e) => e.session_key === sessionKey && e.status !== "resolved");
    if (!entry) return;
    entry.status = "accepted_empty";
    entry.resolved_at = new Date().toISOString();
    entry.resolution = resolution;
    entry.next_retry_at = null;
    await this.write(entries);
    this.logger?.warn?.(
      `[l1-backlog] ${sessionKey}: 重试 ${entry.attempts} 次仍无可提炼内容，按合法空处理并留档 ` +
      `（区间(${entry.from_cursor}, ${entry.to_cursor}]，可人工复查）`,
    );
  }

  /** 到期待重试的条目（scanner 用）。 */
  async due(nowMs = Date.now()): Promise<L1BacklogEntry[]> {
    const rows = await this.read();
    return rows.filter((e) => {
      if (e.status !== "pending") return false;
      if (e.attempts > L1_BACKLOG_MAX_AUTO_RETRIES) return false;
      if (!e.next_retry_at) return false;
      const t = Date.parse(e.next_retry_at);
      return Number.isFinite(t) && t <= nowMs;
    });
  }

  /** 仍在重试上限内的积压（忽略 next_retry_at，LLM 恢复时立即续跑）。 */
  async activePending(): Promise<L1BacklogEntry[]> {
    const rows = await this.read();
    return rows.filter((e) => e.status === "pending" && e.attempts <= L1_BACKLOG_MAX_AUTO_RETRIES);
  }

  /** 内核重启：把 stalled 条目重新放开一次（仍保留次数上限判断）。 */
  async unstallOnStartup(): Promise<number> {
    const entries = await this.read();
    let n = 0;
    for (const e of entries) {
      if (e.status === "stalled") {
        e.status = "pending";
        e.next_retry_at = new Date().toISOString();
        n++;
      }
    }
    if (n > 0) {
      await this.write(entries);
      this.logger?.info?.(`[l1-backlog] 启动恢复：${n} 条 stalled 积压重新排队`);
    }
    return n;
  }

  private async write(entries: L1BacklogEntry[]): Promise<void> {
    // 只保留最近 200 条已完成记录，避免文件无限增长；未完成条目永不裁剪。
    const active = entries.filter((e) => e.status === "pending" || e.status === "stalled");
    const done = entries
      .filter((e) => e.status !== "pending" && e.status !== "stalled")
      .sort((a, b) => Date.parse(b.resolved_at ?? b.last_attempt_at) - Date.parse(a.resolved_at ?? a.last_attempt_at))
      .slice(0, 200);
    const payload: BacklogFile = {
      version: 1,
      updated_at: new Date().toISOString(),
      entries: [...active, ...done],
    };
    await writeFileAtomic(filePath(this.dataDir), JSON.stringify(payload, null, 2));
  }
}

/**
 * 启动积压扫描器：每 30 秒检查一次到期条目，回调 resume(sessionKey) 触发 L1。
 * 返回停止函数。
 */
export function startL1BacklogScheduler(opts: {
  dataDir: string;
  logger?: BacklogLogger;
  resume: (sessionKey: string) => void;
  intervalMs?: number;
}): () => void {
  const store = new L1BacklogStore(opts.dataDir, opts.logger);
  let running = false;
  let stopped = false;

  const tick = async () => {
    if (running || stopped) return;
    running = true;
    try {
      const due = await store.due();
      for (const e of due) {
        opts.logger?.info?.(
          `[l1-backlog] 到期重试 ${e.session_key}（第 ${e.attempts} 次，reason=${e.reason}）`,
        );
        opts.resume(e.session_key);
      }
    } catch (err) {
      opts.logger?.debug?.(`[l1-backlog] 扫描失败: ${String(err)}`);
    } finally {
      running = false;
    }
  };

  const timer = setInterval(() => { void tick(); }, opts.intervalMs ?? 30_000);
  timer.unref?.();
  const warmup = setTimeout(() => { void tick(); }, 5_000);
  warmup.unref?.();

  return () => {
    stopped = true;
    clearInterval(timer);
    clearTimeout(warmup);
  };
}

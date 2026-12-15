/**
 * LLM 健康告警：连续失败达阈值才触发一次，冷却期内同一问题不重复提示，
 * 恢复后自动清除。状态持久化到 <dataDir>/.metadata/llm_health.json，
 * 由内核 GET /health 暴露给管理网页与托盘。
 *
 * 设计约束：
 *  - 只在状态跃迁（告警产生/恢复）时落盘，避免每次 LLM 调用都写文件；
 *  - 不新增长驻弹窗：消费方是现有 /health → /api/status → 网页横幅 / 托盘气泡。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { classifyFailureText, failureClassLabel, type FailureClass } from "./failure-classify.js";

export type LlmHealthStatus = "ok" | "degraded";

export interface LlmAlert {
  id: string;
  kind: FailureClass;
  level: "warning" | "error";
  message: string;
  detail?: string;
  /** 失败发生的记忆阶段（l1_extract / l2_facts / l3_persona / other）。 */
  stage?: string;
  raised_at: string;
  last_notified_at: string;
}

export interface LlmHealthSnapshot {
  status: LlmHealthStatus;
  consecutive_failures: number;
  first_failure_at: string | null;
  last_failure_at: string | null;
  last_success_at: string | null;
  last_kind: FailureClass | null;
  /** 最近一次失败所属阶段（观测用，成功不清除，便于事后归因）。 */
  last_stage: string | null;
  last_error: string | null;
  alerts: LlmAlert[];
  /** 恢复时间（最近一次从异常恢复） */
  recovered_at: string | null;
  updated_at: string;
}

interface PersistedState extends LlmHealthSnapshot {
  version: 1;
  /** 每个失败类别最近一次提示时间（冷却判定） */
  notified_at: Partial<Record<FailureClass, string>>;
}

interface LoggerLike {
  info?: (msg: string) => void;
  warn?: (msg: string) => void;
  debug?: (msg: string) => void;
}

/** 连续失败阈值（次）。 */
const FAIL_THRESHOLD = 3;
/** 持续失败阈值（毫秒）：连续失败未达次数，但持续时间够长也触发。 */
const SUSTAIN_MS = 10 * 60 * 1000;
/** 同一问题冷却期（毫秒）：4 小时内不再重复提示。 */
const COOLDOWN_MS = 4 * 60 * 60 * 1000;
/** 状态落盘最小间隔（毫秒）。 */
const PERSIST_MIN_INTERVAL_MS = 30 * 1000;

const FILE_NAME = "llm_health.json";

function emptyState(): PersistedState {
  return {
    version: 1,
    status: "ok",
    consecutive_failures: 0,
    first_failure_at: null,
    last_failure_at: null,
    last_success_at: null,
    last_kind: null,
    last_stage: null,
    last_error: null,
    alerts: [],
    recovered_at: null,
    updated_at: new Date().toISOString(),
    notified_at: {},
  };
}

class LlmHealthMonitor {
  private state: PersistedState = emptyState();
  private dataDir: string | null = null;
  private logger?: LoggerLike;
  private lastPersistAt = 0;
  private persistTimer: NodeJS.Timeout | null = null;
  private recoveryListeners = new Set<() => void>();
  private loaded = false;

  configure(opts: { dataDir?: string; logger?: LoggerLike }): void {
    if (opts.dataDir) this.dataDir = opts.dataDir;
    if (opts.logger) this.logger = opts.logger;
    if (!this.loaded) {
      this.loaded = true;
      void this.load();
    }
  }

  /** 注册"恢复"回调（LLM 重新成功时触发，用于立即续跑积压）。 */
  onRecovered(cb: () => void): void {
    this.recoveryListeners.add(cb);
  }

  /**
   * 记录一次 LLM 调用结果。
   *
   * @param ok   调用是否成功（传输层成功且拿到了可用输出）
   * @param error 失败时的错误文本
   * @param kind  已知失败分类（空输出等），未传则从 error 文本推断
   */
  record(ok: boolean, error?: string, kind?: FailureClass, stage?: string): void {
    if (ok) {
      this.recordSuccess();
      return;
    }
    this.recordFailure(kind ?? classifyFailureText(error ?? ""), error ?? "", stage);
  }

  recordSuccess(): void {
    const hadAlert = this.state.alerts.length > 0;
    const wasFailing = this.state.consecutive_failures > 0;
    this.state.consecutive_failures = 0;
    this.state.first_failure_at = null;
    this.state.last_success_at = new Date().toISOString();
    this.state.status = "ok";
    this.state.updated_at = this.state.last_success_at;
    if (hadAlert) {
      this.state.alerts = [];
      this.state.recovered_at = this.state.last_success_at;
      this.state.last_kind = null;
      this.state.last_error = null;
      this.logger?.info?.("[llm-health] 模型调用恢复，已清除告警状态");
    }
    if (hadAlert || wasFailing) this.persistNow();
    if (hadAlert) {
      for (const cb of this.recoveryListeners) {
        try { cb(); } catch { /* 回调失败不影响主流程 */ }
      }
    } else if (wasFailing) {
      // 无告警的短暂抖动：仍然通知一次，便于积压立即续跑
      for (const cb of this.recoveryListeners) {
        try { cb(); } catch { /* ignore */ }
      }
    }
  }

  recordFailure(kind: FailureClass, error: string, stage?: string): void {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    this.state.consecutive_failures += 1;
    this.state.last_failure_at = nowIso;
    this.state.last_kind = kind;
    if (stage) this.state.last_stage = stage;
    this.state.last_error = String(error || "").slice(0, 400);
    if (!this.state.first_failure_at) this.state.first_failure_at = nowIso;
    this.state.status = "degraded";
    this.state.updated_at = nowIso;

    const firstMs = this.state.first_failure_at ? Date.parse(this.state.first_failure_at) : nowMs;
    const sustained = Number.isFinite(firstMs) && nowMs - firstMs >= SUSTAIN_MS;
    const enough = this.state.consecutive_failures >= FAIL_THRESHOLD || (sustained && this.state.consecutive_failures >= 2);

    if (enough) {
      const existing = this.state.alerts.find((a) => a.kind === kind);
      const lastNotified = this.state.notified_at[kind];
      const cooledDown = !lastNotified || nowMs - Date.parse(lastNotified) >= COOLDOWN_MS;
      if (!existing && cooledDown) {
        const alert: LlmAlert = {
          id: `llm-${kind}-${nowMs}`,
          kind,
          level: kind === "auth_subscription" ? "error" : "warning",
          message: failureClassLabel(kind),
          detail: this.state.last_error ?? undefined,
          stage: this.state.last_stage ?? undefined,
          raised_at: nowIso,
          last_notified_at: nowIso,
        };
        this.state.alerts = [alert]; // 同一时间只保留一个活跃告警，避免刷屏
        this.state.notified_at[kind] = nowIso;
        this.logger?.warn?.(`[llm-health] 触发告警：${alert.message}（连续失败 ${this.state.consecutive_failures} 次）`);
        this.persistNow();
        return;
      }
    }

    // 未达阈值/冷却中：按最小间隔落盘即可（保留计数供 /health 展示）
    if (nowMs - this.lastPersistAt >= PERSIST_MIN_INTERVAL_MS) this.persistNow();
  }

  snapshot(): LlmHealthSnapshot {
    const { version: _v, notified_at: _n, ...snap } = this.state;
    return { ...snap, alerts: snap.alerts.slice() };
  }

  private persistNow(): void {
    this.lastPersistAt = Date.now();
    if (!this.dataDir) return;
    const filePath = path.join(this.dataDir, ".metadata", FILE_NAME);
    const payload = JSON.stringify(this.state, null, 2);
    // 串行化：避免并发写同一个文件
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    void writeFileAtomic(filePath, payload).catch((err) => {
      this.logger?.debug?.(`[llm-health] 状态落盘失败: ${String(err)}`);
    });
  }

  private async load(): Promise<void> {
    if (!this.dataDir) return;
    const filePath = path.join(this.dataDir, ".metadata", FILE_NAME);
    try {
      const raw = await fs.readFile(filePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedState>;
      this.state = { ...emptyState(), ...parsed, version: 1, notified_at: parsed.notified_at ?? {} };
    } catch {
      // 不存在/损坏：保留内存默认值
    }
  }
}

/** 进程级单例：LLM runner 与 gateway 共用。 */
export const llmHealth = new LlmHealthMonitor();

export function configureLlmHealth(opts: { dataDir?: string; logger?: LoggerLike }): void {
  llmHealth.configure(opts);
}

export function llmHealthSnapshot(): LlmHealthSnapshot {
  return llmHealth.snapshot();
}

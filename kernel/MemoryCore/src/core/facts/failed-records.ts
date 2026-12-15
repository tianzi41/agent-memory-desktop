/**
 * failed_records.jsonl 账本读写。
 *
 * 旧格式只有 ts/run_id/project_id/l1_id/record_time/attempt/error/excerpt，
 * 没有分类、次数、状态，重跑时每轮 append 一行 → 同一记录重复堆积、无法判读。
 *
 * 新格式在保留原字段的基础上补齐：
 *   classification（empty_output / length_truncated / auth_subscription /
 *   network_timeout / unknown）、attempts、last_error、first_failed_at、
 *   last_failed_at、status（pending / resolved）、resolved_at、resolution。
 *
 * 写入是"按 (project_id, l1_id) upsert"：同一记录只保留一行，失败次数累加，
 * 成功消费后置 resolved，不会无限追加。文件采用原子写并保留时间戳 .bak，
 * 既有行（含已 resolved 的历史行）不删除。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { classifyFailureText, type FailureClass } from "../health/failure-classify.js";

export type FailedRecordStatus = "pending" | "resolved";

export interface FailedRecord {
  ts: string;
  run_id: string;
  project_id: string;
  l1_id: string;
  record_time: string;
  attempt: "batch" | "split" | string;
  error: string;
  excerpt: string;
  classification: FailureClass;
  /** 失败发生的记忆阶段（l1_extract / l2_facts / l3_persona），供归因。 */
  stage?: string;
  attempts: number;
  last_error: string;
  first_failed_at: string;
  last_failed_at: string;
  status: FailedRecordStatus;
  resolved_at?: string;
  resolution?: string;
}

export interface FailedRecordInput {
  ts: string;
  run_id: string;
  project_id: string;
  l1_id: string;
  record_time: string;
  attempt: string;
  error: string;
  excerpt: string;
  classification?: FailureClass;
  stage?: string;
}

const FILE_NAME = "failed_records.jsonl";

function filePath(dataDir: string): string {
  return path.join(dataDir, FILE_NAME);
}

function keyOf(projectId: string, l1Id: string): string {
  return `${projectId}\u0000${l1Id}`;
}

/** 兼容旧行：缺字段时补默认值，status 由兼容字段 resolved 推导。 */
function normalize(raw: Record<string, unknown>): FailedRecord {
  const error = String(raw.error ?? "");
  const ts = String(raw.ts ?? new Date().toISOString());
  const resolved = raw.resolved === true || raw.status === "resolved";
  return {
    ts,
    run_id: String(raw.run_id ?? ""),
    project_id: String(raw.project_id ?? ""),
    l1_id: String(raw.l1_id ?? ""),
    record_time: String(raw.record_time ?? ""),
    attempt: String(raw.attempt ?? "batch"),
    error,
    excerpt: String(raw.excerpt ?? ""),
    classification: (raw.classification as FailureClass) ?? classifyFailureText(error),
    stage: raw.stage ? String(raw.stage) : undefined,
    attempts: typeof raw.attempts === "number" && raw.attempts > 0 ? raw.attempts : 1,
    last_error: String(raw.last_error ?? error),
    first_failed_at: String(raw.first_failed_at ?? ts),
    last_failed_at: String(raw.last_failed_at ?? ts),
    status: resolved ? "resolved" : "pending",
    resolved_at: raw.resolved_at ? String(raw.resolved_at) : undefined,
    resolution: raw.resolution ? String(raw.resolution) : undefined,
  };
}

export async function loadFailedRecords(dataDir: string): Promise<FailedRecord[]> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath(dataDir), "utf8");
  } catch {
    return [];
  }
  const out: FailedRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const obj = JSON.parse(t) as Record<string, unknown>;
      if (!obj || typeof obj !== "object") continue;
      out.push(normalize(obj));
    } catch {
      // 单行损坏不影响其余行
    }
  }
  return out;
}

async function backupOnce(file: string): Promise<void> {
  try {
    const st = await fs.stat(file);
    if (st.size === 0) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    await fs.copyFile(file, `${file}.bak-${stamp}`);
  } catch {
    // 文件不存在/备份失败不阻断主流程
  }
}

async function writeAll(dataDir: string, rows: FailedRecord[]): Promise<void> {
  const file = filePath(dataDir);
  const content = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : "");
  await backupOnce(file);
  await writeFileAtomic(file, content);
}

/** 按 (project_id, l1_id) upsert；同一记录失败重跑时累加 attempts 而不是新增行。 */
export async function upsertFailedRecords(
  dataDir: string,
  inputs: FailedRecordInput[],
): Promise<{ added: number; updated: number; rows: FailedRecord[] }> {
  if (inputs.length === 0) return { added: 0, updated: 0, rows: await loadFailedRecords(dataDir) };
  const rows = await loadFailedRecords(dataDir);
  const index = new Map(rows.map((r) => [keyOf(r.project_id, r.l1_id), r]));
  let added = 0;
  let updated = 0;
  const nowIso = new Date().toISOString();

  for (const input of inputs) {
    const k = keyOf(input.project_id, input.l1_id);
    const prev = index.get(k);
    const classification = input.classification ?? classifyFailureText(input.error);
    if (prev) {
      prev.attempts += 1;
      prev.last_error = String(input.error || "").slice(0, 400);
      prev.classification = classification;
      if (input.stage) prev.stage = input.stage;
      prev.last_failed_at = input.ts || nowIso;
      prev.error = prev.last_error;
      prev.attempt = input.attempt;
      prev.run_id = input.run_id;
      prev.status = "pending";
      delete prev.resolved_at;
      delete prev.resolution;
      updated++;
    } else {
      const row: FailedRecord = {
        ts: input.ts || nowIso,
        run_id: input.run_id,
        project_id: input.project_id,
        l1_id: input.l1_id,
        record_time: input.record_time,
        attempt: input.attempt,
        error: String(input.error || "").slice(0, 400),
        excerpt: input.excerpt,
        classification,
        stage: input.stage,
        attempts: 1,
        last_error: String(input.error || "").slice(0, 400),
        first_failed_at: input.ts || nowIso,
        last_failed_at: input.ts || nowIso,
        status: "pending",
      };
      rows.push(row);
      index.set(k, row);
      added++;
    }
  }

  await writeAll(dataDir, rows);
  return { added, updated, rows };
}

/** 把指定记录标记为已处理（resolved）；未找到的忽略。 */
export async function resolveFailedRecords(
  dataDir: string,
  matches: Array<{ l1_id: string; project_id?: string }>,
  resolution: string,
): Promise<number> {
  if (matches.length === 0) return 0;
  const rows = await loadFailedRecords(dataDir);
  const wanted = new Set(matches.map((m) => (m.project_id ? keyOf(m.project_id, m.l1_id) : `|${m.l1_id}`)));
  const idsOnly = new Set(matches.filter((m) => !m.project_id).map((m) => m.l1_id));
  const nowIso = new Date().toISOString();
  let n = 0;
  for (const r of rows) {
    if (r.status === "resolved") continue;
    const hit = wanted.has(keyOf(r.project_id, r.l1_id)) || (idsOnly.size > 0 && idsOnly.has(r.l1_id));
    if (!hit) continue;
    r.status = "resolved";
    r.resolved_at = nowIso;
    r.resolution = resolution;
    n++;
  }
  if (n > 0) await writeAll(dataDir, rows);
  return n;
}

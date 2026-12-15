/**
 * 事实抽取器：LLM 只负责把 L1 文本转成结构化候选，不做合并、不做文件编辑。
 */
import type { LLMRunner } from "../types.js";
import type { ExtractedFact, FactAuthority, ProjectEntity, SlotDefinition } from "./types.js";
import { buildFactExtractionPrompt, type FactPromptMemory } from "../prompts/fact-extraction.js";
import { renderSlotWhitelist, resolveSlot, isReadOnlySlot, UNMATCHED_DOMAINS } from "./slot-catalog.js";
import { classifyFailureText, type FailureClass } from "../health/failure-classify.js";

export interface FactExtractorOptions {
  runner: LLMRunner;
  batchSize?: number;
  timeoutMs?: number;
  maxTokens?: number;
  /** 推理强度，默认 "low"：避免 reasoning 吃光 token 导致正文为空。 */
  reasoningEffort?: "low" | "medium" | "high";
  logger?: { info: (msg: string) => void; warn: (msg: string) => void };
}

export interface FactSourceRecord {
  id: string;
  content: string;
  createdAt: string;
  /** L1 记录的最后更新时间；有值时游标以它为准（L1 会被原地更新）。 */
  updatedAt?: string;
  sessionId?: string;
  type?: string;
  priority?: number;
  sceneName?: string;
  /** L1 元数据：项目解析用其中的 file_path（多数 L1 没有该字段）。 */
  metadata?: Record<string, unknown>;
}

/** 抽取失败明细：用于游标停在失败记录之前，并写入 failed_records.jsonl。 */
export interface FactExtractionFailure {
  id: string;
  /** batch=原始批次失败且未拆分；split=拆分后的半批仍失败。 */
  attempt: "batch" | "split";
  /** 错误签名（截断后的错误文本）。 */
  error: string;
  /** 失败分类：空输出 / 长度截断 / 鉴权订阅 / 网络超时 / 未知。 */
  classification: FailureClass;
  /** 原文摘要，供人工核对。 */
  contentExcerpt: string;
  recordTime: string;
}

const BANNED_PATTERNS = [
  /体现其[^，。]{0,20}(执着|意识|追求|风格|气质|情怀)/,
  /彰显[^，。]{0,20}(执着|意识|追求|风格|气质|情怀)/,
  /展现了?[^，。]{0,20}(执着|意识|追求|风格|气质|情怀)/,
];

function parseJsonArray(raw: string): { items: unknown[]; ok: boolean } {
  const text = (raw || "").trim();
  if (!text) return { items: [], ok: false };
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() ?? text;
  try {
    const parsed = JSON.parse(candidate);
    if (Array.isArray(parsed)) return { items: parsed, ok: true };
    if (parsed && Array.isArray((parsed as { facts?: unknown[] }).facts)) {
      return { items: (parsed as { facts: unknown[] }).facts, ok: true };
    }
    return { items: [], ok: false };
  } catch {
    const start = candidate.indexOf("[");
    const end = candidate.lastIndexOf("]");
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(candidate.slice(start, end + 1));
        if (Array.isArray(parsed)) return { items: parsed, ok: true };
      } catch {
        // 落到逐个抢救
      }
    }
    // 兜底：输出被 maxTokens 截断时，逐对象抢救，宁可少几条也不要整批丢弃
    const salvaged = salvageObjects(candidate);
    return { items: salvaged, ok: salvaged.length > 0 };
  }
}

/** 从可能被截断的 JSON 文本里按花括号配对抢救完整对象。 */
function salvageObjects(text: string): unknown[] {
  const out: unknown[] = [];
  let depth = 0;
  let start = -1;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === "\"") inStr = false;
      continue;
    }
    if (ch === "\"") {
      inStr = true;
      continue;
    }
    if (ch === "{") {
      if (depth === 0) start = i;
      depth++;
      continue;
    }
    if (ch === "}" && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        try {
          out.push(JSON.parse(text.slice(start, i + 1)));
        } catch {
          // 单个对象坏掉就跳过
        }
        start = -1;
      }
    }
  }
  return out;
}

function asAuthority(v: unknown): FactAuthority {
  return v === "user_decision" || v === "canon_file" || v === "audit" || v === "inference" ? v : "inference";
}

export class FactExtractor {
  private readonly runner: LLMRunner;
  private readonly batchSize: number;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly reasoningEffort: "low" | "medium" | "high";
  private readonly logger?: FactExtractorOptions["logger"];
  /** 最近一次 extract 中最终仍失败的记录（成功批次的记录不会出现）。 */
  lastFailures: FactExtractionFailure[] = [];

  constructor(opts: FactExtractorOptions) {
    this.runner = opts.runner;
    this.batchSize = opts.batchSize ?? 40;
    this.timeoutMs = opts.timeoutMs ?? 300_000;
    this.maxTokens = opts.maxTokens ?? 32768;
    this.reasoningEffort = opts.reasoningEffort ?? "low";
    this.logger = opts.logger;
  }

  async extract(
    project: ProjectEntity,
    records: FactSourceRecord[],
    slots: SlotDefinition[] = [],
  ): Promise<ExtractedFact[]> {
    if (records.length === 0) return [];
    this.lastFailures = [];
    const out: ExtractedFact[] = [];
    const markFailed = (recs: FactSourceRecord[], attempt: "batch" | "split", err: unknown): void => {
      const message = String(err).replace(/\s+/g, " ").slice(0, 240);
      for (const r of recs) {
        this.lastFailures.push({
          id: r.id,
          attempt,
          error: message,
          classification: classifyFailureText(message),
          contentExcerpt: r.content.replace(/\s+/g, " ").slice(0, 120),
          recordTime: r.updatedAt || r.createdAt,
        });
      }
    };
    // 长文本（>=1500 字，多为汇总/设定）单独按 2 条一批：整段思考容易吃满 maxTokens 被截断
    const LONG_TEXT_CHARS = 1500;
    const LONG_BATCH = 2;
    const batches: FactSourceRecord[][] = [];
    let shortBuf: FactSourceRecord[] = [];
    const flushShort = () => {
      while (shortBuf.length > 0) {
        batches.push(shortBuf.slice(0, this.batchSize));
        shortBuf = shortBuf.slice(this.batchSize);
      }
    };
    let longBuf: FactSourceRecord[] = [];
    const flushLong = () => {
      while (longBuf.length > 0) {
        batches.push(longBuf.slice(0, LONG_BATCH));
        longBuf = longBuf.slice(LONG_BATCH);
      }
    };
    for (const r of records) {
      if ((r.content?.length ?? 0) >= LONG_TEXT_CHARS) {
        flushShort();
        longBuf.push(r);
        if (longBuf.length >= LONG_BATCH) flushLong();
      } else {
        flushLong();
        shortBuf.push(r);
        if (shortBuf.length >= this.batchSize) flushShort();
      }
    }
    flushShort();
    flushLong();

    for (let offset = 0; offset < batches.length; offset++) {
      const batch = batches[offset]!;
      try {
        const facts = await this.extractBatch(project, batch, slots);
        out.push(...facts);
      } catch (err) {
        this.logger?.warn(`[facts] batch ${offset} 抽取失败（${batch.length} 条）: ${String(err)}`);
        // 空输出/超时通常是批次太大：对半拆再试一次
        if (batch.length > 1) {
          const mid = Math.floor(batch.length / 2);
          const halves = [batch.slice(0, mid), batch.slice(mid)];
          for (const half of halves) {
            try {
              out.push(...await this.extractBatch(project, half, slots));
            } catch (err2) {
              this.logger?.warn(`[facts] 重试批次 ${half[0]?.id ?? "-"} 仍失败: ${String(err2)}`);
              markFailed(half, "split", err2);
            }
          }
        } else {
          markFailed(batch, "batch", err);
        }
      }
    }
    return this.dedupe(out);
  }

  private async extractBatch(
    project: ProjectEntity,
    batch: FactSourceRecord[],
    slots: SlotDefinition[],
  ): Promise<ExtractedFact[]> {
    const byId = new Map(batch.map((r) => [r.id, r]));
    const memories: FactPromptMemory[] = batch.map((r) => ({
      id: r.id,
      content: r.content,
      created_at: r.createdAt,
      sessionId: r.sessionId,
      type: r.type,
      priority: r.priority,
      scene_name: r.sceneName,
    }));
    const { systemPrompt, userPrompt } = buildFactExtractionPrompt({
      project: {
        project_id: project.project_id,
        name: project.name,
        aliases: project.aliases ?? [],
        slot_whitelist: renderSlotWhitelist(slots),
        domains: UNMATCHED_DOMAINS,
        slots: slots.map((s) => ({ slot: s.slot, label: s.label })),
      },
      memories,
      timestamp: new Date().toISOString(),
    });

    const raw = await this.runner.run({
      systemPrompt,
      prompt: userPrompt,
      taskId: `facts.extract.${project.project_id}.${offsetStamp(batch)}`,
      stage: "l2_facts",
      timeoutMs: this.timeoutMs,
      maxTokens: this.maxTokens,
      reasoningEffort: this.reasoningEffort,
      enableTools: false,
      traceName: "memory.facts-extract",
    });

    const parsed = parseJsonArray(raw);
    if (!raw.trim()) {
      throw new Error("LLM 返回空输出（多被 reasoning 或 maxTokens 截断）");
    }
    if (!parsed.ok) {
      throw new Error(`LLM 输出无法解析为 JSON 数组（raw 长度=${raw.length}，疑似被截断）`);
    }
    const items = parsed.items;
    const facts: ExtractedFact[] = [];
    let droppedReadonly = 0;
    for (const item of items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as Record<string, unknown>;
      const value = typeof rec.value === "string" ? rec.value.trim() : "";
      if (!value) continue;
      if (BANNED_PATTERNS.some((p) => p.test(value))) continue;

      const requestedIds = Array.isArray(rec.source_l1_ids)
        ? rec.source_l1_ids.filter((x): x is string => typeof x === "string" && byId.has(x))
        : [];
      if (requestedIds.length === 0) continue;

      const anchor = byId.get(requestedIds[0]!);
      const slotRaw = typeof rec.slot === "string" ? rec.slot : "";
      const resolution = resolveSlot(slots, slotRaw, value, anchor?.type);
      // 正典槽只读：canon-importer 独占写入，LLM 落这里的一律丢弃
      if (isReadOnlySlot(resolution.slot)) {
        droppedReadonly++;
        continue;
      }
      const validFromRaw = typeof rec.valid_from === "string" ? rec.valid_from : "";
      const validFrom = Number.isFinite(Date.parse(validFromRaw))
        ? new Date(validFromRaw).toISOString()
        : anchor?.createdAt ?? new Date().toISOString();

      const params = rec.params && typeof rec.params === "object" && !Array.isArray(rec.params)
        ? rec.params as Record<string, unknown>
        : {};

      facts.push({
        slot: resolution.slot,
        value,
        params,
        evidence: typeof rec.evidence === "string" ? rec.evidence.slice(0, 200) : "",
        authority: rec.correction === true ? "user_decision" : asAuthority(rec.authority),
        valid_from: validFrom,
        confidence: typeof rec.confidence === "number" ? Math.max(0, Math.min(1, rec.confidence)) : 0.8,
        correction: rec.correction === true,
        slot_new: resolution.slot_new,
        source_l1_ids: requestedIds,
        source_session: anchor?.sessionId || "default",
      });
    }

    this.logger?.info(`[facts] ${project.project_id} 批次 ${batch.length} 条 → ${facts.length} 条事实（槽位未登记 ${facts.filter((f) => f.slot_new).length} 条，正典槽丢弃 ${droppedReadonly} 条）`);
    return facts;
  }

  private dedupe(facts: ExtractedFact[]): ExtractedFact[] {
    const seen = new Map<string, ExtractedFact>();
    for (const f of facts) {
      const key = `${f.slot}|${f.value.replace(/\s+/g, "").toLowerCase()}`;
      const prev = seen.get(key);
      if (!prev) {
        seen.set(key, f);
        continue;
      }
      prev.source_l1_ids = [...new Set([...(prev.source_l1_ids ?? []), ...(f.source_l1_ids ?? [])])];
      if (!prev.evidence && f.evidence) prev.evidence = f.evidence;
    }
    return [...seen.values()];
  }
}

function offsetStamp(batch: FactSourceRecord[]): string {
  return batch[0]?.id ?? String(Date.now());
}

/**
 * 事实流水线编排：项目解析 → (LLM 抽取) → 确定性合并 → 渲染 → 索引/游标。
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { LLMRunner } from "../types.js";
import type { FactsConfig, ExtractedFact, FactRevision, ProjectEntity } from "./types.js";
import {
  appendEvents,
  loadProjects,
  loadSlots,
  projectIndexPath,
  readFacts,
  readFactsCursor,
  saveSlots,
  writeFacts,
  writeFactsCursor,
} from "./fact-store.js";
import { mergeFacts } from "./fact-merge.js";
import { ensureSeedProjects, resolveProject, SEED_PROJECTS, type ResolveInput } from "./project-resolver.js";
import { FactExtractor, type FactSourceRecord, type FactExtractionFailure } from "./fact-extractor.js";
import { upsertFailedRecords, resolveFailedRecords } from "./failed-records.js";
import { buildProjectIndex, writeProjectMarkdown } from "./fact-render.js";
import { importCanonFile } from "./canon-importer.js";
import { loadDefaultSlots, mergeCatalogs, buildCardinalityLookup } from "./slot-catalog.js";

export interface FactPipelineOptions {
  dataDir: string;
  cfg: FactsConfig;
  records?: FactSourceRecord[];
  runner?: LLMRunner;
  logger?: { info: (msg: string) => void; warn: (msg: string) => void };
  now?: string;
  dryRun?: boolean;
  projectFilter?: string[];
  /** 迁移 / 重建时忽略游标，处理全部记录。 */
  ignoreCursor?: boolean;
}

export interface ProjectStats {
  project_id: string;
  records: number;
  extracted: number;
  created: number;
  merged: number;
  superseded: number;
  disputed: number;
  active: number;
  unresolved: number;
}

export interface FactPipelineResult {
  records: number;
  resolved: number;
  unassigned: number;
  dryRun: boolean;
  perProject: ProjectStats[];
  /** 本轮抽取候选的槽位收敛情况（衡量白名单效果）。 */
  slotStats: SlotStats;
  cursorBefore: string;
  cursorAfter: string;
  /** 本轮最终仍抽取失败的记录数（这些记录不会被游标越过）。 */
  failures: number;
}

export interface SlotStats {
  candidates: number;
  distinct: number;
  multiSlot: number;
  /** multiSlot / distinct：同槽 ≥2 条的比例。 */
  convergence: number;
  unmatched: number;
  top: Array<[string, number]>;
}

/** 只读预览用：不落 seed 目录，避免 dry-run 产生隐性写入。 */
async function readProjectsOnly(dataDir: string) {
  const loaded = await loadProjects(dataDir);
  return loaded.length > 0 ? loaded : SEED_PROJECTS;
}

export async function runFactPipeline(opts: FactPipelineOptions): Promise<FactPipelineResult> {
  const { dataDir, cfg, records = [], runner, logger, dryRun = false } = opts;
  const now = opts.now ?? new Date().toISOString();

  const projects = dryRun ? await readProjectsOnly(dataDir) : await ensureSeedProjects(dataDir);
  const cursorState = await readFactsCursor(dataDir);
  const cursorBefore = cursorState?.last_updated_at ?? "";

  // 0) 增量过滤：默认只处理游标之后的新记录，避免每轮重跑全量
  const recordTime = (r: FactSourceRecord): string => r.updatedAt || r.createdAt;
  const cursorMs = Date.parse(cursorBefore);
  const effectiveRecords = opts.ignoreCursor || !Number.isFinite(cursorMs)
    ? records
    : records.filter((r) => {
        const t = Date.parse(recordTime(r));
        return Number.isFinite(t) ? t > cursorMs : true;
      });
  if (effectiveRecords.length === 0) {
    return {
      records: 0,
      resolved: 0,
      unassigned: 0,
      dryRun,
      perProject: [],
      slotStats: { candidates: 0, distinct: 0, multiSlot: 0, convergence: 0, unmatched: 0, top: [] },
      cursorBefore,
      cursorAfter: cursorBefore,
      failures: 0,
    };
  }

  // 安全阀：按「项目」限流。unassigned 记录不做 LLM 抽取、不占额度；
  // 每个项目每轮只取最早的 N 条，游标保守停在被截断位置，下一轮自然接上。
  const maxPerRun = Math.max(1, cfg.maxRecordsPerRun ?? 200);
  const processedTimes: string[] = [];
  const truncatedCursor: string[] = [];
  /** 抽取失败记录的游标上限：游标不得越过这些失败记录。 */
  const failureCursors: string[] = [];
  const failureRows: Array<FactExtractionFailure & { project_id: string; run_id: string }> = [];
  /** 本轮真正送去抽取的记录（用于把历史 pending 失败标记 resolved）。 */
  const attemptedIds = new Set<string>();

  // 1) 项目解析（全量扫描，纯 CPU，不花 LLM 费用）
  const groups = new Map<string, FactSourceRecord[]>();
  let resolvedAll = 0;
  for (const record of effectiveRecords) {
    // L1 大多没有路径字段；只有 metadata.file_path / filePath 存在时才传给解析器。
    // 不把 sessionKey 反解成路径：命名不统一，误判成本高于收益。
    const rawPaths = [record.metadata?.file_path, record.metadata?.filePath]
      .filter((p): p is string => typeof p === "string" && p.length > 0);
    const input: ResolveInput = {
      content: record.content,
      sceneName: record.sceneName,
      type: record.type,
      paths: rawPaths.length > 0 ? rawPaths : undefined,
    };
    const resolved = resolveProject(projects, input, cfg.resolveThreshold);
    if (!resolved) continue;
    resolvedAll++;
    if (opts.projectFilter && !opts.projectFilter.includes(resolved.project.project_id)) continue;
    const list = groups.get(resolved.project.project_id) ?? [];
    list.push(record);
    groups.set(resolved.project.project_id, list);
  }
  const unassigned = effectiveRecords.length - resolvedAll;

  const perProject: ProjectStats[] = [];
  const factsByProject = new Map<string, FactRevision[]>();
  const allCandidates: ExtractedFact[] = [];

  for (const target of projects) {
    if (opts.projectFilter && !opts.projectFilter.includes(target.project_id)) continue;
    const all = (groups.get(target.project_id) ?? [])
      .slice()
      .sort((a, b) => Date.parse(recordTime(a)) - Date.parse(recordTime(b)));
    if (all.length === 0) continue;
    const projectRecords = all.length > maxPerRun ? all.slice(0, maxPerRun) : all;
    if (all.length > maxPerRun) {
      truncatedCursor.push(recordTime(projectRecords.at(-1)!));
      logger?.warn(`[facts] ${target.project_id} 本轮 ${all.length} 条超过上限 ${maxPerRun}，只处理最早 ${maxPerRun} 条`);
    }
    processedTimes.push(...projectRecords.map(recordTime));

    const existing = await readFacts(dataDir, target.project_id);
    const slots = mergeCatalogs(await loadDefaultSlots(), await loadSlots(dataDir, target.project_id));

    let extracted = 0;
    let candidates = [];
    if (runner) {
      // 长文本单独分批：实测 3759 字的长汇总在 16384 下顶格截断，而 807 字记录正常。
      // 判定按正文字符数（不看 type，因为长度才是实际驱动，避免把短 episodic 也拆成批 2）。
      const LONG_RECORD_CHARS = 1500;
      const pools: Array<[typeof projectRecords, number]> = [
        [projectRecords.filter((r) => r.content.length < LONG_RECORD_CHARS), cfg.extractBatchSize],
        [projectRecords.filter((r) => r.content.length >= LONG_RECORD_CHARS), 2],
      ];
      for (const [records, batchSize] of pools) {
        if (records.length === 0) continue;
        for (const r of records) attemptedIds.add(r.id);
        const extractor = new FactExtractor({
          runner,
          batchSize,
          timeoutMs: cfg.extractTimeoutMs,
          maxTokens: cfg.extractMaxTokens,
          logger,
        });
        const part = await extractor.extract(target, records, slots);
        candidates.push(...part);
        if (extractor.lastFailures.length > 0) {
          const failures = extractor.lastFailures;
          failureRows.push(...failures.map((f) => ({ ...f, project_id: target.project_id, run_id: now, stage: "l2_facts" })));
          const cap = failureCursorCap(records, failures, cursorBefore);
          if (cap) failureCursors.push(cap);
          logger?.warn(`[facts] ${target.project_id} 抽取失败 ${failures.length} 条（${failures.map((f) => f.id).join(",")}），游标上限 ${cap ?? "无法判定"}`);
        }
      }
      extracted = candidates.length;
      allCandidates.push(...candidates);
    } else if (!dryRun) {
      logger?.warn(`[facts] 未提供 runner，跳过 ${target.project_id} 的抽取（仅合并既有事实）`);
    }

    const merged = mergeFacts(existing, candidates, {
      projectId: target.project_id,
      now,
      cardinalityOf: buildCardinalityLookup(slots),
      crossSlotReconcile: cfg.crossSlotReconcile === true,
      crossSlotThreshold: cfg.crossSlotThreshold,
    });

    if (!dryRun) {
      await writeFacts(dataDir, target.project_id, merged.facts);
      await appendEvents(dataDir, target.project_id, merged.events);
      await writeProjectMarkdown(dataDir, target, merged.facts, cfg);
    }
    factsByProject.set(target.project_id, merged.facts);

    perProject.push({
      project_id: target.project_id,
      records: projectRecords.length,
      extracted,
      created: merged.stats.created,
      merged: merged.stats.merged,
      superseded: merged.stats.superseded,
      disputed: merged.stats.disputed,
      active: merged.facts.filter((f) => f.status === "active").length,
      unresolved: merged.facts.filter((f) => f.status === "disputed").length,
    });
  }

  const cappedCursors = [...truncatedCursor, ...failureCursors].filter((t) => Number.isFinite(Date.parse(t)));
  let cursorAfter = processedTimes.length === 0
    ? cursorBefore
    : cappedCursors.length > 0
      ? cappedCursors.reduce((a, b) => (Date.parse(a) < Date.parse(b) ? a : b))
      : processedTimes.reduce((a, b) => (Date.parse(a) > Date.parse(b) ? a : b));
  // 游标不得回退
  const beforeMs = Date.parse(cursorBefore);
  if (Number.isFinite(beforeMs) && Number.isFinite(Date.parse(cursorAfter)) && Date.parse(cursorAfter) < beforeMs) {
    cursorAfter = cursorBefore;
  }

  if (!dryRun) {
    if (failureRows.length > 0) {
      const r = await upsertFailedRecords(dataDir, failureRows.map((f) => ({
        ts: now,
        run_id: f.run_id,
        project_id: f.project_id,
        l1_id: f.id,
        record_time: f.recordTime,
        attempt: f.attempt,
        error: f.error,
        excerpt: f.contentExcerpt,
        classification: f.classification,
      })));
      logger?.warn(
        `[facts] 失败账本更新：新增 ${r.added} 条、累加 ${r.updated} 条（按 l1_id 去重，不重复堆积）`,
      );
    }
    // 本轮成功消费的历史失败记录 → 自动 resolved
    const failedIds = new Set(failureRows.map((f) => f.id));
    const recoveredIds = [...attemptedIds].filter((id) => !failedIds.has(id));
    if (recoveredIds.length > 0) {
      const n = await resolveFailedRecords(
        dataDir,
        recoveredIds.map((id) => ({ l1_id: id })),
        `重新抽取成功（${now} 自动判定）`,
      );
      if (n > 0) logger?.info(`[facts] ${n} 条历史失败记录重新抽取成功，已标记 resolved`);
    }
    const index = buildProjectIndex(dataDir, projects, factsByProject);
    await fs.mkdir(path.dirname(projectIndexPath(dataDir)), { recursive: true });
    await fs.writeFile(projectIndexPath(dataDir), JSON.stringify(index, null, 2), "utf-8");
    const lastRecord = effectiveRecords.find((r) => recordTime(r) === cursorAfter);
    if (Number.isFinite(Date.parse(cursorAfter))) {
      await writeFactsCursor(dataDir, {
        last_l1_id: lastRecord?.id ?? "",
        last_updated_at: cursorAfter,
        updated_at: now,
      });
    } else {
      logger?.warn(`[facts] 游标无法安全推进（cursorAfter=${cursorAfter}），保持原值 ${cursorBefore || "(空)"}`);
    }
  }

  return {
    records: effectiveRecords.length,
    resolved: resolvedAll,
    unassigned,
    dryRun,
    perProject,
    slotStats: buildSlotStats(allCandidates),
    cursorBefore,
    cursorAfter,
    failures: failureRows.length,
  };
}

/** 游标上限：停在最早失败记录之前的最后一条成功记录（无更早记录时退到失败时间前 1ms）。 */
function failureCursorCap(
  records: FactSourceRecord[],
  failures: FactExtractionFailure[],
  cursorBefore: string,
): string | null {
  let failMs = Infinity;
  for (const f of failures) {
    const t = Date.parse(f.recordTime);
    if (Number.isFinite(t) && t < failMs) failMs = t;
  }
  if (!Number.isFinite(failMs)) return null;
  let prevMs = -Infinity;
  for (const r of records) {
    const t = Date.parse(r.updatedAt || r.createdAt);
    if (Number.isFinite(t) && t < failMs && t > prevMs) prevMs = t;
  }
  const capMs = prevMs > -Infinity ? prevMs : failMs - 1;
  const floorMs = Date.parse(cursorBefore);
  const finalMs = Math.max(capMs, Number.isFinite(floorMs) ? floorMs : -Infinity);
  return Number.isFinite(finalMs) ? new Date(finalMs).toISOString() : null;
}

function buildSlotStats(candidates: ExtractedFact[]): SlotStats {
  const counts = new Map<string, number>();
  let unmatched = 0;
  for (const c of candidates) {
    counts.set(c.slot, (counts.get(c.slot) ?? 0) + 1);
    if (c.slot_new) unmatched++;
  }
  const multiSlot = [...counts.values()].filter((n) => n >= 2).length;
  return {
    candidates: candidates.length,
    distinct: counts.size,
    multiSlot,
    convergence: counts.size > 0 ? multiSlot / counts.size : 0,
    unmatched,
    top: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12),
  };
}

export interface CanonImportOptions {
  dataDir: string;
  cfg: FactsConfig;
  projectId: string;
  filePath: string;
  dryRun?: boolean;
  /** 只导入起始行落在该区间的规则（按行段补写用）。 */
  fromLine?: number;
  toLine?: number;
}

export async function runCanonImport(opts: CanonImportOptions): Promise<{ rules: number; created: number; superseded: number }> {
  const projects = opts.dryRun ? await readProjectsOnly(opts.dataDir) : await ensureSeedProjects(opts.dataDir);
  const project = projects.find((p) => p.project_id === opts.projectId);
  if (!project) throw new Error(`未知项目: ${opts.projectId}`);

  const result = await importCanonFile(opts.filePath, project, { fromLine: opts.fromLine, toLine: opts.toLine });
  const existing = await readFacts(opts.dataDir, project.project_id);
  const catalog = mergeCatalogs(await loadDefaultSlots(), await loadSlots(opts.dataDir, project.project_id));
  const merged = mergeFacts(existing, result.facts, {
    projectId: project.project_id,
    cardinalityOf: buildCardinalityLookup(catalog),
    crossSlotReconcile: opts.cfg?.crossSlotReconcile === true,
    crossSlotThreshold: opts.cfg?.crossSlotThreshold,
  });

  if (!opts.dryRun) {
    await writeFacts(opts.dataDir, project.project_id, merged.facts);
    await appendEvents(opts.dataDir, project.project_id, merged.events);
    await writeProjectMarkdown(opts.dataDir, project, merged.facts, opts.cfg);
    const slots = catalog;
    const known = new Set(slots.map((s) => s.slot));
    for (const f of result.facts) {
      if (!known.has(f.slot)) {
        slots.push({ slot: f.slot, label: f.params?.section ? `${f.params.section} 第${f.params.rule_no}条` : f.slot });
        known.add(f.slot);
      }
    }
    await saveSlots(opts.dataDir, project.project_id, slots);
  }

  return { rules: result.rules, created: merged.stats.created, superseded: merged.stats.superseded };
}

export function defaultFactsConfig(): FactsConfig {
  return {
    enabled: true,
    maxCardsPerProject: 60,
    maxCharsPerProject: 4000,
    maxCharsPerCard: 600,
    extractBatchSize: 6,
    extractMaxTokens: 32768,
    extractTimeoutMs: 300_000,
    maxRecordsPerRun: 200,
    resolveThreshold: 6,
  };
}

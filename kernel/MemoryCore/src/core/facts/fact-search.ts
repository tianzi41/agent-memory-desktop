/**
 * 事实检索：按「项目命中度 → active 优先 → valid_from 倒序 → authority 倒序」排序。
 *
 * 与 scene navigation 的区别：这里不再使用累计 heat，新项目的 active 事实
 * 永远按时间排在旧事实之前；scene 导航作为补充参考，优先级低于事实卡。
 */
import fs from "node:fs/promises";
import type { FactsConfig, FactRevision, ProjectEntity } from "./types.js";
import { loadProjects, readFacts, factsPath } from "./fact-store.js";
import { compareFacts } from "./fact-render.js";
import { tokenizeForFts, extractQueryTokens, ZH_STOP_WORDS } from "../store/tokenize.js";

export interface ProjectFactGroup {
  project: ProjectEntity;
  active: FactRevision[];
  disputed: FactRevision[];
  /** 最近 7 天内有变更的事实（含 superseded），按变更时间倒序。 */
  recent: FactRevision[];
  /** 正典规则（prompt.* 槽），按编号排序，供常驻速查段使用。 */
  canon: FactRevision[];
  /** 旧 fact_id → 顶替它的新 fact_id（由 supersedes 反向生成，供召回层标新旧）。 */
  replacedBy: Record<string, string>;
  last_valid_from: string;
}

const RECENT_WINDOW_DAYS = 7;
const RECENT_MAX_ITEMS = 6;
const DISPUTED_MAX_ITEMS = 8;
const TRUNCATION_SUFFIX = "…（已截断）";
/** 常驻正典收录上限：s1–s8 全收，s9 只收 s9.43 及以前；其余 prompt.* 不受限。 */
const CANON_SECTION_MAX = 8;
const CANON_S9_RULE_MAX = 43;

/** 查询词命中度：用于让与本次提问相关的未决冲突优先出现。 */
function queryHit(value: string, query: string): number {
  const tokens = norm(query).split(/\s+/).filter((t) => t.length >= 2);
  if (tokens.length === 0) return 0;
  const v = norm(value);
  return tokens.reduce((s, t) => s + (v.includes(t) ? 1 : 0), 0);
}

function norm(v: string): string {
  return (v || "").toLowerCase();
}

/** 正典编号排序：s1.1 < s1.2 < s2.1 … */
function isCanonSlot(slot: string): boolean {
  const m = slot.match(/^prompt\.audit\.rule\.s(\d+)\.(\d+)$/);
  if (!m) return true;
  const section = Number(m[1] ?? 0);
  const rule = Number(m[2] ?? 0);
  return section <= CANON_SECTION_MAX || (section === 9 && rule <= CANON_S9_RULE_MAX);
}

function canonOrder(slot: string): number {
  const m = slot.match(/s(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return Number.MAX_SAFE_INTEGER;
  return (Number(m[1]) || 0) * 10000 + (Number(m[2]) || 0) * 100 + (Number(m[3]) || 0);
}

/** 时间衰减：半衰期 180 天，返回 0~1。 */
function recencyScore(validFrom: string, now: number): number {
  const t = Date.parse(validFrom);
  if (!Number.isFinite(t)) return 0;
  const days = Math.max(0, (now - t) / 86_400_000);
  return Math.pow(2, -days / 180);
}

/* ------------------------------------------------------------------ *
 * BM25 词项打分（字段加权：slot ×2、value ×1）
 * 替换原「2~4 字滑窗子串命中计数」；status / disputed / supersede /
 * 180 天衰减语义与选卡流程（同槽上限 + 回落）保持不变。
 * ------------------------------------------------------------------ */
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const BM25_SLOT_WEIGHT = 2;
const BM25_VALUE_WEIGHT = 1;
/** 相关度折算量纲：与旧「weight×3 + authority_rank + 衰减」同数量级，保证权威度仍能主导同分。 */
const BM25_SCALE = 30;
/** 零字面线索时，项目兜底路由所需的最低卡内 BM25 分（低于此值视为"库里没有对应事实"）。 */
const SEMANTIC_MIN_SCORE = 12;

interface Bm25Doc {
  fact: FactRevision;
  tf: Map<string, number>;
  len: number;
}
interface Bm25Index {
  docs: Bm25Doc[];
  df: Map<string, number>;
  avgdl: number;
  mtimeMs: number;
  count: number;
}

/** 按 project_id 缓存索引，用 facts.jsonl 的 mtime + 卡数做失效判定。 */
const bm25Cache = new Map<string, Bm25Index>();

function docTokens(text: string): string[] {
  return tokenizeForFts(text || "")
    .split(/\s+/)
    .filter((t) => t && !ZH_STOP_WORDS.has(t));
}

function buildBm25Index(facts: FactRevision[], mtimeMs: number): Bm25Index {
  const docs: Bm25Doc[] = [];
  const df = new Map<string, number>();
  let totalLen = 0;
  for (const fact of facts) {
    const tf = new Map<string, number>();
    const slotTokens = docTokens(fact.slot ?? "");
    const valueTokens = docTokens(fact.value ?? "");
    for (const t of slotTokens) tf.set(t, (tf.get(t) ?? 0) + BM25_SLOT_WEIGHT);
    for (const t of valueTokens) tf.set(t, (tf.get(t) ?? 0) + BM25_VALUE_WEIGHT);
    const len = slotTokens.length * BM25_SLOT_WEIGHT + valueTokens.length * BM25_VALUE_WEIGHT;
    for (const t of tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
    docs.push({ fact, tf, len });
    totalLen += len;
  }
  return { docs, df, avgdl: docs.length > 0 ? totalLen / docs.length : 1, mtimeMs, count: facts.length };
}

async function getBm25Index(dataDir: string, projectId: string, facts: FactRevision[]): Promise<Bm25Index> {
  let mtimeMs = 0;
  try {
    mtimeMs = (await fs.stat(factsPath(dataDir, projectId))).mtimeMs;
  } catch {
    mtimeMs = 0;
  }
  const cached = bm25Cache.get(projectId);
  if (cached && cached.mtimeMs === mtimeMs && cached.count === facts.length) return cached;
  const idx = buildBm25Index(facts, mtimeMs);
  bm25Cache.set(projectId, idx);
  return idx;
}

/** 返回每张卡的原始 BM25 分（与 docs 顺序一一对应）。 */
function bm25Scores(idx: Bm25Index, terms: string[]): number[] {
  const N = idx.docs.length;
  const idf = new Map<string, number>();
  for (const t of terms) {
    const d = idx.df.get(t) ?? 0;
    if (d === 0) continue;
    idf.set(t, Math.log(1 + (N - d + 0.5) / (d + 0.5)));
  }
  return idx.docs.map((doc) => {
    let s = 0;
    for (const [t, w] of idf) {
      const tf = doc.tf.get(t);
      if (!tf) continue;
      s += (w * (tf * (BM25_K1 + 1))) / (tf + BM25_K1 * (1 - BM25_B + (BM25_B * doc.len) / idx.avgdl));
    }
    return s;
  });
}

/**
 * active 卡选卡。
 * 开关关闭：沿用原「authority_rank → valid_from」排序后按 maxCardsPerProject 截断。
 * 开关开启：按「BM25 相关度×30 + authority_rank + 时间衰减」打分，只保留命中词项的卡，
 * 同槽最多 maxCardsPerSlot 张；若零命中，回落原排序，避免行为突变。
 */
async function selectActiveFacts(
  facts: FactRevision[],
  query: string,
  cfg: FactsConfig,
  dataDir?: string,
  projectId?: string,
): Promise<{ picked: FactRevision[]; topRel: number }> {
  const active = facts.filter((f) => f.status === "active");
  const limit = cfg.maxCardsPerProject;
  if (cfg.relevanceRanking !== true) {
    return { picked: active.sort(compareFacts).slice(0, limit), topRel: 0 };
  }

  const now = Date.now();
  const terms = extractQueryTokens(query);
  if (terms.length === 0 || !dataDir || !projectId) {
    return { picked: active.sort(compareFacts).slice(0, limit), topRel: 0 };
  }

  const idx = await getBm25Index(dataDir, projectId, active);
  const raw = bm25Scores(idx, terms);
  let maxRaw = 0;
  for (const v of raw) if (v > maxRaw) maxRaw = v;
  if (maxRaw <= 0) {
    return { picked: active.sort(compareFacts).slice(0, limit), topRel: 0 };
  }

  const scored = idx.docs
    .map((doc, i) => ({ f: doc.fact, rel: raw[i] ?? 0 }))
    .filter((x) => x.rel > 0)
    .map((x) => ({
      f: x.f,
      score: (x.rel / maxRaw) * BM25_SCALE + x.f.authority_rank + recencyScore(x.f.valid_from, now),
    }));

  scored.sort((a, b) => b.score - a.score || compareFacts(a.f, b.f));
  const perSlot = Math.max(1, cfg.maxCardsPerSlot ?? 3);
  const slotCount = new Map<string, number>();
  const picked: FactRevision[] = [];
  for (const { f } of scored) {
    if (picked.length >= limit) break;
    const used = slotCount.get(f.slot) ?? 0;
    if (used >= perSlot) continue;
    slotCount.set(f.slot, used + 1);
    picked.push(f);
  }
  return { picked, topRel: maxRaw };
}

/**
 * 确定性摘要：取第一句（按句号/分号/问号切分），超长按预算截断；
 * 若原句含数字或图片路径而截断后丢失，则用方括号补回该关键参数。
 * 全程不做改写，只用切片与拼接。
 */
const PROHIBIT_RE = /禁用|禁止|不得|不可|不允许/;
const SENTENCE_SPLIT = /[。；;！？\n]/;

/** 找出含「禁用/禁止/不得…」的句子，用于优先展示禁止条件。 */
function prohibitClause(value: string): string | null {
  const sentences = value
    .split(SENTENCE_SPLIT)
    .map((s) => s.replace(/\s+/g, "").trim())
    .filter(Boolean);
  return sentences.find((s) => PROHIBIT_RE.test(s)) ?? null;
}

function canonDigest(value: string, budget: number): string {
  // 规范性规则优先展示「禁止」从句（确定性切片，不改写）
  const prohibit = prohibitClause(value);
  if (prohibit) {
    if (prohibit.length <= budget) return prohibit;
    // 从句仍超长：从左侧裁掉铺垫，保住句尾的禁用条件
    return `…${prohibit.slice(prohibit.length - (budget - 1))}`;
  }
  const clause = value.split(SENTENCE_SPLIT)[0].replace(/\s+/g, "");
  if (clause.length <= budget) return clause;
  const text = clause.slice(0, Math.max(1, budget - 1));
  const token = value.match(/\d+(?:[-–—]\d+)?|[\w\u4e00-\u9fa5-]+\.(?:jpg|jpeg|png)/);
  if (token && !text.includes(token[0])) {
    return `${text}…[${token[0]}]`;
  }
  return `${text}…`;
}

/** 正典常驻速查段：独立预算，不参与 active 卡竞争，也不占 maxCharsTotal。 */
export function formatProjectCanon(group: ProjectFactGroup, cfg: FactsConfig): string {
  const canon = group.canon ?? [];
  if (canon.length === 0) return "";
  const budget = cfg.maxCharsCanon ?? 1600;
  const label = (slot: string) => slot.replace(/^prompt\.audit\.rule\./, "").replace(/^prompt\./, "");
  const header = `正典速查 ${canon.length} 条（由 facts.jsonl 确定性生成，未改写；冲突以 facts.md 原文为准）`;
  const bodyBudget = Math.max(120, budget - header.length - 40); // 预留标签与换行
  let lines: string[] = [];
  for (let perLine = 60; perLine >= 6; perLine--) {
    lines = canon.map((f) => `${label(f.slot)} ${canonDigest(f.value, perLine)}`);
    if (lines.join("\n").length <= bodyBudget) break;
  }
  return `<project-canon>\n${header}\n${lines.join("\n")}\n</project-canon>`;
}

export function projectRelevance(project: ProjectEntity, query: string): number {
  const q = norm(query);
  if (!q) return 0;
  let score = 0;
  for (const alias of project.aliases ?? []) {
    if (alias && q.includes(norm(alias))) score += 10;
  }
  for (const kw of project.keywords ?? []) {
    const text = typeof kw === "string" ? kw : kw?.text;
    const weight = typeof kw === "string" ? 3 : kw?.weight ?? 3;
    if (text && q.includes(norm(text))) score += weight;
  }
  if (score === 0 && q.includes(norm(project.name))) score += 6;
  // project_id 本身也是用户最常写进 query 的线索（如 "blind-nav 里…"），原逻辑从不匹配它。
  if (score === 0 && project.project_id && q.includes(norm(project.project_id))) score += 10;
  return score;
}

export async function loadProjectFactGroups(
  dataDir: string,
  query: string,
  cfg: FactsConfig,
  limit = cfg.maxProjects ?? 2,
): Promise<ProjectFactGroup[]> {
  const projects = await loadProjects(dataDir);
  const groups: ProjectFactGroup[] = [];
  /** project_id → 该项目 active 卡对 query 的最高 BM25 分（零字面线索时的兜底路由依据） */
  const semanticTop = new Map<string, number>();
  const recentCutoff = Date.now() - RECENT_WINDOW_DAYS * 24 * 3600 * 1000;
  for (const project of projects) {
    const facts = await readFacts(dataDir, project.project_id);
    if (facts.length === 0) continue;
    const { picked: active, topRel } = await selectActiveFacts(facts, query, cfg, dataDir, project.project_id);
    semanticTop.set(project.project_id, topRel);
    // 旧卡 → 新卡的顶替关系（supersedes 反向索引），供标「失效 / 替代」用
    const replacedBy: Record<string, string> = {};
    for (const f of facts) {
      if (f.supersedes) replacedBy[f.supersedes] = f.fact_id;
    }
    // 未决冲突：先看与本次提问的相关度，再按时间倒序
    const disputed = facts
      .filter((f) => f.status === "disputed")
      .sort(
        (a, b) =>
          queryHit(b.value, query) - queryHit(a.value, query) ||
          Date.parse(b.valid_from) - Date.parse(a.valid_from),
      );
    // 「最近变更」= 最近新增 或 最近失效（valid_to 落在窗口内），否则刚被顶掉的旧卡看不到
    const changeTime = (f: FactRevision): number => {
      const created = Date.parse(f.valid_from);
      const expired = f.valid_to ? Date.parse(f.valid_to) : Number.NEGATIVE_INFINITY;
      return Math.max(Number.isFinite(created) ? created : 0, Number.isFinite(expired) ? expired : 0);
    };
    const recentSorted = facts
      .filter((f) => changeTime(f) >= recentCutoff)
      .sort((a, b) => changeTime(b) - changeTime(a));
    let recent = recentSorted.slice(0, RECENT_MAX_ITEMS);
    // 至少留 2 个位置给「刚被顶掉」的旧卡，否则新增太多会把失效记录挤没
    if (!recent.some((f) => f.status === "superseded")) {
      const expired = recentSorted.filter((f) => f.status === "superseded").slice(0, 2);
      if (expired.length > 0) recent = [...expired, ...recent.slice(0, RECENT_MAX_ITEMS - expired.length)];
    }
    const last = facts.reduce((m, f) => (Date.parse(f.valid_from) > Date.parse(m || "1970-01-01") ? f.valid_from : m), "");
    const canon = facts
      .filter((f) => f.slot.startsWith("prompt.") && f.status === "active" && isCanonSlot(f.slot))
      .sort((a, b) => canonOrder(a.slot) - canonOrder(b.slot) || a.slot.localeCompare(b.slot));
    groups.push({ project, active, disputed, recent, canon, replacedBy, last_valid_from: last });
  }

  const ranked = groups
    .map((g) => ({ g, rel: projectRelevance(g.project, query), semantic: semanticTop.get(g.project.project_id) ?? 0 }))
    .sort((a, b) => {
      const relDiff = b.rel - a.rel;
      if (relDiff !== 0) return relDiff;
      // 无命中时按最近更新时间倒序，保证新项目不会被老项目压住
      return Date.parse(b.g.last_valid_from || "1970-01-01") - Date.parse(a.g.last_valid_from || "1970-01-01");
    });

  if (!query) return ranked.slice(0, limit).map((x) => x.g);

  const literal = ranked.filter((x) => x.rel > 0);
  if (literal.length > 0) return literal.slice(0, limit).map((x) => x.g);

  // 零字面线索（query 里没写项目名/别名/关键词）：用卡内 BM25 最高分兜底，否则整段 L2 为空。
  // 设 12 分下限挡住「语义上其实没有对应事实」的查询——实测有对应卡的查询 ≥10，无关查询 ≤9.3。
  const fallback = ranked
    .filter((x) => x.semantic >= SEMANTIC_MIN_SCORE)
    .sort((a, b) => b.semantic - a.semantic || Date.parse(b.g.last_valid_from || "1970-01-01") - Date.parse(a.g.last_valid_from || "1970-01-01"));
  return fallback.slice(0, limit).map((x) => x.g);
}

/** 按字符预算裁剪行集合（保留头部，尾部标注截断）。 */
function budgetLines(lines: string[], budget: number): string[] {
  if (budget <= 0) return lines;
  const out: string[] = [];
  let used = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (used + line.length + 1 > budget) {
      const remain = budget - used;
      if (remain > TRUNCATION_SUFFIX.length) {
        out.push(line.slice(0, remain - TRUNCATION_SUFFIX.length).trimEnd() + TRUNCATION_SUFFIX);
      }
      break;
    }
    out.push(line);
    used += line.length + 1;
  }
  return out;
}

export function formatProjectFacts(groups: ProjectFactGroup[], cfg: FactsConfig): string {
  if (groups.length === 0) return "";
  const perProjectBudget = cfg.maxCharsPerProject ?? 4000;
  const totalBudget = cfg.maxCharsTotal ?? 6000;
  const maxCharsPerCard = cfg.maxCharsPerCard ?? 600;

  const blocks: string[] = [];
  for (const group of groups) {
    if (group.active.length === 0 && group.disputed.length === 0) continue;
    const head = `### ${group.project.name}（${group.project.project_id}）`;

    // 未决冲突先算占位，保证不被 active 挤掉
    const disputedLines: string[] = [];
    if (group.disputed.length > 0) {
      disputedLines.push("#### 未决冲突（需人工裁决）");
      for (const f of group.disputed.slice(0, DISPUTED_MAX_ITEMS)) {
        const value = f.value.length > 120 ? `${f.value.slice(0, 120)}…` : f.value;
        disputedLines.push(`- [${f.slot}] ⚠「${value}」(${f.valid_from}, ${f.authority}, ${f.source_l1_ids.join(",") || "无来源"})`);
      }
      if (group.disputed.length > DISPUTED_MAX_ITEMS) {
        disputedLines.push(`- …另有 ${group.disputed.length - DISPUTED_MAX_ITEMS} 条未决冲突，见 facts.md`);
      }
    }
    const disputedSection = disputedLines.join("\n");
    const activeBudget = Math.max(240, perProjectBudget - head.length - disputedSection.length - 4);

    // 1) 当前有效结论（active，按 valid_from 倒序 + authority 倒序）
    const activeLines: string[] = ["#### 当前有效"];
    for (const f of group.active) {
      const params = Object.keys(f.params ?? {}).length > 0 ? `｜参数: ${JSON.stringify(f.params)}` : "";
      const meta = factMeta(f, group.replacedBy);
      const valueBudget = Math.max(120, maxCharsPerCard - meta.length - params.length);
      const value = f.value.length > valueBudget ? `${f.value.slice(0, valueBudget)}…` : f.value;
      activeLines.push(`- [${f.slot}] ${value}｜生效: ${f.valid_from}｜依据: ${f.authority}｜来源: ${f.source_l1_ids.slice(0, 3).join(",") || "无"}${meta}${params}`);
    }
    const activeSection = budgetLines(activeLines, activeBudget).join("\n");

    // 2) 最近变更（7 天内新增或失效）
    const recentLines: string[] = [];
    if (group.recent.length > 0) {
      recentLines.push(`#### 最近变更（${RECENT_WINDOW_DAYS} 天）`);
      for (const f of group.recent) {
        const meta = factMeta(f, group.replacedBy);
        const budget = Math.max(80, 140 - meta.length);
        const value = f.value.length > budget ? `${f.value.slice(0, budget)}…` : f.value;
        const since = f.status === "superseded" ? "" : `｜生效: ${f.valid_from}`;
        recentLines.push(`- [${f.status}] [${f.slot}] ${value}${meta}${since}`);
      }
    }

    blocks.push([head, activeSection, disputedSection, recentLines.join("\n")].filter(Boolean).join("\n"));
  }
  if (blocks.length === 0) return "";

  let body = blocks.join("\n\n");
  if (totalBudget > 0 && body.length > totalBudget) {
    const cut = Math.max(0, totalBudget - TRUNCATION_SUFFIX.length - 1);
    body = body.slice(0, cut).trimEnd() + "\n" + TRUNCATION_SUFFIX;
  }
  if (!body) return "";
  return `<project-facts>\n以下为按项目聚合的当前有效事实、最近变更与未决冲突；未决冲突必须先向用户确认，不得自行择一。\n字段：v=版本号；取代=本卡替换掉的旧卡 id；失效=该卡作废时间（缺失=仍有效）；替代=顶替该旧卡的新卡 id；冲突=互相矛盾的卡 id。\n\n${body}\n</project-facts>`;
}

/**
 * 卡片的新旧标记：`｜v3｜取代: f_old`（新卡）、`｜v2｜失效: 时间｜替代: f_new`（旧卡）。
 * 空字段一律省略，避免撑预算。
 */
function factMeta(f: FactRevision, replacedBy: Record<string, string>): string {
  const parts = [`v${f.version}`];
  if (f.supersedes) parts.push(`取代: ${f.supersedes}`);
  if (f.status === "superseded") {
    if (f.valid_to) parts.push(`失效: ${f.valid_to}`);
    const next = replacedBy[f.fact_id];
    if (next) parts.push(`替代: ${next}`);
    else if (f.conflict_with.length > 0) parts.push(`冲突: ${f.conflict_with[0]}`);
  } else if (f.status === "disputed" && f.conflict_with.length > 0) {
    parts.push(`冲突: ${f.conflict_with[0]}`);
  }
  return `｜${parts.join("｜")}`;
}

export async function buildProjectFactsContext(
  dataDir: string,
  query: string,
  cfg: FactsConfig,
): Promise<string> {
  const groups = await loadProjectFactGroups(dataDir, query, cfg);
  const parts = [formatProjectFacts(groups, cfg)];
  // 正典常驻段：独立预算、独立开关；关闭时不改变原有注入结果
  if (cfg.canonEnabled !== false && groups[0]) {
    const canon = formatProjectCanon(groups[0], cfg);
    if (canon) parts.push(canon);
  }
  return parts.filter(Boolean).join("\n\n");
}

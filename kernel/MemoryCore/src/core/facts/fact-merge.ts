/**
 * 确定性合并：版本 / 生效失效 / 冲突。
 *
 * 规则（与设计稿一致）：
 * - 槽位基数由 slot catalog 的 `cardinality` 决定（single | multi，缺省 single）；
 * - single：同 project+slot 只允许一个 active，按「权威 + 生效时间」比较覆盖；
 * - multi：清单/偏好/锚点类槽位允许多条 active 并存，不再派生 `slot#hash` 变体键；
 * - 新值更晚且权威 >= 旧值 → 旧值 superseded，新值 active，version+1；
 * - 新值更晚但权威 <  旧值 → 旧值保留；若为同主题纯意译，新值 superseded；
 * - 值不同且「同主题 + 数字/极性相反」→ disputed（真冲突）；
 * - 值相同 → 合并来源，不新增版本；
 * - correction=true（"改为/废除/不再/作废"）→ 强制按 user_decision 覆盖。
 *
 * 不删除任何行；superseded / disputed 都保留完整来源。
 */
import type {
  ExtractedFact,
  FactAuthority,
  FactEvent,
  FactRevision,
  MergeResult,
  MergeStats,
} from "./types.js";
import { authorityRank } from "./types.js";
import { computeFactId, normalizeFactValue } from "./fact-store.js";

export interface MergeOptions {
  projectId: string;
  now?: string;
  /** 低于该置信度的事实初始状态为 pending（默认 0.5）。 */
  pendingBelow?: number;
  /**
   * 槽位基数查询。缺省全部按 single（保持加入 multi 语义前的行为）。
   * 变体键（`slot#hash`）会回溯到基础槽位再查询。
   */
  cardinalityOf?: (slot: string) => "single" | "multi";
  /**
   * 跨槽处理（facts.merge.crossSlotReconcile，默认关闭）：
   * B 改口跨槽广播——新事实带「改为/不再/换成…」信号时作废最相似的跨槽旧卡；
   * A 硬证据冲突——跨槽数字不同或极性相反时双方 disputed。
   * 不做按相似度的批量合并。
   */
  crossSlotReconcile?: boolean;
  /** A 类硬冲突候选的相似度下限（默认 0.25），只用于缩范围。 */
  crossSlotThreshold?: number;
}

/** 去掉历史变体键后缀，回到基础槽位。 */
function baseSlot(slot: string): string {
  return slot.split("#")[0] ?? slot;
}

function slotCardinality(slot: string, opts: MergeOptions): "single" | "multi" {
  return opts.cardinalityOf?.(baseSlot(slot)) ?? "single";
}

function toTimestamp(iso: string | undefined, fallback: string): number {
  const t = Date.parse(iso ?? "");
  if (Number.isFinite(t)) return t;
  const f = Date.parse(fallback);
  return Number.isFinite(f) ? f : Date.now();
}

function uniqueStrings(list: string[]): string[] {
  return [...new Set(list.filter(Boolean))];
}

/**
 * 同一条表述里同时出现「已完成」和「待处理/驳回」时无法判定真实状态
 * （典型如「ep2组11-15五组已全部完成待处理」），必须进 disputed 等用户裁决，
 * 不能当成 active 直接生效。
 */
const DONE_MARKER_RE = /已完成|已经完成|全部完成|已通过|已交付|已定稿/;
const PENDING_MARKER_RE = /待处理|待确认|待补|未完成|未通过|驳回|待定/;

function isAmbiguousStatus(value: string): boolean {
  return DONE_MARKER_RE.test(value) && PENDING_MARKER_RE.test(value);
}

/**
 * 文本改口信号：即使 multi 槽也要让最相似的旧卡失效。
 * 括号/方括号里的说明（如「（不再逐句嵌入台词行）」）属于规则描述而非改口，
 * 先剥掉再判断，避免把清单类条目误伤成覆盖。
 */
const CORRECTION_SIGNAL_RE = /改为|改成|改回|不再|换成|换为|替换为|现已|统一改|统一为/;

function stripBrackets(value: string): string {
  return value.replace(/（[^）]*）|\([^)]*\)|【[^】]*】/g, "");
}

/** multi 槽的文本改口判定（导出便于单测与 dry-run 复用）。 */
export function hasTextCorrectionSignal(value: string): boolean {
  return CORRECTION_SIGNAL_RE.test(stripBrackets(value));
}

function bigrams(value: string): Set<string> {
  const text = value.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, "");
  const out = new Set<string>();
  for (let i = 0; i < text.length - 1; i++) out.add(text.slice(i, i + 2));
  return out;
}

function similarity(a: string, b: string): number {
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (sa.size === 0 || sb.size === 0) return 0;
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter++;
  return inter / (sa.size + sb.size - inter);
}

const POLARITY_PAIRS: Array<[RegExp, RegExp]> = [
  [/已完成|已经完成|全部完成|已通过|已交付|已定稿/, /待处理|待确认|待补|未完成|未通过|驳回|待定/],
  [/保留|不动|补充/, /删除|移除|作废|废除|不补/],
  [/禁止|禁用|不得/, /允许|可以|改用|放开/],
];

function numbersOf(value: string): string {
  return (value.match(/\d+(?:\.\d+)?/g) ?? []).sort().join(",");
}

/** 去掉数字与标点后的骨架：用于判断「同一条表述只改了数字」。 */
function skeleton(value: string): string {
  return value.toLowerCase().replace(/\d+(?:\.\d+)?/g, "").replace(/[^\u4e00-\u9fa5a-z]/g, "");
}

/**
 * 真冲突判定：只有「同一主题（文本相似）」且「数字不同 / 极性相反」才算 disputed。
 * 相似度低的差异视为同槽下的不同子事实或纯意译，交给 superseded 处理。
 */
export function isHardConflict(a: string, b: string): boolean {
  // 状态/正误反转：两侧必须**独占**才判冲突。
  // 同一句里同时出现两侧（如「删除A、保留B」「禁用X、改用Y」）属于改写指令，不是冲突。
  if (hasPolarityConflict(a, b)) return true;
  if (similarity(a, b) < 0.25) return false;
  if (numbersOf(a) === numbersOf(b)) return false;
  // 数字冲突要求「骨架一致」：同一句只改了数字；仅共享前缀的不同事实不算
  return skeleton(a) === skeleton(b);
}

/** 极性反转判定（两侧独占才成立）。 */
function hasPolarityConflict(a: string, b: string): boolean {
  for (const [p, q] of POLARITY_PAIRS) {
    const ap = p.test(a), aq = q.test(a);
    const bp = p.test(b), bq = q.test(b);
    if ((ap && bq && !aq && !bp) || (aq && bp && !ap && !bq)) return true;
  }
  return false;
}

function toRevision(candidate: ExtractedFact, opts: MergeOptions): FactRevision {
  const now = opts.now ?? new Date().toISOString();
  const authority: FactAuthority = candidate.correction ? "user_decision" : (candidate.authority ?? "inference");
  const validFrom = candidate.valid_from && Number.isFinite(Date.parse(candidate.valid_from))
    ? new Date(candidate.valid_from).toISOString()
    : now;
  return {
    fact_id: computeFactId(opts.projectId, candidate.slot, candidate.value),
    project_id: opts.projectId,
    slot: candidate.slot,
    value: candidate.value.trim(),
    status: (candidate.confidence ?? 1) < (opts.pendingBelow ?? 0.5) ? "pending" : "active",
    version: 1,
    authority,
    authority_rank: authorityRank(authority),
    valid_from: validFrom,
    valid_to: null,
    source_l1_ids: uniqueStrings(candidate.source_l1_ids ?? []),
    source_session: candidate.source_session ?? "default",
    params: candidate.params ?? {},
    evidence: candidate.evidence ?? "",
    supersedes: null,
    conflict_with: [],
    slot_new: candidate.slot_new === true ? true : undefined,
    created_at: now,
  };
}

/**
 * 修复历史数据：single 槽同槽多个 active 时只保留最新的一条，其余置 superseded；
 * multi 槽允许多条 active 并存，只降级自相矛盾项。
 */
function normalizeExisting(facts: FactRevision[], now: string, opts: MergeOptions): FactRevision[] {
  const bySlot = new Map<string, FactRevision[]>();
  for (const f of facts) {
    const key = baseSlot(f.slot);
    const list = bySlot.get(key) ?? [];
    list.push(f);
    bySlot.set(key, list);
  }
  for (const [key, list] of bySlot) {
    const actives = list
      .filter((f) => f.status === "active")
      .sort((a, b) => Date.parse(b.valid_from) - Date.parse(a.valid_from));
    // 历史数据里自相矛盾的 active 降级为 disputed（与基数无关）
    // 人工裁决过（adjudicated=true）的条目不参与自动降级，避免重抽/重合并把它翻回 disputed
    for (const a of actives) {
      if (!a.adjudicated && isAmbiguousStatus(a.value)) {
        a.status = "disputed";
        a.valid_to = null;
      }
    }
    if (slotCardinality(key, opts) === "multi") continue;
    for (const extra of actives.filter((f) => f.status === "active").slice(1)) {
      extra.status = "superseded";
      extra.valid_to = extra.valid_to ?? now;
    }
  }
  return facts;
}

export function mergeFacts(
  existing: FactRevision[],
  incoming: ExtractedFact[],
  opts: MergeOptions,
): MergeResult {
  const now = opts.now ?? new Date().toISOString();
  const facts = normalizeExisting(existing.map((f) => ({ ...f, source_l1_ids: [...f.source_l1_ids], conflict_with: [...f.conflict_with], params: { ...f.params } })), now, opts);
  const events: FactEvent[] = [];
  const stats: MergeStats = { created: 0, merged: 0, superseded: 0, disputed: 0, unchanged: 0 };

  const candidates = incoming
    .filter((c) => c && c.slot && c.value && c.value.trim().length > 0)
    .map((c) => toRevision(c, { ...opts, now }))
    .sort((a, b) => Date.parse(a.valid_from) - Date.parse(b.valid_from) || b.authority_rank - a.authority_rank);

  for (const cand of candidates) {
    const base = baseSlot(cand.slot);
    const cardinality = slotCardinality(base, opts);
    // 同基础槽（含历史派生的变体键）一起参与比对
    const sameSlot = facts.filter((f) => baseSlot(f.slot) === base);
    const actives = sameSlot.filter((f) => f.status === "active");
    // 取「与本条最相似」的 active 作为比较对象：同槽里可能已有多个主题
    const active = actives
      .slice()
      .sort((a, b) => similarity(b.value, cand.value) - similarity(a.value, cand.value)
        || Date.parse(b.valid_from) - Date.parse(a.valid_from))[0];

    // 1) 完全同值 → 合并来源
    const sameValue = sameSlot.find((f) => f.status !== "superseded" && normalizeFactValue(f.value) === normalizeFactValue(cand.value));
    if (sameValue) {
      sameValue.source_l1_ids = uniqueStrings([...sameValue.source_l1_ids, ...cand.source_l1_ids]);
      const changed = sameValue.source_l1_ids.length > 0;
      stats[changed ? "merged" : "unchanged"]++;
      if (changed) {
        events.push({
          event: "merged",
          project_id: opts.projectId,
          slot: cand.slot,
          fact_id: sameValue.fact_id,
          value: sameValue.value,
          at: now,
          sources: cand.source_l1_ids,
        });
      }
      continue;
    }

    // 2) 自相矛盾（同一句里既说已完成又说待处理）→ 直接 disputed，不生效
    if (isAmbiguousStatus(cand.value)) {
      cand.status = "disputed";
      if (active) {
        cand.version = active.version;
        cand.conflict_with = uniqueStrings([...cand.conflict_with, active.fact_id]);
        active.conflict_with = uniqueStrings([...active.conflict_with, cand.fact_id]);
      } else {
        cand.version = sameSlot.reduce((m, f) => Math.max(m, f.version), 0) + 1;
      }
      facts.push(cand);
      stats.disputed++;
      events.push({
        event: "disputed",
        project_id: opts.projectId,
        slot: cand.slot,
        fact_id: cand.fact_id,
        value: cand.value,
        at: now,
        sources: cand.source_l1_ids,
      });
      continue;
    }

    // 3) 槽位无 active → 直接插入
    if (!active) {
      cand.version = sameSlot.reduce((m, f) => Math.max(m, f.version), 0) + 1;
      facts.push(cand);
      stats.created++;
      events.push({
        event: "created",
        project_id: opts.projectId,
        slot: cand.slot,
        fact_id: cand.fact_id,
        value: cand.value,
        at: now,
        sources: cand.source_l1_ids,
      });
      continue;
    }

    // 4) multi 槽：清单/偏好/锚点类，默认允许并存，不派生变体键
    if (cardinality === "multi") {
      // 改口信号：模型给的 correction，或文本里明确出现「改为/不再/换成/现已/统一改」
      const correction = cand.correction === true || hasTextCorrectionSignal(cand.value);
      if (!correction) {
        cand.status = "active";
        cand.version = 1;
        cand.supersedes = null;
        cand.valid_to = null;
        cand.conflict_with = [];
        facts.push(cand);
        stats.created++;
        events.push({
          event: "created",
          project_id: opts.projectId,
          slot: cand.slot,
          fact_id: cand.fact_id,
          value: cand.value,
          at: now,
          sources: cand.source_l1_ids,
        });
        continue;
      }
      // 明确的「废除/改为」才让最相似的那条旧值失效
      if (cand.correction !== true) {
        // 文本识别出的改口与模型标注的 correction 同权：按用户决定覆盖
        cand.authority = "user_decision";
        cand.authority_rank = authorityRank("user_decision");
      }
      active.status = "superseded";
      active.valid_to = cand.valid_from;
      cand.version = active.version + 1;
      cand.supersedes = active.fact_id;
      facts.push(cand);
      stats.superseded++;
      events.push({
        event: "superseded",
        project_id: opts.projectId,
        slot: cand.slot,
        fact_id: cand.fact_id,
        previous_fact_id: active.fact_id,
        value: cand.value,
        at: now,
        sources: cand.source_l1_ids,
      });
      continue;
    }

    const newer = Date.parse(cand.valid_from) > Date.parse(active.valid_from);
    const higherAuthority = cand.authority_rank > active.authority_rank;
    const sim = similarity(active.value, cand.value);
    // 相似度 ≥ 0.25 视为同一主题（同一句话的改写/补全）
    const sameTopic = sim >= 0.25;
    // 同主题时，候选归到 active 所在的槽（可能是历史变体键）
    if (sameTopic && active.slot !== cand.slot) {
      cand.slot = active.slot;
      cand.fact_id = computeFactId(opts.projectId, cand.slot, cand.value);
    }
    // single 槽：权威 + 时间比较决定谁生效
    const shouldSupersede = cand.correction
      || (newer && cand.authority_rank >= active.authority_rank)
      || (!newer && higherAuthority);

    // 3) 覆盖旧值
    if (shouldSupersede) {
      active.status = "superseded";
      active.valid_to = cand.valid_from;

      // 该槽位此前针对旧 active 的争议，随旧值一起失效
      for (const d of facts) {
        if (d.slot === cand.slot && d.status === "disputed" && d.conflict_with.includes(active.fact_id)) {
          d.status = "superseded";
          d.valid_to = d.valid_to ?? cand.valid_from;
        }
      }

      cand.version = active.version + 1;
      cand.supersedes = active.fact_id;
      facts.push(cand);
      stats.superseded++;
      events.push({
        event: "superseded",
        project_id: opts.projectId,
        slot: cand.slot,
        fact_id: cand.fact_id,
        previous_fact_id: active.fact_id,
        value: cand.value,
        at: now,
        sources: cand.source_l1_ids,
      });
      continue;
    }

    // 4) 未触发覆盖时：只有真冲突（数字/极性）才 disputed；纯意译 → 旧的一条 superseded
    if (isHardConflict(active.value, cand.value)) {
      active.status = "disputed";
      active.conflict_with = uniqueStrings([...active.conflict_with, cand.fact_id]);
      cand.status = "disputed";
      cand.version = active.version;
      cand.conflict_with = uniqueStrings([...cand.conflict_with, active.fact_id]);
      facts.push(cand);
      stats.disputed++;
      events.push({
        event: "disputed",
        project_id: opts.projectId,
        slot: cand.slot,
        fact_id: cand.fact_id,
        previous_fact_id: active.fact_id,
        value: cand.value,
        at: now,
        sources: cand.source_l1_ids,
      });
      continue;
    }

    // 5) 未覆盖且非真冲突：single 槽落选的一条记 superseded，不派生变体键
    cand.status = "superseded";
    cand.version = active.version;
    cand.supersedes = active.fact_id;
    cand.valid_to = newer ? cand.valid_from : active.valid_from;
    facts.push(cand);
    stats.superseded++;
    events.push({
      event: "superseded",
      project_id: opts.projectId,
      slot: cand.slot,
      fact_id: cand.fact_id,
      previous_fact_id: active.fact_id,
      value: cand.value,
      at: now,
      sources: cand.source_l1_ids,
    });
  }

  // 6) 跨槽处理（默认关闭，需显式打开）：B 改口广播 + A 硬证据冲突
  if (opts.crossSlotReconcile === true) {
    const broadcast = broadcastCorrections(candidates, facts, now);
    events.push(...broadcast.events);
    stats.superseded += broadcast.count;

    const reconciled = reconcileCrossSlot(facts, now, opts.crossSlotThreshold);
    events.push(...reconciled.events);
    stats.disputed += reconciled.changed;
  }

  return { facts, events, stats };
}

/** 用户裁决：把某个 disputed fact 提升为 active，并让同槽其余 active/disputed 失效。 */
export function resolveDispute(
  facts: FactRevision[],
  chosenFactId: string,
  now = new Date().toISOString(),
): FactRevision[] {
  const chosen = facts.find((f) => f.fact_id === chosenFactId);
  if (!chosen) return facts;
  for (const f of facts) {
    if (f.slot !== chosen.slot) continue;
    if (f.fact_id === chosen.fact_id) {
      f.status = "active";
      f.valid_to = null;
      f.conflict_with = [];
      continue;
    }
    if (f.status === "active" || f.status === "disputed" || f.status === "pending") {
      f.status = "superseded";
      f.valid_to = f.valid_to ?? now;
    }
  }
  return facts;
}

/** 归一化后去掉空白，用于「一条只是另一条的扩写」包含判定。 */
function compactValue(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "");
}

/** 连续 4 字/4 字符片段，用于跨槽候选对的倒排索引。 */
function fourGrams(value: string): string[] {
  const text = value.toLowerCase().replace(/[^\u4e00-\u9fa5a-z0-9]/g, "");
  const out: string[] = [];
  for (let i = 0; i + 4 <= text.length; i++) out.push(text.slice(i, i + 4));
  return out;
}

/** 带单位的数量表述（1个 / 300轮 / 93.8%），用于区分「数量冲突」与「编号不同」。 */
const QUANTITY_RE =
  /(\d+(?:\.\d+)?)\s*(个|张|条|轮|次|秒|分钟|小时|天|周|月|年|%|％|元|帧|集|人|倍|档|级|台|块|页|字|GB|MB|KB)/gi;

function quantitySet(value: string): Set<string> {
  const out = new Set<string>();
  QUANTITY_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = QUANTITY_RE.exec(value))) out.add(`${m[1]}${m[2]!.toLowerCase()}`);
  return out;
}

/**
 * A：跨槽硬证据冲突检查（数字不同 / 极性相反）。
 *
 * - 只看 active，排除 `prompt.*` 正典槽与已人工裁决（adjudicated）的卡；
 * - 同基础槽交给既有同槽逻辑，这里只处理跨槽；
 * - 一条文本包含另一条 → 视为「扩写/引用」，跳过（避免误伤 SOP 里内嵌的风格行）；
 * - 相似度只用于缩小候选范围，不单独构成判定依据；
 * - 必须 `isHardConflict` 命中才动：双方 disputed 并互相 conflict_with。
 *
 * 不按相似度批量作废旧卡——纯重述/共享前缀不会产生任何状态变化。
 */
export function reconcileCrossSlot(
  facts: FactRevision[],
  now: string,
  threshold = 0.25,
): { events: FactEvent[]; changed: number } {
  const events: FactEvent[] = [];
  const pool = facts.filter(
    (f) => f.status === "active" && !f.adjudicated && !f.slot.startsWith("prompt."),
  );
  if (pool.length < 2) return { events, changed: 0 };

  const index = new Map<string, number[]>();
  pool.forEach((f, i) => {
    for (const g of new Set(fourGrams(f.value))) {
      const list = index.get(g) ?? [];
      list.push(i);
      index.set(g, list);
    }
  });
  const pairs = new Set<string>();
  for (const list of index.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) {
      for (let j = i + 1; j < list.length; j++) pairs.add(`${list[i]},${list[j]}`);
    }
  }

  let changed = 0;
  for (const key of pairs) {
    const [i, j] = key.split(",").map(Number) as [number, number];
    const a = pool[i]!;
    const b = pool[j]!;
    if (a.status !== "active" || b.status !== "active") continue;
    if (baseSlot(a.slot) === baseSlot(b.slot)) continue;
    const ca = compactValue(a.value);
    const cb = compactValue(b.value);
    if (!ca || !cb || ca === cb || ca.includes(cb) || cb.includes(ca)) continue;
    if (similarity(a.value, b.value) < threshold) continue;
    // 硬证据门槛：数字不同且骨架一致，或极性两侧独占
    if (!isHardConflict(a.value, b.value)) continue;
    const qa = quantitySet(a.value);
    const qb = quantitySet(b.value);
    const numericConflict = qa.size > 0 && qb.size > 0
      && [...qa].sort().join("|") !== [...qb].sort().join("|")
      && skeleton(a.value) === skeleton(b.value);
    if (!numericConflict) {
      // 纯极性：长规则文本里「禁用…」和「允许…」常是互补条款，必须高度同句才算冲突
      if (!hasPolarityConflict(a.value, b.value)) continue;
      if (similarity(a.value, b.value) < 0.55) continue;
    }

    a.status = "disputed";
    b.status = "disputed";
    a.conflict_with = uniqueStrings([...a.conflict_with, b.fact_id]);
    b.conflict_with = uniqueStrings([...b.conflict_with, a.fact_id]);
    events.push({
      event: "disputed",
      project_id: a.project_id,
      slot: a.slot,
      fact_id: a.fact_id,
      previous_fact_id: b.fact_id,
      previous_slot: b.slot,
      value: a.value,
      at: now,
      sources: uniqueStrings([...a.source_l1_ids, ...b.source_l1_ids]),
    });
    changed += 2;
  }

  return { events, changed };
}

/** 改口句里被「退役」的旧表述：不再X / 替换为X / 改为X / 废除X … */
const RETIRE_TERM_RE =
  /(?:不再(?:使用|采用|用|按|是|走)?|替换为|替换掉|换成|换为|改为|改成|改回|废除|取消|统一改(?:为)?|统一为)([^，。；,;！？]{2,40})/g;

function retiredTerms(value: string): string[] {
  const text = stripBrackets(value);
  const out: string[] = [];
  RETIRE_TERM_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RETIRE_TERM_RE.exec(text))) {
    const term = m[1]!.replace(/^(?:使用|采用|用|按)/, "").trim();
    if (term.length >= 2) out.push(term);
  }
  return uniqueStrings(out);
}

/** 旧表述在目标文本里的 bigram 覆盖率：≥0.6 视为「说的就是它」。 */
function termCoverage(term: string, target: string): number {
  const grams = bigrams(term);
  if (grams.size === 0) return 0;
  const tb = bigrams(target);
  let hit = 0;
  for (const g of grams) if (tb.has(g)) hit++;
  return hit / grams.size;
}

/**
 * B：改口跨槽广播。
 *
 * 只对本轮新写入、且带明确改口信号的事实生效（模型 correction 或文本信号），
 * 同一项目内跨槽找最相似的旧卡，作废它并写 valid_to / version+1 / supersedes。
 * 没有改口信号时一律不动——不做按相似度的批量合并。
 */
function broadcastCorrections(
  candidates: FactRevision[],
  facts: FactRevision[],
  now: string,
): { events: FactEvent[]; count: number } {
  const events: FactEvent[] = [];
  let count = 0;

  for (const cand of candidates) {
    const current = facts.find((f) => f.fact_id === cand.fact_id);
    if (!current || current.status !== "active") continue;
    if (current.slot.startsWith("prompt.")) continue;
    if (cand.correction !== true && !hasTextCorrectionSignal(cand.value)) continue;
    if (cand.correction !== true) {
      // 文本识别出的改口与模型标注的 correction 同权：先升权威再比较
      current.authority = "user_decision";
      current.authority_rank = authorityRank("user_decision");
    }

    const targets = facts.filter(
      (f) =>
        f.status === "active"
        && f.fact_id !== current.fact_id
        && baseSlot(f.slot) !== baseSlot(current.slot)
        && !f.slot.startsWith("prompt.")
        && !f.adjudicated,
    );
    if (targets.length === 0) continue;

    const terms = retiredTerms(current.value);
    // 退役词必须「说的就是它」：覆盖率 ≥0.6，且词本身占目标文本至少 18%
    // （防止目标只是在一大段清单里顺带提到这个词就被整条作废）。
    const coverOf = (target: string): number => {
      let best = 0;
      for (const term of terms) {
        if (term.length < 4) continue;
        const ratio = term.length / Math.max(1, target.length);
        if (ratio < 0.18) continue;
        const cov = termCoverage(term, target);
        if (cov >= 0.6 && cov > best) best = cov;
      }
      return best;
    };
    const ranked = targets
      .map((t) => ({ t, sim: similarity(t.value, current.value), cover: coverOf(t.value) }))
      .sort((a, b) => b.cover - a.cover || b.sim - a.sim);
    const best = ranked[0];
    if (!best) continue;
    // 只有「退役词确实出现在旧卡里」才广播：纯相似度不算理由，
    // 否则「共享前缀但说的是另一件事」会被误伤。
    if (best.cover < 0.6) continue;
    if (best.sim < 0.25) continue;
    // 不能用低权威的新卡去作废高权威旧卡（如 audit 顶掉 user_decision）
    if (current.authority_rank < best.t.authority_rank) continue;


    const end = Date.parse(current.valid_from) > Date.parse(best.t.valid_from)
      ? current.valid_from
      : now;
    best.t.status = "superseded";
    best.t.valid_to = end;
    current.conflict_with = uniqueStrings([...current.conflict_with, best.t.fact_id]);
    best.t.conflict_with = uniqueStrings([...best.t.conflict_with, current.fact_id]);
    if (!current.supersedes) current.supersedes = best.t.fact_id;
    current.version = Math.max(current.version, best.t.version + 1);
    events.push({
      event: "superseded",
      project_id: best.t.project_id,
      slot: best.t.slot,
      fact_id: best.t.fact_id,
      previous_fact_id: current.fact_id,
      previous_slot: current.slot,
      value: best.t.value,
      at: now,
      sources: current.source_l1_ids,
    });
    count++;
  }

  return { events, count };
}

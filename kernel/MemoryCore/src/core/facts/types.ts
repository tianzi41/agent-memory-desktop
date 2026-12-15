/**
 * 项目事实卡（Project Facts）—— 方案 A 的类型定义。
 *
 * 设计要点：
 * - 项目（ProjectEntity）是聚合键，替代 team+agent 的粗粒度切片；
 * - 事实（FactRevision）按 project_id + slot 唯一确定一个"槽位"；
 * - 每个槽位只允许一个 active，旧值保留为 superseded，冲突进入 disputed；
 * - valid_from / authority 决定新旧与优先级，heat 不再参与排序。
 */

export type FactStatus = "active" | "superseded" | "disputed" | "pending";

export type FactAuthority = "user_decision" | "canon_file" | "audit" | "inference";

/** 权威等级：数字越大越可信。 */
export const AUTHORITY_RANK: Record<FactAuthority, number> = {
  user_decision: 4,
  canon_file: 3,
  audit: 2,
  inference: 1,
};

export function authorityRank(authority: FactAuthority): number {
  return AUTHORITY_RANK[authority] ?? AUTHORITY_RANK.inference;
}

/** 关键词项：字符串按默认 3 分；对象可显式给权重（专名 10 / 题材 6 / 通用 3）。 */
export type ProjectKeyword = string | { text: string; weight?: number };

/** 项目实体：路径 / 别名 / 关键词三路映射。 */
export interface ProjectEntity {
  project_id: string;
  name: string;
  aliases: string[];
  paths: string[];
  keywords: ProjectKeyword[];
  /** 命中即否决（如小说项目排除「水族箱」「鱼缸造景」）。 */
  excludeKeywords?: string[];
  /** 维护备注：记录易被误当成排除词的项目内命名，避免以后误加。 */
  notes?: string[];
  status: "active" | "archived";
  created_at?: string;
  updated_at?: string;
}

/** 槽位定义：把 LLM 的自由命名收敛到稳定 key。 */
export interface SlotDefinition {
  slot: string;
  label: string;
  /** 受控域（prompt.flow / prompt.position / story / pipeline…）。 */
  domain?: string;
  /**
   * 基数：single=同槽同项目只保留一个 active（状态/参数/版本类）；
   * multi=多条 active 并存（规则清单/偏好/锚点类）。缺省按 single。
   */
  cardinality?: "single" | "multi";
  aliases?: string[];
  keywords?: string[];
}

/** 一条事实（当前状态）。历史由 fact_events.jsonl 与 superseded 行保留。 */
export interface FactRevision {
  fact_id: string;
  project_id: string;
  slot: string;
  value: string;
  status: FactStatus;
  version: number;
  authority: FactAuthority;
  authority_rank: number;
  /** ISO-8601（UTC）。 */
  valid_from: string;
  /** null 表示仍然有效（active / disputed / pending）。 */
  valid_to: string | null;
  source_l1_ids: string[];
  source_session: string;
  params: Record<string, unknown>;
  evidence: string;
  supersedes: string | null;
  conflict_with: string[];
  /** LLM 首次提出的槽位，未登记进 slots.json。 */
  slot_new?: boolean;
  /** 人工裁决过（确定性写入）：合并/重抽时不再因歧义降级为 disputed。 */
  adjudicated?: boolean;
  created_at: string;
}

/** LLM 抽取出的候选事实（尚未分配 fact_id / version / status）。 */
export interface ExtractedFact {
  slot: string;
  value: string;
  params?: Record<string, unknown>;
  evidence?: string;
  authority?: FactAuthority;
  valid_from?: string;
  confidence?: number;
  /** 文本中出现"废除/改为/不再"等纠正信号时为 true。 */
  correction?: boolean;
  /** 槽位未登记在白名单里（落到 unmatched.<domain>）时为 true。 */
  slot_new?: boolean;
  source_l1_ids?: string[];
  source_session?: string;
}

/** 合并事件（append-only 审计流）。 */
export interface FactEvent {
  event: "created" | "merged" | "superseded" | "disputed" | "restored" | "adjudicated" | "moved";
  project_id: string;
  slot: string;
  fact_id: string;
  previous_fact_id?: string;
  previous_slot?: string;
  value: string;
  at: string;
  sources: string[];
}

export interface MergeStats {
  created: number;
  merged: number;
  superseded: number;
  disputed: number;
  unchanged: number;
}

export interface MergeResult {
  facts: FactRevision[];
  events: FactEvent[];
  stats: MergeStats;
}

export interface FactsConfig {
  enabled: boolean;
  /** 单次 recall 最多注入几个项目的事实卡。 */
  maxProjects?: number;
  /** 单次 recall 事实卡总字符预算（跨项目）。 */
  maxCharsTotal?: number;
  /** 是否常驻注入正典速查段（facts.recall.canonEnabled，默认开）。 */
  canonEnabled?: boolean;
  /** 正典速查段的独立字符预算（不占 maxCharsTotal）。 */
  maxCharsCanon?: number;
  maxCardsPerProject: number;
  maxCharsPerProject: number;
  maxCharsPerCard: number;
  /**
   * 相关度选卡开关（facts.recall.relevanceRanking，默认 false）。
   * 开启后 active 卡按「查询命中×3 + authority_rank + 时间衰减」排序，
   * 并受 maxCardsPerSlot 限制；查询零命中时回落原有权威 + 时间序。
   */
  relevanceRanking?: boolean;
  /** 相关度选卡时同槽最多几张卡（facts.recall.maxCardsPerSlot，默认 3）。 */
  maxCardsPerSlot?: number;
  /** 跨槽处理（facts.merge.crossSlotReconcile，默认关闭）：改口广播 + 硬证据冲突。 */
  crossSlotReconcile?: boolean;
  /** A 类硬冲突候选的相似度下限（facts.merge.crossSlotThreshold，默认 0.25）。 */
  crossSlotThreshold?: number;
  /** 一次 LLM 抽取最多处理多少条 L1。 */
  extractBatchSize: number;
  /** 抽取单次调用的 maxTokens（推理型模型易被 reasoning 吃光）。 */
  extractMaxTokens?: number;
  /** 抽取单次调用超时（毫秒），长文本需留足思考+正文预算。 */
  extractTimeoutMs?: number;
  /** 每轮最多回填多少条 L1（首次接入防止一次打爆额度，默认 200）。 */
  maxRecordsPerRun: number;
  /** 项目命中阈值（别名 10 / 路径 8 / 关键词 3）。 */
  resolveThreshold: number;
}

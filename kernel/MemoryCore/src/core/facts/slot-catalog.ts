/**
 * 槽位目录（slot catalog）。
 *
 * 目的：把 LLM 的自由命名收敛到一张受控白名单。
 * - 白名单来源：正典《提示词审核经验.txt》9 节 61 条 + 已观察到的真实槽位 + L1 type 分布；
 * - 抽取 prompt 只允许从表里选；选不到用 `unmatched.<domain>` 且 slot_new=true，禁止自由命名；
 * - 项目级 `projects/<id>/slots.json` 可在默认表上增补/覆盖，不凭空生成。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SlotDefinition } from "./types.js";

/** 域的中文标签（正典 9 节 + 由 L1 type 派生的域）。 */
export const DOMAIN_LABELS: Record<string, string> = {
  "prompt.flow": "总体流程（正典一）",
  "prompt.position": "人物与方位（正典二）",
  "prompt.shoot": "可拍性纪律（正典三）",
  "prompt.image": "图片列四格板纪律（正典四）",
  "prompt.reference": "参考图控制原则（正典五）",
  "prompt.audit": "外部审计的使用（正典六）",
  "prompt.engine": "机检与工程纪律（正典七）",
  "prompt.redline": "红线不可违反（正典八）",
  "prompt.ep2": "ep2组11-20批次新增（正典九）",
  story: "剧情与事件（episodic）",
  pipeline: "流水线与工程（work_fact/episodic）",
  work: "工作方法（work_method）",
  work_task: "任务待办（work_task）",
  work_fact: "环境与事实（work_fact）",
  persona: "用户画像（persona）",
  voice: "声线与配音",
  render: "渲染与分镜结构",
  prop: "道具与资产",
  production: "制作锚点与渠道",
  instruction: "用户指令（instruction）",
  misc: "未归类",
};

/** 允许出现在 `unmatched.<domain>` 里的域。 */
export const UNMATCHED_DOMAINS = Object.keys(DOMAIN_LABELS);

/**
 * 正典槽位前缀：只由 canon-importer 写入，LLM 抽取结果不得落在这里
 * （避免 user_decision 意译覆盖 canon_file 原文）。
 */
export const READONLY_SLOT_PREFIX = "prompt.";

export function isReadOnlySlot(slot: string): boolean {
  return slot.startsWith(READONLY_SLOT_PREFIX);
}

const DEFAULT_SLOTS_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "slots.default.json");

let defaultSlotsCache: SlotDefinition[] | null = null;

export async function loadDefaultSlots(): Promise<SlotDefinition[]> {
  if (defaultSlotsCache) return defaultSlotsCache;
  const raw = await fs.readFile(DEFAULT_SLOTS_FILE, "utf-8");
  const parsed = JSON.parse(raw) as SlotDefinition[];
  defaultSlotsCache = parsed.filter((s) => s && typeof s.slot === "string" && s.slot.length > 0);
  return defaultSlotsCache;
}

/**
 * 合并默认目录与项目目录：同 key 以项目为准，别名/关键词取并集。
 */
export function mergeCatalogs(...lists: SlotDefinition[][]): SlotDefinition[] {
  const bySlot = new Map<string, SlotDefinition>();
  for (const list of lists) {
    for (const s of list) {
      if (!s || !s.slot) continue;
      const prev = bySlot.get(s.slot);
      if (!prev) {
        bySlot.set(s.slot, {
          ...s,
          aliases: [...(s.aliases ?? [])],
          keywords: [...(s.keywords ?? [])],
        });
        continue;
      }
      bySlot.set(s.slot, {
        slot: s.slot,
        label: s.label || prev.label,
        domain: s.domain || prev.domain,
        cardinality: s.cardinality ?? prev.cardinality,
        aliases: [...new Set([...(prev.aliases ?? []), ...(s.aliases ?? [])])],
        keywords: [...new Set([...(prev.keywords ?? []), ...(s.keywords ?? [])])],
      });
    }
  }
  return [...bySlot.values()];
}

function normKey(value: string): string {
  return (value || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5._-]+/g, ".")
    .replace(/\.+/g, ".")
    .replace(/^\.|\.$/g, "");
}

/** 项目自增槽位未写 domain 时的兜底：取两级前缀，再退到一级前缀。 */
export function slotDomain(slot: string): string {
  const parts = slot.split(".");
  const two = parts.slice(0, 2).join(".");
  if (DOMAIN_LABELS[two]) return two;
  const one = parts[0] ?? "misc";
  return isKnownDomain(one) ? one : "misc";
}

/**
 * 生成槽位基数查询函数：变体键（`slot#hash`）回溯到基础槽位。
 * 未登记的槽位按 single 处理（保持历史行为）。
 */
export function buildCardinalityLookup(
  slots: SlotDefinition[],
): (slot: string) => "single" | "multi" {
  const map = new Map<string, "single" | "multi">();
  for (const s of slots) map.set(s.slot, s.cardinality === "multi" ? "multi" : "single");
  return (slot: string) => {
    if (map.has(slot)) return map.get(slot)!;
    const base = slot.split("#")[0] ?? slot;
    return map.get(base) ?? "single";
  };
}

/** 按 L1 type 兜底推断域（LLM 未给出合法域时用）。 */
export function domainForType(type?: string): string {
  switch ((type || "").toLowerCase()) {
    case "episodic":
      return "story";
    case "work_method":
      return "work";
    case "work_task":
      return "work_task";
    case "work_fact":
      return "work_fact";
    case "persona":
      return "persona";
    case "instruction":
      return "instruction";
    default:
      return "misc";
  }
}

export function isKnownDomain(domain: string): boolean {
  return UNMATCHED_DOMAINS.includes(domain);
}

export interface SlotResolution {
  slot: string;
  slot_new: boolean;
  /** 命中的方式，便于排查收敛失败原因。 */
  reason: "exact" | "alias" | "keyword" | "unmatched";
}

/**
 * 把 LLM 给出的 slot 收敛到白名单：
 * 1) 精确命中槽位 key；
 * 2) 命中别名（大小写/分隔符归一）；
 * 3) 关键词打分（raw + value，至少命中 2 个且领先第二名）；
 * 4) 全部失败 → unmatched.<domain>，slot_new=true。
 */
export function resolveSlot(
  catalog: SlotDefinition[],
  raw: string,
  value = "",
  type?: string,
): SlotResolution {
  const rawTrim = (raw || "").trim();
  if (!rawTrim) {
    return { slot: `unmatched.${domainForType(type)}`, slot_new: true, reason: "unmatched" };
  }

  if (rawTrim.toLowerCase().startsWith("unmatched.")) {
    const d = rawTrim.slice("unmatched.".length).split(".")[0] ?? "";
    const domain = isKnownDomain(d) ? d : domainForType(type);
    return { slot: `unmatched.${domain}`, slot_new: true, reason: "unmatched" };
  }

  const exact = catalog.find((s) => normKey(s.slot) === normKey(rawTrim));
  if (exact) return { slot: exact.slot, slot_new: false, reason: "exact" };

  const alias = catalog.find((s) => (s.aliases ?? []).some((a) => normKey(a) === normKey(rawTrim)));
  if (alias) return { slot: alias.slot, slot_new: false, reason: "alias" };

  // 关键词打分：只用于挽救「自由命名」，命中不足则宁可 unmatched 也不猜
  const haystack = `${rawTrim} ${value}`.toLowerCase();
  let best: { slot: string; hits: number; label: string } | null = null;
  let second = 0;
  for (const s of catalog) {
    if (s.domain === "misc") continue;
    const hits = (s.keywords ?? []).filter((k) => k && haystack.includes(k.toLowerCase())).length;
    if (hits === 0) continue;
    if (!best || hits > best.hits) {
      if (best) second = Math.max(second, best.hits);
      best = { slot: s.slot, hits, label: s.label };
    } else {
      second = Math.max(second, hits);
    }
  }
  if (best && best.hits >= 2 && best.hits > second) {
    return { slot: best.slot, slot_new: false, reason: "keyword" };
  }

  // 域推断：raw 自带合法前缀（如 story./pipeline./prompt.）优先
  const prefix = normKey(rawTrim).split(".")[0] ?? "";
  const domain = isKnownDomain(prefix) ? prefix : domainForType(type);
  return { slot: `unmatched.${domain}`, slot_new: true, reason: "unmatched" };
}

/** 给抽取 prompt 用的白名单文本（按域分组，关键词最多取 5 个）。 */
export function renderSlotWhitelist(catalog: SlotDefinition[]): string {
  const groups = new Map<string, SlotDefinition[]>();
  for (const s of catalog) {
    if (s.domain === "misc") continue;
    const d = s.domain || slotDomain(s.slot);
    const list = groups.get(d) ?? [];
    list.push(s);
    groups.set(d, list);
  }
  const lines: string[] = [];
  for (const [domain, list] of groups) {
    const readonly = isReadOnlySlot(list[0]?.slot ?? "");
    lines.push(
      `【${domain}｜${DOMAIN_LABELS[domain] ?? domain}】${readonly ? "（只读正典槽，禁止作为输出 slot）" : ""}`,
    );
    for (const s of list) {
      const kw = (s.keywords ?? []).slice(0, 5).join("、");
      lines.push(`- ${s.slot}（${s.label}${kw ? `；关键词：${kw}` : ""}）`);
    }
  }
  return lines.join("\n");
}

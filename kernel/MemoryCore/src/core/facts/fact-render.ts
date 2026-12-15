/**
 * 事实卡渲染：只输出 active + 最近变更 + 未决冲突。
 *
 * 长度约束在这里真正执行（不是 prompt 建议）：
 * - 单卡超过 maxCharsPerCard 在卡片边界截断；
 * - 单项目超过 maxCharsPerProject 停止追加，并提示查看 facts.jsonl。
 */
import type { FactsConfig, FactRevision, ProjectEntity } from "./types.js";
import { factsMarkdownPath } from "./fact-store.js";
import { writeFileAtomic } from "../../utils/atomic-write.js";

function cardLine(f: FactRevision, maxChars: number): string {
  const params = Object.keys(f.params ?? {}).length > 0
    ? `｜参数: ${JSON.stringify(f.params)}`
    : "";
  const sources = f.source_l1_ids.length > 0 ? f.source_l1_ids.slice(0, 4).join(",") : f.evidence || "无来源";
  let line = `- **[${f.slot}]** ${f.value}｜生效: ${f.valid_from}｜依据: ${f.authority}｜来源: ${sources}${params}`;
  if (line.length > maxChars) {
    line = line.slice(0, Math.max(0, maxChars - 20)) + `…（截断，详见 facts.jsonl）`;
  }
  return line;
}

function canonSection(f: FactRevision): number {
  const v = f.params?.section_index;
  return typeof v === "number" ? v : -1;
}

function canonRuleNo(f: FactRevision): number {
  const v = f.params?.rule_no;
  return typeof v === "number" ? v : 0;
}

/**
 * 排序：权威等级优先（用户裁决 > 正典 > 审计 > 归纳）；
 * 正典内部按“节号倒序”（最新一节先出，避免被 4000 字符上限截掉），同节按条号正序；
 * 其余按 valid_from 倒序。
 */
export function compareFacts(a: FactRevision, b: FactRevision): number {
  if (a.authority_rank !== b.authority_rank) return b.authority_rank - a.authority_rank;
  if (a.authority === "canon_file" && b.authority === "canon_file") {
    const sa = canonSection(a);
    const sb = canonSection(b);
    if (sa !== sb) return sb - sa;
    const ra = canonRuleNo(a);
    const rb = canonRuleNo(b);
    if (ra !== rb) return ra - rb;
  }
  return Date.parse(b.valid_from) - Date.parse(a.valid_from);
}

export function renderProjectMarkdown(
  project: ProjectEntity,
  facts: FactRevision[],
  cfg: FactsConfig,
  now = new Date().toISOString(),
): string {
  const active = facts
    .filter((f) => f.status === "active")
    .sort(compareFacts)
    .slice(0, cfg.maxCardsPerProject);
  const disputed = facts
    .filter((f) => f.status === "disputed")
    .sort((a, b) => Date.parse(b.valid_from) - Date.parse(a.valid_from));
  const recent = facts
    .filter((f) => Date.parse(f.valid_from) >= Date.now() - 7 * 24 * 3600 * 1000)
    .sort((a, b) => Date.parse(b.valid_from) - Date.parse(a.valid_from))
    .slice(0, 12);

  const lines: string[] = [];
  lines.push(`# 项目：${project.name}（${project.project_id}）`);
  lines.push("");
  lines.push(`> 生成于 ${now}｜active ${active.length}｜disputed ${disputed.length}｜共 ${facts.length} 条`);
  lines.push("> 本文件由记忆系统渲染；正典仍以手工文件为准，冲突未裁决前不要直接采信任一方。");
  lines.push("");
  lines.push("## 当前有效（按 valid_from 倒序）");
  if (active.length === 0) lines.push("- （无）");
  let total = 0;
  let truncated = false;
  for (const f of active) {
    const line = cardLine(f, cfg.maxCharsPerCard);
    if (total + line.length > cfg.maxCharsPerProject) {
      truncated = true;
      break;
    }
    lines.push(line);
    total += line.length;
  }
  if (truncated) lines.push(`- …（超出 ${cfg.maxCharsPerProject} 字符上限，剩余条目见 facts.jsonl）`);

  lines.push("");
  lines.push("## 未决冲突（需人工裁决）");
  if (disputed.length === 0) {
    lines.push("- （无）");
  } else {
    const bySlot = new Map<string, FactRevision[]>();
    for (const d of disputed) {
      const list = bySlot.get(d.slot) ?? [];
      list.push(d);
      bySlot.set(d.slot, list);
    }
    for (const [slot, list] of bySlot) {
      const parts = list
        .sort((a, b) => Date.parse(b.valid_from) - Date.parse(a.valid_from))
        .map((f) => `「${f.value}」(${f.valid_from}, ${f.authority}, ${f.source_l1_ids.join(",") || "无来源"})`)
        .join(" ✕ ");
      lines.push(`- **[${slot}]** ${parts}｜请用 resolveDispute 指定保留哪一条`);
    }
  }

  lines.push("");
  lines.push("## 最近变更（7 天）");
  if (recent.length === 0) lines.push("- （无）");
  for (const f of recent) {
    lines.push(`- ${f.valid_from} **${f.slot}** → ${f.status}｜${f.value.slice(0, cfg.maxCharsPerCard / 3)}`);
  }
  lines.push("");
  return lines.join("\n");
}

export async function writeProjectMarkdown(
  dataDir: string,
  project: ProjectEntity,
  facts: FactRevision[],
  cfg: FactsConfig,
): Promise<void> {
  const md = renderProjectMarkdown(project, facts, cfg);
  await writeFileAtomic(factsMarkdownPath(dataDir, project.project_id), md);
}

export interface ProjectIndexEntry {
  project_id: string;
  name: string;
  active: number;
  disputed: number;
  last_valid_from: string;
  markdown_path: string;
}

export function buildProjectIndex(
  dataDir: string,
  projects: ProjectEntity[],
  factsByProject: Map<string, FactRevision[]>,
): ProjectIndexEntry[] {
  return projects.map((p) => {
    const facts = factsByProject.get(p.project_id) ?? [];
    const active = facts.filter((f) => f.status === "active");
    const disputed = facts.filter((f) => f.status === "disputed");
    const last = facts.reduce((m, f) => (Date.parse(f.valid_from) > Date.parse(m || "1970-01-01") ? f.valid_from : m), "");
    return {
      project_id: p.project_id,
      name: p.name,
      active: active.length,
      disputed: disputed.length,
      last_valid_from: last,
      markdown_path: `projects/${p.project_id}/facts.md`,
    };
  });
}

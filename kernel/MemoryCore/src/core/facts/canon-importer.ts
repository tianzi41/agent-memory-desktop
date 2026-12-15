/**
 * 正典文件导入：把手写规则文件解析成 canon_file 级别的事实。
 *
 * 解析对象：形如
 *   九、ep2组11-20批次新增（2026-11-06）
 *   1. xxx
 *   2. yyy
 * 的编号规则文件。每条规则成为独立 fact，槽位 prompt.audit.rule.s<节>.<条>。
 * 这样第九节 15 条不会再被压成一条巨型 bullet。
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { ExtractedFact, ProjectEntity } from "./types.js";

const CN_NUM: Record<string, number> = {
  一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  十一: 11, 十二: 12, 十三: 13, 十四: 14, 十五: 15,
};

export interface CanonImportResult {
  facts: ExtractedFact[];
  sections: number;
  rules: number;
  skipped: number;
}

export interface CanonImportOptions {
  /** 只导入起始行落在 [fromLine, toLine] 的规则；不传则导入全文。用于按行段补写。 */
  fromLine?: number;
  toLine?: number;
}

export async function importCanonFile(
  filePath: string,
  project: ProjectEntity,
  opts: CanonImportOptions = {},
): Promise<CanonImportResult> {
  const raw = await fs.readFile(filePath, "utf-8");
  const lines = raw.split(/\r?\n/);
  let mtime = new Date().toISOString();
  try {
    mtime = (await fs.stat(filePath)).mtime.toISOString();
  } catch {
    // 忽略：用当前时间兜底
  }

  const facts: ExtractedFact[] = [];
  let sectionIndex = 0;
  let sectionTitle = "";
  let sectionDate = "";
  let currentRule: { no: number; lines: string[]; startLine: number } | null = null;
  let ruleCount = 0;
  let skipped = 0;

  const flush = () => {
    if (!currentRule) return;
    const text = currentRule.lines.join(" ").replace(/\s+/g, " ").trim();
    const inRange =
      (opts.fromLine === undefined || currentRule.startLine >= opts.fromLine) &&
      (opts.toLine === undefined || currentRule.startLine <= opts.toLine);
    if (!inRange) {
      skipped++;
      currentRule = null;
      return;
    }
    if (text.length >= 6 && text.length <= 600) {
      facts.push({
        slot: `prompt.audit.rule.s${sectionIndex || 0}.${currentRule.no}`,
        value: text,
        params: { section: sectionTitle, rule_no: currentRule.no, section_index: sectionIndex },
        evidence: `${path.basename(filePath)}#L${currentRule.startLine}`,
        authority: "canon_file",
        valid_from: dateOrFallback(sectionDate, mtime),
        confidence: 0.95,
        source_l1_ids: [],
        source_session: "canon",
      });
      ruleCount++;
    } else {
      skipped++;
    }
    currentRule = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const sectionMatch = line.match(/^\s*([一二三四五六七八九十]+)[、.．]\s*(.+)$/);
    if (sectionMatch) {
      flush();
      sectionIndex = CN_NUM[sectionMatch[1] ?? ""] ?? sectionIndex + 1;
      sectionTitle = sectionMatch[2]?.trim() ?? "";
      sectionDate = sectionTitle.match(/（(\d{4}-\d{2}-\d{2})）/)?.[1] ?? "";
      continue;
    }
    const ruleMatch = line.match(/^\s*(\d+)\s*[.、．]\s*(.+)$/);
    if (ruleMatch) {
      flush();
      currentRule = { no: Number(ruleMatch[1]), lines: [ruleMatch[2]?.trim() ?? ""], startLine: i + 1 };
      continue;
    }
    if (currentRule && line.trim() && !line.startsWith("#")) {
      currentRule.lines.push(line.trim());
    }
  }
  flush();

  return { facts, sections: sectionIndex, rules: ruleCount, skipped };
}

function dateOrFallback(date: string, fallback: string): string {
  if (date && Number.isFinite(Date.parse(date))) return new Date(`${date}T00:00:00Z`).toISOString();
  return fallback;
}

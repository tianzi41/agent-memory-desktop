/**
 * Scene 长度守卫：把 prompt 里的"1500 字符上限"变成代码强制。
 *
 * 只处理本次抽取中被修改的文件（mtime >= sinceMs），不触碰历史文件。
 * 超限时：先完整归档到 .metadata/scene_overflow/<时间戳>/<文件名>，
 * 再在章节边界截断正文并附回查指针——不丢数据。
 *
 * 仅本地 FS；COS 模式跳过（避免在存储后端上做不可见的重写）。
 */
import fs from "node:fs/promises";
import path from "node:path";
import type { Logger } from "../types.js";
import type { StorageAdapter } from "../../core/storage/types.js";

const TAG = "[SceneLengthGuard]";

export interface SceneLengthGuardOptions {
  dataDir: string;
  maxChars: number;
  /** 只处理该时间之后被修改的文件；缺省则全量检查。 */
  sinceMs?: number;
  storage?: StorageAdapter;
  logger?: Logger;
  now?: Date;
}

export interface SceneLengthGuardResult {
  checked: number;
  truncated: number;
  overflowDir: string | null;
  violations: Array<{ file: string; before: number; after: number }>;
}

function truncateAtSectionBoundaries(content: string, maxChars: number, overflowPath: string): string {
  const marker = `\n\n> ⚠ 本文原长超过 ${maxChars} 字符，已截断；完整原文归档：${overflowPath}\n`;
  if (content.length <= maxChars) return content;

  const budget = maxChars - marker.length;
  const sections = content.split(/\n(?=##\s)/);
  let kept = "";
  for (const section of sections) {
    if ((kept + section).length > budget) {
      if (!kept) {
        // 单个章节就超限：按行截断，尽量保留可读性
        const lines = section.split("\n");
        for (const line of lines) {
          if ((kept + line + "\n").length > budget) break;
          kept += line + "\n";
        }
      }
      break;
    }
    kept += section;
  }
  return kept.trimEnd() + "\n" + marker;
}

export async function enforceSceneLengths(opts: SceneLengthGuardOptions): Promise<SceneLengthGuardResult> {
  const result: SceneLengthGuardResult = { checked: 0, truncated: 0, overflowDir: null, violations: [] };
  if (opts.storage) {
    opts.logger?.debug?.(`${TAG} 跳过：COS 模式不做自动截断`);
    return result;
  }

  const dir = path.join(opts.dataDir, "scene_blocks");
  let files: string[] = [];
  try {
    files = (await fs.readdir(dir)).filter((f) => f.endsWith(".md"));
  } catch {
    return result;
  }

  const now = opts.now ?? new Date();
  const overflowDir = path.join(opts.dataDir, ".metadata", "scene_overflow", now.toISOString().replace(/[:.]/g, "-"));
  let overflowPrepared = false;

  for (const file of files) {
    const full = path.join(dir, file);
    const stat = await fs.stat(full);
    if (opts.sinceMs !== undefined && stat.mtimeMs < opts.sinceMs) continue;
    const content = await fs.readFile(full, "utf-8");
    result.checked++;
    if (content.length <= opts.maxChars) continue;

    if (!overflowPrepared) {
      await fs.mkdir(overflowDir, { recursive: true });
      overflowPrepared = true;
      result.overflowDir = overflowDir;
    }
    const archive = path.join(overflowDir, file);
    await fs.writeFile(archive, content, "utf-8");
    const truncated = truncateAtSectionBoundaries(content, opts.maxChars, path.relative(opts.dataDir, archive).replace(/\\/g, "/"));
    await fs.writeFile(full, truncated, "utf-8");
    result.violations.push({ file, before: content.length, after: truncated.length });
    opts.logger?.warn?.(`${TAG} ${file}: ${content.length} → ${truncated.length} 字符（原文已归档）`);
  }

  result.truncated = result.violations.length;
  return result;
}

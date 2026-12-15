/**
 * 项目解析器：别名 / 路径 / 关键词三路映射。
 *
 * 计分（分层权重）：
 * - 别名 10（命中第一个即停）
 * - 路径 8（命中第一个即停）
 * - 关键词按权重累加：默认 3，专名/角色名可配 10，题材/场景词可配 6；关键词小计封顶 12
 * - 排除词命中 → 该项目直接否决
 *
 * 阈值语义：总分 >= threshold 才算命中（默认 6）。因此
 * - 1 个专名（10）或 1 条路径（8）单独即可定案；
 * - 1 个题材词（6）刚好过线；
 * - 1 个通用词（3）不够，需 2 个（3+3=6）才过线。
 * 低于阈值，或第一名与第二名差距 < 2 时返回 null（标为 unassigned），宁可漏归，不可错归。
 */
import type { ProjectEntity } from "./types.js";
import { loadProjects, saveProject, projectJsonPath } from "./fact-store.js";
import fs from "node:fs/promises";

export interface ResolveInput {
  content: string;
  sceneName?: string;
  type?: string;
  /** 已知路径（如 L1 metadata.file_path、正典文件、工作目录）。 */
  paths?: string[];
}

export interface ResolveResult {
  project: ProjectEntity;
  score: number;
  reason: string;
  ambiguous: boolean;
}

/** 内置种子：首次运行时写入，后续以 projects/<id>/project.json 为准。 */
export const SEED_PROJECTS: ProjectEntity[] = [
  {
    project_id: "shuixia-qiongding",
    name: "水下穹顶（原《鱼缸》）",
    aliases: ["水下穹顶", "鱼缸", "字字动画分镜", "分镜制作", "雨林项目", "字字动画"],
    paths: ["Q:/xiaolongxia/xiaxia/水下穹顶小说设定"],
    keywords: [
      // 专名 / 角色名：单独命中即可定案
      { text: "顾野", weight: 10 },
      { text: "林深", weight: 10 },
      { text: "苏念", weight: 10 },
      { text: "陈屿", weight: 10 },
      { text: "钥匙孔", weight: 10 },
      { text: "暗态", weight: 10 },
      { text: "视图引用", weight: 10 },
      // 题材 / 场景词：单独命中刚好过阈值
      { text: "雨林", weight: 6 },
      { text: "载具", weight: 6 },
      { text: "红果", weight: 6 },
      { text: "ep2组", weight: 6 },
      // 「分镜」泛词：单独命中不足以定案，需与另一信号共现
      { text: "分镜", weight: 3 },
    ],
    excludeKeywords: ["水族箱", "鱼缸造景", "豆啦啦"],
    status: "active",
    created_at: "2026-11-08T00:00:00.000Z",
    updated_at: "2026-11-09T00:00:00.000Z",
  },
];

function norm(value: string): string {
  return (value || "").replace(/\\/g, "/").toLowerCase();
}

/** 首次运行写入种子项目（已存在则跳过，不覆盖用户编辑）。 */
export async function ensureSeedProjects(dataDir: string): Promise<ProjectEntity[]> {
  const existing = await loadProjects(dataDir);
  if (existing.length > 0) return existing;
  for (const project of SEED_PROJECTS) {
    try {
      await fs.access(projectJsonPath(dataDir, project.project_id));
    } catch {
      await saveProject(dataDir, project);
    }
  }
  return loadProjects(dataDir);
}

export interface ScoreDetail {
  score: number;
  reason: string;
  /** 被 excludeKeywords 否决。 */
  excluded: boolean;
}

export function scoreProject(project: ProjectEntity, input: ResolveInput): ScoreDetail {
  const haystack = norm([input.content, input.sceneName, input.type, ...(input.paths ?? [])].filter(Boolean).join("\n"));
  let score = 0;
  const reasons: string[] = [];

  for (const kw of project.excludeKeywords ?? []) {
    const nk = norm(kw);
    if (nk && haystack.includes(nk)) {
      return { score: 0, reason: `excluded:${kw}`, excluded: true };
    }
  }

  for (const alias of project.aliases ?? []) {
    if (alias && haystack.includes(norm(alias))) {
      score += 10;
      reasons.push(`alias:${alias}`);
      break;
    }
  }

  for (const p of project.paths ?? []) {
    const np = norm(p).replace(/\/+$/, "");
    if (!np) continue;
    // 全路径优先；退化到末两级（如「水下穹顶小说设定」）以兼容不同盘符前缀
    const tail = np.split("/").filter(Boolean).slice(-2).join("/");
    if (haystack.includes(np) || (tail.length >= 4 && haystack.includes(tail))) {
      score += 8;
      reasons.push(`path:${p}`);
      break;
    }
  }

  let keywordScore = 0;
  const hits: string[] = [];
  for (const entry of project.keywords ?? []) {
    const text = typeof entry === "string" ? entry : entry?.text;
    const weight = typeof entry === "string" ? 3 : entry?.weight ?? 3;
    const nk = norm(text ?? "");
    // 单字关键词歧义太大，直接忽略（中文按 1 字为界）
    if (nk.length < 2) continue;
    if (haystack.includes(nk)) {
      keywordScore += weight;
      hits.push(`${text}:${weight}`);
    }
  }
  keywordScore = Math.min(keywordScore, 12);
  if (hits.length > 0) {
    score += keywordScore;
    reasons.push(`keywords[${hits.join("|")}]=${keywordScore}`);
  }

  return { score, reason: reasons.join(","), excluded: false };
}

export function resolveProject(
  projects: ProjectEntity[],
  input: ResolveInput,
  threshold = 6,
): ResolveResult | null {
  if (!input.content && !input.sceneName) return null;
  const scored = projects
    .map((p) => ({ project: p, ...scoreProject(p, input) }))
    .filter((s) => !s.excluded)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0 || scored[0]!.score < threshold) return null;
  const ambiguous = scored.length > 1 && scored[0]!.score - scored[1]!.score < 2;
  if (ambiguous) return null;
  return { project: scored[0]!.project, score: scored[0]!.score, reason: scored[0]!.reason, ambiguous };
}

/** 按文件路径反查项目（正典导入用）。 */
export function resolveProjectByPath(projects: ProjectEntity[], filePath: string): ProjectEntity | null {
  const np = norm(filePath);
  for (const p of projects) {
    for (const base of p.paths ?? []) {
      const nb = norm(base).replace(/\/+$/, "");
      if (nb && np.startsWith(nb)) return p;
    }
  }
  return null;
}

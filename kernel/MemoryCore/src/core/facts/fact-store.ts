/**
 * 事实卡存储层（本地 FS）。
 *
 * 目录约定（均在 profile scope 内）：
 *   projects/<project_id>/project.json
 *   projects/<project_id>/slots.json
 *   projects/<project_id>/facts.jsonl       当前状态（重写式原子更新）
 *   projects/<project_id>/fact_events.jsonl 追加式审计流
 *   projects/<project_id>/facts.md          渲染视图
 *   projects/<project_id>/changelog.md      最近变更
 *   .metadata/facts_cursor.json             增量游标
 *
 * 只使用 local fs：当前部署为本地实例；COS 模式暂不支持（读取时返回空并由上层跳过，
 * 不影响既有 scene / L1 流程）。
 */
import fs from "node:fs/promises";
import path from "node:path";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { createHash } from "node:crypto";
import type { FactEvent, FactRevision, ProjectEntity, SlotDefinition } from "./types.js";

const PROJECTS_DIR = "projects";
const METADATA_DIR = ".metadata";

export function sanitizeProjectId(id: string): string {
  return (id || "").trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

export function projectDir(dataDir: string, projectId: string): string {
  return path.join(dataDir, PROJECTS_DIR, sanitizeProjectId(projectId));
}

export function projectJsonPath(dataDir: string, projectId: string): string {
  return path.join(projectDir(dataDir, projectId), "project.json");
}

export function factsPath(dataDir: string, projectId: string): string {
  return path.join(projectDir(dataDir, projectId), "facts.jsonl");
}

export function eventsPath(dataDir: string, projectId: string): string {
  return path.join(projectDir(dataDir, projectId), "fact_events.jsonl");
}

export function slotsPath(dataDir: string, projectId: string): string {
  return path.join(projectDir(dataDir, projectId), "slots.json");
}

export function factsMarkdownPath(dataDir: string, projectId: string): string {
  return path.join(projectDir(dataDir, projectId), "facts.md");
}

export function changelogPath(dataDir: string, projectId: string): string {
  return path.join(projectDir(dataDir, projectId), "changelog.md");
}

export function factsCursorPath(dataDir: string): string {
  return path.join(dataDir, METADATA_DIR, "facts_cursor.json");
}

export function projectIndexPath(dataDir: string): string {
  return path.join(dataDir, METADATA_DIR, "project_index.json");
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const raw = await fs.readFile(file, "utf-8");
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export async function loadProjects(dataDir: string): Promise<ProjectEntity[]> {
  const root = path.join(dataDir, PROJECTS_DIR);
  let entries: string[] = [];
  try {
    entries = (await fs.readdir(root, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch {
    return [];
  }
  const projects: ProjectEntity[] = [];
  for (const id of entries) {
    const p = await readJson<ProjectEntity | null>(projectJsonPath(dataDir, id), null);
    if (p && p.project_id && p.status !== "archived") projects.push(p);
  }
  return projects;
}

export async function saveProject(dataDir: string, project: ProjectEntity): Promise<void> {
  await writeFileAtomic(projectJsonPath(dataDir, project.project_id), JSON.stringify(project, null, 2));
}

export async function loadSlots(dataDir: string, projectId: string): Promise<SlotDefinition[]> {
  return readJson<SlotDefinition[]>(slotsPath(dataDir, projectId), []);
}

export async function saveSlots(dataDir: string, projectId: string, slots: SlotDefinition[]): Promise<void> {
  await writeFileAtomic(slotsPath(dataDir, projectId), JSON.stringify(slots, null, 2));
}

export async function readFacts(dataDir: string, projectId: string): Promise<FactRevision[]> {
  let raw = "";
  try {
    raw = await fs.readFile(factsPath(dataDir, projectId), "utf-8");
  } catch {
    return [];
  }
  const facts: FactRevision[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      facts.push(JSON.parse(trimmed) as FactRevision);
    } catch {
      // 单行坏数据不拖垮整库；坏行保留在文件中供人工排查。
    }
  }
  return facts;
}

export async function writeFacts(dataDir: string, projectId: string, facts: FactRevision[]): Promise<void> {
  const body = facts.map((f) => JSON.stringify(f)).join("\n") + (facts.length ? "\n" : "");
  await writeFileAtomic(factsPath(dataDir, projectId), body);
}

export async function appendEvents(dataDir: string, projectId: string, events: FactEvent[]): Promise<void> {
  if (events.length === 0) return;
  const dir = projectDir(dataDir, projectId);
  await fs.mkdir(dir, { recursive: true });
  const body = events.map((e) => JSON.stringify(e)).join("\n") + "\n";
  await fs.appendFile(eventsPath(dataDir, projectId), body);
}

export interface FactsCursor {
  last_l1_id: string;
  last_updated_at: string;
  updated_at: string;
}

export async function readFactsCursor(dataDir: string): Promise<FactsCursor | null> {
  return readJson<FactsCursor | null>(factsCursorPath(dataDir), null);
}

export async function writeFactsCursor(dataDir: string, cursor: FactsCursor): Promise<void> {
  await writeFileAtomic(factsCursorPath(dataDir), JSON.stringify(cursor, null, 2));
}

/** 确定性 fact_id：同项目 + 同槽位 + 同值 → 同 id（重跑幂等）。 */
export function computeFactId(projectId: string, slot: string, value: string): string {
  const normalized = normalizeFactValue(value);
  const h = createHash("sha1").update(`${projectId}|${slot}|${normalized}`).digest("hex");
  return `f_${h.slice(0, 12)}`;
}

export function normalizeFactValue(value: string): string {
  return (value || "")
    .replace(/\s+/g, " ")
    .replace(/[，。；：、,.;:!！?？"'“”‘’`]/g, "")
    .trim()
    .toLowerCase();
}

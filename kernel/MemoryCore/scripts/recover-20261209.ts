/**
 * 一次性补偿脚本（2026-12-09 可靠性修复配套，可重复安全执行）：
 *
 * 1) L1：把 2026-12-08 11:44:26 那轮被 empty_scenes 推过游标的 10 条 L0
 *    （recorded_at ∈ (1796644249181, 1796695843524]）从原始 L0 记录重新抽取。
 *    引脚来自 kernel.log，先校验 L0 原文仍在，不存在则直接失败退出，绝不凭空造。
 * 2) Facts：对 failed_records.jsonl 中两条历史未 resolved 失败重新抽取并标记结果。
 *
 * 用法（内核停止后执行，避免与 L2/facts 并发写）：
 *   cd Q:/agent-memory-desktop/kernel/MemoryCore
 *   TDAI_GATEWAY_CONFIG=... TDAI_LLM_API_KEY=... TDAI_LLM_BASE_URL=... TDAI_LLM_MODEL=... \
 *     node --import tsx scripts/recover-20261209.ts
 */
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadGatewayConfig } from "../src/gateway/config.js";
import { createStoreBundle } from "../src/core/store/factory.js";
import { StorageAdapter } from "../src/core/storage/adapter.js";
import { LocalStorageBackend } from "../src/core/storage/local-backend.js";
import { StandaloneLLMRunnerFactory } from "../src/adapters/standalone/llm-runner.js";
import { extractL1Memories } from "../src/core/record/l1-extractor.js";
import { runFactPipeline } from "../src/core/facts/fact-pipeline.js";
import { loadFailedRecords, resolveFailedRecords } from "../src/core/facts/failed-records.js";
import { readFactsCursor, writeFactsCursor } from "../src/core/facts/fact-store.js";

const TAG = "[recover-20261209]";
const SESSION_KEY = "tianzi";
const GAP_FROM_MS = 1796644249181; // 不含
const GAP_TO_MS = 1796695843524;   // 含
const FACTS_FAILED_IDS = ["m_1796701894743_d5eaaca3", "m_1796703222606_e8d2d631"];

const logger = {
  info: (m: string) => console.log(m),
  warn: (m: string) => console.warn(m),
  debug: (m: string) => console.log(m),
  error: (m: string) => console.error(m),
};

function markerPath(dataDir: string): string {
  return path.join(dataDir, ".metadata", "recovery_20261209.json");
}

async function readMarker(dataDir: string): Promise<Record<string, unknown>> {
  try {
    return JSON.parse(await fs.readFile(markerPath(dataDir), "utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function writeMarker(dataDir: string, data: Record<string, unknown>): Promise<void> {
  await fs.writeFile(markerPath(dataDir), JSON.stringify({ ...data, updated_at: new Date().toISOString() }, null, 2), "utf8");
}

async function main(): Promise<void> {
  const cfg = loadGatewayConfig();
  const dataDir = cfg.data.baseDir;
  if (!dataDir.replace(/\\/g, "/").endsWith("/agent-memory-data/memory-tdai")) {
    throw new Error(`拒绝在非生产数据目录执行: ${dataDir}`);
  }
  console.log(`${TAG} dataDir=${dataDir}, model=${cfg.llm.model}, baseUrl=${cfg.llm.baseUrl}`);

  const bundle = createStoreBundle(cfg.memory, { dataDir, logger });
  const store = bundle.store;
  await store.init();
  const storage = new StorageAdapter(new LocalStorageBackend(dataDir));
  const runnerFactory = new StandaloneLLMRunnerFactory({
    config: {
      baseUrl: cfg.llm.baseUrl,
      apiKey: cfg.llm.apiKey,
      model: cfg.llm.model,
      maxTokens: cfg.llm.maxTokens ?? 4096,
      timeoutMs: cfg.llm.timeoutMs ?? 120_000,
      stream: false,
    },
    logger,
  });
  const textRunner = runnerFactory.createRunner({ enableTools: false });

  const marker = await readMarker(dataDir);

  // ── 1) L1 gap 补抽 ──
  const rows = await store.queryL0ForL1(SESSION_KEY, GAP_FROM_MS, 200);
  const gap = rows
    .filter((r) => {
      const ms = Date.parse(r.recorded_at);
      return Number.isFinite(ms) && ms > GAP_FROM_MS && ms <= GAP_TO_MS;
    })
    .sort((a, b) => (a.timestamp || Date.parse(a.recorded_at)) - (b.timestamp || Date.parse(b.recorded_at)));

  console.log(`${TAG} L0 gap rows=${gap.length}（窗口 ${new Date(GAP_FROM_MS).toISOString()} ~ ${new Date(GAP_TO_MS).toISOString()}）`);
  for (const r of gap) {
    console.log(`${TAG}   - ${r.record_id} ${r.recorded_at} ${r.role} len=${(r.message_text || "").length}`);
  }
  if (gap.length === 0) {
    throw new Error("L0 原文不在窗口内，终止（不凭空生成）");
  }

  const gapIds = gap.map((r) => r.record_id);
  const l1Done = Array.isArray(marker.l1_message_ids) &&
    gapIds.every((id) => (marker.l1_message_ids as string[]).includes(id));
  if (l1Done) {
    console.log(`${TAG} L1 gap 已在 ${String(marker.l1_recovered_at ?? "")} 补抽过，跳过`);
  } else {
    const messages = gap.map((r) => ({
      id: r.record_id,
      role: (r.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
      content: r.message_text,
      timestamp: r.timestamp || Date.parse(r.recorded_at),
    }));
    const result = await extractL1Memories({
      messages,
      sessionKey: SESSION_KEY,
      sessionId: gap[0]?.session_id,
      baseDir: dataDir,
      config: cfg.memory,
      logger,
      storage,
      options: {
        enableDedup: cfg.memory.extraction.enableDedup,
        maxMemoriesPerSession: cfg.memory.extraction.maxMemoriesPerSession,
        model: cfg.memory.extraction.model,
        promptMode: cfg.memory.extraction.promptMode,
        vectorStore: store,
        embeddingService: undefined,
        conflictRecallTopK: cfg.memory.embedding.conflictRecallTopK,
        llmRunner: textRunner,
      },
    });
    console.log(
      `${TAG} L1 gap 补抽结果: success=${result.success} extracted=${result.extractedCount} stored=${result.storedCount} ` +
      `scenes=${JSON.stringify(result.sceneNames)} emptyReason=${result.emptyReason ?? "none"}`,
    );
    for (const rec of result.records) {
      console.log(`${TAG}   + ${rec.id} [${rec.type}] ${String(rec.content).slice(0, 80)}`);
    }
    if (result.extractedCount === 0) {
      throw new Error("补抽仍为 0 条记忆，未写入标记；请人工检查模型输出后再执行");
    }
    marker.l1_recovered_at = new Date().toISOString();
    marker.l1_message_ids = gapIds;
    marker.l1_extracted = result.extractedCount;
    marker.l1_stored = result.storedCount;
    marker.l1_record_ids = result.records.map((r) => r.id);
    await writeMarker(dataDir, marker);
  }

  // ── 2) 历史项目事实失败重判 ──
  // 注意：L1 去重可能已把失败记录原地合并（m_1796701894743_d5eaaca3 被合并到
  // 新记录里），因此同时读取"原 id + 合并后的承接记录"；只读 SQLite 精确查，
  // 不用 queryL1Records（旧实现过滤不生效会返回全量，触发天量 LLM 调用）。
  const mergedSuccessors = ["m_1796807804716_2726cd80", "m_1796807804716_7005d91b"];
  const wantedIds = [...new Set([...FACTS_FAILED_IDS, ...mergedSuccessors])];
  const db = new DatabaseSync(path.join(dataDir, "vectors.db"), { readOnly: true });
  let l1Rows: Array<Record<string, unknown>> = [];
  try {
    const placeholders = wantedIds.map(() => "?").join(",");
    l1Rows = db.prepare(`select * from l1_records where record_id in (${placeholders})`).all(...wantedIds) as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
  console.log(`${TAG} facts 重判候选 L1 记录=${l1Rows.length}/${wantedIds.length} (${wantedIds.join(", ")})`);
  if (l1Rows.length === 0) {
    throw new Error("两条历史失败的 L1 原文（含合并承接记录）均不存在，无法重判（保持 failed_records 原样）");
  }
  const factRecords = l1Rows.map((r) => ({
    id: String(r.record_id),
    content: String(r.content),
    createdAt: String(r.created_time),
    updatedAt: String(r.updated_time || r.created_time),
    sessionId: r.session_id ? String(r.session_id) : undefined,
    type: r.type ? String(r.type) : undefined,
    priority: typeof r.priority === "number" ? r.priority : undefined,
    sceneName: r.scene_name ? String(r.scene_name) : undefined,
    metadata: (() => {
      try { return JSON.parse(String(r.metadata_json || "{}")) as Record<string, unknown>; } catch { return undefined; }
    })(),
  }));

  // ignoreCursor 会把 facts 游标推到这批记录的 updated_time（=现在），
  // 从而跳过 12-08 07:01 之后尚未处理的事实。执行后恢复原游标。
  const cursorBefore = await readFactsCursor(dataDir);
  const factResult = await runFactPipeline({
    dataDir,
    cfg: cfg.memory.facts,
    records: factRecords,
    runner: textRunner,
    logger,
    ignoreCursor: true,
  });
  if (cursorBefore) {
    await writeFactsCursor(dataDir, cursorBefore);
    console.log(`${TAG} facts 游标已恢复为 ${cursorBefore.last_updated_at}（避免跳过未处理记录）`);
  }
  console.log(
    `${TAG} facts 重判: records=${factResult.records} resolved=${factResult.resolved} unassigned=${factResult.unassigned} ` +
    `projects=${JSON.stringify(factResult.perProject.map((p) => ({
      id: p.project_id, records: p.records, extracted: p.extracted, created: p.created, merged: p.merged,
    })))}`,
  );

  const stillPending = (await loadFailedRecords(dataDir)).filter(
    (r) => FACTS_FAILED_IDS.includes(r.l1_id) && r.status === "pending",
  );
  if (stillPending.length === 0) {
    const n = await resolveFailedRecords(
      dataDir,
      FACTS_FAILED_IDS.map((id) => ({ l1_id: id })),
      `2026-12-09 补偿重判：重新抽取成功（records=${factResult.records}, extracted=${factResult.perProject.reduce((s, p) => s + p.extracted, 0)}）`,
    );
    console.log(`${TAG} failed_records 已标记 resolved: ${n} 条`);
  } else {
    console.log(`${TAG} 仍有 ${stillPending.length} 条失败未解决（attempts 已累加，状态保持 pending）:`);
    for (const r of stillPending) {
      console.log(`${TAG}   - ${r.l1_id} [${r.classification}] attempts=${r.attempts} last_error=${r.last_error.slice(0, 120)}`);
    }
  }

  await writeMarker(dataDir, {
    ...marker,
    facts_rejudged_at: new Date().toISOString(),
    facts_result: {
      records: factResult.records,
      resolved: factResult.resolved,
      pending: stillPending.map((r) => ({ l1_id: r.l1_id, classification: r.classification, attempts: r.attempts })),
    },
  });
  console.log(`${TAG} 完成`);
}

main().catch((err) => {
  console.error(`${TAG} 失败: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});

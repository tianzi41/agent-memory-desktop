import { describe, expect, it } from "vitest";
import { mergeFacts, resolveDispute } from "../fact-merge.js";
import { resolveProject, SEED_PROJECTS } from "../project-resolver.js";
import type { ExtractedFact, FactRevision } from "../types.js";

const projectId = "shuixia-qiongding";
const t0 = "2026-11-05T10:00:00.000Z";
const t1 = "2026-11-06T10:00:00.000Z";
const t2 = "2026-11-07T13:42:00.000Z";

function fact(partial: Partial<ExtractedFact>): ExtractedFact {
  return { slot: "s", value: "v", ...partial };
}

describe("mergeFacts 版本与冲突", () => {
  it("更晚且同权威的新值覆盖旧值，旧值 superseded", () => {
    const r1 = mergeFacts([], [fact({ value: "未完成", valid_from: t1, authority: "audit" })], { projectId, now: t1 });
    const r2 = mergeFacts(r1.facts, [fact({ value: "已完成", valid_from: t2, authority: "audit" })], { projectId, now: t2 });
    const active = r2.facts.filter((f) => f.status === "active");
    const old = r2.facts.filter((f) => f.status === "superseded");
    expect(active).toHaveLength(1);
    expect(active[0]!.value).toBe("已完成");
    expect(active[0]!.version).toBe(2);
    expect(old).toHaveLength(1);
    expect(old[0]!.valid_to).toBe(t2);
  });

  it("更晚但权威更低的新值不覆盖，旧 active 保持（single 槽按权威+时间）", () => {
    const r1 = mergeFacts([], [fact({ value: "A", valid_from: t1, authority: "canon_file" })], { projectId, now: t1 });
    const r2 = mergeFacts(r1.facts, [fact({ value: "B", valid_from: t2, authority: "inference" })], { projectId, now: t2 });
    const active = r2.facts.filter((f) => f.status === "active");
    const superseded = r2.facts.filter((f) => f.status === "superseded");
    expect(active.map((f) => f.value)).toEqual(["A"]);
    expect(superseded.map((f) => f.value)).toEqual(["B"]);
    expect(r2.facts.every((f) => !f.slot.includes("#"))).toBe(true);
  });

  it("multi 槽同槽不同值并存，不派生变体键", () => {
    const cardinalityOf = (slot: string) => (slot === "work.task.todo" ? "multi" as const : "single" as const);
    const r1 = mergeFacts([], [fact({ slot: "work.task.todo", value: "V2 组补台词", valid_from: t1, authority: "audit" })], { projectId, now: t1, cardinalityOf });
    const r2 = mergeFacts(r1.facts, [fact({ slot: "work.task.todo", value: "组16 镜像翻转待修", valid_from: t2, authority: "audit" })], { projectId, now: t2, cardinalityOf });
    expect(r2.facts.filter((f) => f.status === "active")).toHaveLength(2);
    expect(r2.facts.filter((f) => f.status === "disputed")).toHaveLength(0);
    expect(r2.facts.every((f) => !f.slot.includes("#"))).toBe(true);
  });

  it("同值只合并来源，不新增版本", () => {
    const r1 = mergeFacts([], [fact({ value: "176Hz", valid_from: t1, authority: "user_decision", source_l1_ids: ["m1"] })], { projectId, now: t1 });
    const r2 = mergeFacts(r1.facts, [fact({ value: "176Hz", valid_from: t2, authority: "user_decision", source_l1_ids: ["m2"] })], { projectId, now: t2 });
    expect(r2.facts).toHaveLength(1);
    expect(r2.facts[0]!.version).toBe(1);
    expect(r2.facts[0]!.source_l1_ids.sort()).toEqual(["m1", "m2"]);
    expect(r2.stats.merged).toBe(1);
  });

  it("correction 强制覆盖旧 active", () => {
    const r1 = mergeFacts([], [fact({ value: "保留选格说明", valid_from: t1, authority: "canon_file" })], { projectId, now: t1 });
    const r2 = mergeFacts(r1.facts, [fact({ value: "选格说明全面废除", valid_from: t1, correction: true, authority: "inference" })], { projectId, now: t1 });
    expect(r2.facts.filter((f) => f.status === "active").map((f) => f.value)).toEqual(["选格说明全面废除"]);
  });

  it("同批次同权威不同值 → 两条 disputed", () => {
    const r1 = mergeFacts([], [fact({ value: "已完成", valid_from: t2, authority: "audit" })], { projectId, now: t2 });
    const r2 = mergeFacts(r1.facts, [fact({ value: "待处理", valid_from: t2, authority: "audit" })], { projectId, now: t2 });
    expect(r2.facts.filter((f) => f.status === "active")).toHaveLength(0);
    expect(r2.facts.filter((f) => f.status === "disputed")).toHaveLength(2);
  });

  it("resolveDispute 选定后同槽其余全部 superseded", () => {
    const r1 = mergeFacts([], [fact({ value: "已完成", valid_from: t2, authority: "audit" })], { projectId, now: t2 });
    const r2 = mergeFacts(r1.facts, [fact({ value: "待处理", valid_from: t2, authority: "audit" })], { projectId, now: t2 });
    const disputed = r2.facts.filter((f) => f.status === "disputed");
    const chosen = disputed.find((f) => f.value === "已完成")!;
    const resolved = resolveDispute(r2.facts as FactRevision[], chosen.fact_id, t2);
    expect(resolved.filter((f) => f.status === "active")).toHaveLength(1);
    expect(resolved.filter((f) => f.status === "active")[0]!.value).toBe("已完成");
  });
});

describe("N2-1 multi 槽文本改口", () => {
  const cardinalityOf = () => "multi" as const;

  it("出现「改为/不再」时即便 multi 也覆盖最相似旧卡并写 valid_to", () => {
    const r1 = mergeFacts([], [fact({
      slot: "render.prompt_anchor",
      value: "分镜提示词画面风格为半写实动画风格三渲二质感",
      valid_from: t1,
      authority: "user_decision",
    })], { projectId, now: t1, cardinalityOf });
    const r2 = mergeFacts(r1.facts, [fact({
      slot: "render.prompt_anchor",
      value: "分镜提示词画面风格改为真人写实风格，不再使用半写实三渲二",
      valid_from: t2,
      authority: "inference",
    })], { projectId, now: t2, cardinalityOf });

    const active = r2.facts.filter((f) => f.status === "active");
    const old = r2.facts.filter((f) => f.status === "superseded");
    expect(active).toHaveLength(1);
    expect(active[0]!.value).toContain("真人写实");
    expect(active[0]!.version).toBe(2);
    expect(active[0]!.supersedes).toBe(old[0]!.fact_id);
    expect(active[0]!.authority).toBe("user_decision");
    expect(old[0]!.valid_to).toBe(t2);
  });

  it("括号内的「不再…」只是规则描述，不触发覆盖（清单仍并存）", () => {
    const r1 = mergeFacts([], [fact({
      slot: "render.prompt_anchor",
      value: "输出目录固定为上半小说分镜",
      valid_from: t1,
      authority: "user_decision",
    })], { projectId, now: t1, cardinalityOf });
    const r2 = mergeFacts(r1.facts, [fact({
      slot: "render.prompt_anchor",
      value: "输出目录固定为上半小说分镜（不再逐句嵌入台词行）并追加声线锚定",
      valid_from: t2,
      authority: "audit",
    })], { projectId, now: t2, cardinalityOf });
    expect(r2.facts.filter((f) => f.status === "active")).toHaveLength(2);
  });
});

describe("N2-2 跨槽同一主题一致性", () => {
  const styleA = "《水下穹顶》分镜提示词画面风格固定为半写实动画风格三渲二质感，人物采用动漫级造型";
  const styleChanged = "分镜提示词画面风格改为真人写实风格，不再使用半写实动画风格三渲二质感，人物采用实拍级造型";

  it("B 改口广播：新事实带改口信号时跨槽作废旧画风卡，写 valid_to / version+1 / supersedes", () => {
    const r = mergeFacts([], [
      fact({ slot: "render.prompt_anchor", value: styleA, valid_from: t1, authority: "user_decision" }),
      fact({ slot: "work.method.sop.prompt", value: styleChanged, valid_from: t2, authority: "audit" }),
    ], { projectId, now: t2, crossSlotReconcile: true });

    const active = r.facts.filter((f) => f.status === "active");
    const superseded = r.facts.filter((f) => f.status === "superseded");
    expect(active).toHaveLength(1);
    expect(active[0]!.value).toBe(styleChanged);
    expect(superseded).toHaveLength(1);
    expect(superseded[0]!.value).toBe(styleA);
    expect(superseded[0]!.valid_to).toBe(t2);
    expect(active[0]!.supersedes).toBe(superseded[0]!.fact_id);
    expect(active[0]!.version).toBe(superseded[0]!.version + 1);
    expect(active[0]!.authority).toBe("user_decision");
    expect(superseded[0]!.conflict_with).toContain(active[0]!.fact_id);
  });

  it("B 不因相似度作废：ep2组1 / ep2组2 备份路径并存", () => {
    const r = mergeFacts([], [
      fact({ slot: "pipeline.backup.ep2g1", value: "ep2组1备份路径为bak-20261106-ep2组1视频修复", valid_from: t1, authority: "user_decision" }),
      fact({ slot: "pipeline.backup.ep2g2", value: "ep2组2备份路径为bak-20261106-ep2组2视频修复", valid_from: t2, authority: "user_decision" }),
    ], { projectId, now: t2, crossSlotReconcile: true });
    expect(r.facts.filter((f) => f.status === "active")).toHaveLength(2);
    expect(r.facts.filter((f) => f.status !== "active")).toHaveLength(0);
  });

  it("B 共享前缀不误判：改口句说的是另一件事时不广播", () => {
    const r = mergeFacts([], [
      fact({ slot: "instruction.process_constraint", value: "处理水下穹顶设计图生成任务时必须通读全文与参考图，确认分镜范围后再动手", valid_from: t1, authority: "user_decision" }),
      fact({ slot: "work.method.sop.pipeline", value: "水下穹顶设计图生成流程改为优先输出剖面图，由用户确认后再输出其余视图", valid_from: t2, authority: "audit" }),
    ], { projectId, now: t2, crossSlotReconcile: true });
    expect(r.facts.filter((f) => f.status === "active")).toHaveLength(2);
  });

  it("A 硬证据冲突：跨槽数量不同进 disputed 并互相 conflict_with", () => {
    const r = mergeFacts([], [
      fact({ slot: "story.safehouse", value: "安全屋最多同时存在1个，进入后怪物停止刷新", valid_from: t1, authority: "user_decision" }),
      fact({ slot: "pipeline.safehouse_limit", value: "安全屋最多同时存在2个，进入后怪物停止刷新", valid_from: t2, authority: "audit" }),
    ], { projectId, now: t2, crossSlotReconcile: true });
    const disputed = r.facts.filter((f) => f.status === "disputed");
    expect(disputed).toHaveLength(2);
    expect(disputed[0]!.conflict_with).toContain(disputed[1]!.fact_id);
    expect(disputed[1]!.conflict_with).toContain(disputed[0]!.fact_id);
  });

  it("A 不因相似度作废：纯重述（无硬证据）保持 active", () => {
    const r = mergeFacts([], [
      fact({ slot: "story.plot.change", value: styleA, valid_from: t1, authority: "user_decision" }),
      fact({ slot: "pipeline.style_note", value: "《水下穹顶》分镜提示词画面风格固定为半写实动画风格三渲二质感，人物采用动漫级造型", valid_from: t2, authority: "audit" }),
    ], { projectId, now: t2, crossSlotReconcile: true });
    expect(r.facts.filter((f) => f.status === "active")).toHaveLength(2);
  });

  it("一条只是另一条的扩写（包含关系）时不判冲突", () => {
    const r = mergeFacts([], [
      fact({ slot: "render.prompt_anchor", value: styleA, valid_from: t1, authority: "user_decision" }),
      fact({ slot: "work.method.sop.prompt", value: `${styleA}；另附输出目录与技能说明`, valid_from: t2, authority: "inference" }),
    ], { projectId, now: t2, crossSlotReconcile: true });
    expect(r.facts.filter((f) => f.status === "active")).toHaveLength(2);
    expect(r.facts.filter((f) => f.status === "superseded")).toHaveLength(0);
  });

  it("默认关闭时不改状态", () => {
    const r = mergeFacts([], [
      fact({ slot: "render.prompt_anchor", value: styleA, valid_from: t1, authority: "user_decision" }),
      fact({ slot: "work.method.sop.prompt", value: styleChanged, valid_from: t2, authority: "audit" }),
    ], { projectId, now: t2 });
    expect(r.facts.filter((f) => f.status === "active")).toHaveLength(2);
  });

  it("幂等：再跑一次不产生新的状态变更", () => {
    const r1 = mergeFacts([], [
      fact({ slot: "render.prompt_anchor", value: styleA, valid_from: t1, authority: "user_decision" }),
      fact({ slot: "work.method.sop.prompt", value: styleChanged, valid_from: t2, authority: "audit" }),
    ], { projectId, now: t2, crossSlotReconcile: true });
    const r2 = mergeFacts(r1.facts, [], { projectId, now: t2, crossSlotReconcile: true });
    expect(r2.events).toHaveLength(0);
    expect(r2.facts.map((f) => f.status).sort()).toEqual(r1.facts.map((f) => f.status).sort());
  });
});

describe("project-resolver", () => {
  it("鱼缸别名命中水下穹顶", () => {
    const r = resolveProject(SEED_PROJECTS, { content: "鱼缸的分镜组11-15怎么改" });
    expect(r?.project.project_id).toBe("shuixia-qiongding");
  });

  it("只出现一次弱关键词不误归", () => {
    const r = resolveProject(SEED_PROJECTS, { content: "今天看到一个叫林深的人" });
    expect(r).toBeNull();
  });
});

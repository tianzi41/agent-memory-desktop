/**
 * 事实抽取 prompt（严格 JSON，无文件工具）。
 *
 * 与旧 L2 prompt 的根本区别：
 * - 禁止形容词式概括与"体现其…的执着"；
 * - 每条事实必须可执行：含参数/阈值/路径/版本；
 * - 必须带来源 L1 id 与时间；
 * - 纠正性表述单独标记 correction，交给代码做版本覆盖；
 * - 多规则长句必须拆成多条，不再压成一条巨型 bullet。
 */
export interface FactPromptMemory {
  id: string;
  content: string;
  created_at: string;
  sessionId?: string;
  type?: string;
  priority?: number;
  scene_name?: string;
}

export interface FactPromptProject {
  project_id: string;
  name: string;
  aliases: string[];
  /** 已渲染的受控槽位白名单（按域分组）。 */
  slot_whitelist?: string;
  /** 允许出现在 unmatched.<domain> 里的域。 */
  domains?: string[];
  /** 兼容旧调用：仅 key + label。 */
  slots: Array<{ slot: string; label: string }>;
}

export function buildFactExtractionPrompt(params: {
  project: FactPromptProject;
  memories: FactPromptMemory[];
  timestamp: string;
}): { systemPrompt: string; userPrompt: string } {
  const { project, memories, timestamp } = params;
  const slotList = project.slot_whitelist && project.slot_whitelist.trim().length > 0
    ? project.slot_whitelist
    : project.slots.length > 0
      ? project.slots.map((s) => `- ${s.slot}（${s.label}）`).join("\n")
      : "- （白名单为空，一律用 unmatched.misc 并置 slot_new=true）";
  const domains = project.domains && project.domains.length > 0 ? project.domains.join(" / ") : "misc";

  const systemPrompt = `你是「项目事实抽取器」。你的唯一输出是严格 JSON 数组，不要输出任何解释文字或 Markdown 代码块。

## 目标
从给定的 L1 记忆里抽取**可执行、可验证**的事实，供下游做版本合并。你不是在写叙事摘要。

## 每条事实的字段
{
  "slot": "必须从下方白名单逐字复制；禁止自创 key",
  "value": "结论本体。必须可直接执行或直接引用；禁止形容词式概括",
  "params": { "参数名": "值" },
  "evidence": "原文证据片段（≤80 字，直接摘自 content）",
  "authority": "user_decision | canon_file | audit | inference",
  "valid_from": "该事实生效时间（优先用记忆 created_at 的 ISO 时间）",
  "confidence": 0.0-1.0,
  "correction": true/false,
  "slot_new": true/false,
  "source_l1_ids": ["m_xxx"]
}

## 硬性规则
1. 一条事实只表达一个判定。原文里用"；"并列的多条规则必须拆成多条事实。
2. 规范性句子（含 必须/禁止/一律/不得/只用/照用）必须独立成卡，一句一卡；不得把多条规范拼进同一条 value。
3. 先判域、再选槽：先确定这条事实属于哪个域，再在该域内选最具体的那一个槽；禁止把宽泛槽当收纳箱。
4. value 里必须保留：数字、阈值、单位（Hz/秒/字/倍）、文件路径、版本号、组号/集号、字段名。丢失这些数字的事实视为无效。
5. 禁止出现：体现/彰显/展现出…的执着、意识、追求、风格、气质；"完成了…待处理"这类自相矛盾表述。
6. 每条必须带 source_l1_ids（只能取本轮输入里出现的 id）。没有来源的推测不要输出。
7. 文本出现 改为/改成/废除/作废/不再/替代/覆盖/取消 时，correction=true，authority 至少为 user_decision。
8. authority 判定：用户明确指示 → user_decision；机检/审计结论 → audit；来自正典文件的规则 → canon_file；模型归纳 → inference。
9. 同一批里同 slot 同值只输出一次；同 slot 不同值都输出（让下游判冲突）。
10. 不知道就省略，不要编造路径、数字或人名。
11. 每轮最多输出 20 条事实，按"可执行性 + 参数完整度"排序；宁可少而准，不要凑数。

## 槽位白名单（唯一合法取值）
${slotList}

## 槽位选择规则（违反即无效）
- slot 只能从白名单里逐字复制，大小写与点号保持一致。
- 同一语义的历史事实必须落到同一个 slot，禁止为每条事实新造近似 key。
- 若本条事实确实无法归入任何已登记槽位：slot 写 \`unmatched.<domain>\`，domain 只能取：${domains}；同时 slot_new=true。
- 能归入白名单时 slot_new=false（省略等价于 false）。
- \`prompt.*\` 是只读正典槽（由 canon-importer 独占写入），**禁止**把任何事实的 slot 写成 \`prompt.*\`；只与正典规则有关、没有项目侧新信息的内容直接省略不输出。
- 工程/剧情/道具/声线/渲染类事实分别落到 pipeline / story / prop / voice / render 等域；同一域内优先选更具体的子槽，不要退到宽泛槽。

当前时间：${timestamp}`;

  const userPrompt = `## 项目
${project.name}（${project.project_id}）
别名：${project.aliases.join("、")}

## 本轮 L1 记忆（共 ${memories.length} 条）
${JSON.stringify(memories, null, 2)}

请输出 JSON 数组。`;

  return { systemPrompt, userPrompt };
}

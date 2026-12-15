// app.js — AgentMemory Desktop 前端（原生 JS，零构建）
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
// 时间显示统一转本地时区（内核存的是 UTC，直接切片会差 8 小时）；兼容 ISO 字符串与毫秒数字
const fmtTime = (t) => {
  if (t === undefined || t === null || t === "") return "";
  const d = new Date(t);
  if (isNaN(d.getTime())) return String(t).slice(0, 19).replace("T", " ");
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
};

let modelTested = false;
let injected = false;

// ---------- 初始化 ----------
async function init() {
  const s = await api("/api/status");
  if (s.error) {
    $("headerStatus").textContent = "服务无响应";
    $("headerStatus").className = "header-status bad";
    return;
  }
  $("headerStatus").textContent = s.gateway.healthy ? "内核运行中" : "内核未运行";
  $("headerStatus").className = "header-status " + (s.gateway.healthy ? "ok" : "bad");
  renderAlerts(s.alerts);
  if (s.setupDone) { showConsole(s); } else { showWizard(); }
}

// 集中容错：网络失败、非 2xx、非 JSON 响应一律收敛成 { error } 形状返回，
// 不再向上抛——未处理的拒绝会让整个页面脚本停摆（白页、无提示、不恢复）
async function api(path, opts) {
  try {
    const r = await fetch(path, opts);
    // #21：先取文本再 JSON.parse——200 但非 JSON（错误页/代理拦截页）时旧版
    // 静默变成 {} 当成功，调用方裸解构直接 TypeError（这也是 #48 各错误态分支的地基）
    const text = await r.text();
    let j;
    try { j = text ? JSON.parse(text) : {}; }
    catch { return { error: r.ok ? "响应解析失败（非 JSON）" : "HTTP " + r.status + "（非 JSON）" }; }
    if (!r.ok && j && typeof j === "object" && !("error" in j)) return { error: "HTTP " + r.status };
    return j;
  } catch (e) {
    return { error: String(e.message || e) };
  }
}
function post(path, body) {
  return api(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) });
}

// ---------- 向导 ----------
function showWizard() {
  $("wizard").classList.remove("hidden");
  $("console").classList.add("hidden");
  loadClients();
  fetch("/api/trae-config").then(r => r.json()).then(d => { $("traeJson").textContent = d.text; $("traeJson2").textContent = d.text; });
}

function gotoStep(n) {
  [1, 2, 3].forEach(i => {
    $("step" + i).classList.toggle("hidden", i !== n);
    document.querySelector(`.step[data-s="${i}"]`).classList.toggle("active", i === n);
  });
}

$("provider").addEventListener("change", () => {
  if ($("provider").value === "custom") { $("baseUrl").value = ""; $("model").value = ""; }
  else { $("baseUrl").value = "https://api.siliconflow.cn/v1"; $("model").value = "Qwen/Qwen3-VL-8B-Instruct"; }
  modelTested = false; $("toStep2").disabled = true;
});

["baseUrl", "model", "apiKey"].forEach(id => $(id).addEventListener("input", () => {
  modelTested = false; $("toStep2").disabled = true; $("testResult").textContent = "";
}));

$("testModelBtn").addEventListener("click", async () => {
  const el = $("testResult");
  el.className = "test-result"; el.textContent = "测试中…（最长 30 秒）";
  const d = await post("/api/test-model", { baseUrl: $("baseUrl").value.trim(), apiKey: $("apiKey").value.trim(), model: $("model").value.trim() });
  if (d.ok) {
    el.className = "test-result ok"; el.textContent = `✅ 连接成功，延迟 ${d.ms}ms`;
    modelTested = true; $("toStep2").disabled = false;
  } else {
    el.className = "test-result bad"; el.textContent = `❌ 失败（${d.ms}ms）：${d.error}`;
  }
});

$("toStep2").addEventListener("click", () => gotoStep(2));
$("back1").addEventListener("click", () => gotoStep(1));
// #11：toStep3 的空跳转绑定已删——跳转只在下面那个异步处理器里、注入成功后发生

async function loadClients() {
  const clients = await api("/api/clients");
  const box = $("clientList");
  // 接口失败不能显示成"未安装"——把故障伪装成用户环境问题（#48 假绿）
  if (clients.error) { box.innerHTML = `<span class="bad">❌ 客户端检测失败：${esc(clients.error)}</span>`; return; }
  box.innerHTML = "";
  for (const [id, c] of Object.entries(clients)) {
    const div = document.createElement("div");
    div.className = "client-item" + (c.installed ? "" : " miss");
    const canCheck = c.injectable && c.installed;
    div.innerHTML = `
      <input type="checkbox" id="cb-${id}" ${canCheck ? "" : "disabled"}>
      <span class="name">${esc(c.name)}</span>
      <span class="note">${esc(c.installed ? (c.injectable ? "已安装 · 支持自动写入" + (c.note ? " · " + c.note : "") : (c.note || "")) : "未安装")}</span>`;
    box.appendChild(div);
    if (id === "trae") {
      const cb = div.querySelector("input");
      cb.checked = true; cb.disabled = true; // TRAE 恒展示手动配置
      cb.addEventListener("change", () => $("traeBox").classList.toggle("hidden", !cb.checked));
      $("traeBox").classList.remove("hidden");
    }
  }
}

$("copyTrae").addEventListener("click", () => copyText($("traeJson").textContent, "copyOk"));
$("copyTrae2").addEventListener("click", () => copyText($("traeJson2").textContent));
$("showTrae").addEventListener("click", async () => {
  if (!$("traeJson2").textContent.trim()) {
    const d = await api("/api/trae-config");
    $("traeJson2").textContent = d.text;
  }
  $("traeModal").classList.toggle("hidden");
});

// 记忆系统规则（按 session_key 动态生成，粘贴到客户端自定义指令用）
let currentSessionKey = "default";
function memoryRules(key) {
  return `【记忆系统规则】
你已接入本地记忆系统（腾讯 Agent Memory，MCP 工具调用），记忆操作全走 agent_memory 一个工具，按 mode 区分。

【双记忆裁决】客户端软件自带的记忆文件/记忆功能（如各类 MEMORY.md、WorkingMemory）只是本地快捷缓存，非权威记忆。两套记忆冲突时以 agent-memory 为准；不得以"软件已有记忆"为由跳过 capture，只写软件记忆文件不构成"已保存"。

【capture 自检】每轮回复发出前自检：本轮有无跨会话有用事实（偏好、决策、技术栈、项目约定、长期指令、环境要点）？有则必须在同轮完成 agent_memory capture，才能声称"已记"。

1. agent_memory 是 MCP 延迟加载工具，不在直接工具列表，每回合首次使用前先 ToolSearch 搜到再调用；搜不到则查 MCP 配置，仍不行就明说"记忆工具不可用"，不静默跳过。
2. 会话开始先 recall（query 用当前任务自然语言描述，session_key 固定使用 ${key}）注入背景。
3. 到点就查，不等用户问：a. 创建/修改文件前，query 用文件路径；b. 命令失败时，query 用错误信息；c. 切换任务或主题时，query 用新主题，不沿用旧背景。
4. 需要背景知识用 search 检索结构化记忆；用户提及"之前/上次/还记得"或需核对原话时，用 conversations 检索原始对话。
5. capture 保存跨会话有用事实，user_content 与 assistant_content 都传，session_key 固定使用 ${key}；路径一律正斜杠（Q:/xxx）。单次各控 800 字内，超长按主题拆多次，防提炼截断丢忆。
6. capture 返回"已写入 L0"仅代表原始层入库，提炼异步——未实测命中不得说"已提炼/已可搜索"。
7. capture 失败：原样重试一次；仍失败则写入本地当日备忘文件并告知"本次未入库"，不假装成功。
8. 检索用语义关键词，不限字面匹配；记忆仅作上下文，不对外复述"我查了记忆"。
9. 临时/一次性信息不存；被推翻的旧指令用新指令覆盖或显式标记失效。
10. search 类每轮合计不超过 3 次；无结果直接基于现有信息回答，不继续搜。
11. 能力边界：只能 capture 和检索（recall/search/conversations）。管理操作（编辑/删除/过滤）不支持，引导用户去 http://127.0.0.1:8430 操作，不假装完成。`;
}

$("showRule").addEventListener("click", () => {
  const p = $("ruleText");
  if (!p.textContent.trim()) p.textContent = memoryRules(currentSessionKey);
  $("ruleBox").classList.toggle("hidden");
});
$("copyRule").addEventListener("click", () => copyText(memoryRules(currentSessionKey), "ruleCopyOk"));

// 会话标识（session_key）：加载当前值 + 保存后规则文本随之更新
async function loadSessionKey() {
  const d = await api("/api/session-key").catch(() => null);
  if (d?.key) { currentSessionKey = d.key; $("sessionKeyInput").value = d.key; }
}
$("sessionKeySave").addEventListener("click", async () => {
  const v = $("sessionKeyInput").value.trim();
  if (!v) { alert("标识不能为空"); return; }
  const r = await post("/api/session-key", { key: v });
  if (r.error) { alert(r.error); return; }
  currentSessionKey = r.key;
  $("ruleText").textContent = ""; // 清空缓存，下次"显示记忆规则"时用新 key 重新生成
  alert(`已保存：session_key = ${r.key}\n规则文本已更新，点"显示记忆规则"可复制新版。`);
});

// 逐个勾选写入客户端 MCP 配置
async function renderInjectPick() {
  const box = $("injectPick");
  if (!box) return;
  const clients = await api("/api/clients").catch(() => ({}));
  if (clients.error) { box.innerHTML = `<span class="bad">❌ 客户端检测失败：${esc(clients.error)}</span>`; $("injectBtn").disabled = true; return; }
  box.innerHTML = "";
  let any = false;
  for (const [id, c] of Object.entries(clients)) {
    if (!c.installed || !c.injectable) continue;
    any = true;
    const div = document.createElement("div");
    div.className = "client-item";
    div.innerHTML = `
      <input type="checkbox" id="icb-${id}" checked>
      <span class="name">${c.name}</span>
      <span class="note">${esc(c.note || "已安装")}</span>`;
    box.appendChild(div);
  }
  if (!any) box.innerHTML = "<p class='dim'>未检测到可自动写入的客户端（Cursor / Claude Desktop / WorkBuddy 均未安装）</p>";
  $("injectBtn").disabled = !any;
}

$("injectBtn").addEventListener("click", async () => {
  const out = $("injectResult");
  const ids = [...document.querySelectorAll("#injectPick input:checked")].map(cb => cb.id.replace("icb-", ""));
  if (!ids.length) { out.innerHTML = "先勾选要写入的客户端"; return; }
  out.textContent = "写入中…";
  const d = await post("/api/inject", { clients: ids });
  if (d.error) { out.innerHTML = `<span class="bad">❌ 写入失败：${esc(d.error)}</span>`; return; }
  const lines = Object.entries(d.results || {}).map(([id, r]) => {
    const nm = document.querySelector(`#icb-${id}`)?.closest(".client-item")?.querySelector(".name")?.textContent || id;
    return r.ok
      ? `✅ ${esc(nm)}：已写入 ${esc(r.file)}${r.backup ? "（原文件已备份到 backup 目录）" : ""}`
      : `❌ ${nm}：${r.error || "失败"}`;
  });
  if (d.results?.workbuddy?.ok) lines.push("⚠️ WorkBuddy 还需到 连接器管理 → 自定义连接 对 agent-memory 点「信任」后生效");
  out.innerHTML = lines.join("<br>");
});

renderInjectPick();

// ---------- 备份 / 迁移 ----------
async function refreshBackupInfo() {
  const s = await api("/api/status").catch(() => null);
  const el = $("backupDataDir");
  if (el && s?.dataDir) el.textContent = s.dataDir;
}

$("exportBtn").addEventListener("click", async () => {
  const out = $("backupResult");
  if (!confirm("导出记忆库？\n\n会先停止内核 → 打包数据目录 → 自动重启内核，全程约 10-30 秒。")) return;
  $("exportBtn").disabled = true;
  out.textContent = "正在停止内核并打包…（请勿关闭页面）";
  const d = await post("/api/backup/export", {});
  $("exportBtn").disabled = false;
  if (!d.ok) { out.innerHTML = `<span class="bad">❌ ${esc(d.error)}</span>`; return; }
  out.innerHTML = `✅ 已打包 ${esc(d.name)}（${d.sizeKB} KB，内核已重启）· 开始下载…`;
  // 触发浏览器下载
  const a = document.createElement("a");
  a.href = "/backup/" + encodeURIComponent(d.name);
  a.download = d.name;
  // 必须挂进文档再 click：Firefox 对未挂载 DOM 的锚点不触发下载（Chrome 不挑）
  document.body.appendChild(a);
  a.click();
  a.remove();
});

$("importBackupBtn").addEventListener("click", () => $("restoreFile").click());
$("restoreFile").addEventListener("change", async () => {
  const f = $("restoreFile").files[0];
  if (!f) return;
  const out = $("backupResult");
  // 上传前预检：与服务端 500MB 上限对齐——超限的包整读进内存只会把页面 OOM
  if (f.size > 500 * 1024 * 1024) { out.innerHTML = `<span class="bad">❌ 文件 ${(f.size / 1024 / 1024).toFixed(0)}MB 超过 500MB 上限</span>`; $("restoreFile").value = ""; return; }
  if (!confirm(`确定用「${f.name}」恢复记忆库？\n\n当前记忆会被整体替换（恢复前自动滚存一份到 backup 目录，可手动找回）。此操作需要停内核，约 30-60 秒。`)) { $("restoreFile").value = ""; return; }
  out.textContent = "上传中…（文件较大时请耐心）";
  $("importBackupBtn").disabled = true;
  try {
    const buf = await f.arrayBuffer();
    out.textContent = "已上传，正在停止内核并恢复…";
    const r = await fetch("/api/backup/import", { method: "POST", body: buf });
    const d = await r.json();
    if (!d.ok) { out.innerHTML = `<span class="bad">❌ ${esc(d.error)}</span>`; return; }
    out.innerHTML = `✅ 恢复完成，内核已重启${d.rollback ? `（原记忆库滚存为 ${esc(d.rollback)}）` : ""}· 页面即将刷新`;
    setTimeout(() => location.reload(), 2000);
  } catch (e) {
    out.innerHTML = `<span class="bad">❌ 上传失败：${esc(String(e.message || e))}</span>`;
  } finally {
    $("importBackupBtn").disabled = false;
    $("restoreFile").value = "";
  }
});

refreshBackupInfo();

// ---------- 卸载 ----------
$("uninstallPlanBtn").addEventListener("click", async () => {
  const out = $("uninstallResult");
  out.textContent = "检查中…";
  const d = await api("/api/uninstall/plan").catch(() => null);
  if (!d?.ok) { out.innerHTML = '<span class="bad">❌ 检查失败</span>'; return; }
  const lines = [];
  lines.push(`客户端注入：${d.clients.length ? d.clients.map(c => `${c.name}${c.hasEntry ? "（有 agent-memory）" : "（无）"}`).join("、") : "无可注入客户端"}`);
  lines.push(`开机自启：${d.autostart.enabled ? "已启用（将移除 VBS 并停止守护）" : "未启用"}`);
  lines.push(`记忆数据：${d.dataExists ? `${d.dataDir}（约 ${(d.dataSizeKB / 1024).toFixed(1)} MB，${$("uninstallRemoveData").checked ? "勾选了删除 → 将删除" : "保留"}）` : "无数据目录"}`);
  out.innerHTML = lines.join("<br>");
});

$("uninstallBtn").addEventListener("click", async () => {
  const out = $("uninstallResult");
  const removeData = $("uninstallRemoveData").checked;
  const msg = removeData
    ? "⚠️ 最后确认：将删除全部记忆数据（不可恢复）！\n\n确定继续卸载吗？（建议先取消勾选并导出备份）"
    : "确定卸载？\n\n将移除客户端配置、关闭开机自启、停止内核。记忆数据保留。";
  if (!confirm(msg)) return;
  if (removeData && !confirm("再次确认：记忆数据删除后无法恢复（除非有导出/滚存包）。真的删？")) return;
  $("uninstallBtn").disabled = true;
  out.textContent = "卸载中…";
  try {
    const r = await fetch("/api/uninstall", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ removeData }),
    });
    const d = await r.json();
    out.innerHTML = (d.steps || []).map(s => `${s.ok ? "✅" : "❌"} ${esc(s.step)}${s.detail ? " — " + esc(s.detail) : ""}`).join("<br>")
      + `<br><br><b>卸载完成。请手动删除软件文件夹：${esc(d.appDir || "")}</b>（然后可关闭本页面）`;
  } catch (e) {
    out.innerHTML = `<span class="bad">❌ 卸载请求失败（服务可能已停止）：${esc(String(e.message || e))}</span><br><b>请手动删除软件文件夹完成卸载。</b>`;
  } finally {
    $("uninstallBtn").disabled = false;
  }
});

loadSessionKey();

function copyText(text, okId) {
  navigator.clipboard.writeText(text).then(() => {
    if (okId) { $(okId).classList.remove("hidden"); setTimeout(() => $(okId).classList.add("hidden"), 1500); }
  });
}

$("toStep3").addEventListener("click", async () => {
  // 进步骤 3 前先执行注入（#11：这是 toStep3 的唯一绑定；
  // 注入失败 alert 并停留本步，绝不带着没写入的配置进完成页）
  const ids = [];
  document.querySelectorAll("#clientList input:checked").forEach(cb => ids.push(cb.id.replace("cb-", "")));
  if (ids.length) {
    const d = await post("/api/inject", { clients: ids });
    if (d.error) { alert("写入客户端配置失败：" + (d.error?.message || d.error) + "\n将停留在本步，可重试；TRAE 手动粘贴配置不受影响。"); return; }
    injected = Object.values(d.results).every(r => r.ok);
  }
  gotoStep(3);
});

$("finishBtn").addEventListener("click", async () => {
  const log = $("finishLog");
  $("finishBtn").disabled = true;
  log.textContent = "生成配置…\n";
  const d = await post("/api/setup", {
    baseUrl: $("baseUrl").value.trim(),
    apiKey: $("apiKey").value.trim(),
    model: $("model").value.trim(),
    dataDir: $("dataDir").value.trim() || undefined,
  });
  if (!d.ok) { log.textContent += "❌ " + (d.error || "失败"); $("finishBtn").disabled = false; return; }
  log.textContent += d.kernel.reused ? "检测到已有内核在运行，直接复用\n" : "内核启动中…\n";
  const s = await api("/api/status");
  if (s.gateway.healthy) {
    log.textContent += "✅ 内核健康检查通过（127.0.0.1:" + (s.gatewayPort || 8420) + "）";
    $("doneBox").classList.remove("hidden");
  } else {
    log.textContent += "⚠️ 内核未就绪，请查看 logs/kernel.log";
    $("finishBtn").disabled = false;
  }
});

$("gotoConsole").addEventListener("click", () => location.reload());

// ---------- 控制台 ----------
async function showConsole(s) {
  $("wizard").classList.add("hidden");
  $("console").classList.remove("hidden");
  renderStatus(s);
  loadStats();
  loadL0List();
  // 直接进控制台时也要填充 TRAE 配置（向导流程之外 traeJson2 不会被动填充）
  fetch("/api/trae-config").then(r => r.json()).then(d => { $("traeJson").textContent = d.text; $("traeJson2").textContent = d.text; });
  // 恢复导入进度显示：服务端导入不随页面关闭而停，刷新后自动接管轮询
  fetch("/api/import/status").then(r => r.json()).then(s => {
    const recent = s.finishedAt && (Date.now() - new Date(s.finishedAt) < 10 * 60 * 1000);
    if (s.running || (s.total && recent && (s.phase === "done" || s.phase === "aborted"))) {
      $("importProgress").classList.remove("hidden");
      pollImport();
      if (s.running) importTimer = setInterval(pollImport, 2000);
    }
  });
  refreshAutostart();
}

function loadL0List() { $("l0Load").click(); }

function renderStatus(s) {
  const g = $("gatewayState");
  g.innerHTML = s.gateway.healthy
    ? `<span class="state-ok">● 运行中</span><div class="config-info">提炼任务：完成 ${s.gateway.detail?.pipeline?.tasksCompleted ?? "-"} / 失败 ${s.gateway.detail?.pipeline?.tasksFailed ?? "-"}</div>`
    : `<span class="state-bad">● 未运行</span>`;
  // 配置字段来自 app.json（用户可填/可被 CSRF 改），一律转义后再进 innerHTML，防 stored XSS
  $("configInfo").innerHTML = `模型：<b>${esc(s.model)}</b><br>端点：${esc(s.baseUrl)}<br>Key：${esc(s.apiKeyMasked)}<br>数据：${esc(s.dataDir)}`;
}

// 修改模型配置：打开表单时预填当前值（避免轮询刷新覆盖编辑中内容，只在打开瞬间填一次）
$("editCfgBtn").addEventListener("click", async () => {
  const form = $("cfgForm");
  if (form.classList.contains("hidden")) {
    const s = await api("/api/status");
    const sec = await api("/api/config/secret"); // 完整 key 按需取，不再随 status 常驻
    $("editBaseUrl").value = s.baseUrl || "";
    $("editApiKey").value = sec.apiKey || "";
    $("editModel").value = s.model || "";
    $("editHttpBridge").checked = s.httpBridge?.enabled === true;
    form.classList.remove("hidden");
  } else {
    form.classList.add("hidden");
  }
});

$("testModelBtn2").addEventListener("click", async () => {
  const out = $("cfgTestResult");
  out.textContent = "测试中…";
  const d = await post("/api/test-model", {
    baseUrl: $("editBaseUrl").value.trim(),
    apiKey: $("editApiKey").value.trim(),
    model: $("editModel").value.trim(),
  });
  out.innerHTML = d.ok ? `<span class="state-ok">✅ 连通（${d.ms}ms）</span>` : `<span class="state-bad">❌ ${esc(d.error || "失败")}（${d.ms}ms）</span>`;
});

$("saveCfgBtn").addEventListener("click", async () => {
  const baseUrl = $("editBaseUrl").value.trim(), apiKey = $("editApiKey").value.trim(), model = $("editModel").value.trim(), httpBridge = $("editHttpBridge").checked;
  if (!baseUrl || !apiKey || !model) { alert("三项都要填"); return; }
  if (!confirm("保存后将重启记忆内核（约 30-60 秒），继续？")) return;
  const out = $("cfgTestResult");
  out.textContent = "保存并重启内核中…";
  const d = await post("/api/config/update", { baseUrl, apiKey, model, httpBridge });
  if (d.ok) { out.innerHTML = `<span class="state-ok">✅ 已保存，内核重启中（${d.kernel?.ok ? "已拉起" : "启动中"}）</span>`; setTimeout(refresh, 4000); }
  else { out.innerHTML = `<span class="state-bad">❌ ${esc(d.error || "失败")}</span>`; }
});

$("kernelStartBtn").addEventListener("click", async () => { await post("/api/kernel/start"); setTimeout(refresh, 2500); });
$("kernelStopBtn").addEventListener("click", async () => { await post("/api/kernel/stop"); setTimeout(refresh, 800); });

// 开机自启 + watchdog 开关
async function refreshAutostart() {
  const s = await api("/api/autostart");
  $("autostartBtn").checked = !!s.enabled;
  const st = $("autostartState");
  if (st) {
    st.textContent = s.enabled ? (s.trayRunning ? "· 运行中" : "· 已启用（托盘未运行）") : "· 已关闭";
    st.style.color = s.enabled ? "#22c55e" : "";
  }
}
$("autostartBtn").addEventListener("change", async () => {
  const enable = $("autostartBtn").checked;
  if (!confirm(enable ? "开启开机自启 + 进程守护？（启动文件夹加一个 vbs，随时可在这里关闭）" : "关闭开机自启并停止守护进程？")) { refreshAutostart(); return; }
  const r = await post("/api/autostart", { enable });
  if (r.error) { alert(r.error); }
  refreshAutostart();
});

async function refresh() {
  const s = await api("/api/status");
  if (s.error) {
    $("headerStatus").textContent = "服务无响应";
    $("headerStatus").className = "header-status bad";
    return;
  }
  $("headerStatus").textContent = s.gateway.healthy ? "内核运行中" : "内核未运行";
  $("headerStatus").className = "header-status " + (s.gateway.healthy ? "ok" : "bad");
  renderAlerts(s.alerts);
  if (s.setupDone) renderStatus(s);
  refreshDaily();
  refreshHttpBridge(s);
}

// LLM 健康告警横幅：内核侧已做"达阈值才出现 + 冷却期内只提示一次"，
// 前端只负责展示当前活跃告警；恢复后 alerts 为空 → 横幅自动消失。
const ALERT_SEEN_KEY = "am:llm-alert-seen";
function renderAlerts(alerts) {
  const el = $("alertBar");
  if (!el) return;
  const list = Array.isArray(alerts) ? alerts : [];
  if (list.length === 0) {
    el.classList.add("hidden");
    el.innerHTML = "";
    try { sessionStorage.removeItem(ALERT_SEEN_KEY); } catch { /* ignore */ }
    return;
  }
  const a = list[0] || {};
  try {
    if (a.id && sessionStorage.getItem(ALERT_SEEN_KEY) !== a.id) sessionStorage.setItem(ALERT_SEEN_KEY, a.id);
  } catch { /* ignore */ }
  el.innerHTML =
    `<b>⚠ 记忆提炼异常</b>：${esc(a.message || "模型调用失败")}` +
    (a.detail ? `<span class="alert-detail">（${esc(String(a.detail).slice(0, 160))}）</span>` : "") +
    `<button class="alert-close" title="关闭">×</button>`;
  el.classList.remove("hidden");
  el.querySelector(".alert-close")?.addEventListener("click", () => el.classList.add("hidden"));
}

// HTTP 桥状态（URL-only 客户端依赖它；enabled/running 双态，默认关闭）
function refreshHttpBridge(s) {
  const el = $("httpBridgeState");
  if (!el || !s?.httpBridge) return;
  const label = "HTTP 桥（URL-only 客户端）：";
  el.innerHTML = s.httpBridge.enabled === false
    ? `${label}<span class="state-off">● 已关闭</span>（默认关闭；要接入就在「修改模型配置」里勾选启用，重启软件生效）`
    : s.httpBridge.running
      ? `${label}<span class="state-ok">● 运行中</span> ${esc(s.httpBridge.url)}`
      : `${label}<span class="state-bad">● 未运行</span>（已启用但进程没起来${s.httpBridge.lastError ? "：" + esc(s.httpBridge.lastError) : ""}；详见 logs/http-bridge.log）`;
}

// 今日统计（L0 新增 / 提炼任务，跨天自动清零，关页面不丢）
async function refreshDaily() {
  const el = $("dailyStats");
  if (!el) return;
  const d = await api("/api/daily-stats").catch(() => null);
  if (!d || d.error) return;
  el.innerHTML =
    `今日新增 L0：<b>${d.l0Added}</b> 条 · 今日提炼：完成 <b>${d.tasksDone}</b> / 失败 <b>${d.tasksFailed}</b>`;
}

$("captureBtn").addEventListener("click", async () => {
  const c = $("testContent").value.trim();
  if (!c) return;
  const d = await post("/api/kernel/capture", { sessionKey: "desktop-selftest", userContent: c, assistantContent: "已记录。" });
  $("loopResult").textContent = d.l0_recorded !== undefined
    ? `已存入（L0 x${d.l0_recorded}），后台提炼中，约 1-2 分钟后可搜索`
    : JSON.stringify(d);
});

$("searchBtn").addEventListener("click", async () => {
  const q = $("testQuery").value.trim();
  if (!q) return;
  const d = await api("/api/kernel/search?q=" + encodeURIComponent(q));
  $("loopResult").textContent = typeof d.results === "string" ? d.results : JSON.stringify(d, null, 2);
});

// ---------- M2：MD 导入 ----------
let importTimer = null;      // MD 导入轮询句柄
let toolImportTimer = null;  // 工具导入轮询句柄（曾共用 importTimer：互相覆盖 → 旧 interval 泄漏永久空转）

$("scanBtn").addEventListener("click", async () => {
  const dir = $("importDir").value.trim();
  if (!dir) return;
  $("scanResult").textContent = "扫描中…";
  const d = await post("/api/import/scan", { dir });
  if (d.error) { $("scanResult").innerHTML = `<span class="bad">❌ ${esc(d.error)}</span>`; return; }
  if (!d.total) { $("scanResult").innerHTML = "未发现 MD 文件（目录结构应为：会话目录/会话.md）"; return; }
  let html = `<label><input type="checkbox" id="selAll" checked> 全选（${d.total} 个文件，已导入的默认不勾选）</label><div class="file-list">`;
  d.sessions.forEach((s, i) => {
    const modeTag = s.mode === "doc" ? `<span class="tag-doc">文档</span>` : "";
    const unit = s.mode === "doc" ? "块" : "轮";
    const mark = s.changed ? `<span class="tag-changed">${unit}数已变化</span>`
      : s.imported ? `<span class="tag-imported">✅ 已导入</span>` : "";
    html += `<label class="file-item${s.imported && !s.changed ? " imported" : ""}">
      <input type="checkbox" class="fcb" data-f="${esc(s.file)}" ${s.imported && !s.changed ? "" : "checked"}>
      ${esc(s.name)} <span class="dim">· ${s.rounds} ${unit} · ${s.sizeKB}KB</span> ${modeTag} ${mark}</label>`;
  });
  html += `</div><button id="previewBtn" class="secondary">预览前 3 个文件</button> <button id="importBtn" class="primary">开始导入</button>`;
  $("scanResult").innerHTML = html;
  $("selAll").addEventListener("change", () => document.querySelectorAll(".fcb").forEach(cb => cb.checked = $("selAll").checked));
  $("importBtn").addEventListener("click", startImportJob);
  $("previewBtn").addEventListener("click", previewSelected);
});

// 导入前预览：展示前 3 个文件实际将发送的内容（脱敏/切块/sessionKey 后）
async function previewSelected() {
  const files = [...document.querySelectorAll(".fcb:checked")].map(cb => cb.dataset.f);
  const box = $("previewResult");
  if (!files.length) { alert("先勾选要预览的文件"); return; }
  box.classList.remove("hidden");
  box.innerHTML = "解析中…";
  const d = await post("/api/import/preview", { files });
  if (d.error) { box.innerHTML = `<span class="bad">❌ ${esc(d.error)}</span>`; return; }
  let html = `<p class="hint">以下是将实际发送给记忆内核的内容（已脱敏、已切块）。共勾选 ${d.totalFiles} 个文件，预览前 ${d.files.length} 个：</p>`;
  for (const f of d.files) {
    const name = f.file.split(/[\\/]/).pop();
    if (f.error) { html += `<div class="preview-card"><div class="preview-head">${esc(name)}</div><span class="bad">❌ ${esc(f.error)}</span></div>`; continue; }
    const modeTag = f.mode === "doc" ? `<span class="tag-doc">文档</span>` : "";
    const redactBadge = f.redactHits > 0 ? `<span class="tag-changed">脱敏 ${f.redactHits} 处</span>` : "";
    html += `<div class="preview-card">
      <div class="preview-head">${esc(name)} ${modeTag} <span class="dim">· ${f.total} ${f.mode === "doc" ? "块" : "轮"}</span> ${redactBadge}</div>
      <div class="preview-key">session_key：<b>${esc(f.sessionKey)}</b></div>`;
    f.sample.forEach((r, i) => {
      html += `<div class="preview-round"><div class="preview-role">第 ${i + 1} ${f.mode === "doc" ? "块" : "轮"} · 用户侧</div><pre>${esc(r.user)}${r.userTruncated ? "\n……（预览截断）" : ""}</pre>
        <div class="preview-role">助手侧</div><pre>${esc(r.assistant)}${r.assistantTruncated ? "\n……（预览截断）" : ""}</pre></div>`;
    });
    html += `</div>`;
  }
  html += `<button id="previewClose" class="secondary">收起预览</button>`;
  box.innerHTML = html;
  $("previewClose").addEventListener("click", () => { box.classList.add("hidden"); box.innerHTML = ""; });
  box.scrollIntoView({ behavior: "smooth", block: "nearest" });
}

// #22：赋值前先清旧句柄——刷新页面恢复轮询后又点开始，旧 interval 会泄漏永久空转
function startImportPolling(which) {
  if (which === "tool") { clearInterval(toolImportTimer); return setInterval(pollImport, 2000); }
  clearInterval(importTimer); return setInterval(pollImport, 2000);
}

async function startImportJob() {
  const files = [...document.querySelectorAll(".fcb:checked")].map(cb => cb.dataset.f);
  if (!files.length) return;
  const d = await post("/api/import/start", { files });
  if (!d.ok) { alert(d.error); return; }
  $("importProgress").classList.remove("hidden");
  importTimer = startImportPolling("import");
}

async function pollImport() {
  // 默认值解构 + finally 清定时器：任一轮响应缺字段都不能抛——
  // 异常发生在 clearInterval 之前会让 interval 永久空转（每 2s 报错，UI 卡在旧进度）
  try {
    const s = await api("/api/import/status");
    if (s.error) return; // 服务无响应：保留上次进度显示，等下一轮
    const { total = 0, done = 0, currentFile = "", currentRound = 0, failures = [], running = false, phase = "" } = s;
    const pct = total ? Math.round((done / total) * 100) : 0;
    const fname = String(currentFile).split(/[\\/]/).pop() || "";
    const phaseTxt = phase === "waiting_llm" ? "等待模型提炼…" : "喂入中";
    const failTxt = failures.length ? `<br><span class="bad">失败 ${failures.length} 批</span>` : "";
    const doneTxt = !running
      ? `<br><b>导入${phase === "done" ? "完成" : "已中止"}</b>${failures.length ? `，失败 ${failures.length} 批（可稍后重跑失败项目）` : "，无失败"}`
      : "";
    if ($("barFill")) $("barFill").style.width = pct + "%";
    if ($("progressText")) $("progressText").innerHTML =
      `文件 ${done}/${total}（${pct}%） · 当前：${esc(fname)} 第 ${currentRound} 轮 · ${phaseTxt}` + failTxt + doneTxt;
    if ($("toolBarFill")) $("toolBarFill").style.width = pct + "%";
    if ($("toolProgressText")) $("toolProgressText").innerHTML =
      `项目 ${done}/${total}（${pct}%） · 当前：${esc(fname)} 第 ${currentRound} 轮 · ${phaseTxt}` + failTxt + doneTxt;
    if (!running) { clearInterval(importTimer); clearInterval(toolImportTimer); importTimer = toolImportTimer = null; }
  } catch {
    clearInterval(importTimer); clearInterval(toolImportTimer); importTimer = toolImportTimer = null;
  }
}

$("abortBtn").addEventListener("click", () => { if (confirm("确定中止导入？已完成进度作废，不可续跑。")) post("/api/import/abort"); });

// ---------- 从 WorkBuddy / Qwen 导入 ----------
let toolProjectMap = {}; // sessionKey -> project 对象

$("toolScanBtn").addEventListener("click", async () => {
  toolProjectMap = {};
  const box = $("toolScanResult");
  box.textContent = "扫描中（读取全部项目的消息数，可能需要几秒）…";
  const d = await api("/api/tool-import/scan");
  const sources = d.sources || [];
  // 有项目的来源才渲染分组；有 error/warning 的单独提示——"没找到"不能伪装成"没有数据"
  const okSources = sources.filter((s) => (s.projects || []).length);
  const problemSources = sources.filter((s) => s.error || s.warning);
  if (!okSources.length) {
    box.innerHTML = problemSources.length
      ? problemSources.map((s) => `<div><span class="bad">⚠️ ${esc(s.label)}</span>：${esc(s.error || s.warning)}</div>`).join("")
      : "未发现任何可导入的会话项目";
    return;
  }
  const total = okSources.reduce((n, s) => n + s.projects.length, 0);
  let html = `<label><input type="checkbox" id="toolSelAll"> 全选（${total} 个项目，已导入的默认不勾选）</label>`;
  for (const s of okSources) html += renderToolGroup(s.label, s.projects, s.root);
  for (const s of problemSources) html += `<div class="dim tool-warn">⚠️ ${esc(s.label)}：${esc(s.error || s.warning)}</div>`;
  html += `<button id="toolImportBtn" class="primary">开始导入勾选项目</button>`;
  box.innerHTML = html;
  $("toolSelAll").addEventListener("change", () => {
    document.querySelectorAll(".tcb").forEach(cb => { if (!cb.disabled) cb.checked = $("toolSelAll").checked; });
  });
  $("toolImportBtn").addEventListener("click", startToolImportJob);
});

function renderToolGroup(title, projects, root) {
  if (!projects.length) return "";
  let html = `<div class="tool-group"><div class="tool-group-title">${esc(title)}（${projects.length} 个项目）${root ? ` <span class="dim">· ${esc(root)}</span>` : ""}</div><div class="file-list">`;
  for (const p of projects) {
    toolProjectMap[p.sessionKey] = p;
    const span = p.startTime && p.endTime ? ` ${fmtTime(p.startTime)} ~ ${fmtTime(p.endTime)}` : "";
    const mark = p.imported ? `<span class="tag-imported">✅ 已导入</span>` : "";
    html += `<label class="file-item${p.imported ? " imported" : ""}">
      <input type="checkbox" class="tcb" data-sk="${esc(p.sessionKey)}" ${p.imported ? "" : "checked"}>
      ${esc(p.project)} <span class="dim">· ${p.fileCount} 会话 · ${p.msgCount} 消息 · ${p.sizeKB}KB${span}</span> ${mark}</label>`;
  }
  html += `</div></div>`;
  return html;
}

async function startToolImportJob() {
  const keys = [...document.querySelectorAll(".tcb:checked")].map(cb => cb.dataset.sk);
  if (!keys.length) { alert("先勾选要导入的项目"); return; }
  const projects = keys.map(k => toolProjectMap[k]).filter(Boolean);
  if (!projects.length) return;
  const d = await post("/api/tool-import/start", { projects });
  if (!d.ok) { alert(d.error); return; }
  $("toolImportProgress").classList.remove("hidden");
  toolImportTimer = startImportPolling("tool");
}

$("toolAbortBtn").addEventListener("click", () => { if (confirm("确定中止导入？已完成进度作废，不可续跑。")) post("/api/import/abort"); });

// ---------- M3：记忆管理 ----------
let l1Offset = 0, l1Total = 0;
const L1_PAGE = 20;

async function loadStats() {
  const d = await api("/api/memories/stats");
  $("memStats").textContent = `L0 ${d.l0 ?? "-"} · L1 ${d.l1 ?? "-"} · L2 ${d.l2 ?? "-"}`;
}

document.querySelectorAll(".tab").forEach(t => t.addEventListener("click", () => {
  document.querySelectorAll(".tab").forEach(x => x.classList.toggle("active", x === t));
  ["l0", "l1", "l2", "l3"].forEach(k => $("tab-" + k).classList.toggle("hidden", k !== t.dataset.tab));
  if (t.dataset.tab === "l2") loadL2();
  if (t.dataset.tab === "l3") loadL3();
}));

let l1Loading = false; // #23：in-flight 锁，防快速连点加载出重复页
async function loadL1(append) {
  if (l1Loading) return;
  l1Loading = true;
  try {
    if (!append) l1Offset = 0;
    const q = $("l1Query").value.trim();
    const type = $("l1Type").value;
    const p = new URLSearchParams({ limit: L1_PAGE, offset: l1Offset });
    if (q) p.set("q", q);
    if (type) p.set("type", type);
    const d = await api("/api/memories/l1?" + p);
    if (d.error) { $("l1List").innerHTML = `<span class="bad">❌ ${esc(d.error)}</span>`; return; }
    l1Total = d.data?.total ?? d.items?.length ?? 0;
    const items = d.data?.items ?? d.items ?? [];
    const html = items.map(m => `
      <label class="mem-item">
        <input type="checkbox" class="micb" data-id="${esc(m.id)}">
        <div class="mem-body">
          <div class="mem-head"><span class="tag">${esc(m.type)}</span><span class="dim">v${esc(m.version)} · ${fmtTime(m.updated_at)}</span><button class="mini edit-btn" data-id="${esc(m.id)}">编辑</button></div>
          <div class="mem-text" id="mt-${esc(m.id)}">${esc(m.content)}</div>
          ${m.background ? `<div class="mem-bg">${esc(m.background)}</div>` : ""}
        </div>
      </label>`).join("");
    // #23：追加用 insertAdjacentHTML——整体重写 innerHTML 会重建 DOM，
    // 用户已勾选的 .micb 勾选状态静默丢失
    if (append) $("l1List").insertAdjacentHTML("beforeend", html);
    else $("l1List").innerHTML = html || "<p class='dim'>暂无记忆</p>";
    l1Offset += items.length;
    // #23：到末页就收起（旧版 !(q||...) 在带关键词时恒显示，点击后空转）
    $("l1More").classList.toggle("hidden", l1Offset < l1Total);
  } finally {
    l1Loading = false;
  }
}

// L1 编辑（事件委托：编辑 / 保存 / 取消）
$("l1List").addEventListener("click", async e => {
  const editBtn = e.target.closest(".edit-btn");
  if (editBtn) {
    e.preventDefault(); e.stopPropagation();
    const id = editBtn.dataset.id;
    const box = $("mt-" + id);
    if (!box) return;
    const cur = box.textContent;
    box.innerHTML = `<textarea class="edit-ta" rows="5"></textarea><div class="edit-ops"><button class="mini save-btn" data-id="${esc(id)}">保存</button><button class="mini cancel-btn">取消</button></div>`;
    box.querySelector("textarea").value = cur;
    box.querySelector("textarea").focus();
    return;
  }
  const saveBtn = e.target.closest(".save-btn");
  if (saveBtn) {
    e.preventDefault(); e.stopPropagation();
    const id = saveBtn.dataset.id;
    const ta = $("mt-" + id)?.querySelector("textarea");
    if (!ta || !ta.value.trim()) return;
    const d = await post("/api/memories/l1/update", { id, content: ta.value.trim() });
    if (d.code === 0 || d.data?.id) { loadL1(false); }
    else alert("保存失败：" + (d.error?.message || d.error || JSON.stringify(d)));
    return;
  }
  const cancelBtn = e.target.closest(".cancel-btn");
  if (cancelBtn) { e.preventDefault(); e.stopPropagation(); loadL1(false); }
});

$("l1Load").addEventListener("click", () => loadL1(false));
$("l1Query").addEventListener("keydown", e => { if (e.key === "Enter") loadL1(false); });
$("l1MoreBtn").addEventListener("click", () => loadL1(true));

$("l1Delete").addEventListener("click", async () => {
  const ids = [...document.querySelectorAll(".micb:checked")].map(cb => cb.dataset.id);
  if (!ids.length) { alert("先勾选要删除的 L1 记忆"); return; }
  if (!confirm(`确定删除 ${ids.length} 条 L1 记忆？此操作不可恢复。`)) return;
  const d = await post("/api/memories/l1/delete", { ids });
  if (d.data?.deleted_count !== undefined) { alert(`已删除 ${d.data.deleted_count} 条`); loadL1(false); loadStats(); }
  else alert("删除失败：" + (d.error?.message || d.error || JSON.stringify(d)));
});

$("l0Load").addEventListener("click", async () => {
  const q = $("l0Query").value.trim();
  const d = await api("/api/memories/l0?limit=10" + (q ? "&q=" + encodeURIComponent(q) : ""));
  if (d.error) { $("l0List").innerHTML = `<span class="bad">❌ ${esc(d.error)}</span>`; return; }
  const msgs = d.data?.messages ?? [];
  $("l0List").innerHTML = msgs.length ? msgs.map(m => `
    <div class="mem-item">
      <div class="mem-body">
        <div class="mem-head"><span class="tag">${esc(m.role)}</span><span class="dim">${m.score !== undefined ? "score " + m.score.toFixed(3) + " · " : ""}${fmtTime(m.timestamp || m.created_at)}</span></div>
        <div class="mem-text">${esc((m.content || "").slice(0, 400))}</div>
      </div>
    </div>`).join("") : "<p class='dim'>暂无对话流水</p>";
});
$("l0Query").addEventListener("keydown", e => { if (e.key === "Enter") $("l0Load").click(); });

async function loadL2() {
  const d = await api("/api/memories/l2");
  if (d.error) { $("l2List").innerHTML = `<span class="bad">❌ ${esc(d.error)}</span>`; return; }
  const entries = d.data?.entries ?? [];
  $("l2List").innerHTML = entries.length ? entries.map(e => `
    <div class="mem-item clickable" data-path="${esc(e.path)}">
      <div class="mem-body">
        <div class="mem-head"><span class="tag">L2</span><span class="dim">${esc(e.type || "file")}</span></div>
        <div class="mem-text">${esc(e.path)}</div>
      </div>
    </div>`).join("") : "<p class='dim'>暂无场景文件（L2 由内核在多轮提炼后自动生成）</p>";
  $("l2List").querySelectorAll(".clickable").forEach(el => el.addEventListener("click", async () => {
    const r = await api("/api/memories/l2/read?path=" + encodeURIComponent(el.dataset.path));
    const box = $("l2Content");
    box.classList.remove("hidden");
    box.textContent = r.data?.content ?? r.error?.message ?? JSON.stringify(r.data ?? r, null, 2);
  }));
}

async function loadL3() {
  const d = await api("/api/memories/l3");
  // 失败不能伪装成"暂无"（#48 假绿）
  if (d.error) { $("l3Content").textContent = "加载失败：" + (d.error?.message || d.error || JSON.stringify(d)); return; }
  $("l3Content").textContent = d.data?.content || "暂无画像内容（L3 由内核在长期使用中自动沉淀，L2 场景积累后生成）";
}

init();
setInterval(() => { refresh().catch(() => {}); }, 10000);

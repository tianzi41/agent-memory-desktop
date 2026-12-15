#!/usr/bin/env python3
"""TencentDB-Agent-Memory MCP server (stdio).

把本地 Gateway(8420) 的记忆能力暴露为标准 MCP 工具，
任何支持 MCP 的 agent (WorkBuddy / Codex / Claude Desktop 等) 加一段配置即可零代码接入。

工具面（2026-09 合并）：
  agent_memory  唯一对外声明的工具，用 mode 分发 capture / recall / search / conversations
  其余 5 个旧名字（capture_conversation / recall_memory / search_memories /
  search_conversations / health_check）仍可调用，但不再出现在 tools/list。

为什么合并：MCP 的工具定义会随每个请求重新发给模型——5 个工具的 schema 每轮要花
700+ token，合并后约 400。已按旧名字配好的客户端不受影响：旧名字照常注册、照常可调，
只是不占每轮的 schema 预算（deja-vu 同款做法）。

2026-11 故障诊断改造（离线误判）：
  - 传输层错误带稳定错误码（GATEWAY_DOWN / GATEWAY_TIMEOUT / PAYLOAD_TOO_LARGE...），
    并通过 ToolError 让 MCP 返回 isError=true，模型不再把原始 WinError 文本
    自由发挥成"记忆系统离线"；
  - capture 校验响应里的 l0_recorded，0 条视为失败，杜绝"假成功"；
  - 每次调用落一行 logs/mcp-bridge.jsonl（时间/端口/耗时/结果码），
    这是排查瞬时不达的唯一现场。

依赖: mcp (Python SDK)，运行于隔离 venv。tdai_client.py 需与本文件同目录。
"""
from __future__ import annotations

import datetime
import json
import os
import re
import sys
import time
from typing import Annotated, Any, Literal

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tdai_client import TdaiMemory, GatewayError

from mcp.server.fastmcp import FastMCP
from mcp.server.fastmcp.exceptions import ToolError
from pydantic import Field

GATEWAY_URL = os.environ.get("TDAI_GATEWAY_URL", "http://127.0.0.1:8420")
GATEWAY_KEY = os.environ.get("TDAI_GATEWAY_API_KEY")  # 本地 dev key; 跨 agent 共用同一 Gateway
BRIDGE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(BRIDGE_DIR)
LOG_PATH = os.path.join(ROOT_DIR, "logs", "mcp-bridge.jsonl")

# 网关 /capture 默认 body 上限 1 MiB（src/utils/env-config.ts: DEFAULT_MAX_BODY_BYTES）。
# 两段正文合计压到 900KB，给 JSON 结构与脱敏留余量，避免长会话触发 413。
MAX_TOTAL_BYTES = 900_000
TRUNCATE_MARK = "\n\n[已截断：原内容 {size} 字节，仅保留前 {kept} 字节]"


def _log(event: str, **fields: Any) -> None:
    """连接级日志：一行一条，失败不致命（日志写不进去不能拖垮工具调用）。"""
    rec = {
        "ts": datetime.datetime.now().astimezone().isoformat(timespec="milliseconds"),
        "event": event,
        "gateway": GATEWAY_URL,
        **fields,
    }
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        with open(LOG_PATH, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False, separators=(",", ":")) + "\n")
    except Exception:
        pass


def _port_of(url: str) -> str:
    m = re.search(r":(\d+)(?:/|$)", url or "")
    return m.group(1) if m else "?"


def _config_check() -> None:
    """启动自检：MCP 客户端配置里的 TDAI_GATEWAY_URL 与 app.json 的 gatewayPort 是否一致。

    网页里改端口后 mcp.json 不会自动跟着变——桥仍打旧端口，表现就是"网页绿、工具 10061"。
    不一致只记日志提示，不阻塞启动（重启后仍要用）。
    """
    try:
        app_cfg = os.path.join(ROOT_DIR, "data", "config", "app.json")
        expected_port = None
        if os.path.exists(app_cfg):
            with open(app_cfg, "r", encoding="utf-8") as f:
                expected_port = str(json.load(f).get("gatewayPort") or 8420)
        candidates = [
            os.path.join(os.environ.get("APPDATA", ""), "Trae CN", "User", "mcp.json"),
            os.path.join(os.environ.get("APPDATA", ""), "Trae", "User", "mcp.json"),
            os.path.join(os.environ.get("USERPROFILE", ""), ".cursor", "mcp.json"),
            os.path.join(os.environ.get("APPDATA", ""), "Claude", "claude_desktop_config.json"),
            os.path.join(os.environ.get("USERPROFILE", ""), ".workbuddy", "mcp.json"),
        ]
        found = None
        for path in candidates:
            if not os.path.exists(path):
                continue
            try:
                with open(path, "r", encoding="utf-8") as f:
                    cfg = json.load(f)
                entry = (cfg.get("mcpServers") or {}).get("agent-memory") or {}
                url = (entry.get("env") or {}).get("TDAI_GATEWAY_URL")
                if url:
                    found = {"file": path, "url": url}
                    break
            except Exception:
                continue
        # 豆包（Doubao / DoubaoWork）把自定义连接器存在 LevelDB 里
        # （User Data\<profile>\saman_shell_db_storage），没有可读的 JSON 配置可查。
        # 这类客户端退而校验本进程实际收到的 TDAI_GATEWAY_URL：该值由客户端启动时注入，
        # 端口配错一样能发现，不会因为读不到配置文件就静默跳过。
        if not found:
            found = {"file": "(self-env)", "url": GATEWAY_URL}
        ok = expected_port is None or _port_of(found["url"]) == expected_port
        _log("config_check", ok=ok, expected_port=expected_port,
             client_url=found["url"], client_file=found["file"])
        if not ok:
            print(f"[agent-memory] WARN 配置端口不一致：{found['file']}={found['url']} "
                  f"但 app.json gatewayPort={expected_port}，请重新注入 MCP 配置",
                  file=sys.stderr, flush=True)
    except Exception:
        pass


def _truncate(text: str) -> str:
    if not text:
        return text
    size = len(text.encode("utf-8"))
    if size <= MAX_TOTAL_BYTES:
        return text
    # 按 UTF-8 字节截断再解码，绝不切在半个字符上
    kept_bytes = text.encode("utf-8")[:MAX_TOTAL_BYTES]
    kept = kept_bytes.decode("utf-8", "ignore")
    return kept + TRUNCATE_MARK.format(size=size, kept=len(kept_bytes))


def _fit_contents(user_content: str, assistant_content: str) -> tuple[str, str]:
    """两段合计超限时优先保用户原文（改助手回复的截断点）。"""
    u = _truncate(user_content)
    budget = max(1, MAX_TOTAL_BYTES - len(u.encode("utf-8")))
    a = assistant_content or ""
    if len(a.encode("utf-8")) > budget:
        kept = a.encode("utf-8")[:budget].decode("utf-8", "ignore")
        a = kept + TRUNCATE_MARK.format(size=len(a.encode("utf-8")), kept=len(kept.encode("utf-8")))
    return u, a


# 只在 tools/list 里声明 agent_memory。旧 5 个名字仍注册在工具管理器里，
# call_tool 按名字查得到，所以老客户端继续能用；list_tools 过滤掉它们，
# 新客户端就只看到便宜的那一个 schema。
class _DeclaredOnlyFastMCP(FastMCP):
    async def list_tools(self):
        return [t for t in await super().list_tools() if t.name == "agent_memory"]


mcp = _DeclaredOnlyFastMCP("agent-memory")

# 入库前脱敏：与 Web 导入侧（md-parser.mjs）完全对齐——5 强 + 2 弱。
# 弱特征（长 hex / 长 base64）单独出现多为 git hash、URL 路径、data URI，
# 只有 60 字符窗口内出现密钥上下文词才打码（避免误伤代码与路径）。
_REDACT_PATTERNS = [
    re.compile(r"\bsk-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{16,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bxox[bpars]-[A-Za-z0-9-]{10,}\b"),
    re.compile(r"\b(?:api[_-]?key|apikey|token|secret|passwd|password|pwd)\s*[:=]\s*[\"']?([A-Za-z0-9_\-]{16,})[\"']?", re.I),
]
_WEAK_PATTERNS = [
    re.compile(r"\b[A-Fa-f0-9]{32,}\b"),          # 长 hex（md5/sha/密钥）
    re.compile(r"\b[A-Za-z0-9+/]{40,}={0,2}\b"),   # 长 base64 串
]
_KEY_CONTEXT = re.compile(
    r"(api[_-]?key|apikey|token|secret|passwd|password|pwd|signature|sig|md5|sha\d*|密钥|秘钥|签名|credential|hash)",
    re.I,
)


def _redact(text: str) -> str:
    if not text:
        return text

    def _mask(m):
        s = m.group(0)
        if len(s) < 24:
            return "***REDACTED***"
        return s[:4] + "***REDACTED***"

    for pattern in _REDACT_PATTERNS:
        text = pattern.sub(_mask, text)
    for pattern in _WEAK_PATTERNS:
        def _weak(m):
            ctx = text[max(0, m.start() - 60):m.start()] + text[m.end():m.end() + 60]
            return _mask(m) if _KEY_CONTEXT.search(ctx) else m.group(0)
        text = pattern.sub(_weak, text)
    return text


def _clamp(v, lo: int = 1, hi: int = 50) -> int:
    """top_k/limit 入口钳制：模型传 limit=1000000 会原样打到网关，
    巨量 JSON 撑爆上下文或拖垮网关（审计 #35）。"""
    try:
        v = int(v)
    except Exception:
        return hi
    return max(lo, min(v, hi))


def _client() -> TdaiMemory:
    return TdaiMemory(base_url=GATEWAY_URL, api_key=GATEWAY_KEY, timeout=25)


def _dump(obj) -> str:
    """紧凑 JSON。indent 只会增加 token，模型解析紧凑 JSON 毫无障碍。"""
    if obj is None:
        return "(empty)"
    if isinstance(obj, (dict, list)):
        return json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return str(obj)


def _envelope(mode: str, payload) -> str:
    """统一返回信封，模型不必分三种格式猜。

    recall 的失败信号在 body.code 里，而 HTTP 状态仍是 200——不归一的话模型会把
    空上下文当成"没有相关记忆"的正常结果，白跑一轮。
    """
    if not isinstance(payload, dict):
        return _dump({"status": "ok", "mode": mode, "results": payload})
    out = dict(payload)
    out["mode"] = mode
    out["status"] = "error" if payload.get("code") else "ok"
    count = payload.get("memory_count", payload.get("total"))
    if isinstance(count, int):
        out["count"] = count
    return _dump(out)


def _fail(mode: str, e: Exception, started: float, **extra: Any) -> None:
    """把异常统一成带错误码的 MCP 错误（isError=true），并落一条日志。"""
    if isinstance(e, GatewayError):
        payload = {"status": "error", "mode": mode, **e.payload()}
    else:
        payload = {"status": "error", "mode": mode, "code": "BAD_REQUEST",
                   "message": str(e), "retryable": False}
    payload.update(extra)
    _log("call", mode=mode, ok=False, code=payload.get("code"),
         ms=int((time.monotonic() - started) * 1000), **extra)
    raise ToolError(_dump(payload))


def _ok(mode: str, started: float, result: str, **extra: Any) -> str:
    _log("call", mode=mode, ok=True, code=0,
         ms=int((time.monotonic() - started) * 1000), **extra)
    return result


def _validate(mode: str, session_key: str, query: str, user_content: str, assistant_content: str) -> None:
    """按 mode 校验必填项。"""
    if mode in ("capture", "recall") and not session_key.strip():
        raise ValueError(f"session_key 不能为空：mode={mode} 必须带 session_key（同机多个客户端共用同一个值）")
    if mode == "capture":
        missing = [n for n, v in (("user_content", user_content), ("assistant_content", assistant_content)) if not v.strip()]
        if missing:
            raise ValueError(f"mode=capture 缺少必填参数：{', '.join(missing)}")
    if mode in ("recall", "search", "conversations") and not query.strip():
        raise ValueError(f"mode={mode} 必须带 query（任务描述 / 关键词 / 文件路径 / 错误信息）")


# ---- 内部实现：旧工具与 agent_memory 共用，保证两个入口行为一致 ----
def _capture(session_key: str, user_content: str, assistant_content: str) -> str:
    started = time.monotonic()
    u, a = _fit_contents(user_content, assistant_content)
    payload_bytes = len(json.dumps({"u": u, "a": a}, ensure_ascii=False).encode("utf-8"))
    try:
        r = _client().capture(
            session_key=session_key,
            user_content=_redact(u),
            assistant_content=_redact(a),
        )
        n = r.get("l0_recorded") if isinstance(r, dict) else None
        code = r.get("code") if isinstance(r, dict) else None
        if code:
            raise GatewayError("GATEWAY_BUSINESS_ERROR", f"网关返回业务错误 code={code}", detail=_dump(r))
        if not isinstance(n, int) or n <= 0:
            # 旧版只看 HTTP 成功就说"已写入"——空写入会被当成成功，模型以为存下了
            raise GatewayError("WRITE_NOT_CONFIRMED",
                               f"写入未确认：l0_recorded={n!r}，记忆未落库", retryable=True,
                               detail=_dump(r))
        truncated = "[已截断" in u or "[已截断" in a
        return _ok("capture", started, f"已写入（L0 {n} 条，L1-L3 提炼已调度）",
                   bytes=payload_bytes, truncated=truncated)
    except Exception as e:
        _fail("capture", e, started, bytes=payload_bytes, truncated="[已截断" in u or "[已截断" in a)


def _recall(query: str, session_key: str, top_k: int) -> str:
    started = time.monotonic()
    try:
        body = _client().recall(query=query, session_key=session_key, top_k=_clamp(top_k))
        if isinstance(body, dict) and body.get("code"):
            raise GatewayError("GATEWAY_BUSINESS_ERROR", f"网关返回业务错误 code={body.get('code')}",
                               detail=_dump(body))
        return _ok("recall", started, _envelope("recall", body))
    except Exception as e:
        _fail("recall", e, started)


def _search(query: str, limit: int, type: str, scene: str) -> str:
    started = time.monotonic()
    try:
        body = _client().search_memories(
            query=query, limit=_clamp(limit), type=type or None, scene=scene or None)
        if isinstance(body, dict) and body.get("code"):
            raise GatewayError("GATEWAY_BUSINESS_ERROR", f"网关返回业务错误 code={body.get('code')}",
                               detail=_dump(body))
        return _ok("search", started, _envelope("search", body))
    except Exception as e:
        _fail("search", e, started)


def _conversations(query: str, session_key: str, limit: int) -> str:
    started = time.monotonic()
    try:
        body = _client().search_conversations(
            query=query, session_key=session_key or None, limit=_clamp(limit))
        if isinstance(body, dict) and body.get("code"):
            raise GatewayError("GATEWAY_BUSINESS_ERROR", f"网关返回业务错误 code={body.get('code')}",
                               detail=_dump(body))
        return _ok("conversations", started, _envelope("conversations", body))
    except Exception as e:
        _fail("conversations", e, started)


def _health() -> str:
    started = time.monotonic()
    try:
        return _ok("health", started, _dump(_client().health()))
    except Exception as e:
        _fail("health", e, started)


# ---- 唯一对外声明的工具 ----
@mcp.tool()
def agent_memory(
    mode: Annotated[Literal["capture", "recall", "search", "conversations"], Field(description="操作类型")],
    session_key: str = Field(default="", description="会话标识（项目名/用户名）。同机多个客户端必须填同一个值，否则记忆不互通。capture、recall 必填"),
    query: str = Field(default="", description="任务描述、关键词、文件路径或错误信息；支持自然语言，不限字面匹配"),
    user_content: str = Field(default="", description="用户消息原文，capture 模式下不能为空"),
    assistant_content: str = Field(default="", description="助手回复原文，capture 模式下不能为空"),
    top_k: int = Field(default=5, description="recall 返回条数"),
    limit: int = Field(default=5, description="search / conversations 返回条数"),
    type: str = Field(default="", description="search 类型过滤：episodic 事件 / persona 画像 / instruction 指令，留空全部"),
    scene: str = Field(default="", description="search 场景标签过滤，留空全部"),
):
    """本地记忆系统唯一入口，所有记忆操作走这一个工具，按 mode 分发。

    capture 写入一轮对话，落 L0 并触发后台 L1-L3 分层提炼。
    recall 自顶向下召回（L3 画像→L2 场景→L1 原子→L0 原文），返回可直接用作背景的上下文。
    search 检索结构化记忆，核对偏好、决策、技术栈、项目约定。
    conversations 检索 L0 原始对话，核对当时具体怎么说的。

    capture 自动脱敏（密钥/令牌打码）。search 类每轮合计不超过 3 次，查不到就基于现有信息继续。

    失败时返回 isError=true，并带 code：GATEWAY_DOWN（8420 无进程）/ GATEWAY_TIMEOUT /
    PAYLOAD_TOO_LARGE / AUTH_FAILED / WRITE_NOT_CONFIRMED / BAD_REQUEST（参数校验失败）/
    GATEWAY_ERROR（网关 5xx）/ GATEWAY_BUSINESS_ERROR（业务码非 0），附 retryable 指示可否重试，
    按 code 判断，不要笼统说"离线"。capture 正文超 900KB 自动截断，top_k/limit 上限 50。
    """
    # 校验失败也走统一错误信封：裸抛 ValueError 会变成 FastMCP 的 traceback 形状
    started = time.monotonic()
    try:
        _validate(mode, session_key, query, user_content, assistant_content)
    except Exception as e:
        _fail(mode, e, started)
    if mode == "capture":
        return _capture(session_key, user_content, assistant_content)
    if mode == "recall":
        return _recall(query, session_key, top_k)
    if mode == "search":
        return _search(query, limit, type, scene)
    return _conversations(query, session_key, limit)


# ---- 旧名字：仍注册（老客户端照常可调），但被 list_tools 过滤、不占每轮 schema 预算 ----
@mcp.tool()
def capture_conversation(session_key: str, user_content: str, assistant_content: str) -> str:
    """写入一轮对话 (user + assistant)，触发 L0 落库与后台 L1-L3 分层抽取。"""
    return _capture(session_key, user_content, assistant_content)


@mcp.tool()
def recall_memory(query: str, session_key: str, top_k: int = 5) -> str:
    """自顶向下召回相关记忆 (L3 用户画像 -> L0 原始)，返回可直接注入系统提示的上下文。"""
    return _recall(query, session_key, top_k)


@mcp.tool()
def search_memories(query: str, limit: int = 5, type: str = "", scene: str = "") -> str:
    """检索结构化记忆 (L1 原子记忆 / L2 场景记忆 / L3 用户画像)。"""
    return _search(query, limit, type, scene)


@mcp.tool()
def search_conversations(query: str, session_key: str = "", limit: int = 5) -> str:
    """检索历史原始对话片段 (L0)。"""
    return _conversations(query, session_key, limit)


@mcp.tool()
def health_check() -> str:
    """Gateway 健康检查。"""
    return _health()


_config_check()

if __name__ == "__main__":
    mcp.run()

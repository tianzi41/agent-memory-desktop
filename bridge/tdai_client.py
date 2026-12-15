#!/usr/bin/env python3
"""TencentDB-Agent-Memory Gateway 轻量客户端（字段对齐真实 API）。

Gateway 由 `npx tsx src/gateway/server.ts` 独立启动（端口 8420）。
路由与请求体（取自 src/gateway/server.ts）：
  GET  /health
  POST /capture               body: user_content*, assistant_content*, session_key*, [messages], [session_id]
  POST /recall                body: query*, session_key*            -> {context, strategy, memory_count}
  POST /search/memories       body: query*, [limit], [type], [scene]
  POST /search/conversations  body: query*, [session_key], [limit]
  POST /session/end           body: session_key*

注意：capture 只落 L0 原始日志；L1-L3 由后台 scheduler 异步抽取，
capture 后需等待片刻再 recall/search 才能看到分层结果。

错误分类（2026-11 诊断改造）：旧版把所有异常原样抛成 message 文本，模型看到
"WinError 10061" 就自行说成"记忆系统离线"，无法区分是进程没起、超时还是被拒。
这里统一抛 GatewayError，带稳定错误码，供上层映射成 MCP isError。
"""
from __future__ import annotations

import json
import socket
import time
import urllib.error
import urllib.request
from typing import Any
from urllib.parse import urlparse

# 错误码（对外契约，桥接层与 MCP 返回值共用）
E_GATEWAY_DOWN = "GATEWAY_DOWN"        # 连接被拒（10061）/ 连接被重置：8420 无进程监听
E_GATEWAY_TIMEOUT = "GATEWAY_TIMEOUT"  # 连接或读取超时：内核活着但不响应
E_PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE"  # 413
E_AUTH_FAILED = "AUTH_FAILED"          # 401
E_BAD_REQUEST = "BAD_REQUEST"          # 400（网关侧校验失败）
E_GATEWAY_ERROR = "GATEWAY_ERROR"      # 5xx
E_BAD_RESPONSE = "BAD_RESPONSE"        # 非 JSON 响应
E_WRITE_NOT_CONFIRMED = "WRITE_NOT_CONFIRMED"  # 写入返回 0 条 / 无 l0_recorded


class GatewayError(RuntimeError):
    """带错误码的网关异常。payload 直接进 MCP 错误信封。"""

    def __init__(self, code: str, message: str, *, status: int | None = None,
                 retryable: bool = False, detail: str | None = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.retryable = retryable
        self.detail = detail

    def payload(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "code": self.code,
            "message": self.message,
            "retryable": self.retryable,
        }
        if self.status is not None:
            out["http_status"] = self.status
        if self.detail:
            out["detail"] = self.detail[:300]
        return out


def _classify_url_error(e: urllib.error.URLError) -> str:
    """把底层 socket 错误归一成两个可判别码。"""
    reason = e.reason
    text = str(reason)
    winerr = getattr(reason, "winerror", None) or getattr(reason, "errno", None)
    if winerr == 10061 or "10061" in text or "refused" in text.lower() or "拒绝" in text:
        return E_GATEWAY_DOWN
    if isinstance(reason, (ConnectionResetError, ConnectionAbortedError)):
        return E_GATEWAY_DOWN
    if isinstance(reason, (TimeoutError, socket.timeout)) or "timed out" in text.lower():
        return E_GATEWAY_TIMEOUT
    if winerr == 10060 or "10060" in text:
        return E_GATEWAY_TIMEOUT
    return E_GATEWAY_DOWN


def _http_error_code(status: int) -> str:
    if status == 401 or status == 403:
        return E_AUTH_FAILED
    if status == 413:
        return E_PAYLOAD_TOO_LARGE
    if status == 400 or status == 422:
        return E_BAD_REQUEST
    return E_GATEWAY_ERROR


class TdaiMemory:
    def __init__(
        self,
        base_url: str = "http://127.0.0.1:8420",
        api_key: str | None = None,
        timeout: float = 25,
        retry_down: bool = True,
    ):
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout
        self.retry_down = retry_down
        # 显式空 ProxyHandler：系统代理（Clash/WinINET）对 127.0.0.1 的劫持
        # 会让本地调用变成"目标计算机拒绝连接"，与内核离线无法区分
        self._opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        _u = urlparse(self.base_url)
        self._host = _u.hostname or "127.0.0.1"
        self._port = _u.port or (443 if _u.scheme == "https" else 80)

    def _headers(self) -> dict[str, str]:
        h = {"Content-Type": "application/json"}
        if self.api_key:
            h["Authorization"] = f"Bearer {self.api_key}"
        return h

    def _preflight(self) -> None:
        """TCP 连通性预检：本机端口无监听时 Windows 可能不给 RST 而是丢 SYN，
        urllib 只能等到超时——那样"进程没起"会被误判成"内核很慢"。
        先建一次 TCP 连接：连不上就是 GATEWAY_DOWN（1.5s 内出结果）；
        连得上但 HTTP 读超时才是真正的 GATEWAY_TIMEOUT（内核活着但卡住）。"""
        try:
            with socket.create_connection((self._host, self._port), timeout=1.5):
                return
        except OSError as e:
            winerr = getattr(e, "winerror", None) or getattr(e, "errno", None)
            raise GatewayError(
                E_GATEWAY_DOWN,
                f"{E_GATEWAY_DOWN}: {self._host}:{self._port} 无进程监听（{e}，winerr={winerr}）",
                retryable=True,
            ) from e

    def _send(self, req: urllib.request.Request) -> Any:
        self._preflight()
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                body = resp.read().decode("utf-8")
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "ignore")
            code = _http_error_code(e.code)
            raise GatewayError(code, f"[{e.code}] {req.get_method()} {req.full_url} failed",
                               status=e.code, detail=detail) from e
        except urllib.error.URLError as e:
            code = _classify_url_error(e)
            raise GatewayError(code, f"{code}: {req.full_url} -> {e.reason}",
                               retryable=(code == E_GATEWAY_DOWN)) from e
        except (TimeoutError, socket.timeout) as e:
            raise GatewayError(E_GATEWAY_TIMEOUT, f"{E_GATEWAY_TIMEOUT}: {req.full_url} 读取超时（{self.timeout}s）",
                               retryable=True) from e
        except json.JSONDecodeError as e:
            raise GatewayError(E_BAD_RESPONSE, f"{E_BAD_RESPONSE}: 网关返回非 JSON（{e}）") from e
        return json.loads(body) if body else None

    def _post(self, path: str, payload: dict[str, Any]) -> Any:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        req = urllib.request.Request(
            self.base_url + path, data=data, headers=self._headers(), method="POST"
        )
        try:
            return self._send(req)
        except GatewayError as e:
            # 接受队列/进程重启窗口内的瞬时拒绝：固定 300ms 后重试一次
            if e.code == E_GATEWAY_DOWN and self.retry_down:
                time.sleep(0.3)
                return self._send(urllib.request.Request(
                    self.base_url + path, data=data, headers=self._headers(), method="POST"))
            raise

    def _get(self, path: str) -> Any:
        req = urllib.request.Request(self.base_url + path, headers=self._headers(), method="GET")
        return self._send(req)

    # ---- 健康检查 ----
    def health(self) -> dict[str, Any]:
        return self._get("/health")

    # ---- 写入：一轮 user+assistant，触发 L0 落库 + 异步 L1-L3 抽取 ----
    def capture(
        self,
        session_key: str,
        user_content: str,
        assistant_content: str,
        messages: list[dict[str, str]] | None = None,
        session_id: str | None = None,
    ) -> Any:
        payload: dict[str, Any] = {
            "session_key": session_key,
            "user_content": user_content,
            "assistant_content": assistant_content,
        }
        if messages:
            payload["messages"] = messages
        if session_id:
            payload["session_id"] = session_id
        return self._post("/capture", payload)

    # ---- 召回：自顶向下检索（L3 画像 -> L0 原始），返回可注入的系统上下文 ----
    def recall(self, query: str, session_key: str, top_k: int = 5) -> Any:
        return self._post("/recall", {"query": query, "session_key": session_key, "top_k": top_k})

    # ---- 检索记忆（L1/L2/L3 结构化记忆） ----
    def search_memories(
        self,
        query: str,
        limit: int = 5,
        type: str | None = None,
        scene: str | None = None,
    ) -> Any:
        payload: dict[str, Any] = {"query": query, "limit": limit}
        if type:
            payload["type"] = type
        if scene:
            payload["scene"] = scene
        return self._post("/search/memories", payload)

    # ---- 检索原始对话 ----
    def search_conversations(self, query: str, session_key: str | None = None, limit: int = 5) -> Any:
        payload: dict[str, Any] = {"query": query, "limit": limit}
        if session_key:
            payload["session_key"] = session_key
        return self._post("/search/conversations", payload)


if __name__ == "__main__":
    import os

    m = TdaiMemory(
        base_url=os.environ.get("TDAI_GATEWAY_URL", "http://127.0.0.1:8420"),
        api_key=os.environ.get("TDAI_GATEWAY_API_KEY"),
    )
    print("health:", m.health())

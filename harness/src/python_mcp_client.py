#!/usr/bin/env python3
"""Independent stdlib-only Python 3 MCP stdio client speaking modern 2026-07-28."""

from __future__ import annotations

import argparse
import json
import queue
import re
import subprocess
import sys
import threading
import time
from typing import Any

MODERN_PROTOCOL_VERSION = "2026-07-28"
META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion"
META_CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities"
META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo"
META_SERVER_INFO = "io.modelcontextprotocol/serverInfo"

TELEMETRY_KEYS = [
    "schema_version",
    "traceparent",
    "request_id",
    "tool",
    "status",
    "latency_ms",
    "bytes_out",
    "candidates",
    "results",
    "truncated",
    "cache_hit",
    "error_kind",
]
TRACEPARENT_RE = re.compile(r"^00-([0-9a-f]{32})-([0-9a-f]{16})-0[01]$")


class ModernMcpClient:
    """Stateless MCP 2026-07-28 stdio client with strict stdout purity checks."""

    def __init__(self, binary: str, repo: str, telemetry_stderr: bool) -> None:
        args = [binary, "--repo", repo]
        if telemetry_stderr:
            args.append("--telemetry-stderr")
        self.proc = subprocess.Popen(
            args,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=0,
        )
        self._next_id = 1
        self._stdout_q: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self.stdout_raw_lines: list[str] = []
        self.stdout_invalid_lines: list[str] = []
        self.stderr_lines: list[str] = []
        self._extra_responses: dict[int, dict[str, Any]] = {}
        self._stdout_thread = threading.Thread(target=self._read_stdout, daemon=True)
        self._stderr_thread = threading.Thread(target=self._read_stderr, daemon=True)
        self._stdout_thread.start()
        self._stderr_thread.start()

    def _read_stdout(self) -> None:
        assert self.proc.stdout is not None
        for raw in iter(self.proc.stdout.readline, b""):
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            self.stdout_raw_lines.append(line)
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                self.stdout_invalid_lines.append(line)
                continue
            if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
                self.stdout_invalid_lines.append(line)
                continue
            self._stdout_q.put(msg)
        self._stdout_q.put(None)

    def _read_stderr(self) -> None:
        assert self.proc.stderr is not None
        for raw in iter(self.proc.stderr.readline, b""):
            line = raw.decode("utf-8", errors="replace").rstrip("\r\n")
            self.stderr_lines.append(line)

    def _modern_meta(self) -> dict[str, Any]:
        return {
            META_PROTOCOL_VERSION: MODERN_PROTOCOL_VERSION,
            META_CLIENT_CAPABILITIES: {},
            META_CLIENT_INFO: {"name": "revctx-python-client", "version": "0.1.0"},
        }

    def send_request(self, method: str, params: dict[str, Any] | None = None) -> int:
        assert self.proc.stdin is not None
        req_id = self._next_id
        self._next_id += 1
        merged_params: dict[str, Any] = dict(params) if params is not None else {}
        merged_params["_meta"] = self._modern_meta()
        frame = {
            "jsonrpc": "2.0",
            "id": req_id,
            "method": method,
            "params": merged_params,
        }
        payload = (json.dumps(frame, separators=(",", ":")) + "\n").encode("utf-8")
        self.proc.stdin.write(payload)
        self.proc.stdin.flush()
        return req_id

    def send_notification(self, method: str, params: dict[str, Any] | None = None) -> None:
        assert self.proc.stdin is not None
        frame: dict[str, Any] = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            frame["params"] = params
        payload = (json.dumps(frame, separators=(",", ":")) + "\n").encode("utf-8")
        self.proc.stdin.write(payload)
        self.proc.stdin.flush()

    def wait_response(self, req_id: int, timeout: float = 10.0) -> dict[str, Any]:
        if req_id in self._extra_responses:
            return self._extra_responses.pop(req_id)
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(f"timed out waiting for response id={req_id}")
            msg = self._stdout_q.get(timeout=remaining)
            if msg is None:
                raise RuntimeError(f"server closed stdout before responding to id={req_id}")
            if msg.get("id") == req_id:
                return msg
            if isinstance(msg.get("id"), int):
                self._extra_responses[msg["id"]] = msg

    def request(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        req_id = self.send_request(method, params)
        return self.wait_response(req_id)

    def call_tool(self, name: str, arguments: dict[str, Any]) -> dict[str, Any]:
        return self.request("tools/call", {"name": name, "arguments": arguments})

    def send_cancel(self, req_id: int, reason: str = "client cancelled") -> None:
        self.send_notification("notifications/cancelled", {"requestId": req_id, "reason": reason})

    def close(self) -> int:
        if self.proc.stdin is not None and not self.proc.stdin.closed:
            self.proc.stdin.close()
        try:
            rc = self.proc.wait(timeout=5.0)
        except subprocess.TimeoutExpired:
            self.proc.terminate()
            rc = self.proc.wait(timeout=5.0)
        self._stdout_thread.join(timeout=2.0)
        self._stderr_thread.join(timeout=2.0)
        return rc


def assert_modern_envelope(resp: dict[str, Any], label: str, require_private_cache: bool) -> dict[str, Any]:
    if "error" in resp:
        raise AssertionError(f"{label} returned JSON-RPC error: {resp['error']}")
    result = resp.get("result")
    if not isinstance(result, dict):
        raise AssertionError(f"{label} missing result object: {resp}")
    if result.get("resultType") != "complete":
        raise AssertionError(f"{label} resultType != 'complete': {result.get('resultType')!r}")
    meta = result.get("_meta")
    if not isinstance(meta, dict) or META_SERVER_INFO not in meta:
        raise AssertionError(f"{label} missing _meta.{META_SERVER_INFO}: {meta!r}")
    if require_private_cache and result.get("cacheScope") != "private":
        raise AssertionError(f"{label} cacheScope != 'private': {result.get('cacheScope')!r}")
    return result


def extract_error_text(result: dict[str, Any], label: str) -> str:
    if result.get("isError") is not True:
        raise AssertionError(f"{label} expected isError=true, got: {result}")
    content = result.get("content", [])
    return "\n".join(item.get("text", "") for item in content if isinstance(item, dict))


def validate_telemetry_lines(lines: list[str], repo: str, forbidden: list[str]) -> list[dict[str, Any]]:
    if not lines:
        raise AssertionError("expected at least one stderr telemetry JSONL line")
    parsed: list[dict[str, Any]] = []
    for idx, line in enumerate(lines):
        obj = json.loads(line)
        if not isinstance(obj, dict):
            raise AssertionError(f"telemetry line {idx} is not a JSON object")
        keys = list(obj.keys())
        if keys != TELEMETRY_KEYS:
            raise AssertionError(f"telemetry line {idx} keys mismatch: {keys}")
        if obj["schema_version"] != "revctx.telemetry.v1":
            raise AssertionError(f"telemetry line {idx} bad schema_version: {obj['schema_version']!r}")
        tp = obj["traceparent"]
        if not isinstance(tp, str):
            raise AssertionError(f"telemetry line {idx} traceparent not a string")
        m = TRACEPARENT_RE.match(tp)
        if not m:
            raise AssertionError(f"telemetry line {idx} invalid traceparent: {tp!r}")
        if m.group(1) == "0" * 32 or m.group(2) == "0" * 16:
            raise AssertionError(f"telemetry line {idx} zero trace/span id: {tp!r}")
        if repo in line:
            raise AssertionError(f"telemetry line {idx} leaked repo path")
        for snippet in forbidden:
            if snippet in line:
                raise AssertionError(f"telemetry line {idx} leaked forbidden string: {snippet!r}")
        parsed.append(obj)
    return parsed


def main() -> int:
    parser = argparse.ArgumentParser(description="Independent Python 3 MCP 2026-07-28 client")
    parser.add_argument("--bin", required=True, help="Path to revctx binary")
    parser.add_argument("--repo", required=True, help="Path to synthetic git repository")
    parser.add_argument("--rev-a", required=True, help="Commit A full OID")
    parser.add_argument("--rev-b", required=True, help="Commit B full OID")
    parser.add_argument("--telemetry-stderr", action="store_true", help="Enable and verify stderr telemetry")
    args = parser.parse_args()

    client = ModernMcpClient(args.bin, args.repo, args.telemetry_stderr)
    try:
        discover_resp = client.request("server/discover", {})
        discover = assert_modern_envelope(discover_resp, "server/discover", require_private_cache=True)
        server_info = discover["_meta"][META_SERVER_INFO]

        list_resp = client.request("tools/list", {})
        tools_result = assert_modern_envelope(list_resp, "tools/list", require_private_cache=True)
        tools = [t["name"] for t in tools_result.get("tools", []) if isinstance(t, dict) and "name" in t]
        if "read_pinned_excerpt" not in tools:
            raise AssertionError(f"read_pinned_excerpt missing from tools/list: {tools}")

        pricing_resp = client.call_tool(
            "read_pinned_excerpt",
            {
                "revision": args.rev_a,
                "path": "src/pricing.ts",
                "start_line": 1,
                "end_line": 50,
                "max_bytes": 16384,
            },
        )
        pricing_res = assert_modern_envelope(pricing_resp, "pricing A", require_private_cache=False)
        if pricing_res.get("isError") is True:
            raise AssertionError(f"pricing A tool error: {pricing_res}")
        pricing = pricing_res["structuredContent"]

        legacy_resp = client.call_tool(
            "read_pinned_excerpt",
            {
                "revision": args.rev_a,
                "path": "src/legacy_tariff.ts",
                "start_line": 1,
                "end_line": 50,
                "max_bytes": 16384,
            },
        )
        legacy_res = assert_modern_envelope(legacy_resp, "legacy A", require_private_cache=False)
        if legacy_res.get("isError") is True:
            raise AssertionError(f"legacy A tool error: {legacy_res}")
        legacy = legacy_res["structuredContent"]

        trunc_resp = client.call_tool(
            "read_pinned_excerpt",
            {
                "revision": args.rev_a,
                "path": "src/pricing.ts",
                "start_line": 1,
                "end_line": 50,
                "max_bytes": 64,
            },
        )
        trunc_res = assert_modern_envelope(trunc_resp, "truncated pricing A", require_private_cache=False)
        trunc = trunc_res["structuredContent"]
        trunc_bytes = len(trunc["excerpt"].encode("utf-8"))
        if trunc["truncated"] is not True or trunc_bytes > 64 or trunc["byte_len"] != trunc_bytes:
            raise AssertionError(f"bad max_bytes clamping: {trunc}")

        trav_resp = client.call_tool(
            "read_pinned_excerpt",
            {"revision": args.rev_a, "path": "../escape"},
        )
        trav_res = assert_modern_envelope(trav_resp, "traversal refusal", require_private_cache=False)
        trav_err = extract_error_text(trav_res, "traversal refusal")
        if "invalid_path_segment" not in trav_err:
            raise AssertionError(f"expected invalid_path_segment, got: {trav_err!r}")

        env_resp = client.call_tool(
            "read_pinned_excerpt",
            {"revision": args.rev_a, "path": ".env"},
        )
        env_res = assert_modern_envelope(env_resp, "sensitive refusal", require_private_cache=False)
        env_err = extract_error_text(env_res, "sensitive refusal")
        if "sensitive_path" not in env_err:
            raise AssertionError(f"expected sensitive_path, got: {env_err!r}")

        # Cancellation isolation: send a request immediately followed by notifications/cancelled,
        # then verify a clean subsequent read returns exact Commit A pricing with zero contamination.
        cancelled_req_id = client.send_request(
            "tools/call",
            {
                "name": "read_pinned_excerpt",
                "arguments": {
                    "revision": args.rev_b,
                    "path": "src/pricing.ts",
                    "start_line": 1,
                    "end_line": 50,
                    "max_bytes": 16384,
                },
            },
        )
        client.send_cancel(cancelled_req_id, "cancel isolation probe")

        after_cancel_resp = client.call_tool(
            "read_pinned_excerpt",
            {
                "revision": args.rev_a,
                "path": "src/pricing.ts",
                "start_line": 1,
                "end_line": 50,
                "max_bytes": 16384,
            },
        )
        after_cancel_res = assert_modern_envelope(
            after_cancel_resp,
            "post-cancel read",
            require_private_cache=False,
        )
        after_cancel = after_cancel_res["structuredContent"]
        if after_cancel != pricing:
            raise AssertionError(
                f"post-cancel read drifted from clean Commit A read: {after_cancel!r} != {pricing!r}"
            )
        cancelled_response_received = cancelled_req_id in client._extra_responses

        if client.stdout_invalid_lines:
            raise AssertionError(f"stdout contained invalid JSON-RPC lines: {client.stdout_invalid_lines}")

        exit_code = client.close()
        if exit_code != 0:
            raise AssertionError(f"revctx exited with non-zero code {exit_code}")

        telemetry_count = 0
        telemetry_events: list[dict[str, Any]] = []
        if args.telemetry_stderr:
            telemetry_events = validate_telemetry_lines(
                client.stderr_lines,
                args.repo,
                ["src/pricing.ts", "src/legacy_tariff.ts", "../escape", ".env", "computeFee"],
            )
            telemetry_count = len(telemetry_events)

        summary = {
            "passed": True,
            "protocol_version": MODERN_PROTOCOL_VERSION,
            "server_info": server_info,
            "tools": tools,
            "pricing_a": pricing,
            "legacy_a": legacy,
            "truncated_bytes": trunc_bytes,
            "refusals": {
                "traversal": trav_err,
                "sensitive": env_err,
            },
            "cancel_isolation": {
                "cancelled_req_id": cancelled_req_id,
                "cancelled_response_received": cancelled_response_received,
                "post_cancel_matches_clean": True,
            },
            "stdout_frame_count": len(client.stdout_raw_lines),
            "stdout_invalid_count": len(client.stdout_invalid_lines),
            "telemetry_count": telemetry_count,
            "stderr_lines": client.stderr_lines if args.telemetry_stderr else [],
            "exit_code": exit_code,
        }
        sys.stdout.write(json.dumps(summary) + "\n")
        return 0
    except Exception as exc:
        try:
            client.close()
        except Exception:
            pass
        sys.stderr.write(f"python_mcp_client FAIL: {exc}\n")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())

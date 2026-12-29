import { spawn } from "node:child_process";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import assert from "node:assert/strict";

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcMessage {
  jsonrpc: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: JsonRpcError;
}

export interface JsonRpcResponse extends JsonRpcMessage {
  id: number | string | null;
}

export interface RequestOptions {
  modern?: boolean;
  meta?: Record<string, unknown>;
  timeoutMs?: number;
}

export interface ClientOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

interface PendingWaiter {
  resolve: (msg: JsonRpcResponse) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export const MODERN_PROTOCOL_VERSION = "2026-07-28";
export const LEGACY_PROTOCOL_VERSION = "2025-11-25";

const META_PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CLIENT_INFO = "io.modelcontextprotocol/clientInfo";

export class McpStdioClient {
  readonly child: ChildProcessWithoutNullStreams;
  readonly stdoutRawLines: string[] = [];
  readonly stdoutInvalidLines: string[] = [];
  readonly stderrLines: string[] = [];
  readonly notifications: JsonRpcMessage[] = [];
  readonly responses: JsonRpcResponse[] = [];

  private nextId = 1;
  private stdoutBuf = Buffer.alloc(0);
  private stderrBuf = Buffer.alloc(0);
  private pending = new Map<string, PendingWaiter>();
  private exitPromise: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  private closed = false;

  constructor(binaryPath: string, args: string[], opts: ClientOptions = {}) {
    this.child = spawn(binaryPath, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.exitPromise = new Promise((resolve) => {
      this.child.once("close", (code, signal) => {
        this.closed = true;
        this.flushTrailingBuffers();
        for (const [key, waiter] of this.pending.entries()) {
          clearTimeout(waiter.timer);
          waiter.reject(
            new Error(
              `MCP server exited (code=${String(code)}, signal=${String(signal)}) before answering id=${key}`,
            ),
          );
        }
        this.pending.clear();
        resolve({ code, signal });
      });
    });

    this.child.stdout.on("data", (chunk: Buffer) => {
      this.stdoutBuf = Buffer.concat([this.stdoutBuf, chunk]);
      this.drainLines("stdout");
    });

    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrBuf = Buffer.concat([this.stderrBuf, chunk]);
      this.drainLines("stderr");
    });
  }

  private drainLines(stream: "stdout" | "stderr"): void {
    const buf = stream === "stdout" ? this.stdoutBuf : this.stderrBuf;
    let start = 0;
    while (start < buf.length) {
      const nl = buf.indexOf(0x0a, start);
      if (nl === -1) {
        break;
      }
      const end = nl > start && buf[nl - 1] === 0x0d ? nl - 1 : nl;
      const line = buf.subarray(start, end).toString("utf8");
      start = nl + 1;
      if (stream === "stdout") {
        this.handleStdoutLine(line);
      } else {
        this.stderrLines.push(line);
      }
    }
    const rest = start === 0 ? buf : buf.subarray(start);
    if (stream === "stdout") {
      this.stdoutBuf = rest;
    } else {
      this.stderrBuf = rest;
    }
  }

  private flushTrailingBuffers(): void {
    if (this.stdoutBuf.length > 0) {
      const end =
        this.stdoutBuf[this.stdoutBuf.length - 1] === 0x0d
          ? this.stdoutBuf.length - 1
          : this.stdoutBuf.length;
      if (end > 0) {
        this.handleStdoutLine(this.stdoutBuf.subarray(0, end).toString("utf8"));
      }
      this.stdoutBuf = Buffer.alloc(0);
    }
    if (this.stderrBuf.length > 0) {
      const end =
        this.stderrBuf[this.stderrBuf.length - 1] === 0x0d
          ? this.stderrBuf.length - 1
          : this.stderrBuf.length;
      if (end > 0) {
        this.stderrLines.push(this.stderrBuf.subarray(0, end).toString("utf8"));
      }
      this.stderrBuf = Buffer.alloc(0);
    }
  }

  private handleStdoutLine(line: string): void {
    this.stdoutRawLines.push(line);
    if (line.length === 0) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.stdoutInvalidLines.push(line);
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      this.stdoutInvalidLines.push(line);
      return;
    }
    const msg = parsed as JsonRpcMessage;
    if (msg.jsonrpc !== "2.0") {
      this.stdoutInvalidLines.push(line);
      return;
    }
    if (msg.id !== undefined) {
      const resp = msg as JsonRpcResponse;
      this.responses.push(resp);
      const key = String(resp.id);
      const waiter = this.pending.get(key);
      if (waiter) {
        this.pending.delete(key);
        clearTimeout(waiter.timer);
        waiter.resolve(resp);
      }
    } else if (msg.method !== undefined) {
      this.notifications.push(msg);
    }
  }

  private buildMeta(opts: RequestOptions): Record<string, unknown> | undefined {
    if (!opts.modern && !opts.meta) {
      return undefined;
    }
    const meta: Record<string, unknown> = {};
    if (opts.modern) {
      meta[META_PROTOCOL_VERSION] = MODERN_PROTOCOL_VERSION;
      meta[META_CLIENT_INFO] = { name: "revctx-harness", version: "0.1.0" };
    }
    if (opts.meta) {
      Object.assign(meta, opts.meta);
    }
    return meta;
  }

  request(
    method: string,
    params?: Record<string, unknown>,
    opts: RequestOptions = {},
  ): Promise<JsonRpcResponse> {
    if (this.closed) {
      return Promise.reject(new Error(`Cannot send request '${method}': server already closed`));
    }
    const id = this.nextId++;
    const key = String(id);
    const meta = this.buildMeta(opts);
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      id,
      method,
    };
    if (params !== undefined || meta !== undefined) {
      const merged: Record<string, unknown> = params ? { ...params } : {};
      if (meta !== undefined) {
        merged._meta = meta;
      }
      payload.params = merged;
    }

    const timeoutMs = opts.timeoutMs ?? 10_000;
    return new Promise<JsonRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(key);
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for response to ${method} (id=${id})`));
      }, timeoutMs);
      this.pending.set(key, { resolve, reject, timer });
      this.sendRawLine(JSON.stringify(payload));
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const payload: Record<string, unknown> = {
      jsonrpc: "2.0",
      method,
    };
    if (params !== undefined) {
      payload.params = params;
    }
    this.sendRawLine(JSON.stringify(payload));
  }

  async initializeHandshake(protocolVersion = LEGACY_PROTOCOL_VERSION): Promise<JsonRpcResponse> {
    const resp = await this.request("initialize", {
      protocolVersion,
      capabilities: {},
      clientInfo: { name: "revctx-harness", version: "0.1.0" },
    });
    assert.equal(resp.error, undefined, `initialize failed: ${JSON.stringify(resp.error)}`);
    this.notify("notifications/initialized");
    this.assertCleanStdout();
    return resp;
  }

  async discoverModern(): Promise<JsonRpcResponse> {
    const resp = await this.request("server/discover", {}, { modern: true });
    this.assertCleanStdout();
    return resp;
  }

  async listTools(opts?: { modern?: boolean }): Promise<JsonRpcResponse> {
    const resp = await this.request("tools/list", undefined, { modern: opts?.modern });
    this.assertCleanStdout();
    return resp;
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    opts?: { modern?: boolean; meta?: Record<string, unknown>; timeoutMs?: number },
  ): Promise<JsonRpcResponse> {
    const resp = await this.request(
      "tools/call",
      { name, arguments: args },
      { modern: opts?.modern, meta: opts?.meta, timeoutMs: opts?.timeoutMs },
    );
    this.assertCleanStdout();
    return resp;
  }

  sendCancel(requestId: number | string, reason?: string): void {
    const params: Record<string, unknown> = { requestId };
    if (reason !== undefined) {
      params.reason = reason;
    }
    this.notify("notifications/cancelled", params);
  }

  sendRawLine(line: string): void {
    this.child.stdin.write(`${line}\n`, "utf8");
  }

  sendRawBytes(buf: Buffer): void {
    this.child.stdin.write(buf);
  }

  assertCleanStdout(): void {
    assert.equal(
      this.stdoutInvalidLines.length,
      0,
      `stdout contained non-JSON-RPC line(s): ${JSON.stringify(this.stdoutInvalidLines)}`,
    );
  }

  async close(timeoutMs = 5_000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (!this.closed) {
      this.child.stdin.end();
    }
    const timer = setTimeout(() => {
      if (!this.closed) {
        this.child.kill("SIGTERM");
      }
    }, timeoutMs);
    const result = await this.exitPromise;
    clearTimeout(timer);
    return result;
  }
}

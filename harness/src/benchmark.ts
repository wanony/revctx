import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { McpStdioClient } from "./mcp_client.ts";
import type { JsonRpcResponse } from "./mcp_client.ts";

interface RepoSpec {
  name: string;
  url: string;
  pinned_head: string;
  tracked_files: number;
  clone_depth: number;
}

interface TaskSpec {
  id: string;
  split: "dev" | "holdout";
  repo: string;
  commit_oid: string;
  query: string;
  expected_paths: string[];
  rationale: string;
}

interface TasksFile {
  schema_version: string;
  frozen_before_benchmark: boolean;
  description: string;
  repos: RepoSpec[];
  tasks: TaskSpec[];
}

interface PackedItem {
  path: string;
  blob_oid: string;
  start_line: number;
  end_line: number;
  score: number;
  excerpt: string;
  byte_len: number;
  truncated: boolean;
}

interface PinnedSearchResult {
  resolved_oid: string;
  query_terms: string[];
  items: PackedItem[];
  used_bytes: number;
  max_bytes: number;
  total_candidates: number;
  files_scanned: number;
  files_skipped_policy: number;
  truncated: boolean;
  source: string;
  worktree_status: string;
  hint: string;
}

type SystemName = "revctx" | "git_grep_pinned" | "budgeted_grep_wrapper";

interface TaskRunResult {
  task_id: string;
  split: "dev" | "holdout";
  repo: string;
  commit_oid: string;
  query: string;
  expected_paths: string[];
  budget_bytes: number;
  system: SystemName;
  returned_files: string[];
  recall_at_5: number;
  recall_at_byte_budget: number;
  mrr: number;
  first_hit_rank: number | null;
  cold_latency_ms: number;
  warm_latency_ms: number;
  bytes_returned: number;
  wire_bytes: number;
  raw_stdout_bytes?: number;
  used_bytes_reported?: number;
  total_candidates?: number;
  files_scanned?: number;
  files_skipped_policy?: number;
  truncated: boolean;
  timed_out: boolean;
  error: string | null;
}

interface LatencyStats {
  p50: number;
  p95: number;
  p99: number;
  mean: number;
  min: number;
  max: number;
}

interface SystemAggregate {
  task_count: number;
  error_count: number;
  timeout_count: number;
  recall_at_5: number;
  recall_at_byte_budget: number;
  mrr: number;
  cold_latency_ms: LatencyStats;
  warm_latency_ms: LatencyStats;
  avg_bytes_returned: number;
  avg_wire_bytes: number;
  peak_rss_kib_by_repo: Record<string, number | null>;
  peak_rss_kib_max: number | null;
}

interface PairwiseSummary {
  metric: "recall_at_byte_budget" | "mrr";
  baseline: SystemName;
  wins: number;
  ties: number;
  losses: number;
  win_task_ids: string[];
  tie_task_ids: string[];
  loss_task_ids: string[];
}

interface BudgetReport {
  max_bytes: number;
  max_results: number;
  by_split: {
    dev: Record<SystemName, SystemAggregate>;
    holdout: Record<SystemName, SystemAggregate>;
    all: Record<SystemName, SystemAggregate>;
  };
  pairwise: {
    all: PairwiseSummary[];
    dev: PairwiseSummary[];
    holdout: PairwiseSummary[];
  };
  runs: TaskRunResult[];
}

interface HostMetadata {
  platform: string;
  arch: string;
  cpu_model: string;
  cpu_count: number;
  total_mem_gib: number;
  os_version: string;
  blood_version: string;
  revctx_version: string;
  git_version: string;
  node_version: string;
  rss_probe_tool: string;
  rss_notes: string;
}

interface BenchmarkResults {
  schema_version: string;
  generated_at: string;
  partial_run: boolean;
  limit: number | null;
  budgets: number[];
  max_results: number;
  tolerance_tie: number;
  frozen_before_benchmark: boolean;
  task_schema_version: string;
  repos: RepoSpec[];
  repo_checks: Record<string, { tracked_files_actual: number | null; head_oid: string | null; missing_task_commits: string[] }>;
  host: HostMetadata;
  rss_probes: Record<SystemName, Record<string, { task_id: string; budget_bytes: number; peak_rss_kib: number | null; note: string }>>;
  by_budget: Record<string, BudgetReport>;
  reproduce_command: string;
}

interface CliOptions {
  limit: number | null;
  outDir: string;
  benchDir: string;
  binPath: string;
  timeoutMs: number;
}

const BUDGETS = [4096, 16384];
const MAX_RESULTS = 10;
const MAX_QUERY_TERMS = 16;
const CONTEXT_LINES = 3;
const INTERVAL_MERGE_GAP = 2;
const TIE_EPS = 1e-9;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_MATCH_LINES_PER_FILE = 40;
const SYSTEMS: SystemName[] = ["revctx", "git_grep_pinned", "budgeted_grep_wrapper"];

function parseCli(argv: string[], repoRoot: string): CliOptions {
  let limit: number | null = null;
  let outDir = path.join(repoRoot, "docs");
  let benchDir = process.env.REVCTX_BENCH_DIR ?? path.join(os.tmpdir(), "revctx-bench");
  let binPath = process.env.REVCTX_BIN ?? path.join(repoRoot, "bin", "revctx");
  let timeoutMs = DEFAULT_TIMEOUT_MS;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--limit" && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --limit value: ${argv[i]}`);
      }
      limit = n;
    } else if (arg === "--out-dir" && i + 1 < argv.length) {
      outDir = path.resolve(argv[++i]);
    } else if (arg === "--bench-dir" && i + 1 < argv.length) {
      benchDir = path.resolve(argv[++i]);
    } else if (arg === "--bin" && i + 1 < argv.length) {
      binPath = path.resolve(argv[++i]);
    } else if (arg === "--timeout-ms" && i + 1 < argv.length) {
      const n = Number.parseInt(argv[++i], 10);
      if (!Number.isFinite(n) || n <= 0) {
        throw new Error(`Invalid --timeout-ms value: ${argv[i]}`);
      }
      timeoutMs = n;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node harness/src/benchmark.ts [--limit <n>] [--out-dir <dir>] [--bench-dir <dir>] [--bin <path>] [--timeout-ms <ms>]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { limit, outDir, benchDir, binPath, timeoutMs };
}

function tryExec(cmd: string, args: string[], cwd?: string): string | null {
  try {
    return execFileSync(cmd, args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    }).trim();
  } catch {
    return null;
  }
}

function collectHostMetadata(binPath: string): HostMetadata {
  const platform = os.platform();
  let osVersion = os.release();
  if (platform === "darwin") {
    const prod = tryExec("sw_vers", ["-productName"]) ?? "macOS";
    const ver = tryExec("sw_vers", ["-productVersion"]) ?? os.release();
    const build = tryExec("sw_vers", ["-buildVersion"]);
    osVersion = build ? `${prod} ${ver} (${build})` : `${prod} ${ver}`;
  }

  const bloodCandidates = [
    path.join(os.homedir(), ".blood", "bin", "blood"),
    "blood",
  ];
  let bloodVersion = "unknown";
  for (const cand of bloodCandidates) {
    const v = tryExec(cand, ["--version"]);
    if (v) {
      bloodVersion = v;
      break;
    }
  }

  const revctxVersion = tryExec(binPath, ["--version"]) ?? "unknown";
  const gitVersion = tryExec("git", ["--version"]) ?? "unknown";
  const cpus = os.cpus();

  const rssProbeTool =
    platform === "darwin"
      ? "/usr/bin/time -l (Darwin maximum resident set size in bytes / 1024)"
      : "/usr/bin/time -v (Maximum resident set size in KiB)";

  return {
    platform,
    arch: os.arch(),
    cpu_model: cpus[0]?.model ?? "unknown",
    cpu_count: cpus.length,
    total_mem_gib: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
    os_version: osVersion,
    blood_version: bloodVersion,
    revctx_version: revctxVersion,
    git_version: gitVersion,
    node_version: process.version,
    rss_probe_tool: rssProbeTool,
    rss_notes:
      "revctx RSS is the full server process peak RSS via single-task /usr/bin/time probe per repo; git_grep_pinned RSS is the git-grep process peak RSS; budgeted_grep_wrapper RSS is the child git-grep process peak RSS (wrapper ranking/packing runs in Node).",
  };
}

function sanitizeText(text: string, repoRoot: string, benchDir: string): string {
  let out = text;
  const home = os.homedir();
  const replacements: Array<[string, string]> = [
    [benchDir, "<BENCH_DIR>"],
    [repoRoot, "<REPO_ROOT>"],
    [home, "<HOME>"],
  ];
  for (const [needle, repl] of replacements) {
    if (needle.length > 0) {
      out = out.split(needle).join(repl);
    }
  }
  out = out.replace(/\/Users\/[A-Za-z0-9._-]+/g, "<HOME>");
  return out;
}

function assertNoPersonalPaths(content: string, label: string): void {
  if (/\/Users\//.test(content)) {
    throw new Error(`${label} contains an un-sanitized /Users/ path`);
  }
}

/** Exact port of `revctx.core.tokenize_query` for fair baseline tokenization. */
function tokenizeQuery(query: string): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  const re = /[A-Za-z0-9]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(query)) !== null) {
    const tok = m[0].toLowerCase();
    if (tok.length > 0 && !seen.has(tok)) {
      seen.add(tok);
      unique.push(tok);
    }
  }
  const hasMulti = unique.some((t) => t.length >= 2);
  const out: string[] = [];
  for (const tok of unique) {
    if (out.length >= MAX_QUERY_TERMS) {
      break;
    }
    if (!hasMulti || tok.length >= 2) {
      out.push(tok);
    }
  }
  return out;
}

/** Snap byte length down so we never split a multi-byte UTF-8 sequence. */
function sliceUtf8Boundary(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) {
    return buf;
  }
  if (maxBytes <= 0) {
    return Buffer.alloc(0);
  }
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end);
}

/** Truncate line-oriented output strictly to `maxBytes`, preferring line boundaries. */
function truncateLinesToBudget(buf: Buffer, maxBytes: number): Buffer {
  if (buf.length <= maxBytes) {
    return buf;
  }
  if (maxBytes <= 0) {
    return Buffer.alloc(0);
  }
  const head = buf.subarray(0, maxBytes);
  const lastNl = head.lastIndexOf(0x0a);
  if (lastNl >= 0) {
    return buf.subarray(0, lastNl + 1);
  }
  return sliceUtf8Boundary(buf, maxBytes);
}

function parseGitGrepLine(line: string, commitOid: string): { path: string; lineNo: number } | null {
  if (line.length === 0) {
    return null;
  }
  if (line.startsWith("Binary file ")) {
    return null;
  }
  const prefix = `${commitOid}:`;
  if (!line.startsWith(prefix)) {
    return null;
  }
  const rest = line.slice(prefix.length);
  const colon1 = rest.indexOf(":");
  if (colon1 <= 0) {
    return null;
  }
  const filePath = rest.slice(0, colon1);
  const afterPath = rest.slice(colon1 + 1);
  const colon2 = afterPath.indexOf(":");
  if (colon2 <= 0) {
    return null;
  }
  const lineNoStr = afterPath.slice(0, colon2);
  if (!/^\d+$/.test(lineNoStr)) {
    return null;
  }
  return { path: filePath, lineNo: Number.parseInt(lineNoStr, 10) };
}

function runStreamingProcess(
  cmd: string,
  args: string[],
  timeoutMs: number,
  onStdoutLine?: (line: string) => void,
  keepStdoutBytes = true,
  keepStderrBytes = false,
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  rawStdoutBytes: number;
  timedOut: boolean;
  error: string | null;
}> {
  return new Promise((resolve) => {
    let stdoutChunks: Buffer[] = [];
    let stderrChunks: Buffer[] = [];
    let rawStdoutBytes = 0;
    let lineRemainder = Buffer.alloc(0);
    let timedOut = false;
    let spawnErr: string | null = null;
    let settled = false;

    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const finish = (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (onStdoutLine && lineRemainder.length > 0) {
        const end = lineRemainder[lineRemainder.length - 1] === 0x0d ? lineRemainder.length - 1 : lineRemainder.length;
        if (end > 0) {
          onStdoutLine(lineRemainder.subarray(0, end).toString("utf8"));
        }
        lineRemainder = Buffer.alloc(0);
      }
      resolve({
        code,
        signal,
        stdout: keepStdoutBytes ? Buffer.concat(stdoutChunks) : Buffer.alloc(0),
        stderr: keepStderrBytes ? Buffer.concat(stderrChunks) : Buffer.alloc(0),
        rawStdoutBytes,
        timedOut,
        error: spawnErr,
      });
    };

    child.stdout.on("data", (chunk: Buffer) => {
      rawStdoutBytes += chunk.length;
      if (keepStdoutBytes) {
        stdoutChunks.push(chunk);
      }
      if (onStdoutLine) {
        const merged = lineRemainder.length > 0 ? Buffer.concat([lineRemainder, chunk]) : chunk;
        let start = 0;
        while (start < merged.length) {
          const nl = merged.indexOf(0x0a, start);
          if (nl === -1) {
            break;
          }
          const end = nl > start && merged[nl - 1] === 0x0d ? nl - 1 : nl;
          onStdoutLine(merged.subarray(start, end).toString("utf8"));
          start = nl + 1;
        }
        lineRemainder = start === 0 ? merged : Buffer.from(merged.subarray(start));
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (keepStderrBytes) {
        stderrChunks.push(chunk);
      }
    });

    child.once("error", (err) => {
      spawnErr = err.message;
      finish(null, null);
    });

    child.once("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

function parsePeakRssKib(stderrText: string): number | null {
  if (os.platform() === "darwin") {
    const m = /^\s*(\d+)\s+maximum resident set size\s*$/m.exec(stderrText);
    if (m) {
      return Math.round(Number.parseInt(m[1], 10) / 1024);
    }
    return null;
  }
  const m = /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(stderrText);
  if (m) {
    return Number.parseInt(m[1], 10);
  }
  return null;
}

function timeArgsPrefix(): string[] {
  return os.platform() === "darwin" ? ["-l"] : ["-v"];
}

function probeGitGrepRss(cloneDir: string, queryOrTerm: string, commitOid: string, timeoutMs: number): Promise<number | null> {
  const args = [
    ...timeArgsPrefix(),
    "git",
    "-C",
    cloneDir,
    "grep",
    "-n",
    "-i",
    "-F",
    "--",
    queryOrTerm,
    commitOid,
  ];
  return runStreamingProcess("/usr/bin/time", args, timeoutMs, undefined, false, true).then((res) => {
    if (res.timedOut || res.error) {
      return null;
    }
    return parsePeakRssKib(res.stderr.toString("utf8"));
  });
}

function probeRevctxRss(
  binPath: string,
  cloneDir: string,
  commitOid: string,
  query: string,
  budgetBytes: number,
  timeoutMs: number,
): Promise<number | null> {
  return new Promise((resolve) => {
    const args = [
      ...timeArgsPrefix(),
      binPath,
      "--repo",
      cloneDir,
      "--max-bytes",
      "65536",
    ];
    const child = spawn("/usr/bin/time", args, { stdio: ["pipe", "pipe", "pipe"] });
    let stdoutBuf = Buffer.alloc(0);
    let stderrBuf = Buffer.alloc(0);
    let sentCall = false;
    let settled = false;

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, timeoutMs);

    const finish = (rss: number | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(rss);
    };

    const initMsg = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "revctx-rss-probe", version: "0.1.0" },
      },
    });
    const initializedMsg = JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    const callMsg = JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "search_pinned_context",
        arguments: {
          revision: commitOid,
          query,
          max_bytes: budgetBytes,
          max_results: MAX_RESULTS,
        },
      },
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
      const text = stdoutBuf.toString("utf8");
      const lines = text.split("\n").filter((l) => l.trim().length > 0);
      if (!sentCall && lines.length >= 1) {
        sentCall = true;
        child.stdin.write(`${initializedMsg}\n${callMsg}\n`, "utf8");
      } else if (sentCall && lines.length >= 2) {
        child.stdin.end();
      }
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf = Buffer.concat([stderrBuf, chunk]);
    });

    child.once("error", () => finish(null));
    child.once("close", () => {
      finish(parsePeakRssKib(stderrBuf.toString("utf8")));
    });

    child.stdin.write(`${initMsg}\n`, "utf8");
  });
}

function scoreRanking(returnedFiles: string[], expectedPaths: string[]): {
  recallAt5: number;
  recallAtByteBudget: number;
  mrr: number;
  firstHitRank: number | null;
} {
  if (expectedPaths.length === 0) {
    return { recallAt5: 0, recallAtByteBudget: 0, mrr: 0, firstHitRank: null };
  }
  const expectedSet = new Set(expectedPaths);
  const top5 = returnedFiles.slice(0, 5);
  const hitsAt5 = top5.filter((p) => expectedSet.has(p)).length;
  const hitsAll = returnedFiles.filter((p) => expectedSet.has(p)).length;
  let firstHitRank: number | null = null;
  for (let i = 0; i < returnedFiles.length; i++) {
    if (expectedSet.has(returnedFiles[i])) {
      firstHitRank = i + 1;
      break;
    }
  }
  return {
    recallAt5: hitsAt5 / expectedPaths.length,
    recallAtByteBudget: hitsAll / expectedPaths.length,
    mrr: firstHitRank !== null ? 1 / firstHitRank : 0,
    firstHitRank,
  };
}

function distinctInOrder(paths: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of paths) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function latencyStats(values: number[]): LatencyStats {
  if (values.length === 0) {
    return { p50: 0, p95: 0, p99: 0, mean: 0, min: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    p50: round(percentile(sorted, 50), 2),
    p95: round(percentile(sorted, 95), 2),
    p99: round(percentile(sorted, 99), 2),
    mean: round(sum / sorted.length, 2),
    min: round(sorted[0], 2),
    max: round(sorted[sorted.length - 1], 2),
  };
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

async function ensureRepoClone(
  repo: RepoSpec,
  benchDir: string,
): Promise<{ dir: string; trackedFilesActual: number | null; headOid: string | null }> {
  const dir = path.join(benchDir, repo.name);
  const gitDir = path.join(dir, ".git");
  if (!fs.existsSync(gitDir)) {
    fs.mkdirSync(benchDir, { recursive: true });
    console.log(`Cloning ${repo.name} (${repo.url}, --depth ${repo.clone_depth} --single-branch) -> ${dir}`);
    execFileSync(
      "git",
      ["clone", "--depth", String(repo.clone_depth), "--single-branch", repo.url, dir],
      { stdio: ["ignore", "inherit", "inherit"] },
    );
  }
  const headOid = tryExec("git", ["-C", dir, "rev-parse", "HEAD"]);
  const lsFiles = tryExec("git", ["-C", dir, "ls-files"]);
  const trackedFilesActual = lsFiles ? lsFiles.split("\n").filter((l) => l.length > 0).length : null;
  return { dir, trackedFilesActual, headOid };
}

async function runRevctxTask(
  binPath: string,
  cloneDir: string,
  task: TaskSpec,
  budgetBytes: number,
  timeoutMs: number,
): Promise<TaskRunResult> {
  const client = new McpStdioClient(binPath, [
    "--repo",
    cloneDir,
    "--max-bytes",
    "65536",
    "--telemetry-stderr",
  ]);
  try {
    await client.initializeHandshake();
    const t0 = performance.now();
    const coldResp: JsonRpcResponse = await client.callTool(
      "search_pinned_context",
      {
        revision: task.commit_oid,
        query: task.query,
        max_bytes: budgetBytes,
        max_results: MAX_RESULTS,
      },
      { timeoutMs },
    );
    const coldMs = performance.now() - t0;

    const coldWireLine = client.stdoutRawLines[client.stdoutRawLines.length - 1] ?? "";
    const wireBytes = Buffer.byteLength(coldWireLine, "utf8");

    if (coldResp.error) {
      throw new Error(`RPC error: ${JSON.stringify(coldResp.error)}`);
    }
    const result = coldResp.result as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: PinnedSearchResult;
    };
    if (result?.isError) {
      const msg = (result.content ?? []).map((c) => c.text ?? "").join(" ");
      throw new Error(`Tool error: ${msg}`);
    }
    const sc = result?.structuredContent;
    if (!sc || !Array.isArray(sc.items)) {
      throw new Error("Missing structuredContent.items");
    }
    if (sc.resolved_oid !== task.commit_oid) {
      throw new Error(`Cold response resolved_oid mismatch: got ${sc.resolved_oid}, expected ${task.commit_oid}`);
    }

    const t1 = performance.now();
    const warmResp: JsonRpcResponse = await client.callTool(
      "search_pinned_context",
      {
        revision: task.commit_oid,
        query: task.query,
        max_bytes: budgetBytes,
        max_results: MAX_RESULTS,
      },
      { timeoutMs },
    );
    const warmMs = performance.now() - t1;
    if (warmResp.error) {
      throw new Error(`Warm RPC error: ${JSON.stringify(warmResp.error)}`);
    }
    const warmResult = warmResp.result as {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: PinnedSearchResult;
    };
    if (warmResult?.isError) {
      const msg = (warmResult.content ?? []).map((c) => c.text ?? "").join(" ");
      throw new Error(`Warm tool error: ${msg}`);
    }
    const warmSc = warmResult?.structuredContent;
    if (!warmSc || warmSc.resolved_oid !== task.commit_oid || JSON.stringify(warmSc.items) !== JSON.stringify(sc.items)) {
      throw new Error("Warm response mismatched cold resolved_oid or item payloads");
    }

    const returnedFiles = distinctInOrder(sc.items.map((it) => it.path));
    const bytesReturned = sc.items.reduce((acc, it) => acc + Buffer.byteLength(it.excerpt, "utf8"), 0);
    const scores = scoreRanking(returnedFiles, task.expected_paths);

    return {
      task_id: task.id,
      split: task.split,
      repo: task.repo,
      commit_oid: task.commit_oid,
      query: task.query,
      expected_paths: task.expected_paths,
      budget_bytes: budgetBytes,
      system: "revctx",
      returned_files: returnedFiles,
      recall_at_5: round(scores.recallAt5, 6),
      recall_at_byte_budget: round(scores.recallAtByteBudget, 6),
      mrr: round(scores.mrr, 6),
      first_hit_rank: scores.firstHitRank,
      cold_latency_ms: round(coldMs, 2),
      warm_latency_ms: round(warmMs, 2),
      bytes_returned: bytesReturned,
      wire_bytes: wireBytes,
      used_bytes_reported: sc.used_bytes,
      total_candidates: sc.total_candidates,
      files_scanned: sc.files_scanned,
      files_skipped_policy: sc.files_skipped_policy,
      truncated: sc.truncated,
      timed_out: false,
      error: null,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const timedOut = msg.toLowerCase().includes("timed out");
    return {
      task_id: task.id,
      split: task.split,
      repo: task.repo,
      commit_oid: task.commit_oid,
      query: task.query,
      expected_paths: task.expected_paths,
      budget_bytes: budgetBytes,
      system: "revctx",
      returned_files: [],
      recall_at_5: 0,
      recall_at_byte_budget: 0,
      mrr: 0,
      first_hit_rank: null,
      cold_latency_ms: timedOut ? timeoutMs : 0,
      warm_latency_ms: 0,
      bytes_returned: 0,
      wire_bytes: 0,
      truncated: false,
      timed_out: timedOut,
      error: msg,
    };
  } finally {
    await client.close(3_000).catch(() => undefined);
  }
}

async function runGitGrepPinnedOnce(
  cloneDir: string,
  task: TaskSpec,
  budgetBytes: number,
  timeoutMs: number,
): Promise<{
  returnedFiles: string[];
  bytesReturned: number;
  rawStdoutBytes: number;
  truncated: boolean;
  elapsedMs: number;
  timedOut: boolean;
  error: string | null;
}> {
  const args = ["-C", cloneDir, "grep", "-n", "-i", "-F", "--", task.query, task.commit_oid];
  const t0 = performance.now();
  const res = await runStreamingProcess("git", args, timeoutMs, undefined, true, false);
  const elapsedMs = performance.now() - t0;

  if (res.timedOut) {
    return {
      returnedFiles: [],
      bytesReturned: 0,
      rawStdoutBytes: res.rawStdoutBytes,
      truncated: true,
      elapsedMs,
      timedOut: true,
      error: `Timed out after ${timeoutMs}ms`,
    };
  }
  if (res.error) {
    return {
      returnedFiles: [],
      bytesReturned: 0,
      rawStdoutBytes: res.rawStdoutBytes,
      truncated: false,
      elapsedMs,
      timedOut: false,
      error: res.error,
    };
  }
  if (res.code !== 0 && res.code !== 1) {
    return {
      returnedFiles: [],
      bytesReturned: 0,
      rawStdoutBytes: res.rawStdoutBytes,
      truncated: false,
      elapsedMs,
      timedOut: false,
      error: `git grep exited with code ${String(res.code)}`,
    };
  }

  const truncated = res.stdout.length > budgetBytes;
  const bounded = truncateLinesToBudget(res.stdout, budgetBytes);
  const lines = bounded.toString("utf8").split("\n");
  const files: string[] = [];
  for (const line of lines) {
    const parsed = parseGitGrepLine(line, task.commit_oid);
    if (parsed) {
      files.push(parsed.path);
    }
  }
  return {
    returnedFiles: distinctInOrder(files),
    bytesReturned: bounded.length,
    rawStdoutBytes: res.rawStdoutBytes,
    truncated,
    elapsedMs,
    timedOut: false,
    error: null,
  };
}

async function runGitGrepPinnedTask(
  cloneDir: string,
  task: TaskSpec,
  budgetBytes: number,
  timeoutMs: number,
): Promise<TaskRunResult> {
  const cold = await runGitGrepPinnedOnce(cloneDir, task, budgetBytes, timeoutMs);
  const warm = cold.timedOut
    ? cold
    : await runGitGrepPinnedOnce(cloneDir, task, budgetBytes, timeoutMs);
  const scores = scoreRanking(cold.returnedFiles, task.expected_paths);

  return {
    task_id: task.id,
    split: task.split,
    repo: task.repo,
    commit_oid: task.commit_oid,
    query: task.query,
    expected_paths: task.expected_paths,
    budget_bytes: budgetBytes,
    system: "git_grep_pinned",
    returned_files: cold.returnedFiles,
    recall_at_5: round(scores.recallAt5, 6),
    recall_at_byte_budget: round(scores.recallAtByteBudget, 6),
    mrr: round(scores.mrr, 6),
    first_hit_rank: scores.firstHitRank,
    cold_latency_ms: round(cold.elapsedMs, 2),
    warm_latency_ms: round(warm.elapsedMs, 2),
    bytes_returned: cold.bytesReturned,
    wire_bytes: cold.bytesReturned,
    raw_stdout_bytes: cold.rawStdoutBytes,
    truncated: cold.truncated,
    timed_out: cold.timedOut || warm.timedOut,
    error: cold.error ?? warm.error,
  };
}

function mergeIntervals(matchLines: number[], totalLines: number, contextLines: number, gapLines: number): Array<[number, number]> {
  if (matchLines.length === 0 || totalLines === 0) {
    return [];
  }
  const sorted = [...matchLines].sort((a, b) => a - b);
  const out: Array<[number, number]> = [];
  let curStart = Math.max(1, sorted[0] - contextLines);
  let curEnd = Math.min(totalLines, sorted[0] + contextLines);
  for (let i = 1; i < sorted.length; i++) {
    const s = Math.max(1, sorted[i] - contextLines);
    const e = Math.min(totalLines, sorted[i] + contextLines);
    if (s <= curEnd + gapLines) {
      if (e > curEnd) {
        curEnd = e;
      }
    } else {
      out.push([curStart, curEnd]);
      curStart = s;
      curEnd = e;
    }
  }
  out.push([curStart, curEnd]);
  return out;
}

async function runBudgetedGrepWrapperOnce(
  cloneDir: string,
  task: TaskSpec,
  budgetBytes: number,
  timeoutMs: number,
): Promise<{
  returnedFiles: string[];
  bytesReturned: number;
  rawCandidates: number;
  truncated: boolean;
  elapsedMs: number;
  timedOut: boolean;
  error: string | null;
}> {
  const terms = tokenizeQuery(task.query);
  const t0 = performance.now();
  const perFile = new Map<string, { terms: Set<string>; matches: number; lines: number[] }>();
  let totalRawBytes = 0;

  for (const term of terms) {
    const elapsedSoFar = performance.now() - t0;
    const remMs = Math.max(1_000, timeoutMs - elapsedSoFar);
    if (elapsedSoFar >= timeoutMs) {
      return {
        returnedFiles: [],
        bytesReturned: 0,
        rawCandidates: perFile.size,
        truncated: true,
        elapsedMs: elapsedSoFar,
        timedOut: true,
        error: `Timed out after ${timeoutMs}ms during term '${term}'`,
      };
    }

    const args = ["-C", cloneDir, "grep", "-n", "-i", "-F", "--", term, task.commit_oid];
    const res = await runStreamingProcess(
      "git",
      args,
      remMs,
      (line) => {
        const parsed = parseGitGrepLine(line, task.commit_oid);
        if (!parsed) {
          return;
        }
        let rec = perFile.get(parsed.path);
        if (!rec) {
          rec = { terms: new Set<string>(), matches: 0, lines: [] };
          perFile.set(parsed.path, rec);
        }
        rec.terms.add(term);
        rec.matches += 1;
        if (rec.lines.length < MAX_MATCH_LINES_PER_FILE) {
          rec.lines.push(parsed.lineNo);
        }
      },
      false,
      false,
    );
    totalRawBytes += res.rawStdoutBytes;

    if (res.timedOut) {
      return {
        returnedFiles: [],
        bytesReturned: 0,
        rawCandidates: perFile.size,
        truncated: true,
        elapsedMs: performance.now() - t0,
        timedOut: true,
        error: `Timed out after ${timeoutMs}ms during term '${term}'`,
      };
    }
    if (res.error) {
      return {
        returnedFiles: [],
        bytesReturned: 0,
        rawCandidates: perFile.size,
        truncated: false,
        elapsedMs: performance.now() - t0,
        timedOut: false,
        error: res.error,
      };
    }
    if (res.code !== 0 && res.code !== 1) {
      return {
        returnedFiles: [],
        bytesReturned: 0,
        rawCandidates: perFile.size,
        truncated: false,
        elapsedMs: performance.now() - t0,
        timedOut: false,
        error: `git grep exited with code ${String(res.code)} for term '${term}'`,
      };
    }
  }

  // Rank files by distinct matching terms desc, match count desc, path asc.
  const ranked = [...perFile.entries()].sort((a, b) => {
    if (b[1].terms.size !== a[1].terms.size) {
      return b[1].terms.size - a[1].terms.size;
    }
    if (b[1].matches !== a[1].matches) {
      return b[1].matches - a[1].matches;
    }
    return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  });

  // Pack ±3-line deduped windows strictly to `budgetBytes` and `MAX_RESULTS` (10).
  const returnedFiles: string[] = [];
  let usedBytes = 0;
  let truncated = ranked.length > MAX_RESULTS;
  let showErrors = 0;

  for (const [filePath, info] of ranked) {
    if (returnedFiles.length >= MAX_RESULTS) {
      truncated = true;
      break;
    }
    if (usedBytes >= budgetBytes) {
      truncated = true;
      break;
    }

    let contentBuf: Buffer;
    try {
      contentBuf = execFileSync("git", ["-C", cloneDir, "show", `${task.commit_oid}:${filePath}`], {
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 8 * 1024 * 1024,
        timeout: 15_000,
      });
    } catch {
      showErrors += 1;
      continue;
    }
    const allLines = contentBuf.toString("utf8").split("\n");
    const intervals = mergeIntervals(info.lines, allLines.length, CONTEXT_LINES, INTERVAL_MERGE_GAP);
    if (intervals.length === 0) {
      continue;
    }

    // Take the first merged ±3-line window per file (then additional windows only if budget remains)
    // so each file appears at its top window first, matching distinct-file diversity.
    const [s, e] = intervals[0];
    const snippetBuf = Buffer.from(allLines.slice(s - 1, e).join("\n"), "utf8");
    const remaining = budgetBytes - usedBytes;
    if (snippetBuf.length <= remaining) {
      usedBytes += snippetBuf.length;
      returnedFiles.push(filePath);
    } else if (returnedFiles.length === 0) {
      const clipped = sliceUtf8Boundary(snippetBuf, remaining);
      usedBytes += clipped.length;
      truncated = true;
      returnedFiles.push(filePath);
      break;
    } else {
      truncated = true;
      break;
    }
  }

  return {
    returnedFiles,
    bytesReturned: usedBytes,
    rawCandidates: ranked.length,
    truncated: truncated || totalRawBytes > budgetBytes,
    elapsedMs: performance.now() - t0,
    timedOut: false,
    error: showErrors > 0 ? `git show failed for ${showErrors} file(s)` : null,
  };
}

async function runBudgetedGrepWrapperTask(
  cloneDir: string,
  task: TaskSpec,
  budgetBytes: number,
  timeoutMs: number,
): Promise<TaskRunResult> {
  const cold = await runBudgetedGrepWrapperOnce(cloneDir, task, budgetBytes, timeoutMs);
  const warm = cold.timedOut
    ? cold
    : await runBudgetedGrepWrapperOnce(cloneDir, task, budgetBytes, timeoutMs);
  const scores = scoreRanking(cold.returnedFiles, task.expected_paths);

  return {
    task_id: task.id,
    split: task.split,
    repo: task.repo,
    commit_oid: task.commit_oid,
    query: task.query,
    expected_paths: task.expected_paths,
    budget_bytes: budgetBytes,
    system: "budgeted_grep_wrapper",
    returned_files: cold.returnedFiles,
    recall_at_5: round(scores.recallAt5, 6),
    recall_at_byte_budget: round(scores.recallAtByteBudget, 6),
    mrr: round(scores.mrr, 6),
    first_hit_rank: scores.firstHitRank,
    cold_latency_ms: round(cold.elapsedMs, 2),
    warm_latency_ms: round(warm.elapsedMs, 2),
    bytes_returned: cold.bytesReturned,
    wire_bytes: cold.bytesReturned,
    total_candidates: cold.rawCandidates,
    truncated: cold.truncated,
    timed_out: cold.timedOut || warm.timedOut,
    error: cold.error ?? warm.error,
  };
}

function aggregateRuns(
  runs: TaskRunResult[],
  rssByRepo: Record<string, number | null>,
): SystemAggregate {
  const n = runs.length;
  const r5 = n ? runs.reduce((a, r) => a + r.recall_at_5, 0) / n : 0;
  const rbb = n ? runs.reduce((a, r) => a + r.recall_at_byte_budget, 0) / n : 0;
  const mrr = n ? runs.reduce((a, r) => a + r.mrr, 0) / n : 0;
  const avgBytes = n ? runs.reduce((a, r) => a + r.bytes_returned, 0) / n : 0;
  const avgWire = n ? runs.reduce((a, r) => a + r.wire_bytes, 0) / n : 0;
  const coldValues = runs.map((r) => r.cold_latency_ms);
  const warmValues = runs.filter((r) => !r.timed_out && !r.error).map((r) => r.warm_latency_ms);
  const rssVals = Object.values(rssByRepo).filter((v): v is number => v !== null);
  const peakMax = rssVals.length > 0 ? Math.max(...rssVals) : null;

  return {
    task_count: n,
    error_count: runs.filter((r) => r.error !== null).length,
    timeout_count: runs.filter((r) => r.timed_out).length,
    recall_at_5: round(r5, 4),
    recall_at_byte_budget: round(rbb, 4),
    mrr: round(mrr, 4),
    cold_latency_ms: latencyStats(coldValues),
    warm_latency_ms: latencyStats(warmValues),
    avg_bytes_returned: round(avgBytes, 1),
    avg_wire_bytes: round(avgWire, 1),
    peak_rss_kib_by_repo: rssByRepo,
    peak_rss_kib_max: peakMax,
  };
}

function computePairwise(
  runs: TaskRunResult[],
  baseline: SystemName,
  metric: "recall_at_byte_budget" | "mrr",
): PairwiseSummary {
  const revByTask = new Map<string, TaskRunResult>();
  const baseByTask = new Map<string, TaskRunResult>();
  for (const r of runs) {
    if (r.system === "revctx") {
      revByTask.set(r.task_id, r);
    } else if (r.system === baseline) {
      baseByTask.set(r.task_id, r);
    }
  }
  const winIds: string[] = [];
  const tieIds: string[] = [];
  const lossIds: string[] = [];

  for (const [taskId, rv] of revByTask.entries()) {
    const bv = baseByTask.get(taskId);
    if (!bv) {
      continue;
    }
    const diff = rv[metric] - bv[metric];
    if (diff > TIE_EPS) {
      winIds.push(taskId);
    } else if (diff < -TIE_EPS) {
      lossIds.push(taskId);
    } else {
      tieIds.push(taskId);
    }
  }

  return {
    metric,
    baseline,
    wins: winIds.length,
    ties: tieIds.length,
    losses: lossIds.length,
    win_task_ids: winIds,
    tie_task_ids: tieIds,
    loss_task_ids: lossIds,
  };
}

function buildSplitSummary(
  runs: TaskRunResult[],
  rssMap: Record<SystemName, Record<string, number | null>>,
): Record<SystemName, SystemAggregate> {
  return {
    revctx: aggregateRuns(runs.filter((r) => r.system === "revctx"), rssMap.revctx),
    git_grep_pinned: aggregateRuns(runs.filter((r) => r.system === "git_grep_pinned"), rssMap.git_grep_pinned),
    budgeted_grep_wrapper: aggregateRuns(runs.filter((r) => r.system === "budgeted_grep_wrapper"), rssMap.budgeted_grep_wrapper),
  };
}

function fmtNum(v: number, digits = 3): string {
  return v.toFixed(digits);
}

function fmtRss(kib: number | null): string {
  return kib === null ? "n/a" : `${kib.toLocaleString("en-US")} KiB`;
}

function renderMarkdownReport(results: BenchmarkResults): string {
  const lines: string[] = [];
  lines.push("# revctx Benchmark Report (Pilot)");
  lines.push("");
  lines.push(
    "> **Pilot Disclaimer:** Pre-registered benchmark over 20 historical commit retrieval tasks (8 dev / 12 holdout) across two pinned public OSS repositories (`git/git` and `golang/go`). Compiler: Blood `0.0.24` (pre-alpha). Single-machine wall-clock measurements; OS page cache warms across sequential tool invocations on the same commit. Negative results and losses are reported verbatim.",
  );
  lines.push("");
  if (results.partial_run) {
    lines.push(`> **Partial Run Notice:** Executed with \`--limit ${String(results.limit)}\`.`);
    lines.push("");
  }

  lines.push("## Environment & Host Metadata");
  lines.push("");
  lines.push("| Field | Value |");
  lines.push("|---|---|");
  lines.push(`| Generated | \`${results.generated_at}\` |`);
  lines.push(`| OS | ${results.host.os_version} (${results.host.platform}/${results.host.arch}) |`);
  lines.push(`| CPU | ${results.host.cpu_model} (${results.host.cpu_count} cores) |`);
  lines.push(`| Memory | ${results.host.total_mem_gib} GiB |`);
  lines.push(`| Blood | \`${results.host.blood_version}\` |`);
  lines.push(`| revctx | \`${results.host.revctx_version}\` |`);
  lines.push(`| git | \`${results.host.git_version}\` |`);
  lines.push(`| node | \`${results.host.node_version}\` |`);
  lines.push(`| RSS Probe | ${results.host.rss_probe_tool} |`);
  lines.push("");
  lines.push(`Note: ${results.host.rss_notes}`);
  lines.push("");

  lines.push("## Pinned Repositories");
  lines.push("");
  lines.push("| Repo | URL | Pinned HEAD | Tracked Files (spec / actual) | Missing Task Commits |");
  lines.push("|---|---|---|---|---|");
  for (const repo of results.repos) {
    const chk = results.repo_checks[repo.name];
    const actual = chk?.tracked_files_actual ?? "n/a";
    const missing = chk?.missing_task_commits.length ? chk.missing_task_commits.join(", ") : "none";
    lines.push(`| \`${repo.name}\` | ${repo.url} | \`${repo.pinned_head}\` | ${repo.tracked_files} / ${actual} | ${missing} |`);
  }
  lines.push("");

  lines.push("## Budget & Measurement Accounting");
  lines.push("");
  lines.push("- **Byte & result units differ across systems:** `revctx` charges UTF-8 excerpt bytes (`used_bytes`) and limits returned windows to `10` (its serialized JSON-RPC wire response is reported separately in parentheses and exceeds the excerpt budget). `git_grep_pinned` charges complete stdout lines (including OID, path, line number) with no 10-result cap. `budgeted_grep_wrapper` charges snippet bytes and limits distinct files to `10` (first merged ±3-line window per file; `wire_bytes` equals snippet bytes because no JSON-RPC wrapper is serialized).");
  lines.push("- **RSS & latency caveats:** RSS figures come from a single-task `/usr/bin/time -l` probe per repo at 16 KiB (reused across budgets/splits). For `budgeted_grep_wrapper`, peak RSS covers only the first-token `git grep` subprocess and excludes Node packing and subsequent term subprocesses. `revctx` latency is measured post-`initialize`, whereas Git baselines include process startup; sequential runs allow OS page-cache warming.");
  lines.push("- **Traversal cap disclosure:** On large trees like `golang/go` (16,825 tracked files), `revctx` stops walking alphabetically once `max_total_bytes_scanned` (64 MiB), `max_entries_visited` (100,000), `max_trees_read` (20,000), or `max_files_scanned` (20,000) is reached — explaining misses in later paths such as `src/runtime/mprof.go` (`go-05`).");
  lines.push("");

  lines.push("## Reproducible Command");
  lines.push("");
  lines.push("```bash");
  lines.push(results.reproduce_command);
  lines.push("```");
  lines.push("");

  for (const budget of results.budgets) {
    const bKey = String(budget);
    const report = results.by_budget[bKey];
    if (!report) {
      continue;
    }
    const kib = budget / 1024;
    lines.push(`## Results @ ${budget} bytes (${kib} KiB), max_results=${report.max_results}`);
    lines.push("");

    for (const split of ["all", "dev", "holdout"] as const) {
      const splitData = report.by_split[split];
      lines.push(`### Split: \`${split}\` (n=${splitData.revctx.task_count})`);
      lines.push("");
      lines.push(
        "| System | Recall@5 | Recall@Budget | MRR | Cold p50/p95/p99 (ms) | Warm p50/p95/p99 (ms) | Avg Bytes (Wire) | Peak RSS Max | Errors/TO |",
      );
      lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---:|");
      for (const sys of SYSTEMS) {
        const a = splitData[sys];
        const coldStr = `${fmtNum(a.cold_latency_ms.p50, 1)} / ${fmtNum(a.cold_latency_ms.p95, 1)} / ${fmtNum(a.cold_latency_ms.p99, 1)}`;
        const warmStr = `${fmtNum(a.warm_latency_ms.p50, 1)} / ${fmtNum(a.warm_latency_ms.p95, 1)} / ${fmtNum(a.warm_latency_ms.p99, 1)}`;
        const bytesStr = `${fmtNum(a.avg_bytes_returned, 0)} (${fmtNum(a.avg_wire_bytes, 0)})`;
        lines.push(
          `| \`${sys}\` | ${fmtNum(a.recall_at_5, 3)} | ${fmtNum(a.recall_at_byte_budget, 3)} | ${fmtNum(a.mrr, 3)} | ${coldStr} | ${warmStr} | ${bytesStr} | ${fmtRss(a.peak_rss_kib_max)} | ${a.error_count}/${a.timeout_count} |`,
        );
      }
      lines.push("");
    }

    lines.push(`### Pairwise Wins / Ties / Losses (\`revctx\` vs Baselines, tol=${results.tolerance_tie})`);
    lines.push("");
    lines.push("| Baseline | Metric | Wins | Ties | Losses | Loss Task IDs | Tie Task IDs | Win Task IDs |");
    lines.push("|---|---|---:|---:|---:|---|---|---|");
    for (const pw of report.pairwise.all) {
      lines.push(
        `| \`${pw.baseline}\` | \`${pw.metric}\` | ${pw.wins} | ${pw.ties} | ${pw.losses} | ${pw.loss_task_ids.join(", ") || "—"} | ${pw.tie_task_ids.join(", ") || "—"} | ${pw.win_task_ids.join(", ") || "—"} |`,
      );
    }
    lines.push("");

    lines.push(`### Per-Task Breakdown @ ${kib} KiB`);
    lines.push("");
    lines.push(
      "| Task | Split | Repo | Query | revctx R@B / MRR / ms (B) | git_grep_pinned R@B / MRR / ms (B) | budgeted_grep_wrapper R@B / MRR / ms (B) |",
    );
    lines.push("|---|---|---|---|---|---|---|");

    const taskIds = distinctInOrder(report.runs.map((r) => r.task_id));
    for (const taskId of taskIds) {
      const rv = report.runs.find((r) => r.task_id === taskId && r.system === "revctx");
      const gp = report.runs.find((r) => r.task_id === taskId && r.system === "git_grep_pinned");
      const bg = report.runs.find((r) => r.task_id === taskId && r.system === "budgeted_grep_wrapper");
      if (!rv || !gp || !bg) {
        continue;
      }
      const fmtCell = (r: TaskRunResult) => {
        if (r.error) {
          return r.timed_out ? `TIMEOUT (${r.cold_latency_ms}ms)` : `ERR`;
        }
        return `${fmtNum(r.recall_at_byte_budget, 2)} / ${fmtNum(r.mrr, 2)} / ${fmtNum(r.cold_latency_ms, 0)} (${r.bytes_returned}B)`;
      };
      lines.push(
        `| \`${taskId}\` | ${rv.split} | ${rv.repo} | \`${rv.query}\` | ${fmtCell(rv)} | ${fmtCell(gp)} | ${fmtCell(bg)} |`,
      );
    }
    lines.push("");
  }

  lines.push("## Peak RSS Probes (per repo)");
  lines.push("");
  lines.push("| System | Repo | Probe Task | Budget | Peak RSS | Note |");
  lines.push("|---|---|---|---:|---:|---|");
  for (const sys of SYSTEMS) {
    for (const [repoName, probe] of Object.entries(results.rss_probes[sys])) {
      lines.push(
        `| \`${sys}\` | \`${repoName}\` | \`${probe.task_id}\` | ${probe.budget_bytes} | ${fmtRss(probe.peak_rss_kib)} | ${probe.note} |`,
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

async function main(): Promise<void> {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, "..", "..");
  const opts = parseCli(process.argv.slice(2), repoRoot);

  const tasksPath = path.join(repoRoot, "bench", "tasks.json");
  const tasksFile = JSON.parse(fs.readFileSync(tasksPath, "utf8")) as TasksFile;

  if (!fs.existsSync(opts.binPath)) {
    throw new Error(`revctx binary not found at ${opts.binPath}. Build it or pass --bin / REVCTX_BIN.`);
  }

  const selectedTasks = opts.limit !== null ? tasksFile.tasks.slice(0, opts.limit) : tasksFile.tasks;
  const neededRepoNames = new Set(selectedTasks.map((t) => t.repo));
  const repoMap = new Map<string, RepoSpec>();
  const cloneDirs = new Map<string, string>();
  const repoChecks: BenchmarkResults["repo_checks"] = {};

  for (const repo of tasksFile.repos) {
    repoMap.set(repo.name, repo);
    if (!neededRepoNames.has(repo.name)) {
      repoChecks[repo.name] = { tracked_files_actual: null, head_oid: null, missing_task_commits: [] };
      continue;
    }
    const { dir, trackedFilesActual, headOid } = await ensureRepoClone(repo, opts.benchDir);
    cloneDirs.set(repo.name, dir);
    const missingCommits: string[] = [];
    for (const t of selectedTasks.filter((x) => x.repo === repo.name)) {
      let ok = tryExec("git", ["-C", dir, "cat-file", "-e", `${t.commit_oid}^{commit}`]);
      if (ok === null) {
        try {
          execFileSync("git", ["-C", dir, "fetch", "--depth", "1", "origin", t.commit_oid], {
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 60_000,
          });
        } catch {
          // Recorded below and fails closed.
        }
        ok = tryExec("git", ["-C", dir, "cat-file", "-e", `${t.commit_oid}^{commit}`]);
      }
      if (ok === null) {
        missingCommits.push(t.commit_oid);
      }
    }
    if (missingCommits.length > 0) {
      throw new Error(
        `Missing frozen commit(s) in ${repo.name}: ${missingCommits.join(", ")}. Aborting benchmark.`,
      );
    }
    repoChecks[repo.name] = {
      tracked_files_actual: trackedFilesActual,
      head_oid: headOid,
      missing_task_commits: missingCommits,
    };
  }

  const host = collectHostMetadata(opts.binPath);
  console.log(`Host: ${host.os_version} (${host.cpu_model}, ${host.cpu_count} cores)`);
  console.log(`revctx: ${host.revctx_version}`);
  console.log(`Tasks: ${selectedTasks.length} (${opts.limit !== null ? `limited to ${opts.limit}` : "full suite"}), Budgets: ${BUDGETS.join(", ")} bytes`);

  // Run single-task /usr/bin/time RSS probes per repo per system.
  const rssProbes: BenchmarkResults["rss_probes"] = {
    revctx: {},
    git_grep_pinned: {},
    budgeted_grep_wrapper: {},
  };
  const rssMap: Record<SystemName, Record<string, number | null>> = {
    revctx: {},
    git_grep_pinned: {},
    budgeted_grep_wrapper: {},
  };

  for (const repoName of neededRepoNames) {
    const firstTask = selectedTasks.find((t) => t.repo === repoName);
    const cloneDir = cloneDirs.get(repoName);
    if (!firstTask || !cloneDir) {
      continue;
    }
    console.log(`RSS probe [${repoName}] via task ${firstTask.id} ...`);

    const revRss = await probeRevctxRss(opts.binPath, cloneDir, firstTask.commit_oid, firstTask.query, 16384, opts.timeoutMs);
    rssProbes.revctx[repoName] = {
      task_id: firstTask.id,
      budget_bytes: 16384,
      peak_rss_kib: revRss,
      note: "Full revctx MCP server process",
    };
    rssMap.revctx[repoName] = revRss;

    const grepRss = await probeGitGrepRss(cloneDir, firstTask.query, firstTask.commit_oid, opts.timeoutMs);
    rssProbes.git_grep_pinned[repoName] = {
      task_id: firstTask.id,
      budget_bytes: 16384,
      peak_rss_kib: grepRss,
      note: "git grep -n -i -F full query",
    };
    rssMap.git_grep_pinned[repoName] = grepRss;

    const terms = tokenizeQuery(firstTask.query);
    const probeTerm = terms[0] ?? firstTask.query;
    const wrapRss = await probeGitGrepRss(cloneDir, probeTerm, firstTask.commit_oid, opts.timeoutMs);
    rssProbes.budgeted_grep_wrapper[repoName] = {
      task_id: firstTask.id,
      budget_bytes: 16384,
      peak_rss_kib: wrapRss,
      note: `Child git grep -n -i -F for first token '${probeTerm}' (packing runs in Node)`,
    };
    rssMap.budgeted_grep_wrapper[repoName] = wrapRss;
  }

  const byBudget: Record<string, BudgetReport> = {};

  for (const budget of BUDGETS) {
    console.log(`\n=== Budget: ${budget} bytes (${budget / 1024} KiB) ===`);
    const runs: TaskRunResult[] = [];
    for (let i = 0; i < selectedTasks.length; i++) {
      const task = selectedTasks[i];
      const cloneDir = cloneDirs.get(task.repo);
      if (!cloneDir) {
        throw new Error(`Missing clone directory for repo ${task.repo}`);
      }
      process.stdout.write(`[${i + 1}/${selectedTasks.length}] ${task.id} (${task.repo}) "${task.query}" ... `);

      const rv = await runRevctxTask(opts.binPath, cloneDir, task, budget, opts.timeoutMs);
      const gp = await runGitGrepPinnedTask(cloneDir, task, budget, opts.timeoutMs);
      const bg = await runBudgetedGrepWrapperTask(cloneDir, task, budget, opts.timeoutMs);
      runs.push(rv, gp, bg);

      console.log(
        `revctx=${rv.error ? (rv.timed_out ? "TO" : "ERR") : `${rv.recall_at_byte_budget}/${rv.mrr}/${rv.cold_latency_ms}ms`} | ` +
        `grep=${gp.recall_at_byte_budget}/${gp.mrr}/${gp.cold_latency_ms}ms | ` +
        `wrap=${bg.recall_at_byte_budget}/${bg.mrr}/${bg.cold_latency_ms}ms`,
      );
    }

    const devRuns = runs.filter((r) => r.split === "dev");
    const holdoutRuns = runs.filter((r) => r.split === "holdout");
    byBudget[String(budget)] = {
      max_bytes: budget,
      max_results: MAX_RESULTS,
      by_split: {
        all: buildSplitSummary(runs, rssMap),
        dev: buildSplitSummary(devRuns, rssMap),
        holdout: buildSplitSummary(holdoutRuns, rssMap),
      },
      pairwise: {
        all: [
          computePairwise(runs, "git_grep_pinned", "recall_at_byte_budget"),
          computePairwise(runs, "git_grep_pinned", "mrr"),
          computePairwise(runs, "budgeted_grep_wrapper", "recall_at_byte_budget"),
          computePairwise(runs, "budgeted_grep_wrapper", "mrr"),
        ],
        dev: [
          computePairwise(devRuns, "git_grep_pinned", "recall_at_byte_budget"),
          computePairwise(devRuns, "git_grep_pinned", "mrr"),
          computePairwise(devRuns, "budgeted_grep_wrapper", "recall_at_byte_budget"),
          computePairwise(devRuns, "budgeted_grep_wrapper", "mrr"),
        ],
        holdout: [
          computePairwise(holdoutRuns, "git_grep_pinned", "recall_at_byte_budget"),
          computePairwise(holdoutRuns, "git_grep_pinned", "mrr"),
          computePairwise(holdoutRuns, "budgeted_grep_wrapper", "recall_at_byte_budget"),
          computePairwise(holdoutRuns, "budgeted_grep_wrapper", "mrr"),
        ],
      },
      runs,
    };
  }

  const results: BenchmarkResults = {
    schema_version: "revctx.bench.results.v1",
    generated_at: new Date().toISOString(),
    partial_run: opts.limit !== null,
    limit: opts.limit,
    budgets: BUDGETS,
    max_results: MAX_RESULTS,
    tolerance_tie: TIE_EPS,
    frozen_before_benchmark: tasksFile.frozen_before_benchmark,
    task_schema_version: tasksFile.schema_version,
    repos: tasksFile.repos,
    repo_checks: repoChecks,
    host,
    rss_probes: rssProbes,
    by_budget: byBudget,
    reproduce_command: "REVCTX_BIN=bin/revctx node harness/src/benchmark.ts --bench-dir <BENCH_DIR> --out-dir docs",
  };

  fs.mkdirSync(opts.outDir, { recursive: true });
  const jsonRaw = sanitizeText(JSON.stringify(results, null, 2), repoRoot, opts.benchDir) + "\n";
  const mdRaw = sanitizeText(renderMarkdownReport(results), repoRoot, opts.benchDir) + "\n";
  assertNoPersonalPaths(jsonRaw, "benchmark_results.json");
  assertNoPersonalPaths(mdRaw, "benchmark_report.md");

  const jsonPath = path.join(opts.outDir, "benchmark_results.json");
  const mdPath = path.join(opts.outDir, "benchmark_report.md");
  fs.writeFileSync(jsonPath, jsonRaw, "utf8");
  fs.writeFileSync(mdPath, mdRaw, "utf8");

  console.log(`\nWrote ${jsonPath}`);
  console.log(`Wrote ${mdPath}`);
}

main().catch((err: unknown) => {
  console.error("BENCHMARK FAIL:", err);
  process.exit(1);
});

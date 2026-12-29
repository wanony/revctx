import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpStdioClient } from "./mcp_client.ts";
import type { JsonRpcResponse } from "./mcp_client.ts";

interface PinnedExcerpt {
  resolved_oid: string;
  blob_oid: string;
  path: string;
  start_line: number;
  end_line: number;
  total_lines: number;
  excerpt: string;
  byte_len: number;
  truncated: boolean;
  source: string;
  worktree_status: string;
  hint: string;
}

interface PinnedSearchResult {
  resolved_oid: string;
  query_terms: string[];
  items: Array<{
    path: string;
    blob_oid: string;
    start_line: number;
    end_line: number;
    score: number;
    excerpt: string;
    byte_len: number;
    truncated: boolean;
  }>;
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

interface ToolCallResult<T> {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: T;
  isError?: boolean;
}

interface SystemAggregate {
  task_count: number;
  error_count: number;
  timeout_count: number;
  recall_at_5: number;
  recall_at_byte_budget: number;
  mrr: number;
  cold_latency_ms: { p50: number; p95: number; p99: number; mean: number };
  warm_latency_ms: { p50: number; p95: number; p99: number; mean: number };
  avg_bytes_returned: number;
  avg_wire_bytes: number;
  peak_rss_kib_max: number | null;
}

interface PairwiseSummary {
  metric: string;
  baseline: string;
  wins: number;
  ties: number;
  losses: number;
  win_task_ids: string[];
  tie_task_ids: string[];
  loss_task_ids: string[];
}

interface BenchmarkResults {
  generated_at: string;
  partial_run: boolean;
  limit: number | null;
  budgets: number[];
  repos: Array<{ name: string; pinned_head: string; tracked_files: number }>;
  host: {
    os_version: string;
    cpu_model: string;
    cpu_count: number;
    blood_version: string;
    revctx_version: string;
    git_version: string;
    node_version: string;
  };
  by_budget: Record<
    string,
    {
      max_bytes: number;
      by_split: {
        all: Record<string, SystemAggregate>;
        dev: Record<string, SystemAggregate>;
        holdout: Record<string, SystemAggregate>;
      };
      pairwise: {
        all: PairwiseSummary[];
      };
    }
  >;
}

interface CliOptions {
  binPath: string;
  resultsPath: string;
  outDir: string;
  chromePath: string;
}

const DEFAULT_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function parseCli(argv: string[], repoRoot: string): CliOptions {
  let binPath = process.env.REVCTX_BIN ?? path.join(repoRoot, "bin", "revctx");
  let resultsPath = path.join(repoRoot, "docs", "benchmark_results.json");
  let outDir = path.join(repoRoot, "docs", "screenshots");
  let chromePath = process.env.CHROME_BIN ?? DEFAULT_CHROME;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bin" && i + 1 < argv.length) {
      binPath = path.resolve(argv[++i]);
    } else if (arg === "--results" && i + 1 < argv.length) {
      resultsPath = path.resolve(argv[++i]);
    } else if (arg === "--out-dir" && i + 1 < argv.length) {
      outDir = path.resolve(argv[++i]);
    } else if (arg === "--chrome" && i + 1 < argv.length) {
      chromePath = path.resolve(argv[++i]);
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node harness/src/capture_demo.ts [--bin <path>] [--results <json>] [--out-dir <dir>] [--chrome <path>]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { binPath, resultsPath, outDir, chromePath };
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitShowExact(cwd: string, spec: string): Buffer {
  return execFileSync("git", ["show", spec], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizePaths(text: string, synthRepo: string, repoRoot: string): string {
  let out = text;
  const home = os.homedir();
  if (synthRepo) {
    out = out.split(synthRepo).join("<SYNTH_REPO>");
  }
  if (repoRoot) {
    out = out.split(repoRoot).join("<REPO_ROOT>");
  }
  if (home) {
    out = out.split(home).join("<HOME>");
  }
  out = out.replace(/\/Users\/[A-Za-z0-9._-]+/g, "<HOME>");
  return out;
}

function assertCleanHtml(html: string, label: string): void {
  if (/\/Users\//.test(html)) {
    throw new Error(`${label} HTML contains un-sanitized /Users/ path`);
  }
  const home = os.homedir();
  if (home && html.includes(home)) {
    throw new Error(`${label} HTML contains host home directory`);
  }
}

function renderHtmlToPng(
  chromePath: string,
  html: string,
  outPng: string,
  tmpDir: string,
  stem: string,
  windowSize = "1440,1080",
): void {
  assertCleanHtml(html, stem);
  const tmpHtml = path.join(tmpDir, `${stem}.html`);
  fs.writeFileSync(tmpHtml, html, "utf8");
  fs.mkdirSync(path.dirname(outPng), { recursive: true });
  execFileSync(
    chromePath,
    [
      "--headless",
      "--disable-gpu",
      `--window-size=${windowSize}`,
      "--force-device-scale-factor=2",
      "--hide-scrollbars",
      `--screenshot=${outPng}`,
      `file://${tmpHtml}`,
    ],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 30_000 },
  );
  if (!fs.existsSync(outPng) || fs.statSync(outPng).size === 0) {
    throw new Error(`Chrome failed to render ${outPng}`);
  }
}

const COMMON_CSS = `
  :root {
    --bg: #0b0f17;
    --panel: #111827;
    --panel-2: #0f1623;
    --border: #1f2937;
    --border-hi: #334155;
    --text: #e5e7eb;
    --muted: #94a3b8;
    --dim: #64748b;
    --emerald: #34d399;
    --emerald-bg: rgba(16, 185, 129, 0.12);
    --cyan: #38bdf8;
    --cyan-bg: rgba(56, 189, 248, 0.12);
    --amber: #fbbf24;
    --amber-bg: rgba(251, 191, 36, 0.12);
    --rose: #fb7185;
    --rose-bg: rgba(251, 113, 133, 0.12);
    --violet: #a78bfa;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1440px;
    height: 1080px;
    overflow: hidden;
    background: radial-gradient(circle at 12% 0%, #142033 0%, var(--bg) 42%);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .mono {
    font-family: "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace;
  }
  .page {
    padding: 24px 28px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    height: 1080px;
  }
  .header {
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    border-bottom: 1px solid var(--border);
    padding-bottom: 12px;
  }
  .title { font-size: 22px; font-weight: 700; letter-spacing: -0.02em; color: #f8fafc; }
  .subtitle { font-size: 12px; color: var(--muted); margin-top: 3px; }
  .badges { display: flex; gap: 7px; flex-wrap: wrap; justify-content: flex-end; }
  .badge {
    font-size: 11px;
    font-weight: 600;
    padding: 4px 9px;
    border-radius: 6px;
    border: 1px solid var(--border-hi);
    background: var(--panel);
    color: var(--muted);
  }
  .badge.ok { color: var(--emerald); border-color: rgba(52, 211, 153, 0.35); background: var(--emerald-bg); }
  .badge.info { color: var(--cyan); border-color: rgba(56, 189, 248, 0.35); background: var(--cyan-bg); }
  .badge.warn { color: var(--amber); border-color: rgba(251, 191, 36, 0.35); background: var(--amber-bg); }
  .badge.err { color: var(--rose); border-color: rgba(251, 113, 133, 0.35); background: var(--rose-bg); }
  .card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 13px 15px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .card-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--cyan);
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  pre {
    background: #080c13;
    border: 1px solid #1a2332;
    border-radius: 7px;
    padding: 9px 11px;
    font-size: 10.6px;
    line-height: 1.44;
    color: #dbeafe;
    overflow: hidden;
    white-space: pre-wrap;
    word-break: break-all;
  }
  .grid-2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  .grid-3 { display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 12px; }
  .kv-row { display: flex; justify-content: space-between; font-size: 11px; border-bottom: 1px dashed #1e293b; padding: 3px 0; }
  .kv-row:last-child { border-bottom: none; }
  .kv-k { color: var(--muted); }
  .kv-v { color: #f1f5f9; font-weight: 600; }
  .footer {
    margin-top: auto;
    display: flex;
    justify-content: space-between;
    font-size: 10.5px;
    color: var(--dim);
    border-top: 1px solid var(--border);
    padding-top: 8px;
  }
  table { width: 100%; border-collapse: collapse; font-size: 10.8px; }
  th {
    text-align: left;
    color: var(--muted);
    font-weight: 600;
    border-bottom: 1px solid var(--border-hi);
    padding: 5px 6px;
    font-size: 10px;
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  td {
    border-bottom: 1px solid #182231;
    padding: 5px 6px;
    color: #e2e8f0;
  }
  tr:last-child td { border-bottom: none; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
`;

interface DemoCapture {
  versionBanner: string;
  revA: string;
  revB: string;
  packFileCount: number;
  tools: string[];
  initSummary: string;
  pricingReq: string;
  pricingResp: string;
  pricingExcerpt: PinnedExcerpt;
  pricingShaActual: string;
  pricingShaOracle: string;
  legacyExcerpt: PinnedExcerpt;
  legacyShaActual: string;
  legacyShaOracle: string;
  missingInBText: string;
  searchSnippet: string | null;
  telemetryLines: string[];
  dirtyMarker: string;
  resurrectedMarker: string;
}

async function captureMcpDemo(binPath: string, repoRoot: string): Promise<DemoCapture> {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "revctx-demo-"));
  let client: McpStdioClient | undefined;

  const pricingV1 = [
    "// Tiered fee schedule retained for legacy orders.",
    "// Orders under 5000 cents incur a 150-cent handling fee to cover clearing overhead.",
    "export function computeFee(amountCents: number): number {",
    "  if (amountCents < 0) {",
    '    throw new Error("negative amount");',
    "  }",
    "  if (amountCents < 5000) {",
    "    return Math.round(amountCents * 0.03) + 150;",
    "  }",
    "  return Math.round(amountCents * 0.025);",
    "}",
    "",
  ].join("\n");

  const legacyTariffV1 = [
    "// Deleted in Commit B after regional harmonization.",
    "export function legacyTariffRate(region: string): number {",
    '  if (region === "north") {',
    "    return 0.045;",
    "  }",
    "  return 0.03;",
    "}",
    "",
  ].join("\n");

  const pricingV2 = [
    "// Simplified flat fee schedule (removed tiered handling fee).",
    "export function computeFee(amountCents: number): number {",
    "  if (amountCents < 0) {",
    '    throw new Error("negative amount");',
    "  }",
    "  return Math.round(amountCents * 0.02);",
    "}",
    "",
  ].join("\n");

  const dirtyMarker = "DIRTY_WORKTREE_MARKER_SHOULD_NEVER_LEAK";
  const resurrectedMarker = "FAKE_RESURRECTED_FILE_SHOULD_NEVER_LEAK";

  try {
    const versionBanner = execFileSync(binPath, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();

    git(tmpRepo, ["init", "-b", "main"]);
    git(tmpRepo, ["config", "user.name", "Demo User"]);
    git(tmpRepo, ["config", "user.email", "demo@example.invalid"]);
    git(tmpRepo, ["config", "commit.gpgsign", "false"]);

    fs.mkdirSync(path.join(tmpRepo, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, "src", "pricing.ts"), pricingV1, "utf8");
    fs.writeFileSync(path.join(tmpRepo, "src", "legacy_tariff.ts"), legacyTariffV1, "utf8");
    git(tmpRepo, ["add", "src/pricing.ts", "src/legacy_tariff.ts"]);
    git(tmpRepo, ["commit", "-m", "commit A: tiered computeFee and legacyTariffRate"]);
    const revA = git(tmpRepo, ["rev-parse", "HEAD"]).trim();
    const oraclePricingA = gitShowExact(tmpRepo, `${revA}:src/pricing.ts`);
    const oracleLegacyA = gitShowExact(tmpRepo, `${revA}:src/legacy_tariff.ts`);

    fs.writeFileSync(path.join(tmpRepo, "src", "pricing.ts"), pricingV2, "utf8");
    fs.rmSync(path.join(tmpRepo, "src", "legacy_tariff.ts"));
    git(tmpRepo, ["add", "-A"]);
    git(tmpRepo, ["commit", "-m", "commit B: flat computeFee and delete legacy_tariff.ts"]);
    const revB = git(tmpRepo, ["rev-parse", "HEAD"]).trim();

    // Checkout Commit B detached, stage conflicting edit, dirty unstaged edit, resurrect deleted file.
    git(tmpRepo, ["checkout", "--detach", revB]);
    fs.writeFileSync(path.join(tmpRepo, "src", "pricing.ts"), `${pricingV2}// STAGED_CONFLICT\n`, "utf8");
    git(tmpRepo, ["add", "src/pricing.ts"]);
    fs.writeFileSync(path.join(tmpRepo, "src", "pricing.ts"), `${pricingV2}// ${dirtyMarker}\n`, "utf8");
    fs.writeFileSync(path.join(tmpRepo, "src", "legacy_tariff.ts"), `// ${resurrectedMarker}\n`, "utf8");

    // Pack repository aggressively so loose objects are pruned into .pack files.
    git(tmpRepo, ["gc", "--aggressive", "--prune=now"]);
    const packDir = path.join(tmpRepo, ".git", "objects", "pack");
    const packFileCount = fs.readdirSync(packDir).filter((f) => f.endsWith(".pack")).length;

    client = new McpStdioClient(binPath, ["--repo", tmpRepo, "--telemetry-stderr"]);
    const initResp: JsonRpcResponse = await client.initializeHandshake();
    const listResp: JsonRpcResponse = await client.listTools();
    const tools = ((listResp.result as { tools: Array<{ name: string }> }).tools ?? []).map((t) => t.name);

    const pricingReqObj = {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "read_pinned_excerpt",
        arguments: { revision: revA, path: "src/pricing.ts", start_line: 1, end_line: 50, max_bytes: 16384 },
      },
    };
    const pricingResp = await client.callTool("read_pinned_excerpt", {
      revision: revA,
      path: "src/pricing.ts",
      start_line: 1,
      end_line: 50,
      max_bytes: 16384,
    });
    const pricingExcerpt = (pricingResp.result as ToolCallResult<PinnedExcerpt>).structuredContent!;
    const pricingActualBuf = Buffer.from(pricingExcerpt.excerpt, "utf8");
    assert.deepEqual(pricingActualBuf, oraclePricingA, "pricing excerpt diverged from git show oracle");

    const legacyResp = await client.callTool("read_pinned_excerpt", {
      revision: revA,
      path: "src/legacy_tariff.ts",
      start_line: 1,
      end_line: 50,
      max_bytes: 16384,
    });
    const legacyExcerpt = (legacyResp.result as ToolCallResult<PinnedExcerpt>).structuredContent!;
    const legacyActualBuf = Buffer.from(legacyExcerpt.excerpt, "utf8");
    assert.deepEqual(legacyActualBuf, oracleLegacyA, "legacy excerpt diverged from git show oracle");

    const missingInBResp = await client.callTool("read_pinned_excerpt", {
      revision: revB,
      path: "src/legacy_tariff.ts",
      start_line: 1,
      end_line: 50,
      max_bytes: 16384,
    });
    const missingInBRes = missingInBResp.result as ToolCallResult<PinnedExcerpt>;
    assert.equal(missingInBRes.isError, true, "expected path_not_found on Commit B legacy_tariff.ts");
    const missingInBText = missingInBRes.content.map((c) => c.text ?? "").join("\n");
    assert.ok(missingInBText.includes("path_not_found"), `expected path_not_found, got ${missingInBText}`);

    let searchSnippet: string | null = null;
    if (tools.includes("search_pinned_context")) {
      const sResp = await client.callTool("search_pinned_context", {
        revision: revA,
        query: "handling fee",
        max_bytes: 4096,
        max_results: 5,
      });
      const sRes = sResp.result as ToolCallResult<PinnedSearchResult>;
      if (sRes.structuredContent) {
        const sc = sRes.structuredContent;
        const compact = {
          resolved_oid: sc.resolved_oid,
          query_terms: sc.query_terms,
          used_bytes: sc.used_bytes,
          max_bytes: sc.max_bytes,
          files_scanned: sc.files_scanned,
          items: sc.items.map((it) => ({
            path: it.path,
            lines: `${it.start_line}-${it.end_line}`,
            score: it.score,
            byte_len: it.byte_len,
          })),
        };
        searchSnippet = JSON.stringify(compact, null, 2);
      }
    }

    await client.close();
    const sanitizedTelemetry = client.stderrLines.map((l) => sanitizePaths(l, tmpRepo, repoRoot));

    const pricingDisplay = {
      jsonrpc: "2.0",
      id: pricingResp.id,
      result: {
        structuredContent: {
          resolved_oid: pricingExcerpt.resolved_oid,
          blob_oid: pricingExcerpt.blob_oid,
          path: pricingExcerpt.path,
          start_line: pricingExcerpt.start_line,
          end_line: pricingExcerpt.end_line,
          total_lines: pricingExcerpt.total_lines,
          byte_len: pricingExcerpt.byte_len,
          truncated: pricingExcerpt.truncated,
          source: pricingExcerpt.source,
          worktree_status: pricingExcerpt.worktree_status,
          excerpt: pricingExcerpt.excerpt.split("\n").slice(0, 8).join("\n") + `\n  // ... (${pricingExcerpt.total_lines} lines total; full SHA-256 verified)`,
        },
      },
    };

    const initInfo = initResp.result as { protocolVersion?: string; serverInfo?: { name?: string; version?: string } };
    const initSummary = JSON.stringify({
      protocolVersion: initInfo?.protocolVersion,
      serverInfo: initInfo?.serverInfo,
      tools,
    });

    return {
      versionBanner: sanitizePaths(versionBanner, tmpRepo, repoRoot),
      revA,
      revB,
      packFileCount,
      tools,
      initSummary,
      pricingReq: sanitizePaths(JSON.stringify(pricingReqObj, null, 2), tmpRepo, repoRoot),
      pricingResp: sanitizePaths(JSON.stringify(pricingDisplay, null, 2), tmpRepo, repoRoot),
      pricingExcerpt,
      pricingShaActual: sha256Hex(pricingActualBuf),
      pricingShaOracle: sha256Hex(oraclePricingA),
      legacyExcerpt,
      legacyShaActual: sha256Hex(legacyActualBuf),
      legacyShaOracle: sha256Hex(oracleLegacyA),
      missingInBText: sanitizePaths(missingInBText, tmpRepo, repoRoot),
      searchSnippet: searchSnippet ? sanitizePaths(searchSnippet, tmpRepo, repoRoot) : null,
      telemetryLines: sanitizedTelemetry,
      dirtyMarker,
      resurrectedMarker,
    };
  } finally {
    if (client) {
      await client.close().catch(() => undefined);
    }
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
}

function buildDemoHtml(d: DemoCapture): string {
  const pricingMatch = d.pricingShaActual === d.pricingShaOracle;
  const legacyMatch = d.legacyShaActual === d.legacyShaOracle;
  const telBlock = d.telemetryLines.slice(0, 5).map((l) => escapeHtml(l)).join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>revctx MCP Pinned Excerpt Demo</title>
  <style>${COMMON_CSS}</style>
</head>
<body>
  <div class="page">
    <div class="header">
      <div>
        <div class="title">revctx — Revision-Pinned MCP Context Server Demo</div>
        <div class="subtitle mono">${escapeHtml(d.versionBanner)}</div>
      </div>
      <div class="badges">
        <span class="badge info">MCP stdio JSON-RPC 2.0</span>
        <span class="badge ok">SHA-256 == git show</span>
        <span class="badge ok">Worktree Isolated</span>
        <span class="badge warn">git gc --aggressive (${d.packFileCount} pack)</span>
      </div>
    </div>

    <div class="grid-2">
      <div class="card">
        <div class="card-title">
          <span>1. Real MCP Request — tools/call(read_pinned_excerpt)</span>
          <span class="mono" style="color:var(--muted)">&lt;SYNTH_REPO&gt;</span>
        </div>
        <pre class="mono">${escapeHtml(d.pricingReq)}</pre>
        <div class="card-title" style="margin-top:4px;">
          <span>2. Selected Structured Response (full OIDs; excerpt clipped for display)</span>
          <span style="color:var(--emerald)">committed_snapshot_only</span>
        </div>
        <pre class="mono">${escapeHtml(d.pricingResp)}</pre>
      </div>

      <div class="card">
        <div class="card-title">
          <span>3. Adversarial State &amp; Oracle Verification</span>
          <span style="color:var(--emerald)">${pricingMatch && legacyMatch ? "PASS (BYTE-EXACT)" : "MISMATCH"}</span>
        </div>
        <div style="background:#080c13;border:1px solid #1a2332;border-radius:7px;padding:9px 11px;">
          <div class="kv-row"><span class="kv-k">Active HEAD (detached checkout)</span><span class="kv-v mono">${escapeHtml(d.revB.slice(0, 12))}... (Commit B)</span></div>
          <div class="kv-row"><span class="kv-k">Target pinned revision</span><span class="kv-v mono">${escapeHtml(d.revA.slice(0, 12))}... (Commit A)</span></div>
          <div class="kv-row"><span class="kv-k">Dirty worktree mutations</span><span class="kv-v" style="color:var(--amber)">staged conflict + unstaged edit + resurrected file</span></div>
          <div class="kv-row"><span class="kv-k">Object store packed</span><span class="kv-v mono">git gc --aggressive --prune=now (${d.packFileCount} .pack)</span></div>
          <div class="kv-row"><span class="kv-k">src/pricing.ts @ A SHA-256</span><span class="kv-v mono" style="color:var(--emerald)">${d.pricingShaActual.slice(0, 16)}… == ${d.pricingShaOracle.slice(0, 16)}…</span></div>
          <div class="kv-row"><span class="kv-k">src/legacy_tariff.ts @ A SHA-256</span><span class="kv-v mono" style="color:var(--emerald)">${d.legacyShaActual.slice(0, 16)}… == ${d.legacyShaOracle.slice(0, 16)}…</span></div>
          <div class="kv-row"><span class="kv-k">Deleted file @ B (resurrected on disk)</span><span class="kv-v mono" style="color:var(--rose)">isError: true (${escapeHtml(d.missingInBText.split(":")[0] ?? d.missingInBText)})</span></div>
        </div>

        <div class="card-title" style="margin-top:4px;">
          <span>4. Developer Q&amp;A Summary</span>
          <span style="color:var(--violet)">grounded in Commit A blobs</span>
        </div>
        <div style="background:#080c13;border:1px solid #1a2332;border-radius:7px;padding:9px 11px;font-size:11px;line-height:1.45;color:#cbd5e1;">
          <div><strong style="color:#f8fafc">Q:</strong> Why did Commit A charge a 150-cent handling fee, and what did deleted <span class="mono">legacy_tariff.ts</span> return?</div>
          <div style="margin-top:5px;"><strong style="color:var(--emerald)">A:</strong> In <span class="mono">${escapeHtml(d.pricingExcerpt.resolved_oid.slice(0, 12))}</span> (<span class="mono">src/pricing.ts:${d.pricingExcerpt.start_line}-${d.pricingExcerpt.end_line}</span>, blob <span class="mono">${escapeHtml(d.pricingExcerpt.blob_oid.slice(0, 12))}</span>), orders under 5000 cents added <span class="mono">+ 150</span> cents to cover clearing overhead. Deleted <span class="mono">src/legacy_tariff.ts</span> (blob <span class="mono">${escapeHtml(d.legacyExcerpt.blob_oid.slice(0, 12))}</span>) returned <span class="mono">0.045</span> for region <span class="mono">"north"</span> and <span class="mono">0.03</span> otherwise. Dirty marker &amp; resurrected file were ignored.</div>
        </div>

        ${
          d.searchSnippet
            ? `<div class="card-title" style="margin-top:4px;"><span>5. search_pinned_context (Commit A, 4 KiB cap)</span><span style="color:var(--cyan)">deterministic rank</span></div>
               <pre class="mono" style="font-size:10px;">${escapeHtml(d.searchSnippet)}</pre>`
            : ""
        }
      </div>
    </div>

    <div class="card" style="flex:0 0 auto;">
      <div class="card-title" style="flex-direction:column;align-items:flex-start;gap:2px;">
        <span>6. Scrubbed Stderr Telemetry (JSONL — revctx.telemetry.v1, W3C traceparent, zero paths or source leaked)</span>
        <span style="color:var(--muted);font-weight:400;text-transform:none;letter-spacing:0" class="mono">init: ${escapeHtml(d.initSummary)}</span>
      </div>
      <pre class="mono" style="font-size:9.9px;line-height:1.42;color:#a7f3d0;">${telBlock}</pre>
    </div>

    <div class="footer">
      <span>Generated by harness/src/capture_demo.ts from live compiled revctx binary against ephemeral &lt;SYNTH_REPO&gt;.</span>
      <span class="mono">read-only committed Git objects • no network • no subprocess • allow_ffi is not a security sandbox</span>
    </div>
  </div>
</body>
</html>`;
}

function buildBarSvg(
  label: string,
  values: Array<{ name: string; color: string; value: number; text: string }>,
  maxVal: number,
  width = 610,
): string {
  const rowH = 22;
  const labelW = 138;
  const barAreaW = width - labelW - 64;
  const height = 22 + values.length * rowH;
  const safeMax = maxVal > 0 ? maxVal : 1;

  const rows = values
    .map((v, idx) => {
      const y = 20 + idx * rowH;
      const bw = Math.max(2, Math.round((v.value / safeMax) * barAreaW));
      return `
        <text x="0" y="${y + 12}" fill="#cbd5e1" font-size="10.5" font-family="SF Mono, Menlo, monospace">${escapeHtml(v.name)}</text>
        <rect x="${labelW}" y="${y + 2}" width="${barAreaW}" height="12" rx="3" fill="#1e293b"/>
        <rect x="${labelW}" y="${y + 2}" width="${bw}" height="12" rx="3" fill="${v.color}"/>
        <text x="${labelW + barAreaW + 6}" y="${y + 12}" fill="#f8fafc" font-size="10.5" font-weight="600" font-family="SF Mono, Menlo, monospace">${escapeHtml(v.text)}</text>
      `;
    })
    .join("");

  return `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">
    <text x="0" y="11" fill="#38bdf8" font-size="10.5" font-weight="700" font-family="-apple-system, system-ui, sans-serif">${escapeHtml(label)}</text>
    ${rows}
  </svg>`;
}

function buildBenchmarkHtml(res: BenchmarkResults): string {
  const sysMeta: Array<{ key: string; label: string; color: string }> = [
    { key: "revctx", label: "revctx", color: "#34d399" },
    { key: "git_grep_pinned", label: "git_grep_pinned", color: "#64748b" },
    { key: "budgeted_grep_wrapper", label: "budgeted_grep_wrap", color: "#38bdf8" },
  ];

  const repoSummary = res.repos
    .map((r) => `${r.name} (${r.pinned_head.slice(0, 10)}, ${r.tracked_files.toLocaleString("en-US")} files)`)
    .join(" • ");

  const budgetCards = res.budgets
    .map((b) => {
      const rep = res.by_budget[String(b)];
      if (!rep) {
        return "";
      }
      const all = rep.by_split.all;
      const maxCold = Math.max(...sysMeta.map((s) => all[s.key]?.cold_latency_ms.p50 ?? 0), 1);

      const r5Svg = buildBarSvg(
        "Recall @ 5 (all tasks)",
        sysMeta.map((s) => ({
          name: s.label,
          color: s.color,
          value: all[s.key]?.recall_at_5 ?? 0,
          text: (all[s.key]?.recall_at_5 ?? 0).toFixed(3),
        })),
        1,
      );
      const rbbSvg = buildBarSvg(
        `Recall @ ${b / 1024} KiB Byte Budget`,
        sysMeta.map((s) => ({
          name: s.label,
          color: s.color,
          value: all[s.key]?.recall_at_byte_budget ?? 0,
          text: (all[s.key]?.recall_at_byte_budget ?? 0).toFixed(3),
        })),
        1,
      );
      const mrrSvg = buildBarSvg(
        "MRR (Mean Reciprocal Rank)",
        sysMeta.map((s) => ({
          name: s.label,
          color: s.color,
          value: all[s.key]?.mrr ?? 0,
          text: (all[s.key]?.mrr ?? 0).toFixed(3),
        })),
        1,
      );
      const latSvg = buildBarSvg(
        "Cold Latency p50 (ms, lower is better)",
        sysMeta.map((s) => ({
          name: s.label,
          color: s.color,
          value: all[s.key]?.cold_latency_ms.p50 ?? 0,
          text: `${(all[s.key]?.cold_latency_ms.p50 ?? 0).toFixed(0)} ms`,
        })),
        maxCold,
      );

      const rowsHtml = sysMeta
        .map((s) => {
          const a = all[s.key];
          if (!a) return "";
          const rss = a.peak_rss_kib_max === null ? "n/a" : `${a.peak_rss_kib_max.toLocaleString("en-US")} KiB`;
          return `<tr>
            <td class="mono" style="color:${s.color};font-weight:700">${escapeHtml(s.key)}</td>
            <td class="num">${a.recall_at_5.toFixed(3)}</td>
            <td class="num">${a.recall_at_byte_budget.toFixed(3)}</td>
            <td class="num">${a.mrr.toFixed(3)}</td>
            <td class="num">${a.cold_latency_ms.p50.toFixed(0)} / ${a.cold_latency_ms.p95.toFixed(0)}</td>
            <td class="num">${a.warm_latency_ms.p50.toFixed(0)} / ${a.warm_latency_ms.p95.toFixed(0)}</td>
            <td class="num">${Math.round(a.avg_bytes_returned)} B</td>
            <td class="num">${rss}</td>
            <td class="num">${a.error_count}/${a.timeout_count}</td>
          </tr>`;
        })
        .join("");

      const pwRows = rep.pairwise.all
        .map((pw) => {
          const lossStyle = pw.losses > 0 ? "color:var(--rose);font-weight:700" : "color:var(--muted)";
          return `<tr>
            <td class="mono">${escapeHtml(pw.baseline)}</td>
            <td class="mono">${escapeHtml(pw.metric)}</td>
            <td class="num" style="color:var(--emerald);font-weight:700">${pw.wins}</td>
            <td class="num" style="color:var(--amber)">${pw.ties}</td>
            <td class="num" style="${lossStyle}">${pw.losses}</td>
            <td class="mono" style="color:var(--rose);font-size:10px">${escapeHtml(pw.loss_task_ids.join(", ") || "—")}</td>
          </tr>`;
        })
        .join("");

      return `<div class="card">
        <div class="card-title">
          <span>Byte Budget: ${b.toLocaleString("en-US")} bytes (${b / 1024} KiB) — revctx ≤10 windows • wrapper ≤10 files • grep raw lines</span>
          <span style="color:var(--muted)">dev n=${rep.by_split.dev.revctx?.task_count ?? 0} • holdout n=${rep.by_split.holdout.revctx?.task_count ?? 0} • all n=${all.revctx?.task_count ?? 0}</span>
        </div>
        <div class="grid-2" style="gap:10px;">
          <div style="background:#080c13;border:1px solid #1a2332;border-radius:7px;padding:8px 10px;display:flex;flex-direction:column;gap:8px;">
            ${r5Svg}
            ${rbbSvg}
          </div>
          <div style="background:#080c13;border:1px solid #1a2332;border-radius:7px;padding:8px 10px;display:flex;flex-direction:column;gap:8px;">
            ${mrrSvg}
            ${latSvg}
          </div>
        </div>
        <table>
          <thead>
            <tr>
              <th>System</th>
              <th class="num">R@5</th>
              <th class="num">R@Bud</th>
              <th class="num">MRR</th>
              <th class="num">Cold p50/p95</th>
              <th class="num">Warm p50/p95</th>
              <th class="num">Avg Bytes</th>
              <th class="num">Peak RSS</th>
              <th class="num">Err/TO</th>
            </tr>
          </thead>
          <tbody>${rowsHtml}</tbody>
        </table>
        <table>
          <thead>
            <tr>
              <th>Pairwise vs Baseline</th>
              <th>Metric</th>
              <th class="num">Wins</th>
              <th class="num">Ties</th>
              <th class="num">Losses</th>
              <th>Loss Task IDs (reported verbatim)</th>
            </tr>
          </thead>
          <tbody>${pwRows}</tbody>
        </table>
      </div>`;
    })
    .join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>revctx vs git grep Benchmark (Pilot)</title>
  <style>${COMMON_CSS}</style>
</head>
<body>
  <div class="page" style="gap:12px;">
    <div class="header" style="padding-bottom:10px;">
      <div>
        <div class="title">revctx vs Pinned git grep — Retrieval Benchmark (Pilot)</div>
        <div class="subtitle mono">${escapeHtml(repoSummary)}</div>
      </div>
      <div class="badges">
        <span class="badge warn">PILOT: 20 pre-registered tasks (8 dev / 12 holdout)</span>
        <span class="badge info">Blood 0.0.24 pre-alpha</span>
        ${res.partial_run ? `<span class="badge err">PARTIAL (--limit ${String(res.limit)})</span>` : ""}
      </div>
    </div>

    <div style="display:flex;flex-direction:column;gap:14px;flex:1;">
      ${budgetCards}
    </div>

    <div class="footer">
      <span class="mono">Host: ${escapeHtml(res.host.os_version)} | ${escapeHtml(res.host.cpu_model)} (${res.host.cpu_count}c) | ${escapeHtml(res.host.git_version)} | Node ${escapeHtml(res.host.node_version)}</span>
      <span>Losses &amp; negative results reported verbatim • Single-machine pilot • ${escapeHtml(res.generated_at)}</span>
    </div>
  </div>
</body>
</html>`;
}

async function main(): Promise<void> {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, "..", "..");
  const opts = parseCli(process.argv.slice(2), repoRoot);

  if (!fs.existsSync(opts.binPath)) {
    throw new Error(`revctx binary not found at ${opts.binPath}. Build it or pass --bin / REVCTX_BIN.`);
  }
  if (!fs.existsSync(opts.chromePath)) {
    throw new Error(`Google Chrome not found at ${opts.chromePath}. Pass --chrome / CHROME_BIN.`);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "revctx-render-"));
  try {
    console.log("Capturing live revctx MCP demo against synthetic 2-commit repo...");
    const demo = await captureMcpDemo(opts.binPath, repoRoot);
    const demoPng = path.join(opts.outDir, "mcp_pinned_excerpt_demo.png");
    renderHtmlToPng(opts.chromePath, buildDemoHtml(demo), demoPng, tmpDir, "mcp_pinned_excerpt_demo");
    console.log(`Rendered ${demoPng}`);

    if (fs.existsSync(opts.resultsPath)) {
      console.log(`Rendering benchmark chart from ${opts.resultsPath}...`);
      const bench = JSON.parse(fs.readFileSync(opts.resultsPath, "utf8")) as BenchmarkResults;
      const benchHtml = sanitizePaths(buildBenchmarkHtml(bench), "", repoRoot);
      const benchPng = path.join(opts.outDir, "benchmark_vs_git_grep.png");
      renderHtmlToPng(opts.chromePath, benchHtml, benchPng, tmpDir, "benchmark_vs_git_grep", "1440,1260");
      console.log(`Rendered ${benchPng}`);
    } else {
      console.log(`Skipping benchmark_vs_git_grep.png (${opts.resultsPath} not found).`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  console.error("CAPTURE DEMO FAIL:", err);
  process.exit(1);
});

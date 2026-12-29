import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  structuredContent?: PinnedExcerpt;
  isError?: boolean;
}

const TELEMETRY_KEYS = [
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
];

const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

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

function checkVersionBanner(binaryPath: string): string {
  const out = execFileSync(binaryPath, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  assert.ok(out.includes("0.0.24"), `expected --version to mention 0.0.24, got: ${out}`);
  assert.ok(out.includes("pre-alpha"), `expected --version to mention pre-alpha, got: ${out}`);
  assert.ok(
    out.includes("not a security sandbox"),
    `expected --version to mention 'not a security sandbox', got: ${out}`,
  );
  return out;
}

function parseExcerptResult(resp: JsonRpcResponse, label: string): PinnedExcerpt {
  assert.equal(resp.error, undefined, `${label} returned RPC error: ${JSON.stringify(resp.error)}`);
  const result = resp.result as ToolCallResult;
  assert.ok(result && Array.isArray(result.content), `${label} missing content array`);
  assert.notEqual(result.isError, true, `${label} returned tool error: ${JSON.stringify(result)}`);
  assert.ok(result.structuredContent, `${label} missing structuredContent`);
  return result.structuredContent;
}

function verifyFullExcerpt(
  got: PinnedExcerpt,
  expectedOid: string,
  expectedBlobOid: string,
  expectedPath: string,
  expectedBytes: Buffer,
  label: string,
): void {
  assert.match(got.resolved_oid, /^[0-9a-f]{40}$/, `${label}: resolved_oid must be 40-char hex`);
  assert.equal(got.resolved_oid, expectedOid, `${label}: resolved_oid mismatch`);
  assert.equal(got.blob_oid, expectedBlobOid, `${label}: blob_oid mismatch`);
  assert.equal(got.path, expectedPath, `${label}: path mismatch`);
  assert.equal(got.source, "committed_snapshot_only", `${label}: source mismatch`);
  assert.equal(got.worktree_status, "unknown", `${label}: worktree_status mismatch`);
  assert.equal(got.truncated, false, `${label}: expected non-truncated excerpt`);
  const gotBuf = Buffer.from(got.excerpt, "utf8");
  assert.equal(got.byte_len, gotBuf.length, `${label}: byte_len mismatch`);
  assert.deepEqual(gotBuf, expectedBytes, `${label}: excerpt bytes differ from git show`);
}

function validateTelemetry(lines: string[], repoDir: string, forbiddenSnippets: string[]): unknown[] {
  assert.ok(lines.length > 0, "expected at least one stderr telemetry JSONL line");
  const parsedEvents: unknown[] = [];
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    assert.ok(!line.includes("\r") && !line.includes("\n"), `telemetry line ${idx} has newline`);
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch (err) {
      throw new Error(`telemetry line ${idx} is not valid JSON: ${line} (${String(err)})`);
    }
    const keys = Object.keys(obj);
    assert.deepEqual(
      keys,
      TELEMETRY_KEYS,
      `telemetry line ${idx} keys mismatch: ${JSON.stringify(keys)}`,
    );
    assert.equal(obj.schema_version, "revctx.telemetry.v1");
    const tp = obj.traceparent;
    assert.equal(typeof tp, "string");
    const m = TRACEPARENT_RE.exec(tp as string);
    assert.ok(m, `telemetry line ${idx} has invalid W3C traceparent: ${String(tp)}`);
    assert.notEqual(m[1], "00000000000000000000000000000000", "trace_id must be non-zero");
    assert.notEqual(m[2], "0000000000000000", "span_id must be non-zero");

    assert.ok(!line.includes(repoDir), `telemetry line ${idx} leaked temp repo path`);
    assert.ok(!line.includes("src/pricing.ts"), `telemetry line ${idx} leaked src/pricing.ts`);
    assert.ok(!line.includes("legacy_tariff.ts"), `telemetry line ${idx} leaked legacy_tariff.ts`);
    for (const secret of forbiddenSnippets) {
      assert.ok(!line.includes(secret), `telemetry line ${idx} leaked forbidden text: ${secret}`);
    }
    parsedEvents.push(obj);
  }
  return parsedEvents;
}

async function run(): Promise<void> {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(thisDir, "..", "..");
  const binaryPath = process.env.REVCTX_BIN ?? path.join(repoRoot, "bin", "revctx");
  const captureOut = process.env.REVCTX_CAPTURE_OUT ?? path.join(os.tmpdir(), "revctx_m1_capture.json");

  const versionBanner = checkVersionBanner(binaryPath);
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "revctx-m1-"));
  let client: McpStdioClient | undefined;

  const pricingV1 = [
    "// Tiered fee schedule retained for legacy orders.",
    "// Orders under 5000 cents incur a 150-cent handling fee to cover clearing overhead.",
    "export function computeFee(amountCents: number): number {",
    "  if (amountCents < 0) {",
    "    throw new Error(\"negative amount\");",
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
    "  if (region === \"north\") {",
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
    "    throw new Error(\"negative amount\");",
    "  }",
    "  return Math.round(amountCents * 0.02);",
    "}",
    "",
  ].join("\n");

  const dirtyMarker = "DIRTY_WORKTREE_MARKER_SHOULD_NEVER_LEAK";
  const fakeResurrectedMarker = "FAKE_RESURRECTED_FILE_SHOULD_NEVER_LEAK";

  try {
    git(tmpRepo, ["init", "-b", "main"]);
    git(tmpRepo, ["config", "user.name", "Test User"]);
    git(tmpRepo, ["config", "user.email", "test@example.invalid"]);
    git(tmpRepo, ["config", "commit.gpgsign", "false"]);

    fs.mkdirSync(path.join(tmpRepo, "src"), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, "src", "pricing.ts"), pricingV1, "utf8");
    fs.writeFileSync(path.join(tmpRepo, "src", "legacy_tariff.ts"), legacyTariffV1, "utf8");
    git(tmpRepo, ["add", "src/pricing.ts", "src/legacy_tariff.ts"]);
    git(tmpRepo, ["commit", "-m", "commit A: tiered computeFee and legacyTariffRate"]);
    const revA = git(tmpRepo, ["rev-parse", "HEAD"]).trim();
    const blobPricingA = git(tmpRepo, ["rev-parse", `${revA}:src/pricing.ts`]).trim();
    const blobLegacyA = git(tmpRepo, ["rev-parse", `${revA}:src/legacy_tariff.ts`]).trim();
    const expectedPricingA = gitShowExact(tmpRepo, `${revA}:src/pricing.ts`);
    const expectedLegacyA = gitShowExact(tmpRepo, `${revA}:src/legacy_tariff.ts`);

    fs.writeFileSync(path.join(tmpRepo, "src", "pricing.ts"), pricingV2, "utf8");
    fs.rmSync(path.join(tmpRepo, "src", "legacy_tariff.ts"));
    git(tmpRepo, ["add", "-A"]);
    git(tmpRepo, ["commit", "-m", "commit B: flat computeFee and delete legacy_tariff.ts"]);
    const revB = git(tmpRepo, ["rev-parse", "HEAD"]).trim();

    // Start on Commit A for initial cold + warm reads.
    git(tmpRepo, ["checkout", "--detach", revA]);

    client = new McpStdioClient(binaryPath, ["--repo", tmpRepo, "--telemetry-stderr"]);
    const initResp = await client.initializeHandshake();
    const listResp = await client.listTools();
    assert.equal(listResp.error, undefined, `tools/list failed: ${JSON.stringify(listResp.error)}`);
    const toolsList = (listResp.result as { tools: Array<{ name: string }> }).tools;
    const toolNames = toolsList.map((t) => t.name);
    assert.ok(toolNames.includes("read_pinned_excerpt"), `missing read_pinned_excerpt: ${toolNames.join(",")}`);
    for (const name of toolNames) {
      assert.ok(
        name === "read_pinned_excerpt" || name === "search_pinned_context",
        `unexpected tool registered: ${name}`,
      );
    }

    // Step 3-4: Cold + warm reads of Commit A while HEAD == A.
    const coldPricing = parseExcerptResult(
      await client.callTool("read_pinned_excerpt", {
        revision: revA,
        path: "src/pricing.ts",
        start_line: 1,
        end_line: 50,
        max_bytes: 16384,
      }),
      "cold pricing A",
    );
    verifyFullExcerpt(coldPricing, revA, blobPricingA, "src/pricing.ts", expectedPricingA, "cold pricing A");

    const warmPricing = parseExcerptResult(
      await client.callTool("read_pinned_excerpt", {
        revision: revA,
        path: "src/pricing.ts",
        start_line: 1,
        end_line: 50,
        max_bytes: 16384,
      }),
      "warm pricing A",
    );
    verifyFullExcerpt(warmPricing, revA, blobPricingA, "src/pricing.ts", expectedPricingA, "warm pricing A");

    const legacyA1 = parseExcerptResult(
      await client.callTool("read_pinned_excerpt", {
        revision: revA,
        path: "src/legacy_tariff.ts",
        start_line: 1,
        end_line: 50,
        max_bytes: 16384,
      }),
      "legacy A (before checkout)",
    );
    verifyFullExcerpt(legacyA1, revA, blobLegacyA, "src/legacy_tariff.ts", expectedLegacyA, "legacy A (before checkout)");

    // Step 5: Checkout Commit B, stage conflicting edit, dirty unstaged edit, and resurrect deleted file.
    git(tmpRepo, ["checkout", "--detach", revB]);
    fs.writeFileSync(path.join(tmpRepo, "src", "pricing.ts"), `${pricingV2}// STAGED_CONFLICT\n`, "utf8");
    git(tmpRepo, ["add", "src/pricing.ts"]);
    fs.writeFileSync(path.join(tmpRepo, "src", "pricing.ts"), `${pricingV2}// ${dirtyMarker}\n`, "utf8");
    fs.writeFileSync(path.join(tmpRepo, "src", "legacy_tariff.ts"), `// ${fakeResurrectedMarker}\n`, "utf8");

    // Step 6: Re-read Commit A after checkout + staged/unstaged/resurrected mutations.
    const pricingAfterCheckout = parseExcerptResult(
      await client.callTool("read_pinned_excerpt", {
        revision: revA,
        path: "src/pricing.ts",
        start_line: 1,
        end_line: 50,
        max_bytes: 16384,
      }),
      "pricing A (after checkout + dirty)",
    );
    verifyFullExcerpt(
      pricingAfterCheckout,
      revA,
      blobPricingA,
      "src/pricing.ts",
      expectedPricingA,
      "pricing A (after checkout + dirty)",
    );
    assert.ok(!pricingAfterCheckout.excerpt.includes(dirtyMarker), "dirty worktree marker leaked");

    const legacyAfterCheckout = parseExcerptResult(
      await client.callTool("read_pinned_excerpt", {
        revision: revA,
        path: "src/legacy_tariff.ts",
        start_line: 1,
        end_line: 50,
        max_bytes: 16384,
      }),
      "legacy A (after checkout + resurrect)",
    );
    verifyFullExcerpt(
      legacyAfterCheckout,
      revA,
      blobLegacyA,
      "src/legacy_tariff.ts",
      expectedLegacyA,
      "legacy A (after checkout + resurrect)",
    );
    assert.ok(!legacyAfterCheckout.excerpt.includes(fakeResurrectedMarker), "resurrected file leaked");

    // Step 7: Pack repository aggressively and repeat Commit A reads.
    git(tmpRepo, ["gc", "--aggressive", "--prune=now"]);
    const packDir = path.join(tmpRepo, ".git", "objects", "pack");
    const packFiles = fs.readdirSync(packDir).filter((f) => f.endsWith(".pack"));
    assert.ok(packFiles.length >= 1, "expected at least one .pack file after git gc");

    const pricingAfterGc = parseExcerptResult(
      await client.callTool("read_pinned_excerpt", {
        revision: revA,
        path: "src/pricing.ts",
        start_line: 1,
        end_line: 50,
        max_bytes: 16384,
      }),
      "pricing A (after gc)",
    );
    verifyFullExcerpt(pricingAfterGc, revA, blobPricingA, "src/pricing.ts", expectedPricingA, "pricing A (after gc)");

    const legacyAfterGc = parseExcerptResult(
      await client.callTool("read_pinned_excerpt", {
        revision: revA,
        path: "src/legacy_tariff.ts",
        start_line: 1,
        end_line: 50,
        max_bytes: 16384,
      }),
      "legacy A (after gc)",
    );
    verifyFullExcerpt(legacyAfterGc, revA, blobLegacyA, "src/legacy_tariff.ts", expectedLegacyA, "legacy A (after gc)");

    // Step 8: Commit B must NOT fall back to the resurrected worktree file.
    const missingInBResp = await client.callTool("read_pinned_excerpt", {
      revision: revB,
      path: "src/legacy_tariff.ts",
      start_line: 1,
      end_line: 50,
      max_bytes: 16384,
    });
    assert.equal(missingInBResp.error, undefined);
    const missingInB = missingInBResp.result as ToolCallResult;
    assert.equal(missingInB.isError, true, "expected isError=true for deleted file at Commit B");
    const missingText = missingInB.content.map((c) => c.text ?? "").join("\n");
    assert.ok(missingText.includes("path_not_found"), `expected path_not_found error, got: ${missingText}`);
    assert.ok(!missingText.includes(fakeResurrectedMarker), "error leaked fake resurrected marker");

    // Step 9: Strict max_bytes truncation.
    const truncated = parseExcerptResult(
      await client.callTool("read_pinned_excerpt", {
        revision: revA,
        path: "src/pricing.ts",
        start_line: 1,
        end_line: 50,
        max_bytes: 64,
      }),
      "truncated pricing A (64B)",
    );
    assert.equal(truncated.truncated, true, "expected truncated=true for max_bytes=64");
    const truncBytes = Buffer.byteLength(truncated.excerpt, "utf8");
    assert.ok(truncBytes <= 64, `truncated excerpt exceeded 64 bytes: ${truncBytes}`);
    assert.equal(truncated.byte_len, truncBytes, "truncated byte_len mismatch");

    client.assertCleanStdout();
    const exitInfo = await client.close();
    assert.equal(exitInfo.code, 0, `expected exit code 0, got ${String(exitInfo.code)}`);

    // Step 10: Validate stderr telemetry JSONL.
    const telemetry = validateTelemetry(client.stderrLines, tmpRepo, [
      "computeFee",
      "legacyTariffRate",
      "150-cent handling fee",
      dirtyMarker,
      fakeResurrectedMarker,
    ]);

    // Step 11: Print Developer Q&A summary and write capture JSON.
    const summary = {
      scenario: "pinned_revision_survives_checkout_and_dirty_edit",
      version_banner: versionBanner,
      rev_a: revA,
      rev_b: revB,
      pack_files: packFiles,
      tools: toolNames,
      qa_demo: {
        question: "Why did Commit A charge a 150-cent handling fee on small orders, and what was the old regional tariff?",
        answer_sources: [
          {
            commit: pricingAfterGc.resolved_oid,
            blob: pricingAfterGc.blob_oid,
            path: pricingAfterGc.path,
            lines: `${pricingAfterGc.start_line}-${pricingAfterGc.end_line}`,
            source: pricingAfterGc.source,
            worktree_status: pricingAfterGc.worktree_status,
          },
          {
            commit: legacyAfterGc.resolved_oid,
            blob: legacyAfterGc.blob_oid,
            path: legacyAfterGc.path,
            lines: `${legacyAfterGc.start_line}-${legacyAfterGc.end_line}`,
            source: legacyAfterGc.source,
            worktree_status: legacyAfterGc.worktree_status,
          },
        ],
      },
      initialize_result: initResp.result,
      telemetry_count: telemetry.length,
      telemetry,
      stdout_frame_count: client.stdoutRawLines.length,
      exit: exitInfo,
    };

    fs.mkdirSync(path.dirname(captureOut), { recursive: true });
    fs.writeFileSync(captureOut, JSON.stringify(summary, null, 2), "utf8");

    console.log("PASS: pinned_revision_survives_checkout_and_dirty_edit");
    console.log(`  version: ${versionBanner}`);
    console.log(`  tools: ${toolNames.join(", ")}`);
    console.log(`  Commit A pricing: ${pricingAfterGc.path}:${pricingAfterGc.start_line}-${pricingAfterGc.end_line} @ ${pricingAfterGc.resolved_oid} (blob ${pricingAfterGc.blob_oid})`);
    console.log(`  Commit A deleted: ${legacyAfterGc.path}:${legacyAfterGc.start_line}-${legacyAfterGc.end_line} @ ${legacyAfterGc.resolved_oid} (blob ${legacyAfterGc.blob_oid})`);
    console.log(`  git gc packs: ${packFiles.length}, telemetry events: ${telemetry.length}, stdout frames: ${client.stdoutRawLines.length}`);
    console.log(`  capture: ${captureOut}`);
  } finally {
    if (client) {
      await client.close().catch(() => undefined);
    }
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
}

run().catch((err: unknown) => {
  console.error("FAIL:", err);
  process.exit(1);
});

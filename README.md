# revctx — Revision-Pinned Repository Context MCP Server

A narrow, read-only **Model Context Protocol (MCP)** stdio server written in **Blood `0.0.24`** that serves bounded, line-indexed code excerpts and deterministic ranked context strictly from **immutable committed Git objects** (`pkg/git` + `pkg/mcp/stdio`) — with zero shell-outs, zero `HEAD`/worktree fallback, zero network capability, and zero process capability in production.

AI coding agents and review assistants querying a live working tree suffer from TOCTOU drift: answers silently mix uncommitted edits, switched branches, or path-only caches. `revctx` resolves the requested `revision` **once** to a full commit OID (40-char SHA-1 or 64-char SHA-256), reads only from that commit's immutable tree and blob objects inside `.git/objects/`, and stamps every citation with exact `resolved_oid`, `blob_oid`, `start_line`, `end_line`, `source: "committed_snapshot_only"`, `worktree_status: "unknown"`, and truncation metadata (`truncated`, `hint`).

> **Pre-Alpha, Non-Sandbox & Non-Uniqueness Notice**
> - **Blood `0.0.24` is early pre-alpha**: no backward-compatibility guarantee before `1.0`, known ownership-checker gaps, and unaudited cryptography/TLS (`std.crypto`, `std.hash` BLAKE3, `pkg/tls`, etc.).
> - **`allow_ffi: true` is NOT a security sandbox**: transitive dependencies `pkg/diff` and `pkg/walk` carry `allow_ffi: true` (see [docs/security.md](docs/security.md)). Do not deploy `revctx` as a hardened multi-tenant perimeter or enterprise security boundary.
> - **No uniqueness claim**: `revctx` reuses upstream Blood packages (`pkg/git`, `pkg/mcp`, `pkg/mcp/stdio`, `pkg/fuzzy`, `pkg/verify`, `std.log.SpanContext`) and builds on established Git and MCP patterns (see [docs/precedents.md](docs/precedents.md)).
> - **Platform scope**: verified on macOS `arm64` (Apple M1 Pro, Blood `0.0.24`, Git `2.55.0`, Node `v24.18.0`). Linux parity was not executed here.

## Architecture & Data Flow

![revctx architecture and capability boundaries](docs/diagrams/revctx-architecture.svg)

*Standalone diagram source: [docs/diagrams/revctx-architecture.svg](docs/diagrams/revctx-architecture.svg) (self-contained SVG rendered cleanly on both light and dark themes).*

Core data-flow guarantees:

1. **Immutable Git object pin:** Full-width hex commit OIDs bypass ref lookup via `git.Oid.try_from_hex` (preventing ref-name shadowing). Pack-reload retries retain the resolved immutable `commit_oid` and never re-resolve a mutable ref name or fall back to `HEAD`/working tree files.
2. **Pure zero-capability core:** Path filtering, secret heuristics, exact-span UTF-8 line slicing, query tokenization, deterministic ranking, deduplication, and byte-budget packing live in `revctx.core` (`caps: []`) with zero I/O, clock, or randomness.
3. **Compile-time capability isolation:** Production packages declare zero `.Net` and zero `.Process` capabilities. Transitive `allow_ffi: true` grants (`["git", "diff"]` and `["git", "walk"]`, 0 C sources, 0 libs) are pinned in [workspace.blood](workspace.blood) and [package.lock](package.lock) (`https://github.com/anomalyco/blood.git` at `refs/tags/v0.0.24`, `41b020de0f8213cccfbd1d538d937ca0eb4b9c1a`).
4. **Strict stdout/stderr separation:** `mcp.stdio.Runner` writes only framed JSON-RPC responses to stdout (`SIGPIPE`-safe). Optional telemetry (`--telemetry-stderr`, off by default) emits exactly 12 allowlisted JSONL fields to stderr with zero paths, queries, or excerpts.

### Packages & Capabilities

| Package | Production `caps` | `test_caps` | Role |
|---|---|---|---|
| `revctx.core` | `[]` | `[]` | Path/revision/blob policy filter, exact-span UTF-8 excerpt slicer, `std.BTreeMap` `SnapshotRouter` (256 cap), tokenizer, scorer, dedupe, and hard byte-budget packer (`pkg/fuzzy` dep; `pkg/verify` test-only). |
| `revctx.metrics` | `[]` | `[]` | Allowlisted JSONL telemetry encoder over `std.log.SpanContext` (12 fields only; W3C `traceparent`). |
| `revctx.gitstore` | `[.Env, .Fs]` | `[.Env, .Fs, .Process]` | Read-only immutable Git object reader (`pkg/git`). `.Env` is for `pkg/walk` manifest monotonicity; `.Process` is **test-only** for `git show` differential tests. |
| `revctx.server` | `[.Stdio, .Fs, .Env, .Clock]` | `[]` | `pkg/mcp` + `pkg/mcp/stdio` server (`CachePolicy.Scope.Private`, default inbound frame cap 256 KiB / ceiling 1 MiB) exposing strictly two read-only tools. |

### MCP Tool Surface

| Tool | Required Inputs (Optional) | Returned Citation Fields | Hard Caps |
|---|---|---|---|
| `read_pinned_excerpt` | `revision`, `path` (`start_line`, `end_line`, `max_bytes`) | `resolved_oid`, `blob_oid`, `path`, `start_line`, `end_line`, `total_lines`, `excerpt`, `byte_len`, `truncated`, `source`, `worktree_status`, `hint` | `--max-bytes` default `16,384` (`1..=65,536`); `--max-lines` default `200` (`1..=400`); returned blob cap `1 MiB` |
| `search_pinned_context` | `revision`, `query` (`max_bytes`, `max_results`) | `resolved_oid`, `query_terms`, ranked `items[]` (`path`, `blob_oid`, `start_line`, `end_line`, `score`, `excerpt`, `byte_len`, `truncated`), `used_bytes`, `max_bytes`, `total_candidates`, `files_scanned`, `files_skipped_policy`, `truncated`, `source`, `worktree_status`, `hint` | `max_results` default `10` (`1..=20`); walk caps `64 MiB` / `20,000` files / `20,000` trees / `100,000` entries / depth `64` |

## Real Stdio MCP Demo

Captured live from the compiled `revctx` binary against an ephemeral two-commit synthetic repository. After reading Commit A (`src/pricing.ts` and `src/legacy_tariff.ts`), the test detaches `HEAD` to Commit B, applies conflicting staged/unstaged dirty edits, resurrects the deleted file on disk, and runs `git gc --aggressive --prune=now` so objects are packed. Commit A reads remain byte-exact against `git show`, while Commit B fails closed with `path_not_found` for the deleted file despite its resurrected worktree copy.

![Real MCP pinned excerpt demo](docs/screenshots/mcp_pinned_excerpt_demo.png)

### Companion Integrated Demo (`revctx` × `Agent Chaos Lab`)

An offline, MIT-licensed companion repository — [wanony/agent-chaos-revctx-demo](https://github.com/wanony/agent-chaos-revctx-demo) (commit `44b4951`, [v0.1.0-demo release](https://github.com/wanony/agent-chaos-revctx-demo/releases/tag/v0.1.0-demo), [23s walkthrough MP4](https://github.com/wanony/agent-chaos-revctx-demo/releases/download/v0.1.0-demo/revctx-agent-chaos-lab-demo-walkthrough.mp4)) — exercises this published `revctx` server alongside `wanony/agent-chaos-lab` on a synthetic Python repository. **Real executions vs. scripted fixture:** `revctx` stdio MCP queries (`search_pinned_context`, `read_pinned_excerpt`), `unittest` runs via `run-junit`, and `chaos.gate` evaluations execute live (confirming pinned OID/blob isolation across dirty edits and fail-closed `repo_root_mismatch` on a linked worktree); the secondary `scripted-review` (`scripted-fixture`) receipt is a scripted synthetic fixture and does not represent independent human or agent code review.

## Pre-Registered Benchmark Pilot (`revctx` vs `git grep`)

[bench/tasks.json](bench/tasks.json) froze **20 historical commit retrieval tasks** (8 `dev` / 12 `holdout`) across two pinned public OSS clones **before** running or tuning retrieval:

- `git/git` (`b8df996a24`, 4,882 tracked files)
- `golang/go` (`40642cd90d`, 16,825 tracked files)

All three systems ran under nominal **4 KiB** and **16 KiB** budgets (`0` errors, `0` timeouts, Apple M1 Pro 8c, 16 GiB RAM). Full per-task tables, split breakdowns, and methodology are in [docs/benchmark_report.md](docs/benchmark_report.md), [docs/benchmark_results.json](docs/benchmark_results.json), and [docs/evidence_summary.json](docs/evidence_summary.json).

| Budget | System | Recall@5 | Recall@Budget | MRR | Cold p50 (ms) | Peak RSS Max* | Pairwise vs `revctx` (R@Budget) |
|---|---|---:|---:|---:|---:|---:|---|
| **4 KiB** | `revctx` | 0.375 | 0.375 | 0.342 | 614.4 | 35,776 KiB (34.9 MiB) | — |
| **4 KiB** | `git_grep_pinned` | 0.150 | 0.150 | 0.150 | **65.1** | 94,752 KiB (92.5 MiB) | `revctx`: **6W / 12T / 2L** |
| **4 KiB** | `budgeted_grep_wrapper` | **0.575** | **0.600** | **0.454** | 405.2 | 95,520 KiB (93.3 MiB) | `revctx`: **4W / 6T / 10L** (loss) |
| **16 KiB** | `revctx` | **0.575** | 0.575 | 0.421 | 607.8 | 35,776 KiB (34.9 MiB) | — |
| **16 KiB** | `git_grep_pinned` | 0.150 | 0.150 | 0.150 | **66.5** | 94,752 KiB (92.5 MiB) | `revctx`: **10W / 9T / 1L** |
| **16 KiB** | `budgeted_grep_wrapper` | **0.575** | **0.625** | **0.454** | 389.7 | 95,520 KiB (93.3 MiB) | `revctx`: **5W / 9T / 6L** (loss) |

*Peak RSS Max and accounting caveats:*
- **Different units per system:** `revctx` caps `used_bytes` across ≤10 excerpt windows (full serialized JSON-RPC wire responses average `9,290 B` at 4 KiB and `29,458 B` at 16 KiB). `budgeted_grep_wrapper` caps snippet bytes across ≤10 distinct files (1 merged ±3-line window per file). `git_grep_pinned` caps complete raw stdout lines with no 10-result limit.
- **RSS & latency scope:** RSS values come from single-task `/usr/bin/time -l` probes at 16 KiB per repo (`revctx` measures the full server process; `budgeted_grep_wrapper` measures only the first-token `git grep` subprocess, excluding Node packing and subsequent term runs). `revctx` latency is measured post-`initialize`, whereas Git baselines include process startup. OS page cache warms across sequential runs.

**Honest negative result (losses reported verbatim):** Across all 20 tasks, `revctx` beat literal fixed-string `git_grep_pinned` (`10W / 9T / 1L` at 16 KiB; `6W / 12T / 2L` at 4 KiB) and stayed at `34.9 MiB` peak RSS vs `92.5 MiB` for `git_grep_pinned` on `golang/go` in sampled probes. However, it **lost overall** to the tokenized `budgeted_grep_wrapper` at both budgets (`4W/6T/10L` at 4 KiB; `5W/9T/6L` at 16 KiB) and was slower than both baselines (`~608–614 ms` vs `~65–67 ms` for `git grep` and `~390–405 ms` for the wrapper). On `golang/go` (16,825 files), the fixed 64 MiB byte-scan limit stops alphabetical traversal after **6,407 eligible files** — before reaching later paths such as `src/runtime/mprof.go`, explaining why exact symbol `go-05` (`pprof_memProfileInternal`) was missed. No ranking weights were tuned after viewing holdout results.

![Benchmark comparison vs git grep](docs/screenshots/benchmark_vs_git_grep.png)

## Reproducible Quickstart & Verification

Prerequisites: **Blood `0.0.24`** (`blood` on `PATH`, pinned offline via [workspace.blood](workspace.blood) and [package.lock](package.lock)), **Node `24+`** (runs `.ts` natively with zero npm dependencies), **Python `3`**, and **`git`**.

```bash
# 1. Frozen check, unit/verify/differential tests, lint, and release binary build
blood check --frozen && blood test --show-output --frozen && blood lint && blood build revctx.server.main -o bin/revctx --frozen

# 2. Live stdio MCP end-to-end, hostile/canary, manifest audit, and 2-client interop tests
node harness/src/test_milestone1.ts && node harness/src/test_security_and_interop.ts

# 3. Inspect CLI disclosure banner or launch against any local Git repository
./bin/revctx --version && ./bin/revctx --repo . --telemetry-stderr

# 4. (Optional) Re-run the 20-task pilot benchmark against local clones of git/git and golang/go
REVCTX_BIN=bin/revctx node harness/src/benchmark.ts --bench-dir <BENCH_DIR> --out-dir docs
```

### Verification Matrix

| Gate | Command | Result | What It Verifies |
|---|---|---|---|
| Type & capability check | `blood check --frozen` | `ok: check` | Zero errors across all 4 packages pinned to Blood `0.0.24` (`#e480e909`). |
| Blood test suite | `blood test --show-output --frozen` | `38/38 passed` | `pkg/verify` Model A proof + real `SnapshotRouter` conformance (4/4 SUT + 4/4 model mutants caught), `git show` differential tests (loose/packed/rename/dirty/unsupported extensions), B1 OID shadowing, B2 alternates/symlink escapes, H1 truncated `end_line`, H4 traversal cap & PEM bound. |
| Static lint | `blood lint` | `0 findings` | Clean across all packages. |
| Milestone 1 stdio oracle | `node harness/src/test_milestone1.ts` | `PASS (1/1)` | Commit A excerpts survive detached Commit B checkout, dirty edits, resurrected deleted file, and `git gc` pack; byte-exact vs `git show`. |
| Security & interop | `node harness/src/test_security_and_interop.ts` | `PASS (4/4)` | Hostile/canary (`28` checks), capability & exact per-dep FFI manifest audit (`46` checks), 2-client interop & cancel isolation (`5` checks: Node 24 TS `2025-11-25` + Python 3 `2026-07-28`), telemetry privacy & `traceparent` (`32` checks). |

## Trust Boundary & Known Limitations

Full threat model and refusal inventory: [docs/security.md](docs/security.md).

- **Pre-alpha toolchain & unaudited crypto:** Blood `0.0.24` has no pre-1.0 compatibility guarantee and unaudited crypto/TLS (not used by `revctx`, which has zero `.Net` or `.Process` caps).
- **Non-sandboxed transitive FFI:** `git -> diff` and `git -> walk` carry `allow_ffi: true` (0 C sources, 0 libs); treat the server process as unsandboxed local code.
- **Packed-delta 64 MiB upstream ceiling:** `revctx` enforces `max_blob_bytes` (default `1 MiB`) on returned blobs, and loose/non-delta packed headers reject oversized blobs pre-inflation. However, locked upstream `pkg/git` (`v0.0.24`) keeps `Store.packs` private at `64 MiB` and reconstructs packed delta chains up to `64 MiB` inside `pack.Set.read_header` before returning size.
- **Fail-closed filters (not exhaustive DLP):** Rejects path traversal, `.git`, sensitive filenames/dirs (including trailing ASCII spaces/dots like `.env.`), `objects/info/alternates`, symlinks, gitlinks, `repositoryformatversion >= 2`, unknown v1 `extensions.*`, `multi-pack-index`, `reftable`, split-index (`link`), sparse-dir (`sdir`), leading-8 KiB NUL/binary blobs, and PEM/`AKIA`/`ghp_`/`sk-`/`CANARY_SECRET_` heuristics. Substring heuristics are defense-in-depth, not exhaustive secret detection; concurrent out-of-band filesystem swaps and local `.git/objects` tampering remain outside scope.
- **Synchronous cancellation:** Because requests execute on a single synchronous thread, `notifications/cancelled` guarantees **post-cancellation isolation**, not mid-scan preemption.
- **Unknown tool reflection:** Upstream `pkg/mcp` echoes unknown tool names back to the same caller in `-32602` error responses (never emitted to stderr telemetry).
- **Static single-repo lexical ceiling:** Serves one `--repo` root with no watcher, multi-repo index, or Tree-sitter AST graph (`.bstb` grammar tables are absent in Blood `v0.0.24`). Non-UTF-8 Git filenames are converted lossily by upstream `pkg/git`.
- **Platform verification:** Executed on macOS `arm64` only.

## Source Attribution, Authorship & Core Exercise

- **Upstream & precedents:** All 8 locked packages pin to `https://github.com/anomalyco/blood.git` (`refs/tags/v0.0.24`, `41b020de0f8213cccfbd1d538d937ca0eb4b9c1a`). Reused packages and adjacent tooling (`BloodDB`, `gitui`, `ripgrep`, Repomix, Serena, Zoekt) are documented in [docs/precedents.md](docs/precedents.md) without claiming uniqueness.
- **Honest authorship:** This prototype was built with **AI-agent assistance** (orchestrated implementation, testing, and documentation drafts) and independently reviewed prior to release candidacy. Authorship is not misattributed.
- **Hands-on core exercise:** The pure ranking, deduplication, and byte-budget packing module ([packages/core/rank_pack.blood](packages/core/rank_pack.blood), `caps: []`) is isolated with explicit invariants in [docs/core_exercise.md](docs/core_exercise.md) so a developer can re-implement `rank_and_pack` from scratch and test changes directly against `rank_pack_tests.blood` and the frozen benchmark.

## Repository Map & License

| Path | Contents |
|---|---|
| `packages/{core,metrics,gitstore,server}/` | Blood `0.0.24` workspace members, unit tests, `pkg/verify` Model A, and `git show` differential tests. |
| `harness/src/` | Zero-dependency Node 24 TS & Python 3 stdio MCP clients, Milestone 1 oracle test, security/interop/manifest audit, benchmark runner, and screenshot generator. |
| `bench/tasks.json` | Frozen 20-task pre-registered retrieval benchmark specification. |
| [docs/diagrams/revctx-architecture.svg](docs/diagrams/revctx-architecture.svg) | Standalone light/dark-safe SVG architecture and capability diagram. |
| `docs/screenshots/` | Live captured MCP demo (`mcp_pinned_excerpt_demo.png`) and benchmark chart (`benchmark_vs_git_grep.png`). |
| [docs/security.md](docs/security.md), [docs/precedents.md](docs/precedents.md), [docs/core_exercise.md](docs/core_exercise.md) | Security boundary model, library/precedent attribution, and pure-core exercise. |
| [docs/benchmark_report.md](docs/benchmark_report.md), [docs/benchmark_results.json](docs/benchmark_results.json), [docs/evidence_summary.json](docs/evidence_summary.json) | Full benchmark report, raw 120-run measurements, and machine-readable evidence summary. |
| [workspace.blood](workspace.blood), [package.lock](package.lock), [LICENSE](LICENSE) | Workspace manifest, offline dependency lock, and Apache-2.0 license. |

Licensed under the [Apache License 2.0](LICENSE).

# Security & Capability Boundary Model

> **Important Pre-Alpha & Non-Sandbox Disclaimer:** `revctx` is built on **Blood `0.0.24`**, an early pre-alpha compiler with no backward-compatibility guarantee before `1.0`, known ownership-checker gaps, and unaudited cryptography/TLS (`std.crypto`, `std.hash` BLAKE3, `pkg/tls`, etc.). Although `revctx` declares zero network and zero process capabilities in production, transitive dependencies `pkg/diff` and `pkg/walk` carry `allow_ffi: true`. **`allow_ffi: true` is NOT a security sandbox.** Do not treat `revctx` as a hardened multi-tenant enforcement boundary or production security perimeter.

## 1. Static Capability Architecture

Every workspace member enforces least-privilege capabilities at compile time:

| Package | Production `caps` | Test-Only `test_caps` | Role & Boundary |
|---|---|---|---|
| `revctx.core` | `[]` | `[]` | Pure policy filtering, line-range excerpt slicing, revision-keyed `SnapshotRouter`, query tokenization, scoring, dedupe, and byte-budget packing (`pkg/fuzzy` dep; `pkg/verify` test-only). |
| `revctx.metrics` | `[]` | `[]` | Pure allowlisted JSONL telemetry encoder using `std.log.SpanContext` (`std/log.blood`). Zero I/O, zero access to queries/paths/excerpts. |
| `revctx.gitstore` | `[.Env, .Fs]` | `[.Env, .Fs, .Process]` | Read-only immutable committed Git object access via `pkg/git`. `.Env` is present solely for `pkg/walk` manifest monotonicity; `.Process` exists **only** in `test_caps` for differential tests against system `git show`. |
| `revctx.server` | `[.Stdio, .Fs, .Env, .Clock]` | `[]` | `pkg/mcp` + `pkg/mcp/stdio` server exposing strictly two read-only tools (`read_pinned_excerpt`, `search_pinned_context`) with `CachePolicy { ttl: .None, scope: .Private }`. |

Production dependencies explicitly **excluded** from `workspace.blood` and `package.lock`:
- Zero `.Net` capability
- Zero `.Process` capability (no shell-outs, no `git` subprocesses in server)
- Zero `pkg/otel`, `pkg/http`, `pkg/tls`, `pkg/watch`, `pkg/tree_sitter`

## 2. Transitive `allow_ffi` Root Grants Audit

Blood centralizes transitive FFI approvals in [workspace.blood](../workspace.blood) and pins them in [package.lock](../package.lock) (`https://github.com/anomalyco/blood.git` at `refs/tags/v0.0.24`, commit `41b020de0f8213cccfbd1d538d937ca0eb4b9c1a`):

1. **`["git", "diff"]` (`allow_ffi: true`, 0 C sources, 0 libs):**
   - Required transitively by `pkg/git` (`git.diff` module).
   - Exported callback allowlist: `blood_diff_abi_version`, `blood_diff_lines`, `blood_diff_patch`, `blood_diff_unified`, `blood_differ_free`, `blood_differ_lines`, `blood_differ_new`, `blood_differ_unified`, `blood_edit_find`, `blood_edit_replace`.
2. **`["git", "walk"]` (`caps: [.Env, .Fs]`, `allow_ffi: true`, 0 C sources, 0 libs):**
   - Required transitively by `pkg/git` (`git.status` module; Darwin directory iteration).

Neither `revctx.core`, `revctx.metrics`, `revctx.gitstore`, nor `revctx.server` declares any own FFI or C sources. All 8 locked packages are audited automatically by `capability_and_ffi_manifest_audit` in [test_security_and_interop.ts](../harness/src/test_security_and_interop.ts).

## 3. Immutable Snapshot Contract & Refusals

- **Committed objects only:** `revctx` resolves exact full-width hexadecimal commit OIDs (40-char SHA-1 or 64-char SHA-256) directly via `git.Oid.try_from_hex` (bypassing ref lookup so a branch or tag named after a commit OID cannot shadow it) and reads only from that commit's immutable tree and blob objects. Any pack-reload retry retains the resolved immutable `commit_oid` and never re-resolves a mutable ref name. It never falls back to `HEAD` or the working tree on error or cache miss.
- **No `rev:path` bypass:** `validate_revision_spec` rejects `:` (as well as empty, `> 256` B, leading `-`, whitespace, and control bytes) before calling `git.rev.rev_parse`.
- **Repository & object-store containment:** `GitSnapshotStore.open` and `reload_object_store` resolve `repo.root`, `repo.git_dir`, `repo.common_dir`, `repo.objects_dir()`, all immediate children of `objects/` (including `pack/`, `info/`, and loose fan-out directories), and all entries inside `objects/pack/`, failing closed with `repo_root_mismatch` if any escapes the configured `--repo` root (refusing parent-repo walk-up, external `.git` pointers/symlinks, external linked worktrees, and symlinked object subdirs/pack files). `objects/info/alternates` is refused fail-closed with `unsupported_extension`. Residual local filesystem trust still applies: concurrent out-of-band symlink swaps and local write access to `.git/objects` are outside the non-sandboxed threat model.
- **Fail-closed unsupported Git extensions:** Rejects `repositoryformatversion >= 2`, unknown `extensions.*` when `repositoryformatversion = 1` (per Git spec, version `0` ignores `[extensions]`), `multi-pack-index`, `reftable`, `objects/info/alternates`, and index extensions `link` (split-index) and `sdir` (sparse-dir) via `git.index.read_with`.
- **Entry-type refusals:** Committed symlinks (`symlink_refused`), submodules/gitlinks (`submodule_refused`), and non-file entries (`not_a_file`) are explicitly rejected. Note that upstream `pkg/git` parses tree entry names with `from_utf8_lossy`, so non-UTF-8 Git filenames can lose distinct identity.
- **Post-cancellation isolation & router verification:** `SnapshotRouter` keys cached `(commit_oid, canonical_path)` entries strictly by full lowercase hex commit OID (deterministic `std.BTreeMap`, HashDoS-safe, FIFO-bounded) and refuses to publish replies for already-cancelled request IDs. Because the stdio server processes each request synchronously on a single thread, live `notifications/cancelled` cannot preempt an in-flight search mid-scan — the verified guarantee is **post-cancellation isolation** (not live preemption). `pkg/verify` Model A proves safety strictly over the modeled router state space (HEAD/worktree/blob oracle are simulated in the conformance wrapper; real Git isolation is exercised separately by `git_object_differential_vs_git_show` and `test_milestone1.ts`).

## 4. Default-Deny Path, Binary, Secret & Framing Filters

- **Path filtering (`revctx.core.filter`):** Rejects empty, `> 1024` B, absolute paths, drive prefixes (`C:`), backslashes, NUL/control characters, `.`/`..`/empty segments, `.git` segments, sensitive filenames/directories (with trailing ASCII space/dot trimming so `.env.` and `.env ` are caught: `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.kdbx`, `id_rsa*`, `id_ed25519*`, `*secret*`, `*credential*`, `.npmrc`, `.netrc`, `.pypirc`, `.aws/*`, `.ssh/*`, `.gnupg/*`), and known binary extensions.
- **Blob safety & size limits (`check_blob_text_safety`, `read_header`):** `revctx` enforces `max_blob_bytes` (default 1 MiB) strictly on **returned blob size**. Loose objects and non-delta packed objects reject oversized blobs before full inflation; however, upstream locked `pkg/git` (`v0.0.24`) keeps `Store.packs` private with `git.pack.DEFAULT_MAX_OBJECT_BYTES = 64 MiB` and reconstructs **packed delta chains** up to **64 MiB** inside `pack.Set.read_header` before returning size. `Store.max_object_bytes` is intentionally left at upstream's 64 MiB default so commits and trees still decode cleanly when `max_blob_bytes` is set small. Closing the 64 MiB packed-delta reconstruction gap requires an upstream `pkg/git` change exposing a configurable pack-set limit or delta-header size reader. Blobs are checked for NUL bytes in the leading 8 KiB, strict UTF-8, bounded-window PEM private-key headers (`MAX_PEM_LABEL_GAP = 32`), `AKIA` + 16 uppercase alphanumeric tokens, `ghp_`, `sk-`, and planted test canary prefixes (`CANARY_SECRET_`). These substring/pattern rules are defense-in-depth heuristics, not an exhaustive DLP guarantee (for example, `sk-` can reject benign prose).
- **Traversal resource bounds (`search_pinned_context`):** Enforces `max_entries_visited` (default 100,000), `max_trees_read` (default 20,000), `max_files_scanned` (default 20,000), `max_tree_depth` (default 64), and `max_total_bytes_scanned` (default 64 MiB).
- **Error sanitization & wire isolation:** `revctx`-generated tool errors never echo host paths, raw `std.sys.IoError` paths, or secrets. Unknown MCP tool names are rejected upstream by `pkg/mcp` (`-32602`), which echoes the caller-supplied tool name back to that same caller in the JSON-RPC error response (never to stderr telemetry). `mcp.stdio.Runner` bounds inbound frames to `session.max_message_bytes()` (default 256 KiB, ceiling 1 MiB), rejects JSON-RPC batches and invalid UTF-8, uses `write_out_no_sigpipe`, and never writes diagnostics to stdout.
- **Prompt injection boundary:** Returned repository text is treated strictly as untrusted committed data; the server never executes commands, scripts, or tool-calling instructions present in blobs or queries.

## 5. Scrubbed Telemetry Allowlist

When `--telemetry-stderr` is explicitly enabled (off by default), `revctx.metrics` emits compact single-line JSONL **only** to stderr using W3C Trace Context primitives (`std.log.SpanContext.to_traceparent()`) and exactly 12 allowlisted fields:

`schema_version`, `traceparent`, `request_id`, `tool`, `status`, `latency_ms`, `bytes_out`, `candidates`, `results`, `truncated`, `cache_hit`, `error_kind`

`request_id` and `error_kind` are sanitized to `[a-zA-Z0-9_-]` (max 64 bytes). Queries, excerpts, file paths, repo roots, and raw OS error strings cannot be serialized by the telemetry struct.

## 6. Known Limitations

- **macOS arm64 verification scope:** Build and runtime verification in this release candidate ran on macOS arm64; Linux (`x86_64`/`arm64`) parity for `pkg/git` + `pkg/walk` was not executed here.
- **No cryptographic attestation:** Responses report Git OIDs read from local objects; they do not provide hardware attestation, reproducible build verification, or protection against a local user rewriting `.git/objects`.
- **Single-repo static scope:** One process serves one configured `--repo` root with no background file watcher, no multi-repo index, and no AST/Tree-sitter symbol graph.
- **Lexical/fuzzy search ceiling:** Without Tree-sitter grammar tables (`.bstb` files are absent in Blood `v0.0.24`), `search_pinned_context` relies on lexical tokenization and `pkg/fuzzy` scoring; exact symbol queries can tie or lose to `git grep` (see [benchmark_report.md](benchmark_report.md)).

# Precedents, Reused Libraries & Scope Notes

`revctx` does **not** claim uniqueness. Revision-pinned Git inspection, budgeted context packing, and MCP servers over code repositories are well-explored areas. This project is a narrow, capability-isolated Blood `0.0.24` case study that deliberately reuses existing upstream Blood packages instead of reimplementing them.

## Reused Upstream Blood `v0.0.24` Packages

Locked offline to `https://github.com/anomalyco/blood.git` at `refs/tags/v0.0.24` (`41b020de0f8213cccfbd1d538d937ca0eb4b9c1a`):

- **`pkg/git`** (`git`, `git.index`, `git.object`, `git.pack`, `git.refs`, `git.rev`, `git.diff`, `git.status`): Reused for local repository discovery, config/extension checks, index extension refusal (`link`/`sdir`), revision parsing, commit/tree/blob object reads across loose and packed `.idx`/`.pack` storage. Zero shell-outs.
- **`pkg/mcp` + `pkg/mcp/stdio`** (layered on `pkg/jsonrpc`): Reused for dual-era MCP (`2025-06-18`, `2025-11-25`, stateless `2026-07-28`), `CachePolicy.Scope.Private`, `LineFramer`, `notifications/cancelled`, `SIGPIPE`-safe stdout framing.
- **`pkg/fuzzy`**: Reused inside `revctx.core` (`caps: []`) for Smith-Waterman fuzzy line scoring during `search_pinned_context`.
- **`pkg/verify`**: Reused in `test_deps` of `revctx.core` for exhaustive state-space exploration of Model A, `try_conform` against the real `SnapshotRouter`, and identity-pinned mutation checks (`verify.breaks`).
- **`std.log.SpanContext`** (`std/log.blood`): Reused in `revctx.metrics` (`caps: []`) for canonical W3C `traceparent` formatting without pulling `pkg/otel` (which requires 7 capabilities including `.Net` and `.Process` plus unaudited `pkg/tls`).

## Adjacent Blood & Git Tooling Precedents

Based on narrow pre-build search (no exhaustive survey or license audit of external tools is claimed):

- **BloodDB**: An embedded, single-file, versioned database written in Blood with branching, diffs, vector search, and a built-in MCP server for AI coding assistants. Different target problem (structured/agent-memory database rather than read-only committed Git source retrieval).
- **Adjacent Git tools / TUIs (e.g., `gitui`, `bloody-git`, `bit` references)**: Developer-facing Git interfaces or CLI wrappers; `revctx` is intentionally headless and MCP-only, with no TUI or repository mutation support.
- **No verified exact Blood duplicate** of a pure `pkg/git` + `pkg/mcp/stdio` revision-pinned context server was found in the narrow search conducted before scaffolding, though similar projects may exist privately or emerge as the Blood ecosystem grows.

## Standard Retrieval Baselines

To stay honest about whether a custom Blood MCP server actually helps over standard CLI tools, `revctx` is benchmarked directly against:
- **`git_grep_pinned`**: Revision-pinned `git grep -n -i -F` truncated to the exact same 4 KiB / 16 KiB byte cap.
- **`budgeted_grep_wrapper`**: Tokenized multi-term `git grep -n -i -F -C 3` with deduped windows packed to the exact same 4 KiB / 16 KiB byte cap.

Broader ecosystem context tools (such as `ripgrep`, Repomix, Serena, and Zoekt) solve related context-packing or code-search problems with richer AST/trigram indexing, multi-repo scale, or mature production runtimes. `revctx` deliberately omits `pkg/tree_sitter` (no `.bstb` grammar tables in Blood `v0.0.24`), `pkg/watch`, and `pkg/otel` to keep its v1 serving contract small, verifiable, and strictly read-only.

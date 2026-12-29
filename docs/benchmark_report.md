# revctx Benchmark Report (Pilot)

> **Pilot Disclaimer:** Pre-registered benchmark over 20 historical commit retrieval tasks (8 dev / 12 holdout) across two pinned public OSS repositories (`git/git` and `golang/go`). Compiler: Blood `0.0.24` (pre-alpha). Single-machine wall-clock measurements; OS page cache warms across sequential tool invocations on the same commit. Negative results and losses are reported verbatim.

## Environment & Host Metadata

| Field | Value |
|---|---|
| Generated | `2026-12-28T22:04:42.802Z` |
| OS | macOS 27.3 (26C62) (darwin/arm64) |
| CPU | Apple M1 Pro (8 cores) |
| Memory | 16 GiB |
| Blood | `blood 0.0.24 (store vintage #e480e909)` |
| revctx | `revctx 0.1.0 (blood 0.0.24 pre-alpha; read-only committed Git objects; no network/process; allow_ffi is not a security sandbox; crypto/TLS unaudited)` |
| git | `git version 2.55.0` |
| node | `v24.18.0` |
| RSS Probe | /usr/bin/time -l (Darwin maximum resident set size in bytes / 1024) |

Note: revctx RSS is the full server process peak RSS via single-task /usr/bin/time probe per repo; git_grep_pinned RSS is the git-grep process peak RSS; budgeted_grep_wrapper RSS is the child git-grep process peak RSS (wrapper ranking/packing runs in Node).

## Pinned Repositories

| Repo | URL | Pinned HEAD | Tracked Files (spec / actual) | Missing Task Commits |
|---|---|---|---|---|
| `git` | https://github.com/git/git.git | `b8df996a24bc06948c56486b388fbc1434fcb18b` | 4882 / 4882 | none |
| `go` | https://github.com/golang/go.git | `40642cd90d6b4ae679e61c636f0f64c65f069e5a` | 16825 / 16825 | none |

## Budget & Measurement Accounting

- **Byte & result units differ across systems:** `revctx` charges UTF-8 excerpt bytes (`used_bytes`) and limits returned windows to `10` (its serialized JSON-RPC wire response is reported separately in parentheses and exceeds the excerpt budget). `git_grep_pinned` charges complete stdout lines (including OID, path, line number) with no 10-result cap. `budgeted_grep_wrapper` charges snippet bytes and limits distinct files to `10` (first merged ±3-line window per file; `wire_bytes` equals snippet bytes because no JSON-RPC wrapper is serialized).
- **RSS & latency caveats:** RSS figures come from a single-task `/usr/bin/time -l` probe per repo at 16 KiB (reused across budgets/splits). For `budgeted_grep_wrapper`, peak RSS covers only the first-token `git grep` subprocess and excludes Node packing and subsequent term subprocesses. `revctx` latency is measured post-`initialize`, whereas Git baselines include process startup; sequential runs allow OS page-cache warming.
- **Traversal cap disclosure:** On large trees like `golang/go` (16,825 tracked files), `revctx` stops walking alphabetically once `max_total_bytes_scanned` (64 MiB), `max_entries_visited` (100,000), `max_trees_read` (20,000), or `max_files_scanned` (20,000) is reached — explaining misses in later paths such as `src/runtime/mprof.go` (`go-05`).

## Reproducible Command

```bash
REVCTX_BIN=bin/revctx node harness/src/benchmark.ts --bench-dir <BENCH_DIR> --out-dir docs
```

## Results @ 4096 bytes (4 KiB), max_results=10

### Split: `all` (n=20)

| System | Recall@5 | Recall@Budget | MRR | Cold p50/p95/p99 (ms) | Warm p50/p95/p99 (ms) | Avg Bytes (Wire) | Peak RSS Max | Errors/TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `revctx` | 0.375 | 0.375 | 0.342 | 614.4 / 713.5 / 768.2 | 607.5 / 718.7 / 762.5 | 3369 (9290) | 35,776 KiB | 0/0 |
| `git_grep_pinned` | 0.150 | 0.150 | 0.150 | 65.1 / 142.0 / 142.3 | 63.6 / 141.1 / 146.9 | 186 (186) | 94,752 KiB | 0/0 |
| `budgeted_grep_wrapper` | 0.575 | 0.600 | 0.454 | 405.2 / 714.1 / 807.3 | 398.7 / 714.1 / 819.2 | 3061 (3061) | 95,520 KiB | 0/0 |

### Split: `dev` (n=8)

| System | Recall@5 | Recall@Budget | MRR | Cold p50/p95/p99 (ms) | Warm p50/p95/p99 (ms) | Avg Bytes (Wire) | Peak RSS Max | Errors/TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `revctx` | 0.250 | 0.250 | 0.250 | 614.4 / 713.5 / 713.5 | 611.8 / 705.4 / 705.4 | 3224 (8446) | 35,776 KiB | 0/0 |
| `git_grep_pinned` | 0.000 | 0.000 | 0.000 | 65.1 / 142.3 / 142.3 | 63.6 / 140.3 / 140.3 | 0 (0) | 94,752 KiB | 0/0 |
| `budgeted_grep_wrapper` | 0.625 | 0.625 | 0.479 | 383.2 / 714.1 / 714.1 | 385.3 / 714.1 / 714.1 | 3258 (3258) | 95,520 KiB | 0/0 |

### Split: `holdout` (n=12)

| System | Recall@5 | Recall@Budget | MRR | Cold p50/p95/p99 (ms) | Warm p50/p95/p99 (ms) | Avg Bytes (Wire) | Peak RSS Max | Errors/TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `revctx` | 0.458 | 0.458 | 0.403 | 551.5 / 768.2 / 768.2 | 537.3 / 762.5 / 762.5 | 3466 (9853) | 35,776 KiB | 0/0 |
| `git_grep_pinned` | 0.250 | 0.250 | 0.250 | 62.5 / 142.0 / 142.0 | 60.6 / 146.9 / 146.9 | 310 (310) | 94,752 KiB | 0/0 |
| `budgeted_grep_wrapper` | 0.542 | 0.583 | 0.438 | 405.2 / 807.3 / 807.3 | 398.7 / 819.2 / 819.2 | 2930 (2930) | 95,520 KiB | 0/0 |

### Pairwise Wins / Ties / Losses (`revctx` vs Baselines, tol=1e-9)

| Baseline | Metric | Wins | Ties | Losses | Loss Task IDs | Tie Task IDs | Win Task IDs |
|---|---|---:|---:|---:|---|---|---|
| `git_grep_pinned` | `recall_at_byte_budget` | 6 | 12 | 2 | git-09, go-05 | git-02, git-03, git-05, git-06, git-07, git-08, go-01, go-02, go-03, go-04, go-07, go-10 | git-01, git-04, git-10, go-06, go-08, go-09 |
| `git_grep_pinned` | `mrr` | 6 | 13 | 1 | go-05 | git-02, git-03, git-05, git-06, git-07, git-08, git-09, go-01, go-02, go-03, go-04, go-07, go-10 | git-01, git-04, git-10, go-06, go-08, go-09 |
| `budgeted_grep_wrapper` | `recall_at_byte_budget` | 4 | 6 | 10 | git-02, git-03, git-05, git-09, go-01, go-03, go-04, go-05, go-07, go-10 | git-06, git-07, go-02, go-06, go-08, go-09 | git-01, git-04, git-08, git-10 |
| `budgeted_grep_wrapper` | `mrr` | 6 | 4 | 10 | git-02, git-03, git-05, go-01, go-03, go-04, go-05, go-07, go-09, go-10 | git-06, git-07, git-09, go-02 | git-01, git-04, git-08, git-10, go-06, go-08 |

### Per-Task Breakdown @ 4 KiB

| Task | Split | Repo | Query | revctx R@B / MRR / ms (B) | git_grep_pinned R@B / MRR / ms (B) | budgeted_grep_wrapper R@B / MRR / ms (B) |
|---|---|---|---|---|---|---|
| `git-01` | dev | git | `debug ref iterator free` | 1.00 / 1.00 / 628 (4096B) | 0.00 / 0.00 / 61 (0B) | 0.00 / 0.00 / 369 (3258B) |
| `git-02` | dev | git | `clone dissociate repack work tree` | 0.00 / 0.00 / 691 (2123B) | 0.00 / 0.00 / 63 (0B) | 1.00 / 1.00 / 383 (3113B) |
| `git-03` | dev | git | `showUntrackedFiles worktree remove` | 0.00 / 0.00 / 553 (4096B) | 0.00 / 0.00 / 65 (0B) | 1.00 / 1.00 / 205 (2156B) |
| `git-04` | dev | git | `word-diff buffer allocation` | 1.00 / 1.00 / 555 (1458B) | 0.00 / 0.00 / 60 (0B) | 0.00 / 0.00 / 318 (4060B) |
| `git-05` | holdout | git | `index.skipHash shared index` | 0.00 / 0.00 / 551 (2135B) | 0.00 / 0.00 / 60 (0B) | 1.00 / 1.00 / 223 (4045B) |
| `git-06` | holdout | git | `no-optional-locks refresh index diff` | 0.00 / 0.00 / 768 (3623B) | 0.00 / 0.00 / 60 (0B) | 0.00 / 0.00 / 516 (2954B) |
| `git-07` | holdout | git | `CRLF pattern file ignore` | 0.00 / 0.00 / 659 (3895B) | 0.00 / 0.00 / 62 (0B) | 0.00 / 0.00 / 357 (2322B) |
| `git-08` | holdout | git | `write_ref_to_lockfile` | 1.00 / 1.00 / 690 (4096B) | 1.00 / 1.00 / 61 (871B) | 0.00 / 0.00 / 427 (1982B) |
| `git-09` | holdout | git | `relative_url_gently` | 0.50 / 1.00 / 516 (2264B) | 1.00 / 1.00 / 59 (364B) | 1.00 / 1.00 / 278 (2179B) |
| `git-10` | holdout | git | `delta-islands tree delta marks` | 1.00 / 0.50 / 622 (3179B) | 0.00 / 0.00 / 63 (0B) | 0.00 / 0.00 / 359 (3783B) |
| `go-01` | dev | go | `AIX ppc64 trampoline TOC` | 0.00 / 0.00 / 613 (4096B) | 0.00 / 0.00 / 142 (0B) | 1.00 / 0.50 / 642 (3966B) |
| `go-02` | dev | go | `hall-of-shame linkname` | 0.00 / 0.00 / 714 (2918B) | 0.00 / 0.00 / 138 (0B) | 0.00 / 0.00 / 714 (3559B) |
| `go-03` | dev | go | `riscv masked instruction v0` | 0.00 / 0.00 / 614 (2906B) | 0.00 / 0.00 / 141 (0B) | 1.00 / 1.00 / 696 (3555B) |
| `go-04` | dev | go | `MarshalText netip zero value` | 0.00 / 0.00 / 693 (4096B) | 0.00 / 0.00 / 142 (0B) | 1.00 / 0.33 / 697 (2396B) |
| `go-05` | holdout | go | `pprof_memProfileInternal` | 0.00 / 0.00 / 387 (3603B) | 1.00 / 1.00 / 139 (2184B) | 1.00 / 0.50 / 346 (2962B) |
| `go-06` | holdout | go | `ACVP RSA sigGen KTS-IFC` | 1.00 / 1.00 / 622 (4096B) | 0.00 / 0.00 / 137 (0B) | 1.00 / 0.50 / 807 (3783B) |
| `go-07` | holdout | go | `mips64 SUBVU shift` | 0.00 / 0.00 / 623 (3820B) | 0.00 / 0.00 / 142 (0B) | 0.50 / 0.50 / 549 (1495B) |
| `go-08` | holdout | go | `LoweredZero LoweredMove mips` | 1.00 / 1.00 / 463 (3088B) | 0.00 / 0.00 / 142 (0B) | 1.00 / 0.25 / 506 (1938B) |
| `go-09` | holdout | go | `cgo documentation` | 1.00 / 0.33 / 452 (3952B) | 0.00 / 0.00 / 138 (297B) | 1.00 / 1.00 / 405 (3686B) |
| `go-10` | holdout | go | `purego sanitizer sigaction` | 0.00 / 0.00 / 462 (3843B) | 0.00 / 0.00 / 141 (0B) | 0.50 / 0.50 / 515 (4025B) |

## Results @ 16384 bytes (16 KiB), max_results=10

### Split: `all` (n=20)

| System | Recall@5 | Recall@Budget | MRR | Cold p50/p95/p99 (ms) | Warm p50/p95/p99 (ms) | Avg Bytes (Wire) | Peak RSS Max | Errors/TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `revctx` | 0.575 | 0.575 | 0.421 | 607.8 / 715.4 / 766.3 | 608.4 / 715.6 / 762.3 | 11592 (29458) | 35,776 KiB | 0/0 |
| `git_grep_pinned` | 0.150 | 0.150 | 0.150 | 66.5 / 146.6 / 180.0 | 62.3 / 139.9 / 305.3 | 186 (186) | 94,752 KiB | 0/0 |
| `budgeted_grep_wrapper` | 0.575 | 0.625 | 0.454 | 389.7 / 725.7 / 868.0 | 411.7 / 737.2 / 858.4 | 4529 (4529) | 95,520 KiB | 0/0 |

### Split: `dev` (n=8)

| System | Recall@5 | Recall@Budget | MRR | Cold p50/p95/p99 (ms) | Warm p50/p95/p99 (ms) | Avg Bytes (Wire) | Peak RSS Max | Errors/TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `revctx` | 0.500 | 0.500 | 0.344 | 661.0 / 715.4 / 715.4 | 623.6 / 715.6 / 715.6 | 12962 (31639) | 35,776 KiB | 0/0 |
| `git_grep_pinned` | 0.000 | 0.000 | 0.000 | 66.5 / 180.0 / 180.0 | 62.3 / 305.3 / 305.3 | 0 (0) | 94,752 KiB | 0/0 |
| `budgeted_grep_wrapper` | 0.625 | 0.625 | 0.479 | 387.9 / 725.7 / 725.7 | 411.7 / 737.2 / 737.2 | 4222 (4222) | 95,520 KiB | 0/0 |

### Split: `holdout` (n=12)

| System | Recall@5 | Recall@Budget | MRR | Cold p50/p95/p99 (ms) | Warm p50/p95/p99 (ms) | Avg Bytes (Wire) | Peak RSS Max | Errors/TO |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `revctx` | 0.625 | 0.625 | 0.472 | 532.3 / 766.3 / 766.3 | 534.8 / 762.3 / 762.3 | 10678 (28003) | 35,776 KiB | 0/0 |
| `git_grep_pinned` | 0.250 | 0.250 | 0.250 | 65.4 / 141.0 / 141.0 | 60.2 / 139.9 / 139.9 | 310 (310) | 94,752 KiB | 0/0 |
| `budgeted_grep_wrapper` | 0.542 | 0.625 | 0.438 | 389.7 / 868.0 / 868.0 | 394.7 / 858.4 / 858.4 | 4734 (4734) | 95,520 KiB | 0/0 |

### Pairwise Wins / Ties / Losses (`revctx` vs Baselines, tol=1e-9)

| Baseline | Metric | Wins | Ties | Losses | Loss Task IDs | Tie Task IDs | Win Task IDs |
|---|---|---:|---:|---:|---|---|---|
| `git_grep_pinned` | `recall_at_byte_budget` | 10 | 9 | 1 | go-05 | git-02, git-05, git-07, git-08, git-09, go-01, go-02, go-04, go-10 | git-01, git-03, git-04, git-06, git-10, go-03, go-06, go-07, go-08, go-09 |
| `git_grep_pinned` | `mrr` | 10 | 9 | 1 | go-05 | git-02, git-05, git-07, git-08, git-09, go-01, go-02, go-04, go-10 | git-01, git-03, git-04, git-06, git-10, go-03, go-06, go-07, go-08, go-09 |
| `budgeted_grep_wrapper` | `recall_at_byte_budget` | 5 | 9 | 6 | git-02, git-05, go-01, go-04, go-05, go-10 | git-03, git-07, git-09, go-02, go-03, go-06, go-07, go-08, go-09 | git-01, git-04, git-06, git-08, git-10 |
| `budgeted_grep_wrapper` | `mrr` | 7 | 3 | 10 | git-02, git-03, git-05, go-01, go-03, go-04, go-05, go-07, go-09, go-10 | git-07, git-09, go-02 | git-01, git-04, git-06, git-08, git-10, go-06, go-08 |

### Per-Task Breakdown @ 16 KiB

| Task | Split | Repo | Query | revctx R@B / MRR / ms (B) | git_grep_pinned R@B / MRR / ms (B) | budgeted_grep_wrapper R@B / MRR / ms (B) |
|---|---|---|---|---|---|---|
| `git-01` | dev | git | `debug ref iterator free` | 1.00 / 1.00 / 677 (6857B) | 0.00 / 0.00 / 59 (0B) | 0.00 / 0.00 / 358 (3258B) |
| `git-02` | dev | git | `clone dissociate repack work tree` | 0.00 / 0.00 / 699 (15158B) | 0.00 / 0.00 / 63 (0B) | 1.00 / 1.00 / 388 (3113B) |
| `git-03` | dev | git | `showUntrackedFiles worktree remove` | 1.00 / 0.25 / 551 (15967B) | 0.00 / 0.00 / 67 (0B) | 1.00 / 1.00 / 258 (6275B) |
| `git-04` | dev | git | `word-diff buffer allocation` | 1.00 / 1.00 / 554 (16324B) | 0.00 / 0.00 / 61 (0B) | 0.00 / 0.00 / 320 (4322B) |
| `git-05` | holdout | git | `index.skipHash shared index` | 0.00 / 0.00 / 541 (15569B) | 0.00 / 0.00 / 60 (0B) | 1.00 / 1.00 / 284 (5696B) |
| `git-06` | holdout | git | `no-optional-locks refresh index diff` | 1.00 / 0.50 / 766 (13473B) | 0.00 / 0.00 / 65 (0B) | 0.00 / 0.00 / 517 (2954B) |
| `git-07` | holdout | git | `CRLF pattern file ignore` | 0.00 / 0.00 / 669 (15683B) | 0.00 / 0.00 / 61 (0B) | 0.00 / 0.00 / 357 (2322B) |
| `git-08` | holdout | git | `write_ref_to_lockfile` | 1.00 / 1.00 / 691 (10741B) | 1.00 / 1.00 / 61 (871B) | 0.00 / 0.00 / 423 (1982B) |
| `git-09` | holdout | git | `relative_url_gently` | 1.00 / 1.00 / 509 (14136B) | 1.00 / 1.00 / 62 (364B) | 1.00 / 1.00 / 260 (2179B) |
| `git-10` | holdout | git | `delta-islands tree delta marks` | 1.00 / 0.50 / 608 (10234B) | 0.00 / 0.00 / 61 (0B) | 0.00 / 0.00 / 354 (3783B) |
| `go-01` | dev | go | `AIX ppc64 trampoline TOC` | 0.00 / 0.00 / 661 (13094B) | 0.00 / 0.00 / 180 (0B) | 1.00 / 0.50 / 651 (4229B) |
| `go-02` | dev | go | `hall-of-shame linkname` | 0.00 / 0.00 / 715 (8108B) | 0.00 / 0.00 / 143 (0B) | 0.00 / 0.00 / 726 (6627B) |
| `go-03` | dev | go | `riscv masked instruction v0` | 1.00 / 0.50 / 614 (14070B) | 0.00 / 0.00 / 147 (0B) | 1.00 / 1.00 / 701 (3555B) |
| `go-04` | dev | go | `MarshalText netip zero value` | 0.00 / 0.00 / 692 (14114B) | 0.00 / 0.00 / 138 (0B) | 1.00 / 0.33 / 695 (2396B) |
| `go-05` | holdout | go | `pprof_memProfileInternal` | 0.00 / 0.00 / 404 (5652B) | 1.00 / 1.00 / 141 (2184B) | 1.00 / 0.50 / 356 (2962B) |
| `go-06` | holdout | go | `ACVP RSA sigGen KTS-IFC` | 1.00 / 1.00 / 634 (15230B) | 0.00 / 0.00 / 141 (0B) | 1.00 / 0.50 / 868 (13477B) |
| `go-07` | holdout | go | `mips64 SUBVU shift` | 0.50 / 0.33 / 532 (8314B) | 0.00 / 0.00 / 140 (0B) | 0.50 / 0.50 / 565 (10437B) |
| `go-08` | holdout | go | `LoweredZero LoweredMove mips` | 1.00 / 1.00 / 460 (6950B) | 0.00 / 0.00 / 140 (0B) | 1.00 / 0.25 / 516 (1938B) |
| `go-09` | holdout | go | `cgo documentation` | 1.00 / 0.33 / 448 (7427B) | 0.00 / 0.00 / 140 (297B) | 1.00 / 1.00 / 390 (3686B) |
| `go-10` | holdout | go | `purego sanitizer sigaction` | 0.00 / 0.00 / 458 (4728B) | 0.00 / 0.00 / 141 (0B) | 1.00 / 0.50 / 548 (5394B) |

## Peak RSS Probes (per repo)

| System | Repo | Probe Task | Budget | Peak RSS | Note |
|---|---|---|---:|---:|---|
| `revctx` | `git` | `git-01` | 16384 | 22,064 KiB | Full revctx MCP server process |
| `revctx` | `go` | `go-01` | 16384 | 35,776 KiB | Full revctx MCP server process |
| `git_grep_pinned` | `git` | `git-01` | 16384 | 69,168 KiB | git grep -n -i -F full query |
| `git_grep_pinned` | `go` | `go-01` | 16384 | 94,752 KiB | git grep -n -i -F full query |
| `budgeted_grep_wrapper` | `git` | `git-01` | 16384 | 69,472 KiB | Child git grep -n -i -F for first token 'debug' (packing runs in Node) |
| `budgeted_grep_wrapper` | `go` | `go-01` | 16384 | 95,520 KiB | Child git grep -n -i -F for first token 'aix' (packing runs in Node) |


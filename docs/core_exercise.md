# Ranking & Packing Core Exercise

> **Attribution note:** This `revctx` prototype—including the initial implementation of
> `packages/core/rank_pack.blood`, its unit tests, and the Git snapshot search wiring—was
> developed with AI-agent assistance. Treat this document as a guide to inspecting,
> questioning, and taking direct ownership of the ranking core rather than assuming the
> baseline heuristic was hand-authored by `wanony`.

## Why This Module Is Isolated

`packages/core/rank_pack.blood` lives in `revctx.core`, which declares `caps: []`.
It cannot touch the filesystem, network, clock, environment, or randomness. Every
policy choice that determines *which* code windows an agent sees inside a fixed byte
budget is concentrated in four pure functions in one self-contained file.

That separation lets you change ranking and packing behavior without risking any change
to Git object verification, path/secret filtering, or MCP framing.

## Walkthrough of `packages/core/rank_pack.blood`

### 1. `tokenize_query(query: str) -> Vec<str>`

Converts raw query text into normalized search terms:

- Splits on non-ASCII-alphanumeric bytes (`[a-zA-Z0-9]` are token characters). Underscores,
  slashes, dots, and punctuation act as separators, so `compute_fee` becomes
  `["compute", "fee"]` and `foo::bar` becomes `["foo", "bar"]`.
- Lowercases ASCII uppercase bytes (`A-Z` to `a-z`).
- Deduplicates while preserving first-seen order.
- Drops single-character tokens when at least one multi-character token exists (if *every*
  unique token is 1 character, keeps them so queries like `"x y"` still work).
- Caps the returned list at `MAX_QUERY_TERMS = 16`.

### 2. `score_window(query_raw, query_terms, path, window_text, mut matcher) -> i64`

Assigns a deterministic integer score to one candidate line window using transparent,
additive weights (no hidden floats or probabilistic state):

| Signal | Weight | Notes |
| --- | ---: | --- |
| Exact trimmed query substring (case-insensitive, `len >= 2`) | `+40` | Rewards contiguous matches matching the caller's phrasing. |
| Distinct query term found in `window_text` | `+12` | Rewards covering more parts of a multi-term query. |
| Term frequency in `window_text` | `+3` per hit | Capped at `3` non-overlapping hits per term (`+9` max per term) to limit single-word spam. |
| Distinct query term found in lowercased `path` | `+8` | Rewards files/modules whose names reflect the concept. |
| Best-line `fuzzy.Matcher.score_only` bonus | `0..=20` | Clamped integer bonus on the best line when `trimmed_query.len() <= 64`. |

`WindowScorer` wraps a single reusable `fuzzy.Matcher.new(.Insensitive)` so callers
outside `revctx.core` (such as `revctx.gitstore`) can reuse one warm matcher across all
candidate windows without taking a direct package dependency on `fuzzy`.

### 3. `dedupe_and_merge_candidates(move candidates, merge_gap_lines) -> Vec<Candidate>`

Prevents duplicate or overlapping snippets from consuming the byte budget twice:

- Sorts by `(path ASC, blob_oid ASC, start_line ASC, end_line ASC, score DESC, excerpt ASC)`.
- Merges consecutive windows belonging to the same `(path, blob_oid)` whenever:

  ```text
  next.start_line <= saturating_add(saturating_add(cur.end_line, merge_gap_lines), 1)
  ```

- Keeps `max(cur.score, next.score)` and unions line bounds to `[cur.start_line, max_end]`.
- When called with raw `Candidate` values in unit tests, appends only the non-overlapping
  suffix lines from `next.excerpt`. Positive-gap merging of raw candidates assumes the
  caller provides contiguous lines; in production, `packages/gitstore/search.blood` merges
  line intervals *before* slicing the blob text so merged windows are always exact
  verbatim bytes from the committed Git object.

### 4. `rank_and_pack(move candidates, max_bytes, max_results) -> PackedContext`

Produces the final bounded context payload:

1. Calls `dedupe_and_merge_candidates(move candidates, 0)`. `total_candidates` and
   `omitted_candidates` count these deduplicated candidates.
2. Sorts by the strict total key: `(score DESC, path ASC, start_line ASC, blob_oid ASC, excerpt ASC)`.
3. Handles empty input (`hint = "no_matches"`) and zero budgets
   (`hint = "truncated_max_bytes"` or `"truncated_max_results"`).
4. Walks ranked candidates in order using a **top-k prefix** stop policy:
   - If the candidate fits within `remaining = max_bytes - used_bytes`, pack it whole.
   - If `items` is still empty and `remaining > 0`, truncate that single top hit at
     `excerpt.floor_char_boundary(remaining)` so UTF-8 stays valid, recompute `end_line`
     from the retained bytes (`effective_end_line`), skip emitting if `cut == 0`, mark
     `truncated = true`, and stop.
   - Otherwise stop immediately (do not skip a higher-ranked candidate to pull in a smaller
     lower-ranked snippet).
5. Sets `hint` to `"complete"`, `"truncated_max_bytes"`, `"truncated_max_results"`, or
   `"no_matches"`.

## Explicit Invariants

| Invariant | Guarantee | Verified In |
| --- | --- | --- |
| Zero capabilities | `revctx.core` declares `caps: []` (no I/O, no clock, no RNG). | `packages/core/package.blood` |
| Determinism under permutation | Any permutation of input `candidates` produces identical `PackedContext` (final `excerpt ASC` tie-breaker included). | `rank_pack_tests.blood` |
| Total ordering | Ties break uniquely by `(score DESC, path ASC, start_line ASC, blob_oid ASC, excerpt ASC)`. | `rank_pack_tests.blood` |
| Merge idempotence | `merge(merge(xs, g), g) == merge(xs, g)`. | `rank_pack_tests.blood` |
| Hard byte budget | `used_bytes <= max_bytes` always holds. | `rank_pack_tests.blood` |
| Hard count budget | `items.len() <= max_results` always holds. | `rank_pack_tests.blood` |
| UTF-8 safety | Single oversized top hit truncates via `floor_char_boundary`, never mid-scalar. | `rank_pack_tests.blood` |
| Overflow safety | Line-gap merge arithmetic saturates instead of wrapping at `u64.MAX`. | `rank_pack_tests.blood` |
| Bookkeeping exactness | `omitted_candidates == total_candidates - items.len()` (post-merge count). | `rank_pack.blood` |

## Hands-On Exercise: Own the Ranking Core

Try re-implementing `rank_and_pack` (or writing a `rank_and_pack_v2` alongside it and
swapping the call site) to test your own retrieval ideas:

1. **Read the tests first:** Open `packages/core/rank_pack_tests.blood` to confirm the
   contract your implementation must preserve.
2. **Replace the body of `rank_and_pack` (or `score_window`):**
   Ideas worth trying:
   - Scale `fuzzy.Matcher.score_only` (`raw / 8` clamped to `0..=20`) instead of hard
     clamping at `20` so strong contiguous matches separate from weak subsequences.
   - Experiment with **greedy bin packing** (continuing past an oversized candidate to fill
     remaining budget with a smaller high-scoring snippet) versus the baseline **top-k
     prefix** stop policy.
   - Add per-file diversity penalties so one noisy file cannot consume all top slots.
   - Penalize very long boilerplate windows relative to dense multi-term matches.
   - Weight filename basename matches higher than directory-segment matches.
3. **Verify the pure core in isolation:**

   ```sh
   blood test packages/core/rank_pack_tests.blood --show-output
   ```

4. **Rebuild and measure real retrieval quality:**

   ```sh
   blood build revctx.server.main -o bin/revctx
   REVCTX_BIN=bin/revctx node harness/src/benchmark.ts --bench-dir <BENCH_DIR> --out-dir docs
   ```

   Compare your change against the baseline and `git grep` on:
   - **Recall@5** (did the right file/window land in the top 5?)
   - **Recall@ByteBudget** (did it survive truncation inside the agent's context budget?)
   - **MRR** (Mean Reciprocal Rank — how close to #1 was the relevant snippet?)

Because `revctx.core` is pure and isolated, if your change passes the invariant tests and
improves Recall@ByteBudget / MRR on the benchmark harness, you keep the security boundary
separate from ranking experiments (low risk — git history and the unit/security suites
catch regressions, though note that `revctx.core` shares the same process and is not a
sandbox).

# Regression corpus

Every defect found in this project — by a fuzzer, a reviewer or a user — is kept here as one JSON file and is
replayed by `pnpm test:regress` on every run. A case is added **before** the fix (it must fail first).

- `NNNN-short-name.json` — curated cases. Never delete one; if the expected behaviour changes, update `expect`
  and say why in `note`.
- `_failures/` — written automatically by the fuzzers when they find something. Not committed; triage each file
  into a curated case.

Case format (`kind: "tp1"`):

```jsonc
{
  "id": "0001-…",            // equals the file name without extension
  "title": "…",              // what went wrong, in one sentence
  "source": "…",             // review finding id, fuzzer seed, or bug report
  "kind": "tp1",
  "state": { … },            // model state as produced by bookToJson
  "a": [ … ],                // first sequence of canonical operations
  "b": [ … ],                // second sequence
  "expect": "converge",      // converge | conflict | any | rejected (never diverge)
  "note": "…",               // optional: analysis, the rule that was changed
  "historical": true         // optional: kept in an older form on purpose (see below)
}
```

`expect`:

- `converge` — the pair must be transformed and satisfy TP1.
- `conflict` — the pair must be reported as a conflict.
- `any` — either of the two.
- `rejected` — `a` or `b` must be turned down on `state` by `validateOp` or `precheck`. This is how a defect is
  pinned when its fix was to make the operation malformed: the server refuses it, so no transform ever sees it
  (cases 0017–0021).

Cases are replayed exactly as written (`replayForm` in `packages/testkit/src/corpus.ts`), so they must be written
in today's form: the state as the server normalises it (`normalizeBook`, spec 02 REQ-M25), and in the operations a
new sheet's `raw` and the style entries of a cell in normal form. A case that is not in that form makes the run
fail with `regression <id>: state|a|b not in today's form`; rewrite it (and say so in `note`) rather than let it be
replayed as something it does not say. The operations of a case that expects `rejected` are exempt (they are
replayed as written, which is the point of such a case); its state is not.

A case that must keep an older form on purpose carries `"historical": true`; it alone is brought to today's form
before it is replayed. No case in the corpus is historical today: the cases written before `OT_VERSION = 2`
(0001–0008, 0013, 0014) were rewritten in normal form on 2026-12-07 (review finding R3T-9), each with a dated
`note`.

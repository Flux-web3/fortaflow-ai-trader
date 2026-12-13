# Personal research store, streaming import and legacy migration (24 Nov 2026)

Status: **Draft PR, device-local only.** It is not merged and not deployed. It builds on PR #27 (`f9b4a26`).

## What it is

`src/lib/vie/researchStore.ts` is a versioned IndexedDB database named `fortaflow-research` (IndexedDB version 1, record schema 1).

| Store      | Key                | Holds                                                                                                          | Indexes                                                                                               |
| ---------- | ------------------ | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `datasets` | `id`               | Metadata, provenance, attestation, fingerprint, quality and validation summary, and a chunk index. Never bars. | owner+status, owner+instrument+interval, owner+fingerprint, owner+created, status, migrated legacy id |
| `chunks`   | `[datasetId, seq]` | Bars, about 5,000 per chunk, in a lossless column encoding (`chunkCodec.ts`).                                  | dataset+startMs                                                                                       |
| `sessions` | `id`               | Import sessions: status, bytes and rows read, heartbeat, outcome message.                                      | owner+started, status                                                                                 |
| `runs`     | `runId`            | Local backtest summaries: metrics and provenance, never bars.                                                  | owner+ranAt, dataset                                                                                  |
| `meta`     | `key`              | Migration report.                                                                                              |                                                                                                       |

The library lists metadata only. Backtests read bars by time range, a bounded batch of chunks at a time.

## Atomic import lifecycle

1. **Preflight.** Nothing has been written yet. The importer checks:
   - file name and extension, and size;
   - the timestamp, volume and price-side rules;
   - the `ingest`/`process`/`store` entitlement scope;
   - quota: `navigator.storage.estimate()` against the file size × 3 (measured ≈1.05× in Chromium, which compresses; 3× is conservative for engines that do not), plus 16 MB of headroom.

   It also cleans up imports a closed page left behind.

2. **Staging.** One transaction creates the session and an invisible `staging` dataset row.
3. **Streaming.** The file is read in 1 MiB slices and never held whole:
   - incremental SHA-256 ([`@noble/hashes`](https://github.com/paulmillr/noble-hashes), audited, pinned 1.8.0);
   - incremental fatal UTF-8 decoding;
   - the strict CSV tokenizer;
   - the same header and row validation as before;
   - incremental duplicate, order and gap checks;
   - one transaction per chunk.
4. **Review.** The user sees the validation report. Progress stops at **95%**.
5. **Commit.** One small transaction flips the dataset to `complete` and the session to `committed`, after re-checking for duplicates. Progress reaches 100% only after this transaction completes.
6. **Discard, cancel, failure, quota or closed page.**
   - The staged bars and the staging row are deleted. Only a `staging` row can ever be deleted this way.
   - The session records why: `discarded`, `cancelled`, `failed`, `quota_exceeded` or `interrupted`.
   - A page closed mid-import leaves a session whose heartbeat goes stale after 2 minutes. The next visit removes it and says so ("Cleaned up 1 unfinished import…").

No existing dataset is ever deleted to make room. An import that does not fit fails and says so.

## CSV rules (unchanged, now chunk-boundary safe)

- Quotes may only open a field. Nothing may follow a closing quote except `,`, LF or CRLF.
- `""` is an escaped quote. Quoted commas and multiline quoted fields are supported.
- CRLF and LF are both accepted. A UTF-8 BOM is stripped. Empty lines are skipped.
- A final record without a trailing newline is accepted. An unterminated quote is an error.
- Invalid UTF-8 is an error, including a truncated final character.
- One record may not exceed 64 KiB.
- **Line numbers** are now the physical line where the record starts. They are identical to before for files without blank lines or multiline fields.

Tests cover every split point, one character at a time, and 500 random multi-way splits.

## Fingerprints

- Records store `fingerprint {algorithm: "sha-256", version: 1, method, hex, bytes}`.
- WebCrypto (whole file) and noble (incremental) produce the same digest. This is tested against NIST vectors, one million `a`, and random inputs compared with WebCrypto.
- Old records (`fileSha256` only) therefore compare equal, and duplicate detection works across both.

## Limits (measured, configurable; none unlimited)

| Limit               | Default                | Basis                                                                     |
| ------------------- | ---------------------- | ------------------------------------------------------------------------- |
| CSV file size       | 200 MB                 | ~3.2M rows of the benchmark shape; quota preflight applies too            |
| CSV rows            | 2,000,000              | measured: 30 s import, ~270 MB JS heap peak                               |
| JSON file size      | 50 MiB                 | JSON is parsed whole (not streamed)                                       |
| Record length       | 64 KiB                 | bounds memory on a never-closed quote                                     |
| Bars per backtest   | 1,000,000              | the engine needs the series in memory; measured 3.9 s read plus 9.1 s run |
| Rejected-row sample | 100 (exact count kept) | bounded report                                                            |

## Benchmarks (Chromium 157, headless, real IndexedDB, 4 vCPU, synthetic random 1-minute bars)

Raw results: [`evidence/research-workspace/bench-chromium.json`](evidence/research-workspace/bench-chromium.json).

| Rows      | File     | Import | Rows/s | Commit | Full range read | Backtest (bars)      | Stored\* | JS heap peak |
| --------- | -------- | ------ | ------ | ------ | --------------- | -------------------- | -------- | ------------ |
| 10,000    | 0.7 MB   | 0.3 s  | 33k    | 5 ms   | 0.07 s          | 0.2 s                | 0.5 MB   | 48 MB        |
| 100,000   | 6.6 MB   | 1.9 s  | 53k    | 3 ms   | 0.45 s          | 1.0 s                | 4.5 MB   | 204 MB       |
| 250,000   | 16.5 MB  | 4.8 s  | 52k    | 7 ms   | 1.2 s           | 2.3 s                | 17.7 MB  | 231 MB       |
| 500,000   | 33.4 MB  | 8.3 s  | 60k    | 3 ms   | 2.1 s           | 4.7 s                | 37.1 MB  | 266 MB       |
| 1,000,000 | 63.2 MB  | 15.6 s | 64k    | 4 ms   | 3.9 s           | 9.1 s                | 68.5 MB  | 379 MB       |
| 2,000,000 | 118.5 MB | 30.3 s | 66k    | 4 ms   | 8.9 s           | over limit (not run) | 121.7 MB | 269 MB       |

\* `navigator.storage.estimate()` deltas. Chromium updates this lazily and compresses, so it can under-report.

**How to read this:**

- The JS heap includes the synthetic `File`'s backing store.
- Import memory stays roughly flat with size: 2M rows uses less heap than 1M rows plus a backtest. This is the evidence that the file is not buffered whole.
- These are one machine's numbers, not guarantees. Slower devices and other browsers have not been measured.

**How to reproduce:**

```bash
npx vite dev --host 127.0.0.1 --port 4319 &
node scripts/bench/research-import-bench.mjs out
```

## Backtests from the store (same bridge, same engine)

- `runResearchDatasetBacktest` reads the requested range in batches of 8 chunks, then calls the unchanged `toEngineCandles` bridge per batch.
- Bars that were duplicates or out of order were already flagged at import, and the bridge excludes them. Usable bars are therefore strictly increasing across batches; the function asserts this.
- It then calls the unchanged `runBacktest`. There is no second backtester, and no bid/ask or swap modelling was added.
- **Parity is tested.** The result matches the in-memory path on the same file: metrics, trades, and the input digest (the digest is computed incrementally but is byte-identical). Batch sizes 1 and 5 give identical results.
- **Provenance** gains the requested range, the bar count of the stored dataset, and the number of batches read.

## Migration from the v1 device store

**Source:**

- IndexedDB `fortaflow-vie-local`, object store `series`, one record per dataset with every bar inside it;
- run history in `localStorage` (`fortaflow:personal-runs:v1:<user>`).

**Behaviour:**

- **Idempotent.** Ids are preserved. A record already present (by id, or as the same file for the same instrument and interval) is skipped.
- **Interruption-safe.** Each dataset is written staging-first. A crash leaves only an invisible orphan, which recovery removes, and a re-run completes the migration.
- **Verified.** Every migrated dataset is read back and compared bar by bar in canonical form, and field by field. Absent optional keys, such as `priceSide` on pre-FX records, stay absent. A mismatch deletes the new copy and reports the record.
- **Nothing discarded.**
  - Malformed or unrecognised records stay in the old store and are listed in the UI with a reason.
  - Legacy copies are removed only when the user clicks "Remove verified old copies", only for that user, and only after each copy re-verifies.
- **Tested** with legacy FX and crypto records, a malformed record, a malformed run summary, interruption and a re-run, a missing legacy DB (none is created), and owner-scoped removal.

## Security boundary (read this)

- Owner partitioning is enforced by this code. Every read is scoped to the signed-in user.
- **It is not a security boundary.** Anyone using the same browser profile can read the IndexedDB database with developer tools. The E2E suite records this explicitly: it read 4 of A's dataset rows while B was signed in.
- **Nothing is encrypted.** Nothing is uploaded, there is no account-level sync, and there is no server-side copy.
- Browser storage can be evicted. The workspace shows whether persistent storage is granted, but does not rely on it. Keep your original files.

## Retention

- **Datasets:** kept until the user deletes them. They are never auto-deleted.
- **Staged bars of an unfinished import:** deleted automatically, because they never became a dataset.
- **Session rows:** up to 200 per user are kept, oldest pruned first. They hold metadata only.
- **Run summaries:** up to 200 per user are kept, oldest pruned first. They hold no bars. The v1 cap was 50, in localStorage.

## Browser verification

| Suite                                | Auth                                                                                                                              | Result (24 Nov 2026) | Evidence                                                               |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ---------------------------------------------------------------------- |
| `scripts/e2e/research-workspace.mjs` | **Real**: local GoTrue through the login form, PostgREST, no interception; asserts every Supabase request went to the local stack | **32 / 32**          | [`e2e-real-auth.json`](evidence/research-workspace/e2e-real-auth.json) |
| `scripts/e2e/personal-data.mjs`      | **Mocked** (route interception); kept as a fast UI regression                                                                     | **19 / 19**          | [`e2e-mocked.json`](evidence/research-workspace/e2e-mocked.json)       |

**Real-suite coverage:**

- **Auth:** real sign-in and the session JWT (ES256) validated by GoTrue; sign-out revokes the refresh token; an invalid stored session counts as signed out.
- **Legacy data:** migration including a malformed record.
- **Imports:**
  - crypto and FX files;
  - BOM+CRLF, strict-quote, missing-column, non-CSV, bad-row (with line numbers), non-canonical FX and over-limit rejections;
  - duplicate refusal;
  - cancel, and reload mid-import followed by recovery;
  - a **real `QuotaExceededError`** mid-import (CDP quota override in a fresh origin): rollback, with the existing dataset kept.
- **Backtests:** whole dataset, date range, and a migrated dataset.
- **Persistence:** datasets and run history survive reload and navigation.
- **Separation:** UI separation between users A and B and independent deletes; DB/RLS separation checked with B's own token.

**Findings recorded by the suites:**

- After sign-out, GoTrue refuses the old access token, but **PostgREST still accepts it until it expires** (default 1 h). JWTs are stateless and PostgREST does not check session revocation. This is a property of Supabase, not of this change.
- The CDP quota override takes effect only before an origin first uses storage, which is why that step uses a fresh browser context.
- `navigator.storage.estimate()` is not lowered by the override, so the quota-preflight refusal is covered by the unit suite, with a stubbed estimate.

## Not done in this milestone

- No account-level cloud persistence.
- No bid/ask or swap modelling.
- No Web Worker: parsing runs on the main thread between `setTimeout(0)` yields.
- JSON import is not streamed.
- Firefox and Safari have not been measured.

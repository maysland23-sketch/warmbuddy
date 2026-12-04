# WB Backup PR-A Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a deterministic, device-persisted WarmBuddy snapshot export and make the existing global import entry validate and preview both new snapshots and legacy flat JSON without mutating business state.

**Architecture:** A browser-global `BackupSnapshotModule` is the deep module at the persistent-storage seam. It receives the existing `localforage` and `localStorage` adapters, enumerates only producer-defined namespaces, performs bounded stable reads, canonical UTF-8 SHA-256 validation, and returns serializable results. `BackupModule` remains the UI adapter: it delegates export/download and routes file text to snapshot inspection; its import action is preview-only. The residual inline `executeImport` wrapper is reduced to a harmless delegation so it cannot bypass the module.

**Tech Stack:** Browser JavaScript, existing localforage/localStorage, Web Crypto SHA-256, Node `node:test` with VM-loaded browser modules and fictional storage adapters.

**Spec:** User-provided WB Backup PR-A requirements in the current task; prior evidence report and repository baseline `f02c330b1c1b6c05965e5d89ff7063cbde23b3db`.

## Global Constraints

- Fixed file header: `WB-LOCAL-SNAPSHOT/1` followed by JSON.
- Dedicated snapshot extension; no replacement restore, rollback, global recovery gate, migration, or network reconnect in this PR.
- Reads are direct persistent-layer reads and must not call MemoryModule load/getCML, decay, migration, model, or cloud APIs.
- Include only producer-defined local persistent namespaces; exclude Codex sidecars, runtime-only delete intents, unknown storage contents, and cloud-unpulled history.
- Preserve IDs, sources, timestamps, object fields, array order, and separate localforage/localStorage representations; never content-dedupe.
- Read failures, enumeration failures, unsupported values, instability, bad digest, duplicate backend/key, unsupported version, or unsupported encoding are explicit errors and never “complete” snapshots.
- Preview text and all dynamic metadata use safe text escaping; no import path writes, deletes, invalidates sessions, or reloads.
- Parent checkout remains untouched; branch remains uncommitted and unpushed.

## Review Focus

- An orphan `mm_cache_<projectId>` must be included even when no Store project references it; test it in the export module.
- A failed managed read must not become a missing key or a complete snapshot; test error state and import rejection.
- A value that changes during capture must trigger bounded retry and then an explicit unstable failure; test both stable-after-retry and exhausted retry.
- The old flat importer must not clear sidecars or business keys before preview; test new, legacy, malformed, and unknown-version files through the real BackupModule entry.
- HTML-looking project/error text must remain escaped in modal content; test the rendered preview string.

### Task 1: Snapshot contract and fictional-adapter tests

**Files:**
- Create: `test/backup-snapshot-pr-a.test.js`
- Create: `docs/superpowers/plans/2026-12-04-wb-backup-pr-a.md`

**Interfaces:**
- Tests consume `BackupSnapshotModule.capture`, `serialize`, `inspect`, and `BackupModule.exportData`/`importData` after the later tasks expose them.
- Tests use only fictional adapters and browser stubs; no network, browser profile, database, or real user data.

- [ ] Write tests for complete fictional export coverage, direct-read/no-runtime-call behavior, orphan caches, dual Store states, exclusions, encoding round-trip, digest validation, duplicate/unsupported/corrupt input rejection, bounded mutation handling, and zero-mutation import preview.
- [ ] Run the new test file before implementation and record the expected missing-module failures.

### Task 2: Persistent snapshot module

**Files:**
- Create: `public/js/backup-snapshot.js`

**Interfaces:**
- Produces `BackupSnapshotModule.capture(options)`, `BackupSnapshotModule.serialize(snapshot)`, `BackupSnapshotModule.inspect(text)`, and `BackupSnapshotModule.preview(snapshotOrLegacy)`.
- `capture` accepts injectable `localforage`, `localStorage`, `crypto`, `clock`, `idFactory`, and bounded `maxAttempts` for tests; browser callers use globals.

- [ ] Implement producer-defined key classification, sidecar/unknown exclusion recording without reading excluded values, managed-key state distinctions, and backend/driver metadata.
- [ ] Implement JSON-safe value validation, separate raw-string/localforage encodings, stable reread plus key-set comparison with at most three attempts, and explicit failure results.
- [ ] Implement canonical recursive key-sorted JSON for the body digest, UTF-8 `TextEncoder` bytes, lowercase SHA-256, fixed header, schema/key-policy checks, duplicate detection, and read-only preview counts/differences.
- [ ] Run the focused tests and verify the red cases become green without touching business APIs.

### Task 3: Export entry and script wiring

**Files:**
- Modify: `public/index.html` script order and global export wrapper
- Modify: `public/js/backup.js` global export delegation

**Interfaces:**
- `BackupModule.exportData` calls the snapshot module, creates a `.wb-snapshot` download, and reports explicit failure without download.

- [ ] Load `backup-snapshot.js` before `backup.js` and update the file input accept list for `.wb-snapshot` plus legacy `.json`.
- [ ] Replace broad key iteration with the snapshot module while preserving weekly/memory JSON exports outside this PR.
- [ ] Run export integration tests and verify the generated sample has the fixed header, valid digest, complete coverage, and no network/runtime memory calls.

### Task 4: Read-only import inspection and bypass closure

**Files:**
- Modify: `public/js/backup.js`
- Modify: `public/index.html` residual inline `executeImport`

**Interfaces:**
- `BackupModule.importData` reads a selected file, calls `BackupSnapshotModule.inspect`, and displays only escaped preview/error content.
- `BackupModule.executeImport` is a preview-only compatibility no-op with a user-facing message; no cleanup/write/session invalidation/reload remains on this path.

- [ ] Route new snapshots through header/version/schema/encoding/key-policy/duplicate/digest checks and show scope, counts, dual Store differences, exclusions, anomalies, and the exact unsupported-restore message.
- [ ] Route legacy flat JSON through a safe read-only preview explaining incomplete cache/migration coverage and retaining the file for later handling.
- [ ] Reject malformed, unknown-version, missing-field, unsupported-encoding, and digest-invalid input before any business state operation.
- [ ] Escape project names, metadata, and errors before modal insertion; test the residual inline entry cannot perform the old destructive flow.

### Task 5: Verification and handoff

**Files:**
- No additional production files unless a test-driven fix is required.

- [ ] Run the focused PR-A test file and the relevant existing frontend contract tests under actual Node `v24.16.0`.
- [ ] Run `git diff --check`, inspect `git diff`, and verify parent checkout status remains unchanged while the feature worktree is uncommitted.
- [ ] Report actual commands/results, format/sample, exact inclusion/exclusion rules, consistency bounds, import behavior, remaining limitations, branch/worktree/baseline, and stop for diff review.

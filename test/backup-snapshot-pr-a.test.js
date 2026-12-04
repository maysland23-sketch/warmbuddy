const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');
const { TextEncoder } = require('node:util');

const repo = path.join(__dirname, '..');

function read(file) {
  return fs.readFileSync(path.join(repo, file), 'utf8');
}

function load(file, context) {
  vm.runInContext(read(file), context, { filename: file });
}

function makeLocalForage(initial, options = {}) {
  const values = new Map(Object.entries(initial));
  const calls = { keys: 0, getItem: [], setItem: [], removeItem: [] };
  let readCount = 0;
  const adapter = {
    calls,
    values,
    async keys() {
      calls.keys++;
      if (options.keysError) throw new Error(options.keysError);
      return [...values.keys()];
    },
    async getItem(key) {
      calls.getItem.push(key);
      readCount++;
      if (options.readErrors && options.readErrors.has(key)) {
        throw new Error(options.readErrors.get(key));
      }
      const storedValue = values.has(key) ? values.get(key) : null;
      if (options.onRead) await options.onRead({ key, readCount, values });
      return storedValue;
    },
    async setItem(key, value) {
      calls.setItem.push([key, value]);
      values.set(key, value);
      return value;
    },
    async removeItem(key) {
      calls.removeItem.push(key);
      values.delete(key);
    },
    driver() {
      return 'INDEXEDDB';
    },
    config(name) {
      return { name: 'warmbuddy', storeName: 'keyvaluepairs' }[name];
    }
  };
  return adapter;
}

function makeLocalStorage(initial, options = {}) {
  const values = new Map(Object.entries(initial));
  const calls = { getItem: [], setItem: [], removeItem: [] };
  return {
    values,
    calls,
    get length() {
      if (options.lengthError) throw new Error(options.lengthError);
      return values.size;
    },
    key(index) {
      if (options.keyError) throw new Error(options.keyError);
      return [...values.keys()][index] || null;
    },
    getItem(key) {
      calls.getItem.push(key);
      if (options.readErrors && options.readErrors.has(key)) {
        throw new Error(options.readErrors.get(key));
      }
      return values.has(key) ? values.get(key) : null;
    },
    setItem(key, value) {
      calls.setItem.push([key, value]);
      values.set(key, String(value));
    },
    removeItem(key) {
      calls.removeItem.push(key);
      values.delete(key);
    }
  };
}

function baseContext(overrides = {}) {
  const context = {
    console,
    TextEncoder,
    crypto: webcrypto,
    Blob,
    URL,
    Promise,
    setTimeout,
    clearTimeout,
    ...overrides
  };
  return vm.createContext(context);
}

function loadSnapshot(overrides = {}) {
  const context = baseContext(overrides);
  load('public/js/backup-snapshot.js', context);
  return context;
}

function loadBackup(overrides = {}) {
  const registered = {};
  const context = baseContext({
    AppCore: {
      register(name, module) { registered[name] = module; },
      getModule(name) { return registered[name]; },
      getStore() { return {}; }
    },
    UIModule: {
      toast(message) { context.toasts.push(String(message)); },
      showModal(title, body, actions) { context.modals.push({ title, body, actions }); },
      closeModal() {}
    },
    MemoryModule: {
      getCML() { throw new Error('runtime memory must not be called'); },
      save() { throw new Error('runtime memory must not be called'); },
      importJSON() { throw new Error('runtime memory must not be called'); }
    },
    CodexModule: {
      invalidateAll() { context.invalidations++; }
    },
    fetch() { throw new Error('network must not be called'); },
    ...overrides
  });
  context.toasts = [];
  context.modals = [];
  context.invalidations = 0;
  load('public/js/backup-snapshot.js', context);
  load('public/js/backup.js', context);
  return context;
}

function findRecord(snapshot, backend, key) {
  return snapshot.backends[backend].records.find(record => record.key === key);
}

function canonicalizeForTest(value) {
  if (Array.isArray(value)) return value.map(canonicalizeForTest);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonicalizeForTest(value[key])]));
  }
  return value;
}

async function serializeWithCorrectDigest(snapshot) {
  const copy = JSON.parse(JSON.stringify(snapshot));
  copy.integrity.digest = null;
  const body = JSON.stringify(canonicalizeForTest(copy));
  const hash = await webcrypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  copy.integrity.digest = Array.from(new Uint8Array(hash)).map(byte => byte.toString(16).padStart(2, '0')).join('');
  return `WB-LOCAL-SNAPSHOT/1\n${JSON.stringify(copy)}\n`;
}

async function captureFixture(overrides = {}) {
  const localforage = overrides.localforage || makeLocalForage({});
  const localStorage = overrides.localStorage || makeLocalStorage({});
  const context = loadSnapshot({ localforage, localStorage });
  const result = await context.BackupSnapshotModule.capture({
    localforage,
    localStorage,
    clock: (() => {
      let tick = 0;
      return () => new Date(`2026-12-04T00:00:0${tick++}Z`);
    })(),
    idFactory: () => 'snapshot-fixture-001',
    maxAttempts: overrides.maxAttempts || 3
  });
  return { context, localforage, localStorage, result };
}

test('captures direct persistent state, orphan caches, and legacy memory files without runtime or network reads', async () => {
  const localforage = makeLocalForage({
    'warmbuddy-store': {
      projects: [{ id: 'p1', name: '<img src=x onerror=1>' }],
      activeProject: 'p1'
    },
    'warmbuddy-memory-p1-c1': {
      id: 'legacy-1', source: 'legacy-window', createdAt: '2026-12-04T00:00:00Z', text: 'legacy body'
    },
    'mm_cache_p1': {
      aems: [{ id: 'a-1', source: 'cache', createdAt: '2026-12-04T00:00:01Z', rawDialogue: '<b>body</b>' }],
      usms: [{ id: 'u-1', source: 'starred', updatedAt: '2026-12-04T00:00:01Z' }],
      dlbs: [{ id: 'd-1', source: 'diary', createdAt: '2026-12-04T00:00:01Z' }],
      coreOverview: { current: 'current', history: [{ id: 'h-1', text: 'history' }] },
      pendingSync: [{ id: 'pending-1', op: 'upsert' }],
      ownershipConflicts: [{ id: 'conflict-1', owner: 'other' }]
    },
    'mm_cache_orphan': {
      aem: [{ id: 'orphan-1', source: 'orphan', createdAt: '2026-12-04T00:00:02Z' }]
    },
    mm_migrated_v3: { p1: true },
    userLocation: { city: 'Fiction City' },
    'codex-session-v1:p1:c1': { secret: 'must-not-read' },
    'codex-pending-disconnect-v1:p1:c1': { secret: 'must-not-read' },
    'warmbuddy-unknown': { secret: 'must-not-read' },
    unrelated: { secret: 'must-not-read' }
  }, {
    onRead({ key }) {
      if (key.includes('codex-') || key === 'warmbuddy-unknown' || key === 'unrelated') {
        throw new Error(`excluded key was read: ${key}`);
      }
    }
  });
  const localStorage = makeLocalStorage({
    'warmbuddy-store': JSON.stringify({ projects: [{ id: 'p1', name: 'fallback' }] }),
    userLocation: JSON.stringify({ city: 'Fallback City' }),
    'warmbuddy-unknown': '<script>must not be read</script>',
    'codex-session-v1:p1:c1': 'must not be read'
  });
  const { context, result } = await captureFixture({ localforage, localStorage });

  assert.equal(result.ok, true);
  const snapshot = result.snapshot;
  assert.equal(snapshot.scope.name, 'device-persisted-state');
  assert.equal(snapshot.scope.cloudFetched, false);
  assert.equal(findRecord(snapshot, 'localforage', 'mm_cache_orphan').status, 'present');
  assert.equal(findRecord(snapshot, 'localforage', 'warmbuddy-memory-p1-c1').value.id, 'legacy-1');
  assert.equal(findRecord(snapshot, 'localforage', 'mm_cache_p1').value.aems[0].rawDialogue, '<b>body</b>');
  assert.equal(findRecord(snapshot, 'localforage', 'mm_cache_p1').value.usms[0].id, 'u-1');
  assert.equal(findRecord(snapshot, 'localforage', 'mm_cache_p1').value.dlbs[0].source, 'diary');
  assert.equal(findRecord(snapshot, 'localforage', 'mm_cache_p1').value.coreOverview.history[0].id, 'h-1');
  assert.equal(findRecord(snapshot, 'localforage', 'mm_cache_p1').value.pendingSync[0].id, 'pending-1');
  assert.deepEqual(findRecord(snapshot, 'localforage', 'mm_cache_p1').value.ownershipConflicts, [{ id: 'conflict-1', owner: 'other' }]);
  assert.equal(findRecord(snapshot, 'localStorage', 'warmbuddy-store').encoding, 'utf8-string');
  assert.equal(findRecord(snapshot, 'localStorage', 'warmbuddy-store').rawValue, JSON.stringify({ projects: [{ id: 'p1', name: 'fallback' }] }));
  assert.equal(context.MemoryModule, context.MemoryModule);
  assert.equal(localforage.calls.getItem.includes('codex-session-v1:p1:c1'), false);
  assert.equal(localforage.calls.getItem.includes('warmbuddy-unknown'), false);
  assert.equal(localforage.calls.getItem.includes('unrelated'), false);
  assert.ok(snapshot.exclusions.some(item => item.key === 'warmbuddy-unknown'));
  assert.ok(snapshot.exclusions.some(item => item.key === 'codex-session-v1:p1:c1'));
});

test('retains explicit null, missing, read failure, and dual Store differences distinctly', async () => {
  const localforage = makeLocalForage({
    'warmbuddy-store': { projects: [{ id: 'lf' }] },
    userLocation: null,
    'mm_cache_p1': { aem: [] },
    mm_migrated_v3: { p1: true }
  }, { readErrors: new Map([['mm_migrated_v3', 'managed read failed']]) });
  const localStorage = makeLocalStorage({
    'warmbuddy-store': JSON.stringify({ projects: [{ id: 'ls' }] })
  });
  const { result } = await captureFixture({ localforage, localStorage });

  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'READ_FAILED');

  const cleanLocalForage = makeLocalForage({
    'warmbuddy-store': { projects: [{ id: 'lf' }] },
    userLocation: null
  });
  const clean = await captureFixture({ localforage: cleanLocalForage, localStorage });
  assert.equal(clean.result.ok, true);
  assert.equal(findRecord(clean.result.snapshot, 'localforage', 'userLocation').status, 'null');
  assert.equal(findRecord(clean.result.snapshot, 'localforage', 'mm_migrated_v3').status, 'missing');
  assert.equal(findRecord(clean.result.snapshot, 'localStorage', 'userLocation').status, 'missing');
  assert.equal(clean.result.snapshot.backends.localforage.records.filter(r => r.key === 'warmbuddy-store').length, 1);
  assert.equal(clean.result.snapshot.backends.localStorage.records.filter(r => r.key === 'warmbuddy-store').length, 1);
});

test('serializes with fixed header and deterministic UTF-8 digest, then round-trips values exactly', async () => {
  const localforage = makeLocalForage({
    'warmbuddy-store': { projects: [{ id: 'p1', chats: [{ id: 'c1' }] }] },
    'mm_cache_p1': { aem: [{ id: 'a-1', source: 'fixture', order: 1 }], history: [{ id: 'h-1' }] }
  });
  const localStorage = makeLocalStorage({ 'warmbuddy-store': '{"projects":[{"id":"fallback"}]}' });
  const { context, result } = await captureFixture({ localforage, localStorage });
  assert.equal(result.ok, true);
  const text = await context.BackupSnapshotModule.serialize(result.snapshot);
  assert.match(text, /^WB-LOCAL-SNAPSHOT\/1\n/);
  const inspected = await context.BackupSnapshotModule.inspect(text);
  assert.equal(inspected.ok, true);
  assert.equal(inspected.kind, 'snapshot');
  assert.deepEqual(findRecord(inspected.snapshot, 'localforage', 'mm_cache_p1').value, findRecord(result.snapshot, 'localforage', 'mm_cache_p1').value);
  assert.equal(findRecord(inspected.snapshot, 'localStorage', 'warmbuddy-store').rawValue, '{"projects":[{"id":"fallback"}]}');
  assert.equal(inspected.snapshot.integrity.algorithm, 'SHA-256');
  assert.equal(inspected.snapshot.integrity.utf8, 'TextEncoder');
});

test('retries a value mutation during capture and refuses an always-unstable capture', async () => {
  let mutated = false;
  const localforage = makeLocalForage({ 'mm_cache_p1': { revision: 1 } }, {
    onRead({ key, readCount, values }) {
      if (key === 'mm_cache_p1' && readCount === 1 && !mutated) {
        mutated = true;
        values.set(key, { revision: 2 });
      }
    }
  });
  const first = await captureFixture({ localforage });
  assert.equal(first.result.ok, true);
  assert.equal(first.result.snapshot.capture.attempts, 2);
  assert.equal(findRecord(first.result.snapshot, 'localforage', 'mm_cache_p1').value.revision, 2);

  let revision = 0;
  const unstable = makeLocalForage({ 'mm_cache_p1': { revision: 0 } }, {
    onRead({ key, values }) {
      if (key === 'mm_cache_p1') {
        revision++;
        values.set(key, { revision });
      }
    }
  });
  const failed = await captureFixture({ localforage: unstable, maxAttempts: 3 });
  assert.equal(failed.result.ok, false);
  assert.equal(failed.result.error.code, 'CAPTURE_UNSTABLE');
});

test('checks the final key set after the second value read and retries a new cache key', async () => {
  let added = false;
  const localforage = makeLocalForage({ 'mm_cache_p1': { revision: 1 } }, {
    onRead({ key, readCount, values }) {
      if (key === 'mm_cache_p1' && readCount === 2 && !added) {
        added = true;
        values.set('mm_cache_new-project', { revision: 1 });
      }
    }
  });
  const result = await captureFixture({ localforage });

  assert.equal(result.result.ok, true);
  assert.equal(result.result.snapshot.capture.attempts, 2);
  assert.equal(findRecord(result.result.snapshot, 'localforage', 'mm_cache_new-project').value.revision, 1);
});

test('compares Store contents canonically and reports missing, null, parse failure, and differences separately', async () => {
  const same = await captureFixture({
    localforage: makeLocalForage({ 'warmbuddy-store': { b: 2, a: 1 } }),
    localStorage: makeLocalStorage({ 'warmbuddy-store': '{"a":1, "b":2}' })
  });
  const samePreview = same.context.BackupSnapshotModule.preview(same.result.snapshot);
  assert.equal(samePreview.store.comparison, 'same');
  assert.equal(samePreview.store.difference, false);
  assert.equal(samePreview.store.raw.localStorage.rawValue, '{"a":1, "b":2}');

  const different = await captureFixture({
    localforage: makeLocalForage({ 'warmbuddy-store': { a: 1, b: 2 } }),
    localStorage: makeLocalStorage({ 'warmbuddy-store': '{"a":1,"b":3}' })
  });
  const differentPreview = different.context.BackupSnapshotModule.preview(different.result.snapshot);
  assert.equal(differentPreview.store.comparison, 'different');
  assert.equal(differentPreview.store.difference, true);

  const onlyOne = await captureFixture({
    localforage: makeLocalForage({ 'warmbuddy-store': { a: 1 } }),
    localStorage: makeLocalStorage({})
  });
  const onlyOnePreview = onlyOne.context.BackupSnapshotModule.preview(onlyOne.result.snapshot);
  assert.equal(onlyOnePreview.store.localStorage, 'missing');
  assert.equal(onlyOnePreview.store.comparison, 'not-comparable');
  assert.equal(onlyOnePreview.store.difference, false);

  const explicitNull = await captureFixture({
    localforage: makeLocalForage({ 'warmbuddy-store': null }),
    localStorage: makeLocalStorage({})
  });
  const nullPreview = explicitNull.context.BackupSnapshotModule.preview(explicitNull.result.snapshot);
  assert.equal(nullPreview.store.localforage, 'null');
  assert.equal(nullPreview.store.content.localforage, 'null');
  assert.equal(nullPreview.store.difference, false);

  const invalidFallback = await captureFixture({
    localforage: makeLocalForage({}),
    localStorage: makeLocalStorage({ 'warmbuddy-store': '{not-json' })
  });
  const invalidPreview = invalidFallback.context.BackupSnapshotModule.preview(invalidFallback.result.snapshot);
  assert.equal(invalidPreview.store.content.localStorage, 'parse-failed');
  assert.ok(invalidPreview.anomalies.some(anomaly => /warmbuddy-store/.test(anomaly)));
  assert.equal(invalidPreview.store.raw.localStorage.rawValue, '{not-json');
});

test('fails explicitly on key enumeration errors and lossy persistent values', async () => {
  const enumeration = await captureFixture({
    localforage: makeLocalForage({}, { keysError: 'enumeration denied' }),
    localStorage: makeLocalStorage({})
  });
  assert.equal(enumeration.result.ok, false);
  assert.equal(enumeration.result.error.code, 'ENUMERATION_FAILED');

  const unsupportedValue = await captureFixture({
    localforage: makeLocalForage({ 'mm_cache_p1': { bad: new Date('2026-12-04T00:00:00Z') } }),
    localStorage: makeLocalStorage({})
  });
  assert.equal(unsupportedValue.result.ok, false);
  assert.equal(unsupportedValue.result.error.code, 'UNSUPPORTED_VALUE');
});

test('rejects corrupted, unknown-version, duplicate-key, missing-field, and unsupported-encoding snapshots', async () => {
  const { context, result } = await captureFixture({
    localforage: makeLocalForage({ 'warmbuddy-store': { projects: [] } }),
    localStorage: makeLocalStorage({})
  });
  const text = await context.BackupSnapshotModule.serialize(result.snapshot);
  const body = JSON.parse(text.split('\n').slice(1).join('\n'));

  const corrupted = JSON.parse(JSON.stringify(body));
  corrupted.snapshotId = 'tampered';
  const badDigest = await context.BackupSnapshotModule.inspect(`WB-LOCAL-SNAPSHOT/1\n${JSON.stringify(corrupted)}`);
  assert.equal(badDigest.ok, false);
  assert.equal(badDigest.error.code, 'DIGEST_MISMATCH');

  const unknown = await context.BackupSnapshotModule.inspect(`WB-LOCAL-SNAPSHOT/9\n${JSON.stringify(body)}`);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.error.code, 'UNKNOWN_VERSION');

  const missing = JSON.parse(JSON.stringify(body));
  delete missing.keyPolicyVersion;
  const missingResult = await context.BackupSnapshotModule.inspect(`WB-LOCAL-SNAPSHOT/1\n${JSON.stringify(missing)}`);
  assert.equal(missingResult.ok, false);
  assert.equal(missingResult.error.code, 'MISSING_FIELD');

  const unsupported = JSON.parse(JSON.stringify(body));
  unsupported.backends.localforage.records[0].encoding = 'base64-unknown';
  const unsupportedResult = await context.BackupSnapshotModule.inspect(`WB-LOCAL-SNAPSHOT/1\n${JSON.stringify(unsupported)}`);
  assert.equal(unsupportedResult.ok, false);
  assert.equal(unsupportedResult.error.code, 'UNSUPPORTED_ENCODING');

  const duplicate = JSON.parse(JSON.stringify(body));
  duplicate.backends.localforage.records.push(duplicate.backends.localforage.records[0]);
  const duplicateResult = await context.BackupSnapshotModule.inspect(`WB-LOCAL-SNAPSHOT/1\n${JSON.stringify(duplicate)}`);
  assert.equal(duplicateResult.ok, false);
  assert.equal(duplicateResult.error.code, 'DUPLICATE_BACKEND_KEY');
});

test('rejects structurally invalid records even when the digest is correct and accepts an empty device', async () => {
  const { context, result } = await captureFixture({
    localforage: makeLocalForage({}),
    localStorage: makeLocalStorage({})
  });
  assert.equal(result.ok, true);
  for (const backend of ['localforage', 'localStorage']) {
    for (const key of backend === 'localforage' ? ['warmbuddy-store', 'mm_migrated_v3', 'userLocation'] : ['warmbuddy-store', 'userLocation']) {
      const record = findRecord(result.snapshot, backend, key);
      assert.equal(record.status, 'missing');
      assert.equal(Object.prototype.hasOwnProperty.call(record, 'value'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(record, 'rawValue'), false);
    }
  }

  const missingFixed = JSON.parse(JSON.stringify(result.snapshot));
  missingFixed.backends.localforage.records = missingFixed.backends.localforage.records.filter(record => record.key !== 'mm_migrated_v3');
  const missingFixedResult = await context.BackupSnapshotModule.inspect(await serializeWithCorrectDigest(missingFixed));
  assert.equal(missingFixedResult.ok, false);
  assert.equal(missingFixedResult.error.code, 'MISSING_FIXED_KEY');

  const invalidNull = JSON.parse(JSON.stringify(result.snapshot));
  const invalidNullRecord = invalidNull.backends.localforage.records.find(record => record.key === 'userLocation');
  invalidNullRecord.status = 'null';
  invalidNullRecord.encoding = 'json-value';
  invalidNullRecord.value = { shouldBe: 'null' };
  const invalidNullResult = await context.BackupSnapshotModule.inspect(await serializeWithCorrectDigest(invalidNull));
  assert.equal(invalidNullResult.ok, false);
  assert.equal(invalidNullResult.error.code, 'NULL_VALUE_REQUIRED');

  const presentNull = JSON.parse(JSON.stringify(result.snapshot));
  const presentNullRecord = presentNull.backends.localforage.records.find(record => record.key === 'warmbuddy-store');
  presentNullRecord.status = 'present';
  presentNullRecord.encoding = 'json-value';
  presentNullRecord.value = null;
  const presentNullResult = await context.BackupSnapshotModule.inspect(await serializeWithCorrectDigest(presentNull));
  assert.equal(presentNullResult.ok, false);
  assert.equal(presentNullResult.error.code, 'PRESENT_NULL_VALUE');

  const malformedMissing = JSON.parse(JSON.stringify(result.snapshot));
  malformedMissing.backends.localforage.records.find(record => record.key === 'warmbuddy-store').value = 'must-not-exist';
  const malformedMissingResult = await context.BackupSnapshotModule.inspect(await serializeWithCorrectDigest(malformedMissing));
  assert.equal(malformedMissingResult.ok, false);
  assert.equal(malformedMissingResult.error.code, 'MISSING_PAYLOAD');

  const missingInfo = JSON.parse(JSON.stringify(result.snapshot));
  delete missingInfo.backends.localforage.info.storeName;
  const missingInfoResult = await context.BackupSnapshotModule.inspect(await serializeWithCorrectDigest(missingInfo));
  assert.equal(missingInfoResult.ok, false);
  assert.equal(missingInfoResult.error.code, 'MISSING_FIELD');
});

test('recognizes legacy flat JSON as incomplete read-only preview', async () => {
  const context = loadSnapshot();
  const inspected = await context.BackupSnapshotModule.inspect(JSON.stringify({
    'warmbuddy-store': JSON.stringify({ projects: [{ id: 'legacy-project' }] }),
    'warmbuddy-memory-legacy-project-c1': JSON.stringify({ id: 'legacy-memory' })
  }));
  assert.equal(inspected.ok, true);
  assert.equal(inspected.kind, 'legacy');
  assert.equal(inspected.preview.completeCoverage, false);
  assert.match(inspected.preview.message, /缓存|迁移/);
});

test('real global export entry creates a valid snapshot and never calls runtime memory or network', async () => {
  const localforage = makeLocalForage({
    'warmbuddy-store': { projects: [{ id: 'p1' }] },
    'mm_cache_p1': { aem: [{ id: 'a1' }] }
  });
  const localStorage = makeLocalStorage({ 'warmbuddy-store': '{"projects":[]}' });
  const downloads = [];
  const context = loadBackup({
    localforage,
    localStorage,
    document: {
      createElement(type) {
        if (type !== 'a') throw new Error(`unexpected element: ${type}`);
        return { click() { downloads.push(this); } };
      }
    },
    URL: { createObjectURL() { return 'blob:fixture'; }, revokeObjectURL() {} }
  });
  const exported = await context.BackupModule.exportData();
  assert.equal(exported.filename.endsWith('.wb-snapshot'), true);
  assert.equal(downloads.length, 1);
  const inspected = await context.BackupSnapshotModule.inspect(exported.text);
  assert.equal(inspected.ok, true);
  assert.equal(context.invalidations, 0);
});

test('real export preserves fictional USM undefined fields with a reversible encoding', async () => {
  const usm = {
    id: 'usm-fixture-001',
    rawDialogue: undefined,
    optional: undefined,
    nullable: null,
    nested: {
      absent: {},
      presentUndefined: undefined,
      nullable: null,
      markerNamedFields: {
        type: 'undefined',
        value: 'business-value',
        items: ['business-item']
      }
    },
    entries: [undefined, null, { optional: undefined }]
  };
  const localforage = makeLocalForage({
    'mm_cache_fixture': { usms: [usm] }
  });
  const localStorage = makeLocalStorage({});
  const downloads = [];
  const context = loadBackup({
    localforage,
    localStorage,
    document: {
      createElement(type) {
        if (type !== 'a') throw new Error(`unexpected element: ${type}`);
        return { click() { downloads.push(this); } };
      }
    },
    URL: { createObjectURL() { return 'blob:undefined-fixture'; }, revokeObjectURL() {} }
  });

  const exported = await context.BackupModule.exportData();
  assert.equal(exported.ok, true);
  assert.equal(downloads.length, 1);
  assert.equal(exported.filename.endsWith('.wb-snapshot'), true);

  const inspected = await context.BackupSnapshotModule.inspect(exported.text);
  assert.equal(inspected.ok, true);
  const record = findRecord(inspected.snapshot, 'localforage', 'mm_cache_fixture');
  assert.equal(record.encoding, 'json-value-undefined-v1');
  assert.equal(Object.prototype.hasOwnProperty.call(record.value.usms[0], 'rawDialogue'), true);
  assert.equal(record.value.usms[0].rawDialogue, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(record.value.usms[0], 'optional'), true);
  assert.equal(record.value.usms[0].optional, undefined);
  assert.equal(record.value.usms[0].nullable, null);
  assert.equal(Object.prototype.hasOwnProperty.call(record.value.usms[0].nested, 'presentUndefined'), true);
  assert.equal(Object.prototype.hasOwnProperty.call(record.value.usms[0].nested.absent, 'optional'), false);
  assert.equal(record.value.usms[0].entries[0], undefined);
  assert.equal(0 in record.value.usms[0].entries, true);
  assert.equal(record.value.usms[0].entries[1], null);
  assert.equal(record.value.usms[0].entries[2].optional, undefined);
  assert.equal(record.value.usms[0].nested.markerNamedFields.type, 'undefined');
  assert.equal(record.value.usms[0].nested.markerNamedFields.value, 'business-value');
  assert.equal(context.invalidations, 0);
  assert.equal(localforage.calls.setItem.length, 0);
  assert.equal(localforage.calls.removeItem.length, 0);
  assert.equal(localStorage.calls.setItem.length, 0);
  assert.equal(localStorage.calls.removeItem.length, 0);
});

test('new undefined encoding rejects tampering while old json-value snapshots remain readable', async () => {
  const context = loadSnapshot();
  const captured = await context.BackupSnapshotModule.capture({
    localforage: makeLocalForage({ 'warmbuddy-store': { projects: [{ id: 'old-json' }] } }),
    localStorage: makeLocalStorage({}),
    idFactory: () => 'old-json-fixture',
    clock: () => new Date('2026-12-04T00:00:00Z')
  });
  const oldText = await context.BackupSnapshotModule.serialize(captured.snapshot);
  const oldInspected = await context.BackupSnapshotModule.inspect(oldText);
  assert.equal(oldInspected.ok, true);
  assert.equal(findRecord(oldInspected.snapshot, 'localforage', 'warmbuddy-store').encoding, 'json-value');

  const undefinedCaptured = await context.BackupSnapshotModule.capture({
    localforage: makeLocalForage({ 'mm_cache_fixture': { usms: [{ rawDialogue: undefined, marker: 'original' }] } }),
    localStorage: makeLocalStorage({}),
    idFactory: () => 'undefined-tamper-fixture',
    clock: () => new Date('2026-12-04T00:00:00Z')
  });
  const undefinedText = await context.BackupSnapshotModule.serialize(undefinedCaptured.snapshot);
  const lines = undefinedText.trimEnd().split('\n');
  const body = JSON.parse(lines[1]);
  const wireRecord = findRecord(body, 'localforage', 'mm_cache_fixture');
  function tamperStringNode(node) {
    if (node && node.type === 'string') {
      node.value = 'tampered';
      return true;
    }
    if (node && node.type === 'array') return node.items.some(tamperStringNode);
    if (node && node.type === 'object') return node.properties.some(property => tamperStringNode(property[1]));
    return false;
  }
  assert.equal(tamperStringNode(wireRecord.value), true);
  const tampered = await context.BackupSnapshotModule.inspect(lines[0] + '\n' + JSON.stringify(body) + '\n');
  assert.equal(tampered.ok, false);
  assert.equal(tampered.error.code, 'DIGEST_MISMATCH');
});

test('extended encoding preserves sparse arrays, explicit undefined, and null', async () => {
  const context = loadSnapshot();
  const fixtures = [
    { name: 'hole-only', value: { items: new Array(1) }, length: 1, holes: [0], undefinedIndexes: [], nullIndexes: [] },
    { name: 'hole-and-null', value: { items: [, null] }, length: 2, holes: [0], undefinedIndexes: [], nullIndexes: [1] },
    { name: 'undefined-and-null', value: { items: [undefined, null] }, length: 2, holes: [], undefinedIndexes: [0], nullIndexes: [1] }
  ];

  for (const fixture of fixtures) {
    const captured = await context.BackupSnapshotModule.capture({
      localforage: makeLocalForage({ 'mm_cache_fixture': fixture.value }),
      localStorage: makeLocalStorage({}),
      idFactory: () => 'sparse-array-' + fixture.name,
      clock: () => new Date('2026-12-04T00:00:00Z')
    });
    assert.equal(captured.ok, true, fixture.name);
    const text = await context.BackupSnapshotModule.serialize(captured.snapshot);
    const inspected = await context.BackupSnapshotModule.inspect(text);
    assert.equal(inspected.ok, true, fixture.name);
    const record = findRecord(inspected.snapshot, 'localforage', 'mm_cache_fixture');
    assert.equal(record.encoding, 'json-value-undefined-v1', fixture.name);
    assert.equal(record.value.items.length, fixture.length, fixture.name);
    for (const index of fixture.holes) {
      assert.equal(Object.prototype.hasOwnProperty.call(record.value.items, index), false, fixture.name);
    }
    for (const index of fixture.undefinedIndexes) {
      assert.equal(Object.prototype.hasOwnProperty.call(record.value.items, index), true, fixture.name);
      assert.equal(record.value.items[index], undefined, fixture.name);
    }
    for (const index of fixture.nullIndexes) {
      assert.equal(record.value.items[index], null, fixture.name);
    }
  }
});

test('real import entry previews new, legacy, and malformed files with zero business mutations and escaped text', async () => {
  const localforage = makeLocalForage({ 'warmbuddy-store': { projects: [{ id: 'existing' }] } });
  const localStorage = makeLocalStorage({ 'warmbuddy-store': '{"projects":[{"id":"existing"}]}' });
  const fileQueue = [];
  const context = loadBackup({
    localforage,
    localStorage,
    document: {
      createElement(type) {
        if (type !== 'input') throw new Error(`unexpected element: ${type}`);
        return {
          click() {
            const file = fileQueue.shift();
            this.onchange({ target: { files: file ? [file] : [] } });
          },
          remove() {}
        };
      }
    },
    FileReader: class {
      readAsText(file) {
        queueMicrotask(() => this.onload({ target: { result: file.text } }));
      }
    },
    location: { reload() { context.reloads++; } }
  });

  const snapshotResult = await context.BackupSnapshotModule.capture({
    localforage: makeLocalForage({ 'warmbuddy-store': { projects: [{ id: '<script>alert(1)</script>', name: '<b>unsafe</b>' }] } }),
    localStorage: makeLocalStorage({}),
    idFactory: () => 'import-fixture',
    clock: () => new Date('2026-12-04T00:00:00Z')
  });
  const snapshotText = await context.BackupSnapshotModule.serialize(snapshotResult.snapshot);

  fileQueue.push({ name: 'fixture.wb-snapshot', text: snapshotText });
  await context.BackupModule.importData();
  assert.equal(context.modals.length, 1);
  assert.match(context.modals[0].body, /此版本支持快照检查，配套恢复功能尚未开放/);
  assert.match(context.modals[0].body, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(context.modals[0].body, /<script>alert/);
  assert.equal(localforage.calls.setItem.length, 0);
  assert.equal(localforage.calls.removeItem.length, 0);
  assert.equal(localStorage.calls.setItem.length, 0);
  assert.equal(localStorage.calls.removeItem.length, 0);
  assert.equal(context.invalidations, 0);
  assert.equal(context.reloads || 0, 0);

  fileQueue.push({ name: 'legacy.json', text: JSON.stringify({ 'warmbuddy-store': '{}', 'warmbuddy-memory-p1-c1': '{}' }) });
  await context.BackupModule.importData();
  assert.match(context.modals[1].body, /旧版扁平 JSON/);
  assert.match(context.modals[1].body, /缓存|迁移/);
  assert.equal(localforage.calls.removeItem.length, 0);

  fileQueue.push({ name: 'bad.json', text: '{not-json' });
  await context.BackupModule.importData();
  assert.match(context.toasts.at(-1), /无效|错误/);
  assert.equal(localforage.calls.setItem.length, 0);
  assert.equal(context.invalidations, 0);
  assert.equal(context.reloads || 0, 0);
});

test('real import entry renders canonical Store comparison states without business mutations', async () => {
  const localforage = makeLocalForage({ 'warmbuddy-store': { projects: [{ id: 'existing' }] } });
  const localStorage = makeLocalStorage({ 'warmbuddy-store': '{"projects":[{"id":"existing"}]}' });
  const fileQueue = [];
  let reloads = 0;
  const context = loadBackup({
    localforage,
    localStorage,
    document: {
      createElement(type) {
        if (type !== 'input') throw new Error(`unexpected element: ${type}`);
        return {
          click() {
            const file = fileQueue.shift();
            this.onchange({ target: { files: file ? [file] : [] } });
          },
          remove() {}
        };
      }
    },
    FileReader: class {
      readAsText(file) {
        queueMicrotask(() => this.onload({ target: { result: file.text } }));
      }
    },
    location: { reload() { reloads++; } }
  });

  async function snapshotText(lfValues, lsValues) {
    const captured = await context.BackupSnapshotModule.capture({
      localforage: makeLocalForage(lfValues),
      localStorage: makeLocalStorage(lsValues),
      idFactory: () => 'import-comparison-fixture',
      clock: () => new Date('2026-12-04T00:00:00Z')
    });
    assert.equal(captured.ok, true);
    return context.BackupSnapshotModule.serialize(captured.snapshot);
  }

  fileQueue.push({
    name: 'same.wb-snapshot',
    text: await snapshotText(
      { 'warmbuddy-store': { b: 2, a: 1 } },
      { 'warmbuddy-store': '{"a":1, "b":2}' }
    )
  });
  await context.BackupModule.importData();
  assert.match(context.modals[0].body, /两份内容一致/);
  assert.doesNotMatch(context.modals[0].body, /未发现两份内容差异/);
  assert.match(context.modals[0].body, /可解析/);

  fileQueue.push({
    name: 'different.wb-snapshot',
    text: await snapshotText(
      { 'warmbuddy-store': { projects: [{ id: 'left' }] } },
      { 'warmbuddy-store': '{"projects":[{"id":"right"}]}' }
    )
  });
  await context.BackupModule.importData();
  assert.match(context.modals[1].body, /两份内容不同/);

  fileQueue.push({
    name: 'parse-failed.wb-snapshot',
    text: await snapshotText(
      { 'warmbuddy-store': { projects: [] } },
      { 'warmbuddy-store': '{not-json' }
    )
  });
  await context.BackupModule.importData();
  assert.match(context.modals[2].body, /两份材料暂无法比较/);
  assert.match(context.modals[2].body, /解析失败/);
  assert.match(context.modals[2].body, /无法解析为 JSON/);
  assert.doesNotMatch(context.modals[2].body, /未发现两份内容差异/);

  fileQueue.push({
    name: 'missing-store.wb-snapshot',
    text: await snapshotText({ 'warmbuddy-store': { projects: [] } }, {})
  });
  await context.BackupModule.importData();
  assert.match(context.modals[3].body, /两份材料暂无法比较/);
  assert.match(context.modals[3].body, /localStorage/);
  assert.match(context.modals[3].body, /缺失/);

  assert.equal(localforage.calls.setItem.length, 0);
  assert.equal(localforage.calls.removeItem.length, 0);
  assert.equal(localStorage.calls.setItem.length, 0);
  assert.equal(localStorage.calls.removeItem.length, 0);
  assert.equal(context.invalidations, 0);
  assert.equal(reloads, 0);
});

test('compatibility executeImport entry is preview-only and cannot invoke the former destructive path', async () => {
  const localforage = makeLocalForage({ 'warmbuddy-store': {} });
  const localStorage = makeLocalStorage({ 'warmbuddy-store': '{}' });
  const context = loadBackup({ localforage, localStorage });
  await context.BackupModule.executeImport();
  assert.equal(localforage.calls.removeItem.length, 0);
  assert.equal(localforage.calls.setItem.length, 0);
  assert.equal(localStorage.calls.removeItem.length, 0);
  assert.equal(context.invalidations, 0);
});

test('index entry delegates compatibility executeImport instead of retaining cleanup/write/reload code', () => {
  const index = read('public/index.html');
  const executeStart = index.indexOf('async function executeImport()');
  const executeEnd = index.indexOf('function clearAllData', executeStart);
  const executeBody = index.slice(executeStart, executeEnd);
  assert.doesNotMatch(executeBody, /localforage\.keys|removeItem|setItem|reload|pendingImportData|_importLock/);
  assert.doesNotMatch(index, /pendingImportData/);
  assert.match(executeBody, /getModule\('backup'\)/);
  assert.match(index, /js\/backup-snapshot\.js/);
});

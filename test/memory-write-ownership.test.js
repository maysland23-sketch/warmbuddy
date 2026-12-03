'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const appCoreSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-core.js'), 'utf8');
const memorySource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'memory.js'), 'utf8');
const indexSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');

function makeProject(id) {
  return { id, name: id, apiConfig: {}, memories: [], chats: [{ id: `${id}-window`, messages: [] }] };
}

function makeMemoryScenario({ fetchImpl, localforageValues = {}, getItemImpl } = {}) {
  const timers = [];
  const saved = [];
  const values = localforageValues || {};
  const localforage = {
    async getItem(key) {
      if (getItemImpl) return getItemImpl(key, values);
      return values[key] === undefined ? null : values[key];
    },
    async setItem(key, value) { values[key] = value; saved.push({ key, value }); },
    async keys() { return Object.keys(values); }
  };
  const context = {
    console,
    Promise,
    Date,
    Math,
    URL,
    TextEncoder,
    TextDecoder,
    localforage,
    localStorage: { getItem: () => null, setItem() {} },
    window: { location: { hostname: 'localhost', port: '3000', search: '' } },
    document: { addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; } },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })),
    setTimeout(fn, delay) { const timer = { fn, delay, cleared: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { if (timer) timer.cleared = true; }
  };
  vm.createContext(context);
  vm.runInContext(appCoreSource, context, { filename: 'public/js/app-core.js' });
  vm.runInContext(memorySource, context, { filename: 'public/js/memory.js' });
  const MemoryModule = context.window.MemoryModule;
  context.AppCore.register('memory', MemoryModule);
  context.AppCore.register('litterbox', { trigger() {} });
  context.UIModule = { toast() {} };
  return { context, AppCore: context.AppCore, MemoryModule, timers, saved, values };
}

function installCache(MemoryModule, projectId, memories) {
  MemoryModule._cache[projectId] = {
    aems: [], usms: memories, dlbs: [],
    derivedPatterns: { lastDerived: null, triggerCount: 0, patterns: [] },
    personalityProfiles: {}, reflections: [], affectGraph: { edges: {} },
    evictedMessages: [], deriveTriggers: { aemSince: 0, usmSince: 0, lastWeekly: '' },
    lastMaintenance: '', coreOverview: null, _labelMigrationDone: true, _loaded: true
  };
  MemoryModule._dirty[projectId] = false;
}

test('delete sends its launch-time owner and commits local deletion only after server success', async () => {
  const requests = [];
  const scenario = makeMemoryScenario({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: false, status: 404, json: async () => ({ ok: false, code: 'MEMORY_NOT_FOUND' }) };
    }
  });
  const { AppCore, MemoryModule } = scenario;
  const projectA = makeProject('project-a');
  const projectB = makeProject('project-b');
  AppCore.getStore().projects = [projectA, projectB];
  installCache(MemoryModule, 'project-a', [{ id: 'memory-a', summary: 'A synthetic memory', sourceProjectId: 'project-a' }]);
  installCache(MemoryModule, 'project-b', [{ id: 'memory-a', summary: 'B synthetic memory', sourceProjectId: 'project-b' }]);

  await assert.rejects(MemoryModule.remove('project-a', 'memory-a'), error => error.status === 404);
  assert.equal(MemoryModule._cache['project-a'].usms.length, 1);
  assert.equal(MemoryModule._cache['project-b'].usms.length, 1);
  assert.match(requests[0].url, /\/api\/memories\/memory-a\?projectId=project-a$/);
  assert.equal(requests[0].options.method, 'DELETE');

  scenario.context.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, deleted: 1 }) });
  await MemoryModule.remove('project-a', 'memory-a');
  assert.equal(MemoryModule._cache['project-a'].usms.length, 0);
  assert.equal(MemoryModule._cache['project-b'].usms.length, 1);
});

test('local update allowlists mutable fields and keeps cloud failure dirty', async () => {
  const requests = [];
  const scenario = makeMemoryScenario({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return { ok: false, status: 500, json: async () => ({ ok: false, code: 'MEMORY_DATABASE_ERROR' }) };
    }
  });
  const { AppCore, MemoryModule } = scenario;
  AppCore.getStore().projects = [makeProject('project-a'), makeProject('project-b')];
  installCache(MemoryModule, 'project-a', [{
    id: 'memory-a', summary: 'old summary', sourceProjectId: 'project-a', metadata: { keep: 'old' }, starred: true
  }]);
  installCache(MemoryModule, 'project-b', []);

  await assert.rejects(
    MemoryModule.update('project-a', 'memory-a', {
      summary: 'new summary', projectId: 'project-b', project_id: 'project-b',
      sourceProjectId: 'project-b', metadata: { keep: 'new' }, notAllowed: 'ignored'
    }),
    error => error.status === 500
  );
  const memory = MemoryModule._cache['project-a'].usms[0];
  assert.equal(memory.summary, 'new summary');
  assert.equal(memory.sourceProjectId, 'project-a');
  assert.equal(memory.projectId, undefined);
  assert.equal(memory.project_id, undefined);
  assert.deepEqual(memory.metadata, { keep: 'new' });
  assert.equal(MemoryModule._cache['project-b'].usms.length, 0);
  assert.equal(MemoryModule._dirty['project-a'], true);
  const body = JSON.parse(requests[0].options.body);
  assert.equal(body.projectId, 'project-a');
  assert.equal(body.memories[0].metadata.metadata.keep, 'new');
});

test('delete waits for an older upload and does not allow the deleted card to revive', async () => {
  const requests = [];
  const resolvers = [];
  const scenario = makeMemoryScenario({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Promise(resolve => resolvers.push(resolve));
    }
  });
  const { AppCore, MemoryModule } = scenario;
  AppCore.getStore().projects = [makeProject('project-a')];
  installCache(MemoryModule, 'project-a', [{ id: 'memory-a', summary: 'old', sourceProjectId: 'project-a' }]);

  const upload = MemoryModule.syncNow('project-a');
  await Promise.resolve();
  const deletion = MemoryModule.remove('project-a', 'memory-a');
  await Promise.resolve();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].options.method, 'POST');

  resolvers.shift()({ ok: true, status: 200, json: async () => ({ ok: true }) });
  await upload;
  await Promise.resolve();
  assert.equal(requests.length, 2);
  assert.equal(requests[1].options.method, 'DELETE');
  resolvers.shift()({ ok: true, status: 200, json: async () => ({ ok: true, deleted: 1 }) });
  await deletion;
  assert.equal(MemoryModule._cache['project-a'].usms.length, 0);
});

test('delete of A is not blocked by a queued update of unrelated B', async () => {
  const requests = [];
  const resolvers = [];
  const scenario = makeMemoryScenario({
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return new Promise(resolve => resolvers.push(resolve));
    }
  });
  const { AppCore, MemoryModule } = scenario;
  AppCore.getStore().projects = [makeProject('project-a'), makeProject('project-b')];
  installCache(MemoryModule, 'project-a', [
    { id: 'memory-a', summary: 'A synthetic memory', sourceProjectId: 'project-a' },
    { id: 'memory-b', summary: 'B old', sourceProjectId: 'project-a' }
  ]);
  installCache(MemoryModule, 'project-b', [{ id: 'memory-a', summary: 'B project copy', sourceProjectId: 'project-b' }]);

  const deletion = MemoryModule.remove('project-a', 'memory-a');
  await Promise.resolve();
  const updateB = MemoryModule.update('project-a', 'memory-b', { summary: 'B new' });
  await Promise.resolve();
  assert.equal(requests[0].options.method, 'DELETE');
  resolvers.shift()({ ok: true, status: 200, json: async () => ({ ok: true, deleted: 1 }) });
  await deletion;
  await Promise.resolve();
  assert.equal(requests[1].options.method, 'POST');
  const body = JSON.parse(requests[1].options.body);
  assert.deepEqual(body.memories.map(memory => memory.id), ['memory-b']);
  resolvers.shift()({ ok: true, status: 200, json: async () => ({ ok: true, written: 1 }) });
  await updateB;
  assert.equal(MemoryModule._cache['project-a'].usms.some(memory => memory.id === 'memory-a'), false);
  assert.equal(MemoryModule._cache['project-a'].usms.find(memory => memory.id === 'memory-b').summary, 'B new');
  assert.equal(MemoryModule._cache['project-b'].usms[0].summary, 'B project copy');
});

test('late cache and cloud reads cannot resurrect a successfully deleted card', async () => {
  let resolveCacheRead;
  let resolveCloudRead;
  const oldCache = {
    aems: [],
    usms: [
      { id: 'memory-a', summary: 'old cached A', sourceProjectId: 'project-a' },
      { id: 'memory-b', summary: 'cached B', sourceProjectId: 'project-a' }
    ],
    dlbs: [],
    _version: 1,
    _mutationRevision: 0,
    _memoryRevision: {},
    _pendingSync: { revision: 0, all: false, ids: {} }
  };
  const requests = [];
  const scenario = makeMemoryScenario({
    localforageValues: { 'mm_cache_project-a': oldCache },
    getItemImpl: (key, values) => key === 'mm_cache_project-a'
      ? new Promise(resolve => { resolveCacheRead = resolve; })
      : (values[key] === undefined ? null : values[key]),
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      if (options && options.method === 'DELETE') {
        return { ok: true, status: 200, json: async () => ({ ok: true, deleted: 1 }) };
      }
      if (url.endsWith('/api/memories/project-a')) {
        return new Promise(resolve => { resolveCloudRead = resolve; });
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
  });
  const { AppCore, MemoryModule } = scenario;
  AppCore.getStore().projects = [makeProject('project-a'), makeProject('project-b')];
  installCache(MemoryModule, 'project-a', [
    { id: 'memory-a', summary: 'current A', sourceProjectId: 'project-a' },
    { id: 'memory-b', summary: 'current B', sourceProjectId: 'project-a' }
  ]);
  installCache(MemoryModule, 'project-b', [{ id: 'memory-a', summary: 'other project A', sourceProjectId: 'project-b' }]);

  const loading = MemoryModule.load('project-a');
  await Promise.resolve();
  await MemoryModule.remove('project-a', 'memory-a');
  assert.equal(MemoryModule._cache['project-a'].usms.some(memory => memory.id === 'memory-a'), false);

  resolveCacheRead(oldCache);
  for (let attempt = 0; attempt < 10 && !resolveCloudRead; attempt++) await Promise.resolve();
  assert.equal(typeof resolveCloudRead, 'function');
  resolveCloudRead({
    ok: true,
    status: 200,
    json: async () => ({
      aems: [],
      usms: [
        { id: 'memory-a', content: 'old cloud A', type: 'usm', metadata: {} },
        { id: 'memory-b', content: 'cloud B', type: 'usm', metadata: {} }
      ],
      dlbs: []
    })
  });
  await loading;

  assert.equal(MemoryModule._cache['project-a'].usms.some(memory => memory.id === 'memory-a'), false);
  assert.equal(MemoryModule._cache['project-a'].usms.find(memory => memory.id === 'memory-b').summary, 'current B');
  assert.equal(MemoryModule._cache['project-b'].usms[0].summary, 'other project A');

  let uploadBody;
  scenario.context.fetch = async (_url, options) => {
    uploadBody = JSON.parse(options.body);
    return { ok: true, status: 200, json: async () => ({ ok: true, written: 1 }) };
  };
  await MemoryModule.syncNow('project-a');
  assert.deepEqual(uploadBody.memories.map(memory => memory.id), ['memory-b']);
  assert.equal(requests.filter(request => request.options && request.options.method === 'DELETE').length, 1);
});

test('same-card update after delete begins returns an explicit conflict', async () => {
  let resolveDelete;
  const scenario = makeMemoryScenario({
    fetchImpl: async (_url, options) => options.method === 'DELETE'
      ? new Promise(resolve => { resolveDelete = resolve; })
      : { ok: true, status: 200, json: async () => ({ ok: true }) }
  });
  const { AppCore, MemoryModule } = scenario;
  AppCore.getStore().projects = [makeProject('project-a')];
  installCache(MemoryModule, 'project-a', [{ id: 'memory-a', summary: 'old', sourceProjectId: 'project-a' }]);
  const deletion = MemoryModule.remove('project-a', 'memory-a');
  await Promise.resolve();
  await assert.rejects(MemoryModule.update('project-a', 'memory-a', { summary: 'racing edit' }), error => error.code === 'MEMORY_DELETE_IN_PROGRESS');
  resolveDelete({ ok: true, status: 200, json: async () => ({ ok: true, deleted: 1 }) });
  await deletion;
  assert.equal(MemoryModule._cache['project-a'].usms.length, 0);
});

test('late success for an older version keeps a newer pending version dirty', async () => {
  const requests = [];
  const resolvers = [];
  const scenario = makeMemoryScenario({
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return new Promise(resolve => resolvers.push(resolve));
    }
  });
  const { AppCore, MemoryModule } = scenario;
  AppCore.getStore().projects = [makeProject('project-a')];
  installCache(MemoryModule, 'project-a', [{ id: 'memory-a', summary: 'old', sourceProjectId: 'project-a' }]);

  const first = MemoryModule.syncNow('project-a');
  await Promise.resolve();
  const newer = MemoryModule.update('project-a', 'memory-a', { summary: 'newer' });
  assert.equal(requests.length, 1);
  resolvers.shift()({ ok: true, status: 200, json: async () => ({ ok: true, written: 1 }) });
  await first;
  assert.equal(MemoryModule._dirty['project-a'], true);
  assert.equal(MemoryModule._pendingSync['project-a'].ids['memory-a'] > 0, true);
  await Promise.resolve();
  assert.equal(requests.length, 2);
  resolvers.shift()({ ok: true, status: 200, json: async () => ({ ok: true, written: 1 }) });
  await newer;
  assert.equal(MemoryModule._dirty['project-a'], false);
  assert.equal(MemoryModule._pendingSync['project-a'].ids['memory-a'], undefined);
});

test('failed local edit survives module reinitialization until its matching sync succeeds', async () => {
  const sharedValues = {};
  const first = makeMemoryScenario({
    localforageValues: sharedValues,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ ok: false, code: 'MEMORY_DATABASE_ERROR' }) })
  });
  first.AppCore.getStore().projects = [makeProject('project-a')];
  installCache(first.MemoryModule, 'project-a', [{ id: 'memory-a', summary: 'old local', sourceProjectId: 'project-a' }]);
  await assert.rejects(first.MemoryModule.update('project-a', 'memory-a', { summary: 'new local' }), error => error.status === 500);
  await first.MemoryModule.save('project-a');
  assert.equal(sharedValues['mm_cache_project-a']._pendingSync.ids['memory-a'] > 0, true);

  const second = makeMemoryScenario({
    localforageValues: sharedValues,
    fetchImpl: async url => url.endsWith('/api/memories/project-a')
      ? { ok: true, status: 200, json: async () => ({ aems: [], usms: [{ id: 'memory-a', summary: 'old cloud', content: 'old cloud', metadata: {} }], dlbs: [] }) }
      : { ok: true, status: 200, json: async () => ({ ok: true }) }
  });
  second.AppCore.getStore().projects = [makeProject('project-a')];
  await second.MemoryModule.load('project-a');
  assert.equal(second.MemoryModule._cache['project-a'].usms[0].summary, 'new local');
  second.context.fetch = async () => ({ ok: true, status: 200, json: async () => ({ ok: true, written: 1 }) });
  await second.MemoryModule.syncNow('project-a');
  await second.MemoryModule.save('project-a');
  assert.equal(sharedValues['mm_cache_project-a']._pendingSync.ids['memory-a'], undefined);
});

test('full sync sends 501 legal memories in bounded batches and keeps dirty state after a mid-batch failure', async () => {
  const requests = [];
  const serverIds = new Set();
  let attempt = 0;
  let failMidBatch = true;
  const scenario = makeMemoryScenario({
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      attempt += 1;
      if (!(failMidBatch && attempt === 2)) {
        requests.at(-1).memories.forEach(memory => serverIds.add(memory.id));
      }
      return failMidBatch && attempt === 2
        ? { ok: false, status: 500, json: async () => ({ ok: false, code: 'MEMORY_DATABASE_ERROR' }) }
        : { ok: true, status: 200, json: async () => ({ ok: true, written: requests.at(-1).memories.length }) };
    }
  });
  const { AppCore, MemoryModule } = scenario;
  const project = makeProject('project-a');
  project.memories = [{ id: 'ltm-0', content: 'synthetic LTM' }];
  AppCore.getStore().projects = [project];
  installCache(MemoryModule, 'project-a', []);
  MemoryModule._cache['project-a'].aems = Array.from({ length: 200 }, (_, index) => ({ id: `aem-${index}`, summary: `AEM ${index}` }));
  MemoryModule._cache['project-a'].usms = Array.from({ length: 200 }, (_, index) => ({ id: `usm-${index}`, summary: `USM ${index}` }));
  MemoryModule._cache['project-a'].dlbs = Array.from({ length: 100 }, (_, index) => ({ id: `dlb-${index}`, summary: `DLB ${index}` }));
  MemoryModule._dirty['project-a'] = true;

  await assert.rejects(MemoryModule.syncNow('project-a'), error => error.partial === true && error.completedBatches === 1);
  assert.deepEqual(requests.map(request => request.memories.length), [500, 1]);
  assert.equal(new Set(requests.flatMap(request => request.memories.map(memory => memory.id))).size, 501);
  assert.equal(serverIds.size, 500);
  assert.equal(MemoryModule._dirty['project-a'], true);

  failMidBatch = false;
  attempt = 0;
  requests.length = 0;
  await MemoryModule.syncNow('project-a');
  assert.deepEqual(requests.map(request => request.memories.length), [500, 1]);
  assert.equal(new Set(requests.flatMap(request => request.memories.map(memory => memory.id))).size, 501);
  assert.equal(serverIds.size, 501);
  assert.equal(MemoryModule._dirty['project-a'], false);
});

test('full sync rejects duplicate IDs across layers before splitting or sending', async () => {
  let fetchCount = 0;
  const scenario = makeMemoryScenario({
    fetchImpl: async () => { fetchCount += 1; return { ok: true, status: 200, json: async () => ({ ok: true }) }; }
  });
  const { AppCore, MemoryModule } = scenario;
  AppCore.getStore().projects = [makeProject('project-a')];
  installCache(MemoryModule, 'project-a', [{ id: 'duplicate-id', summary: 'USM' }]);
  MemoryModule._cache['project-a'].aems = [{ id: 'duplicate-id', summary: 'AEM' }];
  await assert.rejects(MemoryModule.syncNow('project-a'), error => error.code === 'DUPLICATE_MEMORY_ID');
  assert.equal(fetchCount, 0);
});

test('legacy migration leaves source and marker untouched when sync returns non-2xx', async () => {
  const source = {
    projects: [{ id: 'project-a', memories: [{ id: 'legacy-a', content: 'synthetic source' }] }]
  };
  const scenario = makeMemoryScenario({
    localforageValues: { 'warmbuddy-store': source },
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ error: 'synthetic failure' }) })
  });
  const result = await scenario.MemoryModule.migrateFromLegacy();
  assert.equal(result.failed, true);
  assert.equal(scenario.values.mm_migrated_v3, undefined);
  assert.deepEqual(source.projects[0].memories, [{ id: 'legacy-a', content: 'synthetic source' }]);
});

test('label dialog captures project owner at open time', async () => {
  const start = indexSource.indexOf('function openLabelPicker');
  const end = indexSource.indexOf('\n// v2.0: Manual export', start);
  assert.ok(start >= 0 && end > start);
  const elements = {
    labelPickerMemId: { value: 'memory-a' },
    labelPickerProjectId: { value: 'project-a' },
    labelPickerPrimary: { value: '生活' },
    labelPickerSecondary: { value: '饮食', innerHTML: '' }
  };
  let activeProject = { id: 'project-a' };
  let savedOwner;
  let modalBody = '';
  const sandbox = {
    MemoryModule: {
      getLabelCatalog: () => ({ '生活': ['饮食'] }),
      setMemoryLabel: (projectId, memoryId) => { savedOwner = { projectId, memoryId }; return Promise.resolve({ ok: true }); }
    },
    AppCore: { escapeHtml: text => String(text), getProjectById: id => ({ id }) },
    getActiveProject: () => activeProject,
    $: id => elements[id] || null,
    jsq: text => String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;'),
    showModal: (_title, body) => { modalBody = body; },
    closeModal() {},
    renderMemoryPanelBody() {},
    UIModule: { toast() {} }
  };
  vm.runInNewContext(indexSource.slice(start, end), sandbox, { filename: 'public/index.html' });
  sandbox.openLabelPicker('memory-a', '生活', '饮食');
  activeProject = { id: 'project-b' };
  await sandbox.applyLabel();
  assert.match(modalBody, /labelPickerProjectId/);
  assert.match(modalBody, /project-a/);
  assert.deepEqual(savedOwner, { projectId: 'project-a', memoryId: 'memory-a' });
});

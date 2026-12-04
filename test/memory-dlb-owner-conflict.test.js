'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const appCoreSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-core.js'), 'utf8');
const memorySource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'memory.js'), 'utf8');
const indexSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const litterboxSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'litterbox.js'), 'utf8');

function deferred() {
  let resolve;
  const promise = new Promise(value => { resolve = value; });
  return { promise, resolve };
}

function nextTurn() {
  return new Promise(resolve => setImmediate(resolve));
}

function makeProject(id) {
  return {
    id,
    name: id,
    apiConfig: { apiKey: `${id}-key`, endpoint: `${id}-endpoint`, model: `${id}-model`, enabled: true },
    memories: [],
    chats: [{ id: `${id}-window`, name: `${id} window`, messages: [{ role: 'user', text: 'fictional message' }] }]
  };
}

function makeLitterScenario() {
  const projectA = makeProject('project-a');
  const projectB = makeProject('project-b');
  const store = { activeProject: 'project-a', activeChat: 'project-a-window', projects: [projectA, projectB], litterThoughts: [] };
  const cml = { 'project-a': { diaryAndLitterbox: [] }, 'project-b': { diaryAndLitterbox: [] } };
  const requests = [];
  const addedRows = [];
  let fetchImpl = async () => ({ ok: true, json: async () => ({ reply: { content: 'fictional summary' } }) });
  const context = {
    console,
    AppCore: {
      getStore: () => store,
      getActiveChatObj: () => store.projects.find(project => project.id === store.activeProject)?.chats.find(chat => chat.id === store.activeChat) || null,
      getActiveProject: () => store.projects.find(project => project.id === store.activeProject) || null,
      getActiveApiConfig: () => store.projects.find(project => project.id === store.activeProject)?.apiConfig || null,
      getProjectById: id => store.projects.find(project => project.id === id) || null,
      BACKEND_URL: 'https://fictional.invalid',
      gid: prefix => `${prefix}fictional`,
      fmtDate: () => ({ iso: '2099-01-01' }),
      nowTime: () => '00:00',
      generateMsgId: () => 'fictional-message',
      recordTokenEvent() {},
      getModule: name => name === 'chat' ? { renderChatMessages() {} } : null,
      register(name, value) { context[name] = value; }
    },
    MemoryModule: {
      getCML: projectId => cml[projectId],
      addDLB(projectId, row) {
        addedRows.push({ projectId, row });
        cml[projectId].diaryAndLitterbox.unshift(row);
        return Promise.resolve({ ok: true, projectId, id: row.id });
      },
      save() { return Promise.resolve({ ok: true }); }
    },
    ChatTimeModule: { createMessage: value => value },
    fetch: async (url, options) => {
      requests.push({ url, options: options ? JSON.parse(options.body) : null });
      return fetchImpl(url, options);
    },
    sendPushNotification() {}
  };
  vm.createContext(context);
  vm.runInContext(litterboxSource, context, { filename: 'public/js/litterbox.js' });
  return {
    context,
    store,
    cml,
    requests,
    addedRows,
    setFetch(value) { fetchImpl = value; },
    module: context.LitterBoxModule
  };
}

function makeMemoryScenario({ fetchImpl, localforageValues = {} } = {}) {
  const values = localforageValues;
  const timers = [];
  const localforage = {
    async getItem(key) { return values[key] === undefined ? null : values[key]; },
    async setItem(key, value) { values[key] = value; },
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
  context.MemoryModule = MemoryModule;
  context.AppCore.register('memory', MemoryModule);
  context.UIModule = { toast() {} };
  return { context, AppCore: context.AppCore, MemoryModule, values, timers };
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

test('DLB generation and summary both stay with the launch owner across project switches', async () => {
  const scenario = makeLitterScenario();
  const generation = deferred();
  const summary = deferred();
  scenario.setFetch(async (_url, options) => {
    const request = JSON.parse(options.body);
    if (scenario.requests.length === 1) {
      await generation.promise;
      return { ok: true, json: async () => ({ reply: { content: 'fictional thought' } }) };
    }
    assert.equal(request.projectId, 'project-a');
    assert.equal(request.windowId, 'project-a-window');
    await summary.promise;
    return { ok: true, json: async () => ({ reply: { content: 'fictional summary' } }) };
  });

  const owner = { projectId: 'project-a', chatId: 'project-a-window', apiConfig: scenario.store.projects[0].apiConfig };
  const running = scenario.module.trigger('晚安', 'fictional response', owner);
  await nextTurn();
  scenario.store.activeProject = 'project-b';
  scenario.store.activeChat = 'project-b-window';
  generation.resolve();
  while (scenario.requests.length < 2) await nextTurn();
  summary.resolve();
  await running;
  await nextTurn();

  assert.equal(scenario.addedRows.length, 1);
  assert.equal(scenario.addedRows[0].projectId, 'project-a');
  assert.equal(scenario.addedRows[0].row.sourceProjectId, 'project-a');
  assert.equal(scenario.addedRows[0].row.sourceChatId, 'project-a-window');
  assert.equal(scenario.addedRows[0].row.sourceWindowId, 'project-a-window');
  assert.equal(scenario.cml['project-b'].diaryAndLitterbox.length, 0);
  assert.equal(scenario.store.litterThoughts[0].sourceProjectId, 'project-a');
  assert.equal(scenario.store.litterThoughts[0].sourceChatId, 'project-a-window');
});

test('explicit main-chat owner survives a project switch and an unavailable owner stops the write', async () => {
  const scenario = makeLitterScenario();
  const summary = deferred();
  scenario.setFetch(async () => {
    await summary.promise;
    return { ok: true, json: async () => ({ reply: { content: 'fictional summary' } }) };
  });
  const projectA = scenario.store.projects[0];
  const chatA = projectA.chats[0];
  const pending = scenario.module.ingestFromMainChat('fictional DLB content', 'unclear', chatA, {
    projectId: projectA.id,
    chatId: chatA.id,
    apiConfig: projectA.apiConfig
  });
  scenario.store.activeProject = 'project-b';
  scenario.store.activeChat = 'project-b-window';
  summary.resolve();
  await pending;
  await nextTurn();
  assert.equal(scenario.addedRows[0].projectId, 'project-a');
  assert.equal(scenario.addedRows[0].row.sourceProjectId, 'project-a');

  const deletedOwner = makeLitterScenario();
  const deletedSummary = deferred();
  deletedOwner.setFetch(async () => {
    await deletedSummary.promise;
    return { ok: true, json: async () => ({ reply: { content: 'fictional summary' } }) };
  });
  const deletedProject = deletedOwner.store.projects[0];
  const deletedChat = deletedProject.chats[0];
  const deleted = deletedOwner.module.ingestFromMainChat('fictional deleted-owner content', 'unclear', deletedChat, {
    projectId: deletedProject.id,
    chatId: deletedChat.id,
    apiConfig: deletedProject.apiConfig
  });
  deletedOwner.store.projects = deletedOwner.store.projects.filter(project => project.id !== 'project-a');
  deletedSummary.resolve();
  await deleted;
  await nextTurn();
  assert.equal(deletedOwner.addedRows.length, 0);
});

test('MemoryModule.addDLB is the single mutation entry and preserves index and pending version state', async () => {
  const scenario = makeMemoryScenario();
  scenario.AppCore.getStore().projects = [{ id: 'project-a', memories: [], chats: [] }];
  installCache(scenario.MemoryModule, 'project-a', []);
  const result = await scenario.MemoryModule.addDLB('project-a', {
    id: 'dlb-fictional', summary: 'fictional DLB', rawContent: 'fictional raw content', sourceProjectId: 'project-a'
  });
  assert.equal(result.ok, true);
  assert.equal(scenario.MemoryModule._cache['project-a'].dlbs[0].id, 'dlb-fictional');
  assert.equal(scenario.MemoryModule._pendingSync['project-a'].ids['dlb-fictional'] > 0, true);
  assert.equal(scenario.MemoryModule.search('project-a', 'fictional DLB').some(memory => memory.id === 'dlb-fictional'), true);
});

test('startup keeps duplicate-window, contradictory-source, and same-ID materials in place while legacy missing-source data remains usable', async () => {
  const scenario = makeMemoryScenario();
  scenario.AppCore.getStore().projects = [
    { id: 'project-a', name: 'project-a', memories: [], chats: [{ id: 'shared-window', messages: [] }], coreMemoryLayers: {
      aiEmotionalMemories: [], userStarredMemories: [], diaryAndLitterbox: [{ id: 'same-dlb', summary: 'A material', sourceChatId: 'shared-window' }]
    } },
    { id: 'project-b', name: 'project-b', memories: [], chats: [{ id: 'shared-window', messages: [] }], coreMemoryLayers: {
      aiEmotionalMemories: [], userStarredMemories: [], diaryAndLitterbox: [
        { id: 'same-dlb', summary: 'B material', sourceChatId: 'shared-window' },
        { id: 'contradictory', summary: 'contradictory', sourceProjectId: 'project-a', sourceChatId: 'project-b-window' },
        { id: 'legacy', summary: 'legacy without source' }
      ]
    } }
  ];
  const saveCalls = [];
  scenario.context.loadMemoryFilesForAllProjects = async () => {};
  scenario.context.AppCore.register('memory', scenario.MemoryModule);
  scenario.MemoryModule.save = projectId => { saveCalls.push(projectId); return Promise.resolve({ ok: true }); };
  await scenario.AppCore.loadStore();

  const projectA = scenario.AppCore.getStore().projects.find(project => project.id === 'project-a');
  const projectB = scenario.AppCore.getStore().projects.find(project => project.id === 'project-b');
  const aIds = projectA.coreMemoryLayers.diaryAndLitterbox.map(memory => memory.id);
  const bIds = projectB.coreMemoryLayers.diaryAndLitterbox.map(memory => memory.id);
  assert.deepEqual(aIds, ['same-dlb']);
  assert.deepEqual(bIds, ['same-dlb', 'contradictory', 'legacy']);
  assert.deepEqual(saveCalls, []);
});

test('preflight conflict sidecar survives serialization, excludes only the conflicted project material from recall, and does not affect another project', async () => {
  const values = {};
  let requestCount = 0;
  const first = makeMemoryScenario({
    localforageValues: values,
    fetchImpl: async (_url, options) => {
      requestCount += 1;
      assert.equal(JSON.parse(options.body).projectId, 'project-a');
      if (requestCount === 1) {
        return { ok: false, status: 409, json: async () => ({
          ok: false, code: 'MEMORY_PROJECT_CONFLICT', preflight: true, conflictIds: ['conflict-card']
        }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, written: 1, writtenIds: ['clean-card'], confirmedIds: ['clean-card'] }) };
    }
  });
  first.AppCore.getStore().projects = [{ id: 'project-a', memories: [], chats: [] }];
  installCache(first.MemoryModule, 'project-a', [
    { id: 'clean-card', summary: 'clean fictional card' },
    { id: 'conflict-card', summary: 'conflict fictional card' }
  ]);
  await assert.rejects(first.MemoryModule.syncNow('project-a'), error => {
    assert.equal(error.code, 'MEMORY_PROJECT_CONFLICT');
    assert.equal(error.partial, true);
    assert.deepEqual(Array.from(error.writtenIds), ['clean-card']);
    assert.deepEqual(Array.from(error.conflictIds), ['conflict-card']);
    return true;
  });
  await first.MemoryModule.save('project-a');
  assert.equal(requestCount, 2);
  assert.equal(first.MemoryModule._dirty['project-a'], true);
  assert.deepEqual(first.MemoryModule._cache['project-a'].usms.map(memory => memory.id), ['clean-card', 'conflict-card']);

  const second = makeMemoryScenario({
    localforageValues: values,
    fetchImpl: async url => url.endsWith('/api/memories/project-a')
      ? { ok: true, status: 200, json: async () => ({ aems: [], usms: [], dlbs: [] }) }
      : { ok: true, status: 200, json: async () => ({ ok: true }) }
  });
  second.AppCore.getStore().projects = [
    { id: 'project-a', memories: [], chats: [] },
    { id: 'project-b', memories: [], chats: [] }
  ];
  await second.MemoryModule.load('project-a');
  installCache(second.MemoryModule, 'project-b', [{ id: 'conflict-card', summary: 'other project material' }]);
  assert.equal(second.MemoryModule.getOwnershipConflicts('project-a')['conflict-card'].memoryId, 'conflict-card');
  assert.equal(second.MemoryModule.getOwnedCML('project-a').userStarredMemories.some(memory => memory.id === 'conflict-card'), false);
  assert.equal(second.MemoryModule.getOwnedCML('project-b').userStarredMemories.some(memory => memory.id === 'conflict-card'), true);
});

test('conflict-only sync is not reported as partial success', async () => {
  const scenario = makeMemoryScenario({
    fetchImpl: async () => ({ ok: false, status: 409, json: async () => ({
      ok: false, code: 'MEMORY_PROJECT_CONFLICT', preflight: true, conflictIds: ['conflict-only']
    }) })
  });
  scenario.AppCore.getStore().projects = [{ id: 'project-a', memories: [], chats: [] }];
  installCache(scenario.MemoryModule, 'project-a', [{ id: 'conflict-only', summary: 'fictional conflict' }]);
  await assert.rejects(scenario.MemoryModule.syncNow('project-a'), error => {
    assert.equal(error.partial, false);
    assert.deepEqual(Array.from(error.writtenIds), []);
    assert.deepEqual(Array.from(error.conflictIds), ['conflict-only']);
    return true;
  });
});

test('mixed clean and preflight-conflict sync retries clean rows once and never resends the conflict set', async () => {
  const requests = [];
  let attempt = 0;
  const scenario = makeMemoryScenario({
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body.memories.map(memory => memory.id));
      attempt += 1;
      if (attempt === 1) {
        return { ok: false, status: 409, json: async () => ({
          ok: false, code: 'MEMORY_PROJECT_CONFLICT', preflight: true, conflictIds: ['conflict-c']
        }) };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, written: body.memories.length, writtenIds: body.memories.map(memory => memory.id), confirmedIds: body.memories.map(memory => memory.id) }) };
    }
  });
  scenario.AppCore.getStore().projects = [{ id: 'project-a', memories: [], chats: [] }];
  installCache(scenario.MemoryModule, 'project-a', [
    { id: 'clean-a', summary: 'A' }, { id: 'clean-b', summary: 'B' }, { id: 'conflict-c', summary: 'C' }
  ]);
  await assert.rejects(scenario.MemoryModule.syncNow('project-a'), error => {
    assert.equal(error.partial, true);
    assert.deepEqual(Array.from(error.writtenIds), ['clean-a', 'clean-b']);
    assert.deepEqual(Array.from(error.conflictIds), ['conflict-c']);
    return true;
  });
  assert.deepEqual(requests, [['clean-a', 'clean-b', 'conflict-c'], ['clean-a', 'clean-b']]);
  assert.equal(scenario.MemoryModule._pendingSync['project-a'].ids['clean-a'], undefined);
  assert.equal(scenario.MemoryModule._pendingSync['project-a'].ids['clean-b'], undefined);
  assert.equal(scenario.MemoryModule._pendingSync['project-a'].ids['conflict-c'] !== undefined, true);
});

test('pending ownership-conflict source material survives capacity trimming, serialization, offline reload, and export', async () => {
  const values = {
    'mm_cache_project-a': {
      aems: Array.from({ length: 199 }, (_, index) => ({ id: `aem-normal-${index}`, summary: `normal AEM ${index}` })).concat({
        id: 'aem-conflict', content: 'fictional AEM source body', starred: false, decayFactor: 0
      }),
      usms: Array.from({ length: 199 }, (_, index) => ({ id: `usm-normal-${index}`, summary: `normal USM ${index}`, starred: true })).concat({
        id: 'usm-conflict', rawDialogue: 'fictional USM source body', starred: true
      }),
      dlbs: Array.from({ length: 99 }, (_, index) => ({ id: `dlb-normal-${index}`, summary: `normal DLB ${index}` })).concat({
        id: 'dlb-conflict', rawContent: 'fictional DLB source body'
      }),
      derivedPatterns: { lastDerived: null, triggerCount: 0, patterns: [] },
      personalityProfiles: {}, reflections: [], affectGraph: { edges: {} }, evictedMessages: [],
      deriveTriggers: {}, lastMaintenance: '', coreOverview: null, _labelMigrationDone: true,
      _ownershipConflicts: {
        'aem-conflict': { projectId: 'project-a', memoryId: 'aem-conflict', status: 'needs_review' },
        'usm-conflict': { projectId: 'project-a', memoryId: 'usm-conflict', status: 'needs_review' },
        'dlb-conflict': { projectId: 'project-a', memoryId: 'dlb-conflict', status: 'needs_review' }
      },
      _mutationRevision: 3,
      _memoryRevision: { 'aem-conflict': 1, 'usm-conflict': 1, 'dlb-conflict': 1 },
      _pendingSync: { revision: 3, all: false, ids: { 'aem-conflict': 1, 'usm-conflict': 1, 'dlb-conflict': 1 } },
      _version: 1
    }
  };
  const offline = async () => { throw new Error('synthetic offline'); };
  const first = makeMemoryScenario({ localforageValues: values, fetchImpl: offline });
  first.AppCore.getStore().projects = [{ id: 'project-a', memories: [], chats: [] }];
  await first.MemoryModule.load('project-a');
  await first.MemoryModule.addAEM('project-a', { id: 'aem-new', summary: 'new normal AEM' });
  await first.MemoryModule.addUSM('project-a', { id: 'usm-new', summary: 'new normal USM' });
  await first.MemoryModule.addDLB('project-a', { id: 'dlb-new', summary: 'new normal DLB' });
  await first.MemoryModule.save('project-a');

  const serialized = JSON.stringify(values['mm_cache_project-a']);
  assert.match(serialized, /fictional AEM source body/);
  assert.match(serialized, /fictional USM source body/);
  assert.match(serialized, /fictional DLB source body/);
  assert.equal(first.MemoryModule._cache['project-a'].aems.some(memory => memory.id === 'aem-conflict'), true);
  assert.equal(first.MemoryModule._cache['project-a'].usms.some(memory => memory.id === 'usm-conflict'), true);
  assert.equal(first.MemoryModule._cache['project-a'].dlbs.some(memory => memory.id === 'dlb-conflict'), true);

  const second = makeMemoryScenario({ localforageValues: values, fetchImpl: offline });
  second.AppCore.getStore().projects = [{ id: 'project-a', memories: [], chats: [] }];
  await second.MemoryModule.load('project-a');
  const exported = second.MemoryModule.exportJSON('project-a');
  assert.equal(exported.aiEmotionalMemories.find(memory => memory.id === 'aem-conflict').content, 'fictional AEM source body');
  assert.equal(exported.userStarredMemories.find(memory => memory.id === 'usm-conflict').rawDialogue, 'fictional USM source body');
  assert.equal(exported.diaryAndLitterbox.find(memory => memory.id === 'dlb-conflict').rawContent, 'fictional DLB source body');
  assert.equal(second.MemoryModule.getOwnershipConflicts('project-a')['aem-conflict'].status, 'needs_review');
});

test('ownership conflict notifications are one-shot per project and conflict-ID set', async () => {
  const requests = [];
  const values = {};
  const scenario = makeMemoryScenario({
    localforageValues: values,
    fetchImpl: async (_url, options) => {
      const body = JSON.parse(options.body);
      requests.push(body.memories.map(memory => memory.id));
      return { ok: false, status: 409, json: async () => ({
        ok: false, code: 'MEMORY_PROJECT_CONFLICT', preflight: true,
        conflictIds: body.memories.map(memory => memory.id)
      }) };
    }
  });
  const toasts = [];
  scenario.context.UIModule.toast = message => toasts.push(message);
  scenario.AppCore.getStore().projects = [{ id: 'project-a', memories: [], chats: [] }];
  installCache(scenario.MemoryModule, 'project-a', []);
  await scenario.MemoryModule.addUSM('project-a', { id: 'conflict-a', summary: 'fictional conflict A' });
  await scenario.MemoryModule.addUSM('project-a', { id: 'conflict-a', summary: 'fictional conflict A retry' });
  await scenario.MemoryModule.addUSM('project-a', { id: 'conflict-b', summary: 'fictional conflict B' });
  assert.equal(requests.length, 2);
  assert.equal(toasts.length, 2);
  assert.match(toasts[0], /待核对/);
  assert.match(toasts[1], /待核对/);
  assert.equal(scenario.MemoryModule.getOwnershipConflictCount('project-a'), 2);
  assert.equal(values['mm_cache_project-a']._ownershipConflictNotice.key, 'conflict-a\u001fconflict-b');
  const reloaded = makeMemoryScenario({ localforageValues: values, fetchImpl: async () => { throw new Error('synthetic offline'); } });
  reloaded.AppCore.getStore().projects = [{ id: 'project-a', memories: [], chats: [] }];
  await reloaded.MemoryModule.load('project-a');
  const reloadedToasts = [];
  reloaded.context.UIModule.toast = message => reloadedToasts.push(message);
  await reloaded.MemoryModule.addUSM('project-a', { id: 'conflict-a', summary: 'fictional conflict A after reload' });
  assert.deepEqual(reloadedToasts, []);
  assert.match(indexSource, /id="memoryOwnershipStatus"/);
  assert.match(indexSource, /getOwnershipConflictCount/);
});

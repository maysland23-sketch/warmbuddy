const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const appCoreSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-core.js'), 'utf8');
const memorySource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'memory.js'), 'utf8');
const syncSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'sync.js'), 'utf8');
const chatSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');

function makeElement(overrides = {}) {
  return Object.assign({
    value: '',
    innerHTML: '',
    textContent: '',
    scrollTop: 0,
    scrollHeight: 0,
    style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    focus() {},
    setSelectionRange() {}
  }, overrides);
}

function makeScenario({ fetchImpl, setTimeoutImpl, clearTimeoutImpl } = {}) {
  const dom = {
    chatTypingArea: makeElement(),
    chatMessages: makeElement(),
    chatInput: makeElement(),
    projectList: makeElement(),
    currentProjectLabel: makeElement()
  };
  const localforage = {
    getItem: async () => null,
    setItem: async () => undefined,
    keys: async () => []
  };
  const context = {
    console,
    Promise,
    Date,
    Math,
    URL,
    TextEncoder,
    TextDecoder,
    setTimeout: setTimeoutImpl || setTimeout,
    clearTimeout: clearTimeoutImpl || clearTimeout,
    localforage,
    localStorage: { getItem: () => null, setItem() {} },
    window: { location: { hostname: 'localhost', port: '3000', search: '' } },
    document: {
      addEventListener() {},
      getElementById(id) { return dom[id] || null; },
      querySelectorAll() { return []; }
    },
    fetch: fetchImpl || (async () => ({ ok: true, json: async () => ({}) }))
  };
  vm.createContext(context);
  vm.runInContext(appCoreSource, context, { filename: 'public/js/app-core.js' });
  vm.runInContext(memorySource, context, { filename: 'public/js/memory.js' });

  context.MemoryModule = context.window.MemoryModule;
  context.AppCore.register('memory', context.MemoryModule);
  const saveCalls = [];
  const syncCalls = [];
  context.MemoryModule.save = async projectId => { saveCalls.push(projectId); };
  context.MemoryModule.syncNow = projectId => { syncCalls.push(projectId); };
  context.AppCore.register('litterbox', { trigger() {} });

  context.getActiveProject = () => context.AppCore.getActiveProject();
  context.getActiveChatObj = () => context.AppCore.getActiveChatObj();
  context.getActiveApiConfig = () => context.AppCore.getActiveApiConfig();
  context.getActiveChatAiSettings = () => context.AppCore.getActiveChatAiSettings();
  context.groupMessagesIntoRounds = (...args) => context.MemoryModule.groupMessagesIntoRounds(...args);
  context.getAIName = () => 'warmbuddy';
  let syncModule;
  let chatModule;
  context.ChatTimeModule = { createMessage: fields => fields, getTimeInfo: () => null };
  context.createAEMFromMarkers = (...args) => context.MemoryModule.createAEMFromMarkers(...args);
  context.updateDesireDrives = () => {};
  context.resolveArtifactRefs = text => text;
  context.extractEmailFromResponse = () => null;
  context.handleEmailSend = () => {};
  context.sendPushNotification = () => {};
  context.UIModule = { toast() {}, closeModal() {} };
  const originalRegister = context.AppCore.register;
  context.AppCore.register = (name, module) => {
    originalRegister(name, module);
    if (name === 'sync') syncModule = module;
    if (name === 'chat') chatModule = module;
  };
  vm.runInContext(syncSource, context, { filename: 'public/js/sync.js' });
  context.SyncModule = syncModule;
  vm.runInContext(chatSource, context, { filename: 'public/js/chat.js' });

  return {
    context,
    AppCore: context.AppCore,
    MemoryModule: context.MemoryModule,
    SyncModule: syncModule,
    ChatModule: chatModule,
    saveCalls,
    syncCalls,
    dom
  };
}

function makeChat(id, name = id) {
  return { id, name, messages: [], sharedMemoryIds: [], enabledTools: [] };
}

function makeProject(id, chatIds, config = {}) {
  return {
    id,
    name: id,
    aiName: id + '-ai',
    preference: '',
    apiConfig: Object.assign({ apiKey: id + '-key', endpoint: id + '-endpoint', model: id + '-model', enabled: true }, config),
    memories: [],
    chats: chatIds.map(chatId => makeChat(chatId))
  };
}

function installProjects(AppCore, projects, activeProject, activeChat) {
  const store = AppCore.getStore();
  store.projects = projects;
  store.activeProject = activeProject;
  store.activeChat = activeChat;
  store.memorySystem = {
    reflections: [],
    reflectionMax: 50,
    affectGraph: { edges: {} },
    _evictedMessages: []
  };
  return store;
}

function makeAem(projectId, label = 'calm', id = projectId + '-aem') {
  return {
    id,
    timestamp: '2026-12-01T00:00:00.000Z',
    sourceProjectId: projectId,
    sourceChatId: 'shared-chat',
    aiSelfEval: { label, intensity: 5, internalNote: 'synthetic' },
    userStateAtTime: { label: 'steady', intensity: 4 },
    summary: 'shared affect summary',
    semanticKeywords: ['shared'],
    emotionalLabels: [label, 'steady'],
    relatedMemoryIds: []
  };
}

function makeUsm(id, projectId, chatId, summary, overrides = {}) {
  return Object.assign({
    id,
    sourceProjectId: projectId,
    sourceChatId: chatId,
    sourceWindowId: chatId,
    timestamp: '2026-12-01T00:00:00.000Z',
    summary,
    semanticKey: 'shared-key',
    semanticKeywords: ['shared'],
    primaryLabel: '生活',
    secondaryLabel: '饮食',
    emotionalLabels: [],
    relatedMemoryIds: [],
    rawDialogue: [],
    starred: true,
    decayFactor: 1
  }, overrides);
}

function getCmlOrEmpty(memoryModule, projectId) {
  return memoryModule.getCML(projectId) || {
    aiEmotionalMemories: [],
    userStarredMemories: [],
    diaryAndLitterbox: []
  };
}

test('active chat lookup is scoped to the active project', () => {
  const { AppCore } = makeScenario();
  const projectA = makeProject('project-a', ['shared-chat']);
  const projectB = makeProject('project-b', ['shared-chat']);
  projectA.chats[0].marker = 'A';
  projectB.chats[0].marker = 'B';
  installProjects(AppCore, [projectA, projectB], 'project-b', 'shared-chat');

  assert.equal(AppCore.getActiveChatObj().marker, 'B');
});

test('BM25, affect, semantic, unified search, and retrieval stay in the requested project', () => {
  const { AppCore, MemoryModule, ChatModule } = makeScenario();
  const projectA = makeProject('project-a', ['a-window-one', 'a-window-two']);
  const projectB = makeProject('project-b', ['shared-chat']);
  projectA.memories.push({ id: 'lt-a', content: 'shared alpha memory', semanticKey: 'shared-key', type: 'long_term', sourceProjectId: 'project-a' });
  projectB.memories.push({ id: 'lt-b', content: 'shared beta memory', semanticKey: 'shared-key', type: 'long_term', sourceProjectId: 'project-b' });
  const store = installProjects(AppCore, [projectA, projectB], 'project-b', 'shared-chat');

  MemoryModule.addUSM('project-a', makeUsm('usm-a', 'project-a', 'a-window-two', 'shared alpha star'));
  MemoryModule.addUSM('project-b', makeUsm('usm-b', 'project-b', 'shared-chat', 'shared beta star'));
  MemoryModule.addAEM('project-a', makeAem('project-a', 'calm', 'project-a-aem'));
  MemoryModule.addAEM('project-b', makeAem('project-b', 'calm', 'project-b-aem'));

  const bm25 = MemoryModule.searchByBM25('shared', 'project-a');
  const affect = MemoryModule.searchByAffect(['calm'], 'project-a');
  const semantic = MemoryModule.searchBySemanticKey(['shared'], 'project-a');
  const unified = MemoryModule.unifiedSearch('shared', 'project-a');
  const retrievalBlock = ChatModule.buildRetrievalBlock('shared', 'project-a');

  for (const result of [...bm25, ...affect, ...semantic, ...unified]) {
    assert.equal(result.sourceProjectId, 'project-a');
    assert.notEqual(result.id, 'lt-b');
    assert.notEqual(result.id, 'usm-b');
    assert.notEqual(result.id, 'project-b-aem');
  }
  assert.match(retrievalBlock, /alpha/);
  assert.doesNotMatch(retrievalBlock, /beta/);

  store.activeChat = 'a-window-two';
  const sameProjectWindowSearch = MemoryModule.unifiedSearch('shared', 'project-a');
  assert.ok(sameProjectWindowSearch.some(result => result.id === 'usm-a'));
});

test('retrieval excludes explicit source conflicts without relabeling or deleting legacy records', () => {
  const { AppCore, MemoryModule, ChatModule } = makeScenario();
  const projectA = makeProject('project-a', ['a-window']);
  const projectB = makeProject('project-b', ['b-window']);
  const store = installProjects(AppCore, [projectA, projectB], 'project-a', 'a-window');
  store.todos = [];
  store.books = [];
  store.diaries = [];
  store.diaryDeliveries = [];
  projectA.chats[0]._messageCount = 3;
  projectA.memories.push({
    id: 'legacy-a', content: 'legacy unmarked memory', semanticKey: 'legacy-key', type: 'long_term'
  });
  projectA.memories.push({
    id: 'conflict-ltm', content: 'conflict beta long term', semanticKey: 'conflict-key',
    type: 'long_term', sourceProjectId: 'project-b'
  });
  const conflictAem = makeAem('project-b', 'calm', 'conflict-aem');
  const conflictUsm = makeUsm('conflict-usm', 'project-b', 'b-window', 'conflict beta star', {
    semanticKey: 'conflict-key'
  });
  MemoryModule.addAEM('project-a', conflictAem);
  MemoryModule.addUSM('project-a', conflictUsm);

  const bm25 = MemoryModule.searchByBM25('conflict', 'project-a');
  const affect = MemoryModule.searchByAffect(['calm'], 'project-a');
  const semantic = MemoryModule.searchBySemanticKey(['conflict'], 'project-a');
  const unified = MemoryModule.unifiedSearch('conflict', 'project-a');
  const retrievalBlock = ChatModule.buildRetrievalBlock('conflict', 'project-a');
  const dynamicBlock = ChatModule.buildDynamicContextBlock(projectA, projectA.chats[0], { forceSnapshot: true });
  const allResults = [...bm25, ...affect, ...semantic, ...unified];

  assert.equal(allResults.some(result => result.id === 'conflict-aem'), false);
  assert.equal(allResults.some(result => result.id === 'conflict-usm'), false);
  assert.equal(allResults.some(result => result.id === 'conflict-ltm'), false);
  assert.equal(retrievalBlock, null);
  assert.doesNotMatch(dynamicBlock, /conflict beta/);
  const legacyResult = MemoryModule.searchBySemanticKey(['legacy'], 'project-a').find(result => result.id === 'legacy-a');
  assert.ok(legacyResult);
  assert.equal(legacyResult.sourceProjectId, undefined);

  assert.equal(MemoryModule._cache['project-a'].aems.find(memory => memory.id === 'conflict-aem').sourceProjectId, 'project-b');
  assert.equal(MemoryModule._cache['project-a'].usms.find(memory => memory.id === 'conflict-usm').sourceProjectId, 'project-b');
  assert.equal(projectA.memories.find(memory => memory.id === 'conflict-ltm').sourceProjectId, 'project-b');
});

test('USM completion keeps project, window, config, edges, and save target after switching projects', async () => {
  let requestBody;
  let resolveFetch;
  const responsePromise = new Promise(resolve => { resolveFetch = resolve; });
  const scenario = makeScenario({
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return responsePromise;
    }
  });
  const { AppCore, MemoryModule, saveCalls } = scenario;
  const projectA = makeProject('project-a', ['a-window-one', 'a-window-two']);
  const projectB = makeProject('project-b', ['b-window']);
  const targetId = 'usm-shared';
  projectA.memories = [];
  projectB.memories = [];
  const store = installProjects(AppCore, [projectA, projectB], 'project-a', 'a-window-one');
  MemoryModule.addUSM('project-a', makeUsm(targetId, 'project-a', 'a-window-two', 'A pending', { primaryLabel: '生活', secondaryLabel: '饮食' }));
  MemoryModule.addUSM('project-b', makeUsm(targetId, 'project-b', 'b-window', 'B untouched', { primaryLabel: '生活', secondaryLabel: '饮食' }));
  MemoryModule.addUSM('project-a', makeUsm('a-related', 'project-a', 'a-window-two', 'A related'));
  MemoryModule.addUSM('project-b', makeUsm('b-related', 'project-b', 'b-window', 'B related'));
  saveCalls.length = 0;

  const owner = {
    projectId: 'project-a',
    chatId: 'a-window-two',
    apiConfig: { apiKey: 'project-a-key', endpoint: 'project-a-endpoint', model: 'project-a-model', enabled: true }
  };
  const pending = MemoryModule.generateUSM(targetId, [{ role: 'user', text: 'synthetic star' }], owner);
  await Promise.resolve();
  store.activeProject = 'project-b';
  store.activeChat = 'b-window';
  resolveFetch({ ok: true, json: async () => ({ reply: { content: '概括：A 完成摘要\n主标签：生活\n副标签：饮食\n关键词：shared' } }) });
  await pending;

  assert.equal(requestBody.projectId, 'project-a');
  assert.equal(requestBody.windowId, 'a-window-two');
  assert.equal(requestBody.apiKey, 'project-a-key');
  assert.equal(requestBody.endpoint, 'project-a-endpoint');
  assert.equal(requestBody.model, 'project-a-model');
  const aTarget = MemoryModule.getCML('project-a').userStarredMemories.find(memory => memory.id === targetId);
  const bTarget = MemoryModule.getCML('project-b').userStarredMemories.find(memory => memory.id === targetId);
  assert.equal(aTarget.summary, 'A 完成摘要');
  assert.equal(aTarget.sourceChatId, 'a-window-two');
  assert.ok(aTarget.relatedMemoryIds.includes('a-related'));
  assert.equal(bTarget.summary, 'B untouched');
  assert.ok(!bTarget.relatedMemoryIds.includes('b-related'));
  assert.ok(saveCalls.length > 0);
  assert.ok(saveCalls.every(projectId => projectId === 'project-a'));
});

test('USM completion does not revive a deleted owner or write its ID into another project', async () => {
  let resolveFetch;
  const responsePromise = new Promise(resolve => { resolveFetch = resolve; });
  const scenario = makeScenario({ fetchImpl: async () => responsePromise });
  const { AppCore, MemoryModule, saveCalls } = scenario;
  const projectA = makeProject('project-a', ['a-window']);
  const projectB = makeProject('project-b', ['b-window']);
  const targetId = 'usm-deleted-owner';
  const store = installProjects(AppCore, [projectA, projectB], 'project-a', 'a-window');
  MemoryModule.addUSM('project-a', makeUsm(targetId, 'project-a', 'a-window', 'A pending'));
  MemoryModule.addUSM('project-b', makeUsm(targetId, 'project-b', 'b-window', 'B remains'));
  saveCalls.length = 0;

  const pending = MemoryModule.generateUSM(targetId, [{ role: 'user', text: 'synthetic star' }], {
    projectId: 'project-a',
    chatId: 'a-window',
    apiConfig: { apiKey: 'a-key', endpoint: 'a-endpoint', model: 'a-model', enabled: true }
  });
  await Promise.resolve();
  store.projects = [projectB];
  store.activeProject = 'project-b';
  store.activeChat = 'b-window';
  resolveFetch({ ok: true, json: async () => ({ reply: { content: '概括：不应写回' } }) });
  await pending;

  assert.equal(MemoryModule.getCML('project-b').userStarredMemories.find(memory => memory.id === targetId).summary, 'B remains');
  assert.deepEqual(saveCalls, []);
  assert.equal(store.projects.some(project => project.id === 'project-a'), false);
});

test('reflection AEM and project reflection state keep the original owner after switching projects', () => {
  const { AppCore, MemoryModule, ChatModule } = makeScenario();
  const projectA = makeProject('project-a', ['a-window']);
  const projectB = makeProject('project-b', ['b-window']);
  const store = installProjects(AppCore, [projectA, projectB], 'project-b', 'b-window');
  const reflection = {
    ai_affect_label: '心动',
    ai_affect_intensity: 8,
    user_affect_label: '坦诚',
    user_affect_intensity: 4,
    signal_source: 'synthetic'
  };
  const response = 'synthetic response <!--MEMORY{"summary":"synthetic AEM","note":"synthetic note","keywords":["shared"]}-->';

  ChatModule.processReflection(reflection, 'synthetic user', response, projectA.chats[0], {
    projectId: 'project-a',
    chatId: 'a-window'
  });

  const aem = MemoryModule.getCML('project-a').aiEmotionalMemories;
  assert.equal(aem.length, 1);
  assert.equal(aem[0].sourceProjectId, 'project-a');
  assert.equal(aem[0].sourceChatId, 'a-window');
  assert.equal(getCmlOrEmpty(MemoryModule, 'project-b').aiEmotionalMemories.length, 0);
  assert.equal(MemoryModule.getReflections('project-a')[0].sourceProjectId, 'project-a');
  assert.equal(MemoryModule.getReflections('project-b').length, 0);
  assert.equal(store.memorySystem.reflections.length, 0);
});

test('Coreview owner write updates the original project but refreshes only the current matching window', () => {
  const scenario = makeScenario();
  const { AppCore, MemoryModule, ChatModule, context } = scenario;
  const projectA = makeProject('project-a', ['a-window']);
  const projectB = makeProject('project-b', ['b-window']);
  projectB.coreOverview = { text: 'B existing overview', updatedAt: '2026-11-30T00:00:00.000Z' };
  const store = installProjects(AppCore, [projectA, projectB], 'project-b', 'b-window');
  let renderCount = 0;
  context.renderMemoryPanelBody = () => { renderCount++; };
  const owner = { projectId: 'project-a', chatId: 'a-window' };

  assert.equal(ChatModule.saveCoreOverviewForOwner('A owner overview with enough synthetic text', owner), true);
  assert.equal(projectA.coreOverview.text, 'A owner overview with enough synthetic text');
  assert.equal(projectB.coreOverview.text, 'B existing overview');
  assert.equal(renderCount, 0);

  store.activeProject = 'project-a';
  store.activeChat = 'a-window';
  assert.equal(ChatModule.saveCoreOverviewForOwner('A current overview with enough synthetic text', owner), true);
  assert.equal(projectA.coreOverview.text, 'A current overview with enough synthetic text');
  assert.equal(renderCount, 1);

  assert.equal(ChatModule.saveCoreOverviewForOwner('invalid owner must not write B', { projectId: 'missing', chatId: 'missing' }), false);
  assert.equal(projectB.coreOverview.text, 'B existing overview');
});

test('missing or invalid USM owner never falls back to the active project', async () => {
  let fetchCount = 0;
  const scenario = makeScenario({
    fetchImpl: async () => {
      fetchCount++;
      return { ok: true, json: async () => ({ reply: { content: '概括：不应生成' } }) };
    }
  });
  const { AppCore, MemoryModule } = scenario;
  const projectA = makeProject('project-a', ['a-window']);
  const projectB = makeProject('project-b', ['b-window'], { apiKey: 'active-b-key' });
  installProjects(AppCore, [projectA, projectB], 'project-b', 'b-window');

  await MemoryModule.generateUSM('missing-usm', [], {
    projectId: 'missing-project',
    chatId: 'missing-chat',
    apiConfig: { apiKey: 'owner-key', endpoint: 'owner-endpoint', model: 'owner-model', enabled: true }
  });

  assert.equal(MemoryModule.createAEMFromMarkers(
    { ai_affect_label: 'calm', user_affect_label: 'steady' },
    'synthetic user',
    'synthetic response',
    projectB.chats[0],
    { summary: 'synthetic invalid owner AEM' },
    { projectId: 'missing-project', chatId: 'missing-chat' }
  ), false);

  assert.equal(fetchCount, 0);
  assert.equal(getCmlOrEmpty(MemoryModule, 'project-b').userStarredMemories.some(memory => memory.id === 'missing-usm'), false);
  assert.equal(getCmlOrEmpty(MemoryModule, 'project-b').aiEmotionalMemories.length, 0);
});

test('message sync scheduling keeps the original project and window after switching projects', async () => {
  const queuedTimers = [];
  const requests = [];
  const scenario = makeScenario({
    setTimeoutImpl: (fn, delay) => {
      if (delay === 2000) {
        queuedTimers.push(fn);
        return queuedTimers.length;
      }
      return setTimeout(fn, delay);
    },
    fetchImpl: async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ synced: 1, syncedMessageIds: ['owner-message'] }) };
    }
  });
  const { AppCore, SyncModule } = scenario;
  const projectA = makeProject('project-a', ['a-window']);
  const projectB = makeProject('project-b', ['b-window']);
  projectA.chats[0].messages.push({ id: 'owner-message', role: 'user', text: 'synthetic owner message', createdAt: '2026-12-01T00:00:00.000Z' });
  const store = installProjects(AppCore, [projectA, projectB], 'project-a', 'a-window');

  SyncModule.scheduleMessageSync('project-a', 'a-window');
  store.activeProject = 'project-b';
  store.activeChat = 'b-window';
  assert.equal(queuedTimers.length, 1);
  queuedTimers[0]();
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(requests.length, 1);
  assert.equal(requests[0].messages[0].project_id, 'project-a');
  assert.equal(requests[0].messages[0].window_id, 'a-window');
  assert.equal(projectA.chats[0].messages[0]._synced, true);
  assert.equal(projectB.chats[0].messages.length, 0);
});

test('message sync queues capture no-arg owners and isolate normal and Codex schedules', async () => {
  const timers = [];
  const requests = [];
  const scenario = makeScenario({
    setTimeoutImpl: (fn, delay) => {
      const timer = { fn, delay, canceled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutImpl: timer => { if (timer) timer.canceled = true; },
    fetchImpl: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ url, body });
      if (url.indexOf('/api/codex/sync-messages') >= 0) {
        return { ok: true, json: async () => ({ syncedMessageIds: body.messages.map(message => message.message_id) }) };
      }
      return {
        ok: true,
        json: async () => ({ synced: body.messages.length, syncedMessageIds: body.messages.map(message => message.message_id) })
      };
    }
  });
  const { AppCore, SyncModule } = scenario;
  const projectA = makeProject('project-a', ['a-window-one', 'a-window-two']);
  const projectB = makeProject('project-b', ['b-window']);
  const codexProject = makeProject('codex-code-test', ['codex-window']);
  codexProject.runtime = 'codex-gateway';
  projectA.chats[0].messages.push({ id: 'a-message-one', role: 'user', text: 'A window one sync', createdAt: '2026-12-01T00:00:00.000Z' });
  projectA.chats[1].messages.push({ id: 'a-message-two', role: 'user', text: 'A window two sync', createdAt: '2026-12-01T00:00:00.000Z' });
  projectB.chats[0].messages.push({ id: 'b-message', role: 'user', text: 'B sync', createdAt: '2026-12-01T00:00:00.000Z' });
  codexProject.chats[0].messages.push({
    id: 'codex-message', role: 'user', text: 'Codex sync', createdAt: '2026-12-01T00:00:00.000Z',
    _codexRuntime: 'codex-gateway', _codexTurnId: 'turn-1', _codexTurnStatus: 'completed',
    _codexVersion: 1, _codexWriterId: 'synthetic'
  });
  const store = installProjects(AppCore, [projectA, projectB, codexProject], 'project-a', 'a-window-one');

  SyncModule.scheduleMessageSync();
  SyncModule.scheduleMessageSync();
  store.activeChat = 'a-window-two';
  SyncModule.scheduleMessageSync();
  store.activeProject = 'project-b';
  store.activeChat = 'b-window';
  SyncModule.scheduleMessageSync();
  SyncModule.scheduleCodexMessageSync('codex-code-test', 'codex-window');

  const activeTimers = timers.filter(timer => !timer.canceled);
  assert.equal(activeTimers.length, 4);
  activeTimers.forEach(timer => timer.fn());
  await new Promise(resolve => setImmediate(resolve));

  const normalRequests = requests.filter(request => request.url.indexOf('/api/sync-messages') >= 0);
  const codexRequests = requests.filter(request => request.url.indexOf('/api/codex/sync-messages') >= 0);
  const normalOwners = normalRequests.flatMap(request => request.body.messages.map(message => [message.project_id, message.window_id]));
  assert.deepEqual(normalOwners.sort(), [['project-a', 'a-window-one'], ['project-a', 'a-window-two'], ['project-b', 'b-window']]);
  assert.equal(codexRequests.length, 1);
  assert.equal(codexRequests[0].body.messages[0].project_id, 'codex-code-test');
  assert.equal(codexRequests[0].body.messages[0].window_id, 'codex-window');
  assert.equal(projectA.chats[0].messages[0]._synced, true);
  assert.equal(projectA.chats[1].messages[0]._synced, true);
  assert.equal(projectB.chats[0].messages[0]._synced, true);
  assert.equal(codexProject.chats[0].messages[0]._synced, true);
});

test('triggerAIResponse keeps request config snapshot but syncs latest settings for the original owner', async () => {
  const timers = [];
  const requests = [];
  let resolveStream;
  const streamPromise = new Promise(resolve => { resolveStream = resolve; });
  const scenario = makeScenario({
    setTimeoutImpl: (fn, delay) => {
      const timer = { fn, delay, canceled: false };
      timers.push(timer);
      return timer;
    },
    clearTimeoutImpl: timer => { if (timer) timer.canceled = true; },
    fetchImpl: async (url, options = {}) => {
      const body = options.body ? JSON.parse(options.body) : {};
      requests.push({ url, body });
      if (url.indexOf('/api/chat/stream') >= 0) {
        return {
          ok: true,
          body: {
            getReader() {
              let emitted = false;
              return {
                read: async () => {
                  if (emitted) return { done: true };
                  emitted = true;
                  const text = await streamPromise;
                  return { done: false, value: new TextEncoder().encode('data: ' + JSON.stringify({ text }) + '\n\n') };
                }
              };
            }
          }
        };
      }
      if (url.indexOf('/api/sync-messages') >= 0) {
        return { ok: true, json: async () => ({ synced: body.messages.length, syncedMessageIds: body.messages.map(message => message.message_id) }) };
      }
      if (url.indexOf('/api/memory/core-overview') >= 0) {
        return { ok: true, json: async () => ({}) };
      }
      return { ok: true, json: async () => ({}) };
    }
  });
  const { AppCore, MemoryModule, ChatModule } = scenario;
  const projectA = makeProject('project-a', ['a-window'], {
    apiKey: 'old-a-key', endpoint: 'old-a-endpoint', model: 'old-a-model', enabled: true
  });
  const projectB = makeProject('project-b', ['b-window'], {
    apiKey: 'b-key', endpoint: 'b-endpoint', model: 'b-model', enabled: true
  });
  projectA.chats[0].messages.push({ id: 'a-user', role: 'user', text: 'A request', createdAt: '2026-12-01T00:00:00.000Z' });
  const store = installProjects(AppCore, [projectA, projectB], 'project-a', 'a-window');
  store.todos = [];
  store.books = [];
  store.diaries = [];
  store.diaryDeliveries = [];
  scenario.context.DesireModule = { getDesireSystem: () => null };
  scenario.context.ArtifactsModule = { isGeneratingArtifact: () => false };
  scenario.context.renderMemoryPanelBody = () => {};
  AppCore.saveStore = () => {};
  AppCore.recordTokenEvent = () => {};
  AppCore.logTokenCall = () => {};
  MemoryModule.applyForgettingCurve = () => {};

  const pending = ChatModule.triggerAIResponse(projectA.chats[0], 'synthetic request', 'none', {
    projectId: 'project-a',
    chatId: 'a-window'
  });
  await Promise.resolve();
  const requestBody = requests.find(request => request.url.indexOf('/api/chat/stream') >= 0).body;
  assert.equal(requestBody.projectId, 'project-a');
  assert.equal(requestBody.apiKey, 'old-a-key');
  assert.equal(requestBody.endpoint, 'old-a-endpoint');
  assert.equal(requestBody.model, 'old-a-model');

  projectA.apiConfig = { apiKey: 'new-a-key', endpoint: 'new-a-endpoint', model: 'new-a-model', enabled: false };
  store.activeProject = 'project-b';
  store.activeChat = 'b-window';
  resolveStream('A delayed reply <!--REFLECT{"ai_affect_label":"calm","ai_affect_intensity":8,"user_affect_label":"steady","user_affect_intensity":4,"signal_source":"synthetic"}--> <!--MEMORY{"summary":"A delayed memory","note":"synthetic note","keywords":["delay"]}--> [[CORE_OVERVIEW:A updated owner overview after delayed response]]');
  await pending;

  const configRequest = requests.find(request => request.url.indexOf('/api/projects/sync-configs') >= 0);
  assert.equal(configRequest.body.projectId, 'project-a');
  assert.equal(configRequest.body.config.apiKey, 'new-a-key');
  assert.equal(configRequest.body.config.endpoint, 'new-a-endpoint');
  assert.equal(configRequest.body.config.model, 'new-a-model');
  assert.equal(configRequest.body.config.enabled, false);
  assert.equal(configRequest.body.config.apiKey === projectB.apiConfig.apiKey, false);
  assert.equal(projectA.coreOverview.text, 'A updated owner overview after delayed response');
  assert.equal(projectB.coreOverview, undefined);
  assert.ok(MemoryModule.getCML('project-a').aiEmotionalMemories.some(memory => memory.sourceProjectId === 'project-a'));
  assert.equal(getCmlOrEmpty(MemoryModule, 'project-b').aiEmotionalMemories.length, 0);
  assert.ok(projectA.chats[0].messages.some(message => message.text === 'A delayed reply'));
  assert.equal(projectB.chats[0].messages.length, 0);

  const normalTimer = timers.find(timer => timer.delay === 2000 && !timer.canceled);
  assert.ok(normalTimer);
  normalTimer.fn();
  await new Promise(resolve => setImmediate(resolve));
  const messageRequest = requests.find(request => request.url.indexOf('/api/sync-messages') >= 0);
  assert.equal(messageRequest.body.messages[0].project_id, 'project-a');
  assert.equal(messageRequest.body.messages[0].window_id, 'a-window');
  assert.equal(projectB.chats[0].messages.length, 0);
});

test('evicted message cache writes keep the captured owner after switching projects', () => {
  const { AppCore, MemoryModule, ChatModule } = makeScenario();
  const projectA = makeProject('project-a', ['a-window']);
  const projectB = makeProject('project-b', ['b-window']);
  const store = installProjects(AppCore, [projectA, projectB], 'project-a', 'a-window');
  const owner = { projectId: 'project-a', chatId: 'a-window' };

  assert.equal(ChatModule.queueEvictedMessageWrite({ role: 'user', text: 'synthetic evicted message' }, owner), true);
  store.activeProject = 'project-b';
  store.activeChat = 'b-window';

  const aEvicted = MemoryModule.getEvictedMessages('project-a');
  const bEvicted = MemoryModule.getEvictedMessages('project-b');
  assert.equal(aEvicted.length, 1);
  assert.equal(aEvicted[0].sourceProjectId, 'project-a');
  assert.equal(aEvicted[0].sourceChatId, 'a-window');
  assert.equal(bEvicted.length, 0);
});

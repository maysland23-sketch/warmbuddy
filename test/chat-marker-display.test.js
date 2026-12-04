const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const chatSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'chat.js'), 'utf8');
const artifactsSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'artifacts.js'), 'utf8');
const fence = '`'.repeat(3);
const validReflect = '<!--REFLECT{"ai_affect_label":"安心","ai_affect_intensity":7,"user_affect_label":"坦诚","user_affect_intensity":6,"signal_source":"明确表达"}-->';
const validLegacyReflect = '<!--REFLECT{安心,7,坦诚,6,明确表达}-->';
const validMemory = '<!--MEMORY{"summary":"我记住了这次对话","note":"★ 保留这一刻","keywords":["记忆"]}-->';
const validTodo = '[[TODO:真实待办|2027-01-01T10:00]]';

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

function streamResponse(text) {
  const chunks = [
    `data: ${JSON.stringify({ text })}\n`,
    'data: [DONE]\n'
  ].map((value) => new TextEncoder().encode(value));
  let index = 0;
  return {
      ok: true,
    body: {
      getReader() {
        return {
          async read() {
            if (index >= chunks.length) return { done: true };
            return { done: false, value: chunks[index++] };
          }
        };
      }
    }
  };
}

function createContext({ store, modules = {}, fetchImpl, elements = {} } = {}) {
  const actualStore = store || {
    activeProject: 'p1',
    activeChat: 'c1',
    projects: [{ id: 'p1', name: 'Project A', aiName: 'Luna', memories: [], apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [{ id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: {}, sharedMemoryIds: [], chatTokens: 0 }] }],
    diaries: [],
    diaryDeliveries: [],
    todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const registered = Object.assign({}, modules);
  let messageId = 0;
  const context = {
    console,
    window: {},
    document: {
      querySelectorAll() { return []; },
      getElementById() { return null; }
    },
    setTimeout,
    clearTimeout,
    URL,
    Blob,
    TextDecoder,
    TextEncoder,
    fetch: fetchImpl || (async () => { throw new Error('unexpected fetch'); }),
    getAIName() { return 'Luna'; },
    groupMessagesIntoRounds(messages) { return messages.length ? [messages] : []; },
    resolveArtifactRefs(text) { return text; },
    createAEMFromMarkers() {},
    updateDesireDrives() {},
    generateLitterThought: async () => null,
    handleEmailSend: async () => ({ status: 'succeeded' }),
    UIModule: { toast() {}, showModal() {}, closeModal() {} },
    MemoryModule: registered.memory || {},
    SyncModule: registered.sync || {},
    AppCore: null
  };
  if (!elements.chatMessages) elements.chatMessages = { innerHTML: '', scrollTop: 0, scrollHeight: 0, classList: { toggle() {} } };
  if (!elements.projectList) elements.projectList = { innerHTML: '' };
  context.AppCore = {
    register(name, module) { registered[name] = module; if (name === 'chat') context.ChatModule = module; },
    getStore() { return actualStore; },
    getActiveProject() { return actualStore.projects.find((project) => project.id === actualStore.activeProject) || null; },
    getProjectById(projectId) { return actualStore.projects.find((project) => project.id === projectId) || null; },
    getActiveApiConfig() { const project = this.getActiveProject(); return project && project.apiConfig; },
    getActiveChatObj() { const project = this.getActiveProject(); return project && project.chats.find((chat) => chat.id === actualStore.activeChat) || null; },
    getModule(name) { return registered[name] || null; },
    $(id) { return elements[id] || null; },
    escapeHtml,
    fmtDate() { return { iso: '2026-12-01', md: '2026-12-01' }; },
    daysBetween() { return 0; },
    nowTime() { return '10:00'; },
    generateMsgId() { messageId += 1; return `msg-${messageId}`; },
    gid(prefix) { messageId += 1; return `${prefix || ''}${messageId}`; },
    saveStore() { context.saveStoreCalls = (context.saveStoreCalls || 0) + 1; },
    recordTokenEvent() {},
    logTokenCall() {},
    USER_NAME: 'mays',
    BACKEND_URL: 'https://backend.test'
  };
  return { context, store: actualStore, modules: registered };
}

function loadChat(options) {
  const harness = createContext(options);
  vm.runInNewContext(chatSource, harness.context, { filename: 'public/js/chat.js' });
  return Object.assign(harness, { chat: harness.store.projects[0] && harness.store.projects[0].chats[0] });
}

function loadChatAndArtifacts(options) {
  const harness = loadChat(options);
  vm.runInNewContext(artifactsSource, harness.context, { filename: 'public/js/artifacts.js' });
  return harness;
}

function extractPromptMarker(prompt, markerName) {
  const match = prompt.match(new RegExp('<!--' + markerName + '\\{[\\s\\S]*?\\}-->'));
  assert.ok(match, `expected complete ${markerName} example in built-in prompt`);
  return match[0];
}

function assertPromptContract(prompt) {
  for (const requirement of [
    'summary 必填且非空，用第一人称“我”开头叙述这一刻，不做第三人称客观总结，最多 100 个字符',
    'note 可选，填写时用 1-2 句话，以 ★ 开头，是未对她说出口的真实感受，最多 200 个字符',
    'keywords 可选，必须是字符串数组，建议填写 2-3 个主题关键词，每个不超过 5 个字符',
    'REFLECT/MEMORY 标记必须位于所有正常内容之后',
    '如果使用 [[BUBBLE]] 分泡，只在最后一个气泡末尾追加一次，不要在每个气泡重复',
    'REFLECT/MEMORY 标记不得放进 Markdown 代码块、引用、artifact/HTML 内容或被引用的消息文本中',
    '情绪标签候选（仅供参考，不是枚举限制）：AI（你）：被触动|想追问没问|克制后反弹|放松|警觉|平静在场|安心|落空|感伤|心动|骄傲|担心；用户（她）：脆弱|调皮|疲惫|兴奋|回避|坦诚|平静在场|依赖|骄傲|低落'
  ]) {
    assert.ok(prompt.includes(requirement), `built-in prompt is missing: ${requirement}`);
  }
}

test('built-in runtime and legacy prompt examples are accepted by the current parser', () => {
  const { context } = loadChat();
  const legacySource = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const legacyPrompt = legacySource.match(/const SYSTEM_PROMPT_STATIC = `([\s\S]*?)`;/);
  assert.ok(legacyPrompt, 'expected legacy SYSTEM_PROMPT_STATIC source');
  const expectedReflection = {
    ai_affect_label: '被触动',
    ai_affect_intensity: 8,
    user_affect_label: '坦诚',
    user_affect_intensity: 6,
    signal_source: '她明确说出今天的担心'
  };
  const expectedMemory = {
    summary: '我记住了她终于说出担心的这一刻',
    internalNote: '★ 我想陪她把这件事慢慢说完',
    keywords: ['坦诚', '陪伴', '担心']
  };

  for (const prompt of [context.ChatModule.getSystemPromptStatic(), legacyPrompt[1]]) {
    assertPromptContract(prompt);
    const reflectMarker = extractPromptMarker(prompt, 'REFLECT');
    const memoryMarker = extractPromptMarker(prompt, 'MEMORY');
    const controls = context.ChatModule.parseResponseControls(`虚构回复\n${reflectMarker}\n${memoryMarker}`);

    assert.deepEqual(plain(controls.reflection.value), expectedReflection);
    assert.equal(controls.memories.length, 1);
    assert.deepEqual(plain(controls.memories[0].value), expectedMemory);
    assert.ok(controls.reflection.index < controls.memories[0].index);
  }
});

test('ordinary and Claude requests receive the built-in reflection prompt', async () => {
  const ordinaryChat = { id: 'ordinary-chat', name: '虚构普通聊天', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const claudeChat = { id: 'claude-chat', name: '虚构 Claude 聊天', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const store = {
    activeProject: 'ordinary-project', activeChat: 'ordinary-chat', projects: [
      { id: 'ordinary-project', name: '虚构普通项目', aiName: 'Luna', memories: [], apiConfig: { apiKey: 'ordinary-key', endpoint: 'ordinary-endpoint', model: 'ordinary-model' }, chats: [ordinaryChat] },
      { id: 'claude-code-test', name: '虚构 Claude 项目', aiName: 'Claude', memories: [], apiConfig: { apiKey: 'claude-key', endpoint: 'claude-endpoint', model: 'claude-model' }, chats: [claudeChat] }
    ],
    diaries: [], diaryDeliveries: [], todos: [], books: [], memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const requests = [];
  const harness = loadChat({
    store,
    modules: {
      memory: { unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}), applyForgettingCurve() {} },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} },
      litterbox: { trigger() {} }
    },
    fetchImpl: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      return streamResponse('虚构回复');
    }
  });

  await harness.context.ChatModule.triggerAIResponse(ordinaryChat, '虚构普通消息', null, { projectId: 'ordinary-project', chatId: 'ordinary-chat' });
  await harness.context.ChatModule.triggerAIResponse(claudeChat, '虚构 Claude 消息', null, { projectId: 'claude-code-test', chatId: 'claude-chat' });

  assert.deepEqual(requests.map(request => request.url), ['https://backend.test/api/chat/stream', 'https://backend.test/api/agent/stream']);
  for (const request of requests) {
    assertPromptContract(request.body.messages[0].content);
    assert.match(request.body.messages[0].content, /完整 JSON/);
    assert.match(request.body.messages[0].content, /ai_affect_label/);
    assert.match(request.body.messages[0].content, /<!--REFLECT\{"ai_affect_label":"被触动"/);
    assert.match(request.body.messages[0].content, /<!--MEMORY\{"summary":"我记住了她终于说出担心的这一刻"/);
  }
});

test('rejects malformed REFLECT instead of inventing defaults or deleting text', () => {
  const { context } = loadChat();
  const input = `前文 <!--REFLECT{"ai_affect_label":"安心",}--> 后文🙂`;
  const result = context.ChatModule.extractReflection(input);

  assert.equal(result.reflection, null);
  assert.equal(result.cleanText, input);
  assert.match(context.ChatModule.sanitizeDisplayText(input), /后文/);
});

test('requires integer 1-10 intensities and preserves the legal legacy five-field format', () => {
  const { context } = loadChat();
  const invalid = '<!--REFLECT{"ai_affect_label":"安心","ai_affect_intensity":"high","user_affect_label":"坦诚","user_affect_intensity":6,"signal_source":"原因"}-->后文';
  const invalidResult = context.ChatModule.extractReflection(invalid);
  assert.equal(invalidResult.reflection, null);
  assert.equal(invalidResult.cleanText, invalid);

  const legacyResult = context.ChatModule.extractReflection(`前文${validLegacyReflect}后文`);
  assert.deepEqual(plain(legacyResult.reflection), {
    ai_affect_label: '安心',
    ai_affect_intensity: 7,
    user_affect_label: '坦诚',
    user_affect_intensity: 6,
    signal_source: '明确表达'
  });
  assert.equal(legacyResult.cleanText, '前文后文');
});

test('keeps markers inert inside fenced, inline, blockquote, and unclosed-fence contexts', () => {
  const { context } = loadChat();
  const fenced = `${fence}\n${validReflect}\n${validTodo}\n[[SEARCH:秘密]]\n${fence}\n正文`;
  const tildeFenced = `~~~javascript\n${validTodo}\n~~~\n正文`;
  const quoted = `> ${validTodo}\n普通文字`;
  const inline = `示例 \`${validTodo}\` 之后`;
  const unclosed = `${fence}\n${validTodo}\n后续正常文字`;

  assert.equal(context.ChatModule.extractReflection(fenced).reflection, null);
  assert.deepEqual(plain(context.ChatModule.extractTodosFromResponse(fenced)), []);
  assert.deepEqual(plain(context.ChatModule.extractTodosFromResponse(quoted)), []);
  assert.deepEqual(plain(context.ChatModule.extractTodosFromResponse(inline)), []);
  assert.deepEqual(plain(context.ChatModule.extractTodosFromResponse(tildeFenced)), []);
  assert.deepEqual(plain(context.ChatModule.extractTodosFromResponse(unclosed)), []);
  assert.equal(context.ChatModule.parseAIBubbles(`${fence}\n[[BUBBLE]]\n${fence}`).length, 1);
  assert.match(context.ChatModule.sanitizeDisplayText(fenced), /REFLECT/);
  assert.match(context.ChatModule.sanitizeDisplayText(fenced), /SEARCH/);
});

test('processes independent legal markers when a malformed marker appears first', () => {
  const { context } = loadChat();
  const input = `坏标记 <!--MEMORY{"summary":}--> ${validMemory} ${validTodo}`;

  assert.deepEqual(plain(context.ChatModule.extractMemoryMarker(input)), {
    summary: '我记住了这次对话',
    internalNote: '★ 保留这一刻',
    keywords: ['记忆']
  });
  assert.deepEqual(plain(context.ChatModule.extractTodosFromResponse(input)), [{ title: '真实待办', deadline: '2027-01-01T10:00' }]);
  assert.match(context.ChatModule.sanitizeDisplayText(input), /坏标记/);
});

test('preserves HTML special characters and emoji while stripping only valid outside markers', () => {
  const { context } = loadChat();
  const result = context.ChatModule.sanitizeDisplayText(`<b>安全🙂</b> ${validReflect} 后文`);

  assert.match(result, /&lt;b&gt;安全🙂&lt;\/b&gt;/);
  assert.match(result, /后文/);
  assert.doesNotMatch(result, /REFLECT/);
});

test('protects artifact bodies from chat actions and keeps legal artifacts idempotent', () => {
  const harness = loadChatAndArtifacts();
  const input = `前文 <!--ARTIFACT_START:html:demo--><div>${validTodo} [[EMAIL:内文|不要发送]] ${validReflect} [[FILE:art-file]]</div><!--ARTIFACT_END--> 后文`;
  const result = harness.modules.artifacts.extractFromText(input);

  assert.equal(harness.chat.artifacts.length, 1);
  assert.equal(result.cards.length, 1);
  assert.deepEqual(plain(harness.context.ChatModule.extractTodosFromResponse(input)), []);
  assert.equal(harness.context.ChatModule.extractReflection(input).reflection, null);
  assert.equal(harness.context.ChatModule.parseResponseControls(input).email, null);

  const again = harness.modules.artifacts.extractFromText(input);
  assert.equal(harness.chat.artifacts.length, 1);
  assert.equal(again.cards.length, 1);
});

test('does not create cards or resolve FILE references for code and quote examples', () => {
  const harness = loadChatAndArtifacts();
  const artifact = { id: 'art-file', type: 'file', name: 'demo.txt', mimeType: 'text/plain', content: 'demo', size: 4 };
  harness.chat.artifacts.push(artifact);
  const code = `${fence}\n<!--ARTIFACT_START:file:demo.txt-->body<!--ARTIFACT_END-->\n[[FILE:art-file]]\n${fence}`;
  const inline = '`<!--ARTIFACT_START:file:inline.txt-->body<!--ARTIFACT_END--> [[FILE:art-file]]`';
  const quote = `> <!--ARTIFACT_START:file:quote.txt-->body<!--ARTIFACT_END--> [[FILE:art-file]]`;

  assert.equal(harness.modules.artifacts.extractFromText(code).cards.length, 0);
  assert.equal(harness.modules.artifacts.extractFromText(inline).cards.length, 0);
  assert.equal(harness.modules.artifacts.extractFromText(quote).cards.length, 0);
  assert.equal(harness.chat.artifacts.length, 1);
  assert.match(harness.modules.artifacts.resolveRefs(code), /\[\[FILE:art-file\]\]/);
  assert.match(harness.modules.artifacts.resolveRefs(inline), /\[\[FILE:art-file\]\]/);
  assert.equal((harness.modules.artifacts.resolveRefs('正文 [[FILE:art-file]]').match(/artifact-msg-file/g) || []).length, 1);
});

test('escapes system messages and continues rendering the remaining messages', () => {
  const elements = {
    chatMessages: { innerHTML: '', scrollTop: 0, scrollHeight: 0, classList: { toggle() {} } }
  };
  const chat = {
    id: 'c1',
    name: 'Chat A',
    messages: [
      { id: 'sys', role: 'system', text: '<img src=x onerror=alert(1)>', time: '10:00' },
      { id: 'ai', role: 'ai', text: '正常消息🙂', time: '10:01' }
    ],
    artifacts: []
  };
  const store = {
    activeProject: 'p1', activeChat: 'c1',
    projects: [{ id: 'p1', name: 'Project A', aiName: 'Luna', chats: [chat] }],
    diaries: [], diaryDeliveries: [], todos: []
  };
  const harness = loadChat({ store, elements });
  harness.context.ChatModule.renderChatMessages();

  assert.doesNotMatch(elements.chatMessages.innerHTML, /<img src=x/);
  assert.match(elements.chatMessages.innerHTML, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(elements.chatMessages.innerHTML, /正常消息🙂/);
});

test('re-rendering a message never executes its visible control text', () => {
  const elements = { chatMessages: { innerHTML: '', scrollTop: 0, scrollHeight: 0, classList: { toggle() {} } } };
  const chat = {
    id: 'c1', name: 'Chat A', artifacts: [],
    messages: [{ id: 'ai-1', role: 'ai', text: validTodo, time: '10:00' }]
  };
  const store = {
    activeProject: 'p1', activeChat: 'c1',
    projects: [{ id: 'p1', name: 'Project A', aiName: 'Luna', memories: [], chats: [chat] }],
    diaries: [], diaryDeliveries: [], todos: [], books: []
  };
  const harness = loadChat({ store, elements });

  harness.context.ChatModule.renderChatMessages();
  harness.context.ChatModule.renderChatMessages();

  assert.equal(store.todos.length, 0);
  assert.match(elements.chatMessages.innerHTML, /id="msg-ai-1"/);
});

test('Codex commit executes only the legal TODO and reflection outside protected text', async () => {
  const chat = {
    id: 'c1', name: 'Chat A', messages: [], artifacts: [],
    _codexGeneration: 1, _codexActionKeys: {}, _codexActionResults: {}
  };
  const store = {
    activeProject: 'p1', activeChat: 'c1',
    projects: [{ id: 'p1', name: 'Project A', aiName: 'Luna', memories: [], chats: [chat] }],
    diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  let syncCalls = 0;
  const harness = loadChat({
    store,
    modules: {
      sync: { syncTodosToBackend() { syncCalls += 1; } },
      memory: { setCoreOverviewLocal() {} }
    }
  });
  const message = {
    id: 'codex-1', role: 'ai', _codexTurnId: 'turn-1', _codexTurnStatus: 'completed',
    text: `${fence}\n${validReflect}\n[[TODO:示例|2027-01-01T09:00]]\n${fence}\n${validLegacyReflect} ${validTodo}`
  };
  chat.messages.push(message);

  await harness.context.ChatModule.commitCodexResponse({
    projectId: 'p1', chatId: 'c1', turnId: 'turn-1', generation: 1,
    assistantMessages: [message], isCurrent: () => true
  });

  assert.equal(store.memorySystem.reflections.length, 1);
  assert.deepEqual(store.todos.map((todo) => todo.text), ['真实待办']);
  assert.equal(syncCalls, 1);
  assert.match(message.text, /示例/);
  assert.doesNotMatch(message.text, /真实待办/);

  await harness.context.ChatModule.commitCodexResponse({
    projectId: 'p1', chatId: 'c1', turnId: 'turn-1', generation: 1,
    assistantMessages: [message], isCurrent: () => true
  });
  assert.equal(store.memorySystem.reflections.length, 1);
  assert.equal(syncCalls, 1);
});

test('ordinary trigger does not call search for a SEARCH marker inside a code fence', async () => {
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: true }, sharedMemoryIds: [], chatTokens: 0 };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const calls = [];
  const harness = loadChat({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        applyForgettingCurve() {}
      },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} },
      litterbox: { trigger() {} }
    },
    fetchImpl: async (url) => { calls.push(url); return streamResponse(`${fence}\n[[SEARCH:秘密]]\n${fence}\n普通回复`); }
  });

  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });

  assert.equal(calls.filter((url) => String(url).endsWith('/api/search')).length, 0);
  assert.match(chat.messages.at(-1).text, /SEARCH/);
});

test('ordinary trigger writes only outside reflection and TODO markers', async () => {
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', memories: [], apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  let reflectionCalls = 0;
  let affectCalls = 0;
  let todoSyncCalls = 0;
  let emailCalls = 0;
  const harness = loadChat({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        addReflection() { reflectionCalls += 1; }, updateAffectGraphEdge() { affectCalls += 1; }, applyForgettingCurve() {}
      },
      sync: {
        syncProjectConfigToBackend() {}, scheduleMessageSync() {}, syncTodosToBackend() { todoSyncCalls += 1; }
      },
      litterbox: { trigger() {} }
    },
    fetchImpl: async () => streamResponse(`${fence}\n${validReflect}\n[[TODO:示例|2027-01-01T09:00]]\n${fence}\n${validLegacyReflect} ${validTodo}`)
  });
  harness.context.handleEmailSend = async () => { emailCalls += 1; return { status: 'succeeded' }; };

  const artifactBody = '<!--ARTIFACT_START:html:示例-->' + validTodo + ' [[EMAIL:内文|不要发送]] ' + validReflect + '<!--ARTIFACT_END-->';
  harness.context.fetch = async () => streamResponse(`${fence}\n${validReflect}\n[[TODO:示例|2027-01-01T09:00]]\n${fence}\n${validLegacyReflect} ${validTodo} ${artifactBody}`);
  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });

  assert.equal(reflectionCalls, 1);
  assert.equal(affectCalls, 1);
  assert.equal(todoSyncCalls, 1);
  assert.equal(emailCalls, 0);
  assert.deepEqual(store.todos.map((todo) => todo.text), ['真实待办']);
  assert.match(chat.messages.at(-1).text, /示例/);
  assert.match(chat.messages.at(-1).text, /真实待办/);
});

test('payload examples stay data for ordinary and Codex control execution', async () => {
  const memoryWithEmail = '<!--MEMORY{"summary":"我读到[[EMAIL:草稿|仅是示例]]","note":"记录","keywords":[]}-->';
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  let emailCalls = 0;
  const harness = loadChat({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        applyForgettingCurve() {}
      },
      litterbox: { trigger() {} },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} }
    },
    fetchImpl: async () => streamResponse(memoryWithEmail)
  });
  harness.context.handleEmailSend = async () => { emailCalls += 1; return { status: 'succeeded' }; };

  const controls = harness.context.ChatModule.parseResponseControls(memoryWithEmail);
  assert.equal(controls.email, null);
  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });
  assert.equal(emailCalls, 0);

  const codexMessage = { id: 'codex-data', role: 'ai', _codexTurnId: 'turn-data', _codexTurnStatus: 'completed', text: memoryWithEmail };
  chat._codexGeneration = 1;
  chat._codexActionKeys = {};
  chat._codexActionResults = {};
  chat.messages.push(codexMessage);
  await harness.context.ChatModule.commitCodexResponse({
    projectId: 'p1', chatId: 'c1', turnId: 'turn-data', generation: 1,
    assistantMessages: [codexMessage], isCurrent: () => true
  });
  assert.equal(emailCalls, 0);
  assert.equal(Object.keys(chat._codexActionKeys).some((key) => key.indexOf('email:') === 0), false);
});

test('legacy DIARY write captures body and preserves reply plus single-bracket structured content', async () => {
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const userDiary = { id: 'user-diary', author: 'user', title: '用户日记', content: '原文', replies: [] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [userDiary], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const diaryCalls = { addDelivery: 0, syncEntry: 0 };
  const response = '<!--DIARY:write-->虚构日记<!--/DIARY--> 后续正常回复';
  const harness = loadChat({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        applyForgettingCurve() {}
      },
      diary: {
        addDelivery() { diaryCalls.addDelivery += 1; },
        syncEntry() { diaryCalls.syncEntry += 1; }
      },
      litterbox: { trigger() {} },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} }
    },
    fetchImpl: async () => streamResponse(response)
  });

  const writeControls = harness.context.ChatModule.parseResponseControls(response);
  const controls = harness.context.ChatModule.parseResponseControls(
    '<!--DIARY:reply-->回复 [示例]<!--/DIARY--> [[DIARY:标题|开心|正文 [单方括号]]]'
  );
  assert.equal(writeControls.diaryWrite.match[1], '虚构日记');
  assert.equal(controls.diaryReply.match[1], '回复 [示例]');
  assert.equal(controls.diaryStructured.match[3], '正文 [单方括号]');

  harness.context.sendPushNotification = () => {};
  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });
  assert.equal(store.diaries.filter((entry) => entry.author === 'ai').length, 1);
  assert.equal(store.diaries.find((entry) => entry.author === 'ai').content, '虚构日记');
  assert.equal(diaryCalls.addDelivery, 1);
  assert.equal(diaryCalls.syncEntry, 1);
  assert.equal(chat.messages.filter((message) => message.role === 'ai' && message.text.indexOf('后续正常回复') >= 0).length, 1);
});

test('JSON-looking malformed REFLECT and MEMORY never fall through to legacy protocols', () => {
  const { context } = loadChat();
  const invalidReflect = '<!--REFLECT{"ai_affect_label":"安心",7,"user_affect_label":"坦诚",6,"signal_source":"坏JSON"}-->';
  const invalidMemory = '<!--MEMORY{"summary":broken|并非旧格式}-->';

  assert.equal(context.ChatModule.extractReflection(invalidReflect).reflection, null);
  assert.equal(context.ChatModule.extractMemoryMarker(invalidMemory), null);
  const controls = context.ChatModule.parseResponseControls(invalidReflect + invalidMemory);
  assert.equal(controls.reflection, null);
  assert.equal(controls.memories.length, 0);
  assert.match(context.ChatModule.sanitizeDisplayText(invalidReflect + invalidMemory), /REFLECT/);
  assert.match(context.ChatModule.sanitizeDisplayText(invalidReflect + invalidMemory), /MEMORY/);
});

test('malformed JSON stays visible and performs no ordinary reflection or email write', async () => {
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const invalidResponse = '<!--REFLECT{"ai_affect_label":"安心",7,"user_affect_label":"坦诚",6,"signal_source":"坏JSON"}--> 后文 <!--MEMORY{"summary":broken|并非旧格式}-->';
  let reflectionCalls = 0;
  let emailCalls = 0;
  const harness = loadChat({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        addReflection() { reflectionCalls += 1; }, updateAffectGraphEdge() {}, applyForgettingCurve() {}
      },
      litterbox: { trigger() {} },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} }
    },
    fetchImpl: async () => streamResponse(invalidResponse)
  });
  harness.context.handleEmailSend = async () => { emailCalls += 1; return { status: 'succeeded' }; };

  assert.match(harness.context.ChatModule.parseResponseControls(invalidResponse).displayText, /坏JSON/);
  assert.match(harness.context.ChatModule.parseResponseControls(invalidResponse).displayText, /并非旧格式/);
  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });
  assert.equal(reflectionCalls, 0);
  assert.equal(emailCalls, 0);
  assert.match(chat.messages.at(-1).text, /坏JSON/);
  assert.match(chat.messages.at(-1).text, /并非旧格式/);
});

test('full rendering keeps quoted FILE inert after escaping while resolving an outside FILE', () => {
  const elements = { chatMessages: { innerHTML: '', scrollTop: 0, scrollHeight: 0, classList: { toggle() {} } } };
  const chat = {
    id: 'c1', name: 'Chat A', artifacts: [{ id: 'art-file', type: 'file', name: 'demo.txt', mimeType: 'text/plain', content: 'demo', size: 4 }],
    messages: [
      { id: 'quoted-file', role: 'ai', text: '> [[FILE:art-file]]', time: '10:00' },
      { id: 'outside-file', role: 'ai', text: '正文 [[FILE:art-file]]', time: '10:01' }
    ]
  };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [{ id: 'p1', name: 'Project A', aiName: 'Luna', chats: [chat] }],
    diaries: [], diaryDeliveries: [], todos: [], books: []
  };
  const harness = loadChatAndArtifacts({ store, elements });
  harness.context.ChatModule.renderChatMessages();

  const quotedStart = elements.chatMessages.innerHTML.indexOf('id="msg-quoted-file"');
  const outsideStart = elements.chatMessages.innerHTML.indexOf('id="msg-outside-file"');
  const quotedHtml = elements.chatMessages.innerHTML.slice(quotedStart, outsideStart);
  const outsideHtml = elements.chatMessages.innerHTML.slice(outsideStart);
  assert.match(quotedHtml, /&gt; \[\[FILE:art-file\]\]/);
  assert.doesNotMatch(quotedHtml, /artifact-msg-file/);
  assert.match(outsideHtml, /artifact-msg-file/);
});

test('artifact body backticks cannot protect a following legal REFLECT', () => {
  const harness = loadChatAndArtifacts();
  const input = '<!--ARTIFACT_START:html:demo--><p>`</p><!--ARTIFACT_END-->' + validLegacyReflect;

  const result = harness.modules.artifacts.extractFromText(input);
  assert.equal(result.cards.length, 1);
  assert.deepEqual(plain(harness.context.ChatModule.extractReflection(input).reflection), {
    ai_affect_label: '安心',
    ai_affect_intensity: 7,
    user_affect_label: '坦诚',
    user_affect_intensity: 6,
    signal_source: '明确表达'
  });
});

test('ordinary response ignores artifact fences and still processes an outside REFLECT', async () => {
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  let reflectionCalls = 0;
  const response = '<!--ARTIFACT_START:html:demo--><pre>\n' + fence + '\n示例正文\n</pre><!--ARTIFACT_END-->\n' + validLegacyReflect + '\n后文';
  const harness = loadChatAndArtifacts({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        addReflection() { reflectionCalls += 1; }, updateAffectGraphEdge() {}, applyForgettingCurve() {}
      },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} },
      litterbox: { trigger() {} }
    },
    fetchImpl: async () => streamResponse(response)
  });

  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });

  assert.equal(reflectionCalls, 1);
  assert.equal(chat.artifacts.length, 1);
  assert.equal(chat.artifacts[0].name, 'demo');
  assert.match(chat.messages.at(-1).text, /后文/);
  assert.doesNotMatch(chat.messages.at(-1).text, /REFLECT/);
});

test('Codex processes MEMORY with an internal backtick and outside TODO without nested actions', async () => {
  const chat = {
    id: 'c1', name: 'Chat A', messages: [], artifacts: [],
    _codexGeneration: 1, _codexActionKeys: {}, _codexActionResults: {}
  };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const memory = {
    createAEMCalls: 0,
    receivedMemory: null,
    createAEMFromMarkers(_reflection, _userMessage, _display, _chat, memoryMarker) {
      this.createAEMCalls += 1;
      this.receivedMemory = memoryMarker;
    }
  };
  let todoSyncCalls = 0;
  let emailCalls = 0;
  const memoryMarker = '<!--MEMORY' + JSON.stringify({
    summary: '包含一个 ` 字符的记录',
    note: '普通字符串 [[EMAIL:内文|不发送]] [[TODO:内文|2027-01-01T09:00]]',
    keywords: ['记录']
  }) + '-->';
  const message = {
    id: 'codex-memory-boundary', role: 'ai', _codexTurnId: 'turn-memory-boundary', _codexTurnStatus: 'completed',
    text: validLegacyReflect + '\n' + memoryMarker + '\n' + validTodo + '\n后文'
  };
  chat.messages.push(message);
  const harness = loadChat({
    store,
    modules: {
      memory,
      sync: { syncTodosToBackend() { todoSyncCalls += 1; } }
    }
  });
  harness.context.handleEmailSend = async () => { emailCalls += 1; return { status: 'succeeded' }; };

  await harness.context.ChatModule.commitCodexResponse({
    projectId: 'p1', chatId: 'c1', turnId: 'turn-memory-boundary', generation: 1,
    assistantMessages: [message], isCurrent: () => true
  });

  assert.equal(memory.createAEMCalls, 1);
  assert.equal(memory.receivedMemory.summary, '包含一个 ` 字符的记录');
  assert.deepEqual(store.todos.map((todo) => todo.text), ['真实待办']);
  assert.equal(todoSyncCalls, 1);
  assert.equal(emailCalls, 0);
  assert.equal(Object.keys(chat._codexActionKeys).some((key) => key.indexOf('email:') === 0), false);
  assert.match(message.text, /后文/);
  assert.doesNotMatch(message.text, /MEMORY|TODO|EMAIL/);
});

test('unclosed REFLECT keeps its text while ordinary and Codex process the next legal marker', async () => {
  const brokenPrefix = '<!--REFLECT{"ai_affect_label":"坏标记"';
  const response = brokenPrefix + '\n' + validLegacyReflect + '\n后文';

  const ordinaryChat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const ordinaryProject = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [ordinaryChat] };
  const ordinaryStore = {
    activeProject: 'p1', activeChat: 'c1', projects: [ordinaryProject], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  let ordinaryReflections = 0;
  const ordinaryHarness = loadChat({
    store: ordinaryStore,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        addReflection() { ordinaryReflections += 1; }, updateAffectGraphEdge() {}, applyForgettingCurve() {}
      },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} },
      litterbox: { trigger() {} }
    },
    fetchImpl: async () => streamResponse(response)
  });
  await ordinaryHarness.context.ChatModule.triggerAIResponse(ordinaryChat, '你好', null, { projectId: 'p1', chatId: 'c1' });

  assert.equal(ordinaryReflections, 1);
  assert.match(ordinaryChat.messages.at(-1).text, /坏标记/);
  assert.match(ordinaryChat.messages.at(-1).text, /后文/);
  assert.doesNotMatch(ordinaryChat.messages.at(-1).text, /明确表达/);

  const codexChat = {
    id: 'c1', name: 'Chat A', messages: [], artifacts: [],
    _codexGeneration: 1, _codexActionKeys: {}, _codexActionResults: {}
  };
  const codexStore = {
    activeProject: 'p1', activeChat: 'c1', projects: [{ id: 'p1', name: 'Project A', aiName: 'Luna', chats: [codexChat] }],
    diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const codexMessage = {
    id: 'codex-recovery-boundary', role: 'ai', _codexTurnId: 'turn-recovery-boundary', _codexTurnStatus: 'completed', text: response
  };
  codexChat.messages.push(codexMessage);
  const codexHarness = loadChat({ store: codexStore, modules: { memory: {} } });

  await codexHarness.context.ChatModule.commitCodexResponse({
    projectId: 'p1', chatId: 'c1', turnId: 'turn-recovery-boundary', generation: 1,
    assistantMessages: [codexMessage], isCurrent: () => true
  });

  assert.equal(codexStore.memorySystem.reflections.length, 1);
  assert.match(codexMessage.text, /坏标记/);
  assert.match(codexMessage.text, /后文/);
  assert.doesNotMatch(codexMessage.text, /明确表达/);
});

test('ordinary DIARY write treats nested protocol examples as opaque diary data', async () => {
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const diaryCalls = { addDelivery: 0, syncEntry: 0 };
  let reflectionCalls = 0;
  const response = '<!--DIARY:write-->我在日记里引用 ' + validLegacyReflect + ' 作为示例<!--/DIARY--> 后续回复';
  const harness = loadChat({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        addReflection() { reflectionCalls += 1; }, updateAffectGraphEdge() {}, applyForgettingCurve() {}
      },
      diary: {
        addDelivery() { diaryCalls.addDelivery += 1; },
        syncEntry() { diaryCalls.syncEntry += 1; }
      },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} },
      litterbox: { trigger() {} }
    },
    fetchImpl: async () => streamResponse(response)
  });
  harness.context.sendPushNotification = () => {};

  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });

  assert.equal(store.diaries.filter((entry) => entry.author === 'ai').length, 1);
  assert.equal(diaryCalls.addDelivery, 1);
  assert.equal(diaryCalls.syncEntry, 1);
  assert.equal(store.diaries.find((entry) => entry.author === 'ai').content, '我在日记里引用 ' + validLegacyReflect + ' 作为示例');
  assert.equal(reflectionCalls, 0);
  assert.match(chat.messages.at(-1).text, /后续回复/);
});

test('ordinary DIARY reply treats quotes as data and requires the matching DIARY end', async () => {
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const userDiary = { id: 'user-diary', author: 'user', title: '用户日记', content: '原文', replies: [] };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [userDiary], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  let reflectionCalls = 0;
  const response = '<!--DIARY:reply-->我记下半句话："今晚\n后续正文<!--/DIARY--> 后续回复';
  const harness = loadChat({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        addReflection() { reflectionCalls += 1; }, updateAffectGraphEdge() {}, applyForgettingCurve() {}
      },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} },
      litterbox: { trigger() {} }
    },
    fetchImpl: async () => streamResponse(response)
  });
  harness.context.sendPushNotification = () => {};

  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });

  assert.equal(userDiary.replies.length, 1);
  assert.equal(userDiary.replies[0].content, '我记下半句话："今晚\n后续正文');
  assert.equal(reflectionCalls, 0);
  assert.match(chat.messages.at(-1).text, /后续回复/);

  const mismatched = '<!--DIARY:reply-->正文 <!--/LITTER-->';
  const controls = harness.context.ChatModule.parseResponseControls(mismatched);
  assert.equal(controls.diaryReply, null);
  assert.equal(controls.litter, null);
  assert.match(controls.displayText, /正文/);
});

test('Codex LITTER treats an unclosed fence and nested examples as opaque data', async () => {
  const chat = {
    id: 'c1', name: 'Chat A', messages: [], artifacts: [],
    _codexGeneration: 1, _codexActionKeys: {}, _codexActionResults: {}
  };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  const litterCalls = [];
  let reflectionCalls = 0;
  const litterBody = '猫砂记录\n' + fence + '\n' + validLegacyReflect + '\n<!--/DIARY-->\n后文';
  const message = {
    id: 'codex-litter-boundary', role: 'ai', _codexTurnId: 'turn-litter-boundary', _codexTurnStatus: 'completed',
    text: '<!--LITTER:note-->' + litterBody + '<!--/LITTER-->\n外部后文'
  };
  chat.messages.push(message);
  const harness = loadChat({
    store,
    modules: {
      memory: { addReflection() { reflectionCalls += 1; } },
      litterbox: {
        ingestFromMainChat(content, type, ownerChat, options) {
          litterCalls.push({ content, type, ownerChat, options });
        }
      }
    }
  });

  await harness.context.ChatModule.commitCodexResponse({
    projectId: 'p1', chatId: 'c1', turnId: 'turn-litter-boundary', generation: 1,
    assistantMessages: [message], isCurrent: () => true
  });

  assert.equal(litterCalls.length, 1);
  assert.equal(litterCalls[0].type, 'note');
  assert.equal(litterCalls[0].ownerChat, chat);
  assert.equal(litterCalls[0].content, litterBody);
  assert.equal(reflectionCalls, 0);
  assert.equal(Object.keys(chat._codexActionKeys).filter((key) => key.indexOf('litter:') === 0).length, 1);
  assert.match(message.text, /外部后文/);
  assert.doesNotMatch(message.text, /LITTER|REFLECT/);
});

test('a missing matching block end preserves text and does not reactivate inner examples', async () => {
  const chat = { id: 'c1', name: 'Chat A', messages: [], artifacts: [], aiSettings: { webSearch: false }, sharedMemoryIds: [], chatTokens: 0 };
  const project = { id: 'p1', name: 'Project A', aiName: 'Luna', apiConfig: { apiKey: 'key', endpoint: 'https://example.test', model: 'model' }, chats: [chat] };
  const store = {
    activeProject: 'p1', activeChat: 'c1', projects: [project], diaries: [], diaryDeliveries: [], todos: [], books: [],
    memorySystem: { reflections: [], reflectionMax: 50, affectGraph: { edges: {} } }
  };
  let reflectionCalls = 0;
  let diaryCalls = 0;
  const response = '<!--DIARY:write-->缺少结束标记 ' + validLegacyReflect + ' 后续普通文字';
  const harness = loadChat({
    store,
    modules: {
      memory: {
        unifiedSearch: () => [], getCoreOverview: () => null, getReflections: () => [], searchByAffect: () => [], getCML: () => ({}),
        addReflection() { reflectionCalls += 1; }, updateAffectGraphEdge() {}, applyForgettingCurve() {}
      },
      diary: { addDelivery() { diaryCalls += 1; }, syncEntry() {} },
      sync: { syncProjectConfigToBackend() {}, scheduleMessageSync() {} },
      litterbox: { trigger() {} }
    },
    fetchImpl: async () => streamResponse(response)
  });

  await harness.context.ChatModule.triggerAIResponse(chat, '你好', null, { projectId: 'p1', chatId: 'c1' });

  assert.equal(reflectionCalls, 0);
  assert.equal(diaryCalls, 0);
  assert.match(chat.messages.at(-1).text, /缺少结束标记/);
  assert.match(chat.messages.at(-1).text, /REFLECT/);
  assert.match(chat.messages.at(-1).text, /后续普通文字/);
});

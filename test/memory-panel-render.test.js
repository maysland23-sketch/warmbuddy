const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const indexSource = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'index.html'),
  'utf8'
).replace(/\r\n/g, '\n');
const appCoreSource = fs.readFileSync(
  path.join(__dirname, '..', 'public', 'js', 'app-core.js'),
  'utf8'
);
const escapeMemoryStart = indexSource.indexOf('function escapeMemoryText');
const escapeMemoryEnd = indexSource.indexOf('\n// Lightweight wrapper\nfunction weekLabel', escapeMemoryStart);
const renderStart = indexSource.indexOf('function renderMemoryPanelBody(){');
const renderEnd = indexSource.indexOf('\nfunction toggleMemoryStar', renderStart);
assert.ok(escapeMemoryStart >= 0, 'escapeMemoryText must exist');
assert.ok(escapeMemoryEnd > escapeMemoryStart, 'escapeMemoryText boundary must exist');
assert.ok(renderStart >= 0, 'renderMemoryPanelBody must exist');
assert.ok(renderEnd > renderStart, 'renderMemoryPanelBody boundary must exist');
const escapeMemorySource = indexSource.slice(escapeMemoryStart, escapeMemoryEnd);
const renderSource = indexSource.slice(renderStart, renderEnd);

function loadProductionRenderingHelpers() {
  const appCoreSandbox = {
    console,
    document: { getElementById() { return null; } },
    localStorage: { getItem() { return null; }, setItem() {} },
    window: { location: { hostname: 'localhost', port: '3000', search: '' } }
  };
  vm.runInNewContext(appCoreSource, appCoreSandbox, { filename: 'public/js/app-core.js' });
  assert.equal(typeof appCoreSandbox.AppCore.escapeHtml, 'function');

  const escapeMemorySandbox = { AppCore: appCoreSandbox.AppCore };
  vm.runInNewContext(escapeMemorySource, escapeMemorySandbox, { filename: 'public/index.html' });
  assert.equal(typeof escapeMemorySandbox.escapeMemoryText, 'function');

  return {
    AppCore: appCoreSandbox.AppCore,
    escapeMemoryText: escapeMemorySandbox.escapeMemoryText
  };
}

const { AppCore, escapeMemoryText } = loadProductionRenderingHelpers();

function makeAem(index, contextContent) {
  return {
    id: `aem-${index}`,
    timestamp: `2026-11-30T00:${String(index % 60).padStart(2, '0')}:00.000Z`,
    aiSelfEval: { label: 'calm', intensity: 5, internalNote: 'synthetic note' },
    userStateAtTime: { label: 'steady', intensity: 5 },
    summary: `synthetic summary ${index}`,
    rawDialogue: [],
    context: [{ role: 'user', content: contextContent || `synthetic context ${index}` }],
    triggerSource: 'synthetic-test',
    emotionalLabels: [],
    semanticKeywords: []
  };
}

function loadRenderer(aems, coreTabPage = 0) {
  const body = { innerHTML: '' };
  const title = { textContent: '' };
  const sandbox = {
    AppCore,
    CORE_PAGE_SIZE: 30,
    MemoryModule: {
      renderCoreOverview() {
        return '<div class="core-overview-card">CORE OVERVIEW</div>';
      }
    },
    currentMemoryTab: 'core',
    coreTabPage,
    getActiveChatObj() { return null; },
    getCoreMemoryLayers() {
      return { aiEmotionalMemories: aems, userStarredMemories: [] };
    },
    escapeMemoryText,
    memLabelChips() { return ''; },
    toLocalDisplayTime() { return ''; },
    $ (id) {
      if (id === 'memoryPanelBody') return body;
      if (id === 'memoryPanelTitle') return title;
      return null;
    }
  };

  vm.runInNewContext(renderSource, sandbox, { filename: 'public/index.html' });
  sandbox.renderMemoryPanelBody();
  return { body, sandbox };
}

function countCards(html) {
  return (html.match(/class="memory-list-item"/g) || []).length;
}

test('renders truncated context as text when it contains an HTML comment marker', () => {
  const hostile = 'A'.repeat(31) + '<!--' + 'B'.repeat(34) + '-->';
  const special = makeAem(1, '<tag>& "quoted"');
  special.summary = '<summary>&';
  special.rawDialogue = [{ role: 'assistant', text: '<raw>&' }];
  special.aiSelfEval.internalNote = '<note>&';
  special.triggerSource = '<trigger>&';
  const { body } = loadRenderer([makeAem(0, hostile), special]);
  const expected = escapeMemoryText(hostile.slice(0, 60));

  assert.match(body.innerHTML, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(body.innerHTML, /&lt;!--/);
  assert.doesNotMatch(body.innerHTML, /<!--/);
  assert.match(body.innerHTML, /&lt;tag&gt;&amp; &quot;quoted&quot;/);
  assert.match(body.innerHTML, /&lt;summary&gt;&amp;/);
  assert.match(body.innerHTML, /&lt;raw&gt;&amp;/);
  assert.match(body.innerHTML, /&lt;note&gt;&amp;/);
  assert.match(body.innerHTML, /&lt;trigger&gt;&amp;/);
});

test('renders abnormal intensity strings as text without changing page structure', () => {
  const aem = makeAem(2, 'synthetic context');
  aem.aiSelfEval.intensity = '<!--';
  aem.userStateAtTime.intensity = '"><div class="injected">';
  const { body } = loadRenderer([aem, makeAem(3)]);

  assert.equal(countCards(body.innerHTML), 2);
  assert.equal((body.innerHTML.match(/class="core-overview-card"/g) || []).length, 1);
  assert.match(body.innerHTML, /&lt;!--/);
  assert.match(body.innerHTML, /&quot;&gt;&lt;div class=&quot;injected&quot;&gt;/);
});

test('renders the first page and load-more page for 51 AEMs with Coreview', () => {
  const aems = Array.from({ length: 51 }, (_, index) => makeAem(index));
  const firstPage = loadRenderer(aems, 0);

  assert.equal(countCards(firstPage.body.innerHTML), 30);
  assert.match(firstPage.body.innerHTML, /加载更多 \(显示30\/51\)/);
  assert.equal((firstPage.body.innerHTML.match(/class="core-overview-card"/g) || []).length, 1);

  firstPage.sandbox.coreTabPage = 1;
  firstPage.sandbox.renderMemoryPanelBody();
  assert.equal(countCards(firstPage.body.innerHTML), 51);
  assert.doesNotMatch(firstPage.body.innerHTML, /加载更多/);
  assert.equal((firstPage.body.innerHTML.match(/class="core-overview-card"/g) || []).length, 1);
});

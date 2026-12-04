'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const express = require('express');
const { test } = require('node:test');
const { createMemoryRouter } = require('../memory-routes');

const appCoreSource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'app-core.js'), 'utf8');
const memorySource = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'memory.js'), 'utf8');

function clone(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

class Query {
  constructor(database) {
    this.database = database;
    this.operation = 'select';
    this.payload = null;
    this.filters = [];
    this.orders = [];
  }

  select(fields) { this.fields = fields; return this; }
  update(payload) { this.operation = 'update'; this.payload = clone(payload); return this; }
  insert(rows) { this.operation = 'insert'; this.payload = clone(rows); return this; }
  eq(column, value) { this.filters.push({ column, value }); return this; }
  in(column, values) { this.filters.push({ column, values: clone(values), isIn: true }); return this; }
  order(column, options) { this.orders.push({ column, ascending: !options || options.ascending !== false }); return this; }
  then(resolve, reject) { return this.database.execute(this).then(resolve, reject); }
}

class MemoryDatabase {
  constructor() {
    this.rows = new Map();
    this.operations = [];
  }

  from(table) {
    assert.equal(table, 'memories');
    return new Query(this);
  }

  matchingRows(query) {
    return Array.from(this.rows.values()).filter(row => query.filters.every(filter => filter.isIn
      ? filter.values.includes(row[filter.column])
      : row[filter.column] === filter.value));
  }

  async execute(query) {
    this.operations.push({ operation: query.operation, payload: clone(query.payload), filters: clone(query.filters), orders: clone(query.orders) });
    if (query.operation === 'select') {
      const rows = this.matchingRows(query).map(clone);
      query.orders.slice().reverse().forEach(order => {
        rows.sort((left, right) => {
          const leftValue = left[order.column] || '';
          const rightValue = right[order.column] || '';
          const comparison = leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
          return order.ascending ? comparison : -comparison;
        });
      });
      return { data: rows, error: null };
    }
    if (query.operation === 'update') {
      const rows = this.matchingRows(query);
      rows.forEach(row => Object.assign(row, clone(query.payload)));
      return { data: rows.map(row => ({ id: row.id })), error: null };
    }
    if (query.operation === 'insert') {
      if ((query.payload || []).some(row => this.rows.has(row.id))) return { data: null, error: { code: '23505', message: 'duplicate key' } };
      (query.payload || []).forEach(row => this.rows.set(row.id, clone(row)));
      return { data: (query.payload || []).map(row => ({ id: row.id })), error: null };
    }
    throw new Error('unexpected operation');
  }
}

function makeClient({ baseUrl, localValues, fetchImpl }) {
  const timers = [];
  const context = {
    console,
    Promise,
    Date,
    Math,
    URL,
    TextEncoder,
    TextDecoder,
    localforage: {
      async getItem(key) { return localValues[key] === undefined ? null : localValues[key]; },
      async setItem(key, value) { localValues[key] = clone(value); },
      async keys() { return Object.keys(localValues); }
    },
    localStorage: { getItem: () => null, setItem() {} },
    window: { location: { hostname: 'localhost', port: '3000', search: '' } },
    document: { addEventListener() {}, getElementById() { return null; }, querySelectorAll() { return []; } },
    fetch: fetchImpl || ((url, options) => fetch(baseUrl + url, options)),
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
  return { context, AppCore: context.AppCore, MemoryModule, timers };
}

test('actual client payload skips unchanged rows and updates only the changed card', async () => {
  const database = new MemoryDatabase();
  const app = express();
  app.use(express.json());
  app.use(createMemoryRouter({ database }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const client = makeClient({ baseUrl: `http://127.0.0.1:${port}`, localValues: {} });
    client.AppCore.getStore().projects = [{ id: 'project-a', name: 'project-a', memories: [], chats: [] }];
    client.MemoryModule._cache['project-a'] = {
      aems: [],
      usms: [{
        id: 'memory-a',
        summary: 'synthetic unchanged',
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-02T00:00:00.000Z',
        decayFactor: 1,
        metadata: { business: 'keep' }
      }],
      dlbs: [],
      derivedPatterns: {}, personalityProfiles: {}, reflections: [], affectGraph: { edges: {} },
      evictedMessages: [], deriveTriggers: {}, lastMaintenance: '', coreOverview: null,
      _labelMigrationDone: true, _loaded: true
    };

    await client.MemoryModule.syncNow('project-a');
    assert.equal(database.rows.get('memory-a').metadata.createdAt, '2026-11-01T00:00:00.000Z');
    assert.equal(database.rows.get('memory-a').metadata.updatedAt, '2026-11-02T00:00:00.000Z');

    await client.MemoryModule.load('project-a');
    assert.equal(client.MemoryModule._cache['project-a'].usms[0].createdAt, '2026-11-01T00:00:00.000Z');
    assert.equal(client.MemoryModule._cache['project-a'].usms[0].updatedAt, '2026-11-02T00:00:00.000Z');
    const firstInsertCount = database.operations.filter(operation => operation.operation === 'insert').length;
    await client.MemoryModule.syncNow('project-a');
    assert.equal(database.operations.filter(operation => operation.operation === 'update').length, 0);
    assert.equal(database.operations.filter(operation => operation.operation === 'insert').length, firstInsertCount);

    client.MemoryModule._cache['project-a'].usms[0].summary = 'synthetic changed';
    await client.MemoryModule.syncNow('project-a');
    const updates = database.operations.filter(operation => operation.operation === 'update');
    assert.equal(updates.length, 1);
    assert.equal(database.rows.get('memory-a').content, 'synthetic changed');
    assert.equal(database.rows.get('memory-a').metadata.metadata.business, 'keep');

    client.MemoryModule._cache['project-a'].usms[0].updatedAt = '2026-11-03T00:00:00.000Z';
    await client.MemoryModule.syncNow('project-a');
    assert.equal(database.rows.get('memory-a').metadata.updatedAt, '2026-11-03T00:00:00.000Z');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('client preserves full source content through cloud readback and no-op resync', async () => {
  const database = new MemoryDatabase();
  const app = express();
  app.use(express.json());
  app.use(createMemoryRouter({ database }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const contentOnly = 'C'.repeat(800);
  const summaryAndContent = 'S'.repeat(800);

  try {
    const client = makeClient({ baseUrl: `http://127.0.0.1:${port}`, localValues: {} });
    client.AppCore.getStore().projects = [{ id: 'project-a', name: 'project-a', memories: [], chats: [] }];
    client.MemoryModule._cache['project-a'] = {
      aems: [{ id: 'content-only', content: contentOnly, type: 'aem' }],
      usms: [{
        id: 'summary-content', summary: 'short summary', content: summaryAndContent,
        decayFactor: 1
      }],
      dlbs: [],
      derivedPatterns: {}, personalityProfiles: {}, reflections: [], affectGraph: { edges: {} },
      evictedMessages: [], deriveTriggers: {}, lastMaintenance: '', coreOverview: null,
      _labelMigrationDone: true, _loaded: true
    };

    await client.MemoryModule.syncNow('project-a');
    assert.equal(database.rows.get('content-only').metadata.content, contentOnly);
    assert.equal(database.rows.get('content-only').content.length, 500);
    assert.equal(database.rows.get('summary-content').metadata.content, summaryAndContent);

    await client.MemoryModule.load('project-a');
    assert.equal(client.MemoryModule._cache['project-a'].aems[0].content, contentOnly);
    assert.equal(client.MemoryModule._cache['project-a'].usms[0].content, summaryAndContent);
    const updateCountAfterRead = database.operations.filter(operation => operation.operation === 'update').length;
    await client.MemoryModule.syncNow('project-a');
    assert.equal(database.operations.filter(operation => operation.operation === 'update').length, updateCountAfterRead);

    const changedContent = 'C'.repeat(799) + 'X';
    client.MemoryModule._cache['project-a'].aems[0].content = changedContent;
    await client.MemoryModule.syncNow('project-a');
    assert.equal(database.operations.filter(operation => operation.operation === 'update').length, updateCountAfterRead + 1);
    assert.equal(database.rows.get('content-only').metadata.content, changedContent);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('cloud content fallback survives serialized cache reinitialization without becoming source metadata', async () => {
  const database = new MemoryDatabase();
  const cloudContent = 'cloud-only fallback body';
  database.rows.set('cloud-only', {
    id: 'cloud-only', project_id: 'project-a', content: cloudContent,
    type: 'aem', layer: 'ai_emotional', starred: false, metadata: {}
  });
  const app = express();
  app.use(express.json());
  app.use(createMemoryRouter({ database }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const localValues = {};
  const memoryGetStatuses = [];
  const syncBodies = [];
  const onlineFetch = async (url, options) => {
    const response = await fetch(baseUrl + url, options);
    if (url === '/api/memories/project-a') memoryGetStatuses.push(response.status);
    if (url === '/api/memories' && options && options.body) syncBodies.push(JSON.parse(options.body));
    return response;
  };
  const configureProject = client => {
    client.AppCore.getStore().projects = [{ id: 'project-a', name: 'project-a', memories: [], chats: [] }];
  };

  try {
    const firstClient = makeClient({ baseUrl, localValues, fetchImpl: onlineFetch });
    configureProject(firstClient);
    await firstClient.MemoryModule.load('project-a');
    assert.deepEqual(memoryGetStatuses, [200]);
    assert.equal(firstClient.MemoryModule._cache['project-a'].aems[0].content, cloudContent);
    assert.equal(firstClient.MemoryModule._cache['project-a'].aems[0]._contentSource, 'cloud_column');
    assert.equal(localValues['mm_cache_project-a'].aems[0].content, cloudContent);
    assert.equal(localValues['mm_cache_project-a'].aems[0]._contentSource, 'cloud_column');

    const secondClient = makeClient({ baseUrl, localValues, fetchImpl: onlineFetch });
    configureProject(secondClient);
    secondClient.context.fetch = async () => { throw new Error('synthetic offline'); };
    await secondClient.MemoryModule.load('project-a');
    assert.equal(secondClient.MemoryModule._cache['project-a'].aems[0].content, cloudContent);

    secondClient.context.fetch = onlineFetch;
    const syncResult = await secondClient.MemoryModule.syncNow('project-a');
    assert.equal(syncResult.ok, true);
    assert.equal(syncBodies.length, 1);
    assert.equal(syncBodies[0].memories[0].content, cloudContent);
    assert.equal(syncBodies[0].memories[0].metadata.content, undefined);
    assert.equal(syncBodies[0].memories[0].metadata._contentSource, undefined);
    assert.equal(database.rows.get('cloud-only').metadata.content, undefined);
    assert.equal(database.rows.get('cloud-only').content, cloudContent);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('actual client and router distinguish confirmed unchanged rows from actual writes beside a conflict', async () => {
  const database = new MemoryDatabase();
  database.rows.set('unchanged-a', {
    id: 'unchanged-a', project_id: 'project-a', content: 'same content', type: 'usm',
    layer: 'user_starred', starred: true, metadata: { summary: 'same content', metadata: { source: 'fictional' } }
  });
  database.rows.set('foreign-c', {
    id: 'foreign-c', project_id: 'project-b', content: 'foreign content', type: 'usm',
    layer: 'user_starred', starred: true, metadata: {}
  });
  const app = express();
  app.use(express.json());
  app.use(createMemoryRouter({ database }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const client = makeClient({ baseUrl: `http://127.0.0.1:${port}`, localValues: {} });
    client.AppCore.getStore().projects = [{ id: 'project-a', name: 'project-a', memories: [], chats: [] }];
    client.MemoryModule._cache['project-a'] = {
      aems: [],
      usms: [
        { id: 'unchanged-a', summary: 'same content', starred: true, metadata: { source: 'fictional' } },
        { id: 'foreign-c', summary: 'foreign content', starred: true }
      ],
      dlbs: [], derivedPatterns: {}, personalityProfiles: {}, reflections: [], affectGraph: { edges: {} },
      evictedMessages: [], deriveTriggers: {}, lastMaintenance: '', coreOverview: null,
      _labelMigrationDone: true, _loaded: true
    };

    await assert.rejects(client.MemoryModule.syncNow('project-a'), error => {
      assert.equal(error.code, 'MEMORY_PROJECT_CONFLICT');
      assert.equal(error.partial, true);
      assert.deepEqual(Array.from(error.confirmedIds), ['unchanged-a']);
      assert.deepEqual(Array.from(error.completedIds), ['unchanged-a']);
      assert.deepEqual(Array.from(error.writtenIds), []);
      assert.deepEqual(Array.from(error.conflictIds), ['foreign-c']);
      return true;
    });
    assert.equal(database.rows.get('unchanged-a').content, 'same content');
    assert.equal(database.operations.filter(operation => operation.operation === 'update').length, 0);
    assert.equal(client.MemoryModule._pendingSync['project-a'].ids['unchanged-a'], undefined);
    assert.equal(client.MemoryModule._pendingSync['project-a'].ids['foreign-c'] !== undefined, true);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

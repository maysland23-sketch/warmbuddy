'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { test } = require('node:test');
const { PostgrestClient } = require('@supabase/postgrest-js');
const { createMemoryRouter } = require('../memory-routes');

function clone(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

function memoryRow(id, projectId, content = 'synthetic content') {
  return {
    id,
    project_id: projectId,
    content,
    type: 'aem',
    layer: 'ai_emotional',
    starred: false,
    updated_at: '2026-12-02T00:00:00.000Z',
    metadata: { fixture: id }
  };
}

class FakeQuery {
  constructor(database) {
    this.database = database;
    this.operation = 'select';
    this.payload = null;
    this.filters = [];
    this.orderBy = null;
  }

  select(fields) { this.fields = fields; return this; }
  update(payload) { this.operation = 'update'; this.payload = clone(payload); return this; }
  delete() { this.operation = 'delete'; return this; }
  insert(rows) { this.operation = 'insert'; this.payload = clone(rows); return this; }
  eq(column, value) { this.filters.push({ kind: 'eq', column, value }); return this; }
  in(column, values) { this.filters.push({ kind: 'in', column, values: clone(values) }); return this; }
  order(column, options) { this.orderBy = { column, options }; return this; }

  then(resolve, reject) {
    return this.database.execute(this).then(resolve, reject);
  }
}

class FakeDatabase {
  constructor(rows = []) {
    this.rows = new Map(rows.map(row => [row.id, clone(row)]));
    this.operations = [];
    this.beforeInsert = null;
    this.beforeUpdate = null;
    this.beforeDelete = null;
    this.failNext = null;
  }

  from(table) {
    assert.equal(table, 'memories');
    return new FakeQuery(this);
  }

  matchingRows(query) {
    return Array.from(this.rows.values()).filter(row => query.filters.every(filter => {
      if (filter.kind === 'eq') return row[filter.column] === filter.value;
      return filter.values.includes(row[filter.column]);
    }));
  }

  async execute(query) {
    this.operations.push({
      operation: query.operation,
      filters: clone(query.filters),
      payload: clone(query.payload)
    });

    if (this.failNext && this.failNext.operation === query.operation) {
      const failure = this.failNext.error;
      this.failNext = null;
      return { data: null, error: failure };
    }

    if (query.operation === 'select') {
      let rows = this.matchingRows(query).map(clone);
      if (query.orderBy) {
        const column = query.orderBy.column;
        rows.sort((a, b) => String(b[column] || '').localeCompare(String(a[column] || '')));
      }
      return { data: rows, error: null };
    }

    if (query.operation === 'update') {
      if (this.beforeUpdate) {
        const failure = await this.beforeUpdate(query, this);
        if (failure) return { data: null, error: failure };
      }
      const matched = this.matchingRows(query);
      matched.forEach(row => Object.assign(row, clone(query.payload)));
      return { data: matched.map(row => ({ id: row.id })), error: null };
    }

    if (query.operation === 'delete') {
      if (this.beforeDelete) {
        const failure = await this.beforeDelete(query, this);
        if (failure) return { data: null, error: failure };
      }
      const matched = this.matchingRows(query);
      matched.forEach(row => this.rows.delete(row.id));
      return { data: matched.map(row => ({ id: row.id })), error: null };
    }

    if (query.operation === 'insert') {
      if (this.beforeInsert) {
        const failure = await this.beforeInsert(query, this);
        if (failure) return { data: null, error: failure };
      }
      const rows = query.payload || [];
      if (rows.some(row => this.rows.has(row.id))) {
        return { data: null, error: { code: '23505', message: 'duplicate key' } };
      }
      rows.forEach(row => this.rows.set(row.id, clone(row)));
      return { data: rows.map(row => ({ id: row.id })), error: null };
    }

    throw new Error('unknown fake operation');
  }
}

function makePostgrestSdkDatabase({ rows = [], insertOutcome = 'success', unknownUpdateId = null } = {}) {
  const storedRows = new Map(rows.map(row => [row.id, clone(row)]));
  const requests = [];
  const response = (status, body) => new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' }
  });
  const database = new PostgrestClient('http://synthetic.invalid/rest/v1', {
    headers: { apikey: 'synthetic-key' },
    retry: false,
    fetch: async (url, options) => {
      requests.push({ url, options });
      const parsed = new URL(url);
      const method = options.method;
      if (method === 'GET') {
        const idFilter = parsed.searchParams.get('id') || '';
        const ids = idFilter.startsWith('in.(')
          ? idFilter.slice(4, -1).split(',')
          : [];
        return response(200, Array.from(storedRows.values()).filter(row => ids.includes(row.id)));
      }
      if (method === 'PATCH') {
        const match = parsed.searchParams.get('id') && parsed.searchParams.get('id').match(/^eq\.(.*)$/);
        const id = match && match[1];
        if (id === unknownUpdateId) throw new TypeError('synthetic response lost after update');
        return response(200, [{ id }]);
      }
      if (method === 'POST') {
        if (insertOutcome === 'unknown') throw new TypeError('synthetic response lost after insert');
        if (insertOutcome === 'rejected') return response(400, {
          code: '23514', message: 'synthetic SQL constraint rejection', details: 'fixture'
        });
        return response(201);
      }
      throw new Error('unexpected SDK method ' + method);
    }
  });
  return { database, requests };
}

async function startApp(database) {
  const app = express();
  app.use(express.json());
  app.use(createMemoryRouter({ database }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    server,
    request: async (method, path, body) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    }
  };
}

async function withApp(database, callback) {
  const app = await startApp(database);
  try {
    return await callback(app);
  } finally {
    await new Promise(resolve => app.server.close(resolve));
  }
}

function filterColumns(operation) {
  return operation.filters.map(filter => filter.column);
}

test('single update and delete require a nonblank projectId and constrain id plus owner', async () => {
  const database = new FakeDatabase([memoryRow('m-a', 'project-a')]);
  await withApp(database, async app => {
    assert.equal((await app.request('PUT', '/api/memories/m-a', {})).status, 400);
    assert.equal((await app.request('PUT', '/api/memories/m-a', { projectId: '   ' })).status, 400);
    assert.equal((await app.request('PUT', '/api/memories/m-a', { projectId: 42 })).status, 400);
    assert.equal((await app.request('DELETE', '/api/memories/m-a')).status, 400);

    const updated = await app.request('PUT', '/api/memories/m-a', {
      projectId: 'project-a', content: 'synthetic updated', metadata: { kept: true }
    });
    assert.equal(updated.status, 200);
    assert.equal(database.rows.get('m-a').content, 'synthetic updated');
    const updateOp = database.operations.find(op => op.operation === 'update');
    assert.deepEqual(filterColumns(updateOp), ['id', 'project_id']);
    assert.equal(updateOp.payload.id, undefined);
    assert.equal(updateOp.payload.project_id, undefined);

    const deleted = await app.request('DELETE', '/api/memories/m-a?projectId=project-a');
    assert.equal(deleted.status, 200);
    assert.equal(database.rows.has('m-a'), false);
    const deleteOp = database.operations.find(op => op.operation === 'delete');
    assert.deepEqual(filterColumns(deleteOp), ['id', 'project_id']);
  });
});

test('cross-project and missing single writes are indistinguishable 404s and preserve data', async () => {
  const original = memoryRow('m-a', 'project-a', 'unchanged');
  const database = new FakeDatabase([original]);
  await withApp(database, async app => {
    const crossUpdate = await app.request('PUT', '/api/memories/m-a', {
      projectId: 'project-b', content: 'must not move'
    });
    const missingUpdate = await app.request('PUT', '/api/memories/missing', {
      projectId: 'project-a', content: 'missing'
    });
    const crossDelete = await app.request('DELETE', '/api/memories/m-a?projectId=project-b');
    const missingDelete = await app.request('DELETE', '/api/memories/missing?projectId=project-a');
    assert.equal(crossUpdate.status, 404);
    assert.equal(missingUpdate.status, 404);
    assert.equal(crossDelete.status, 404);
    assert.equal(missingDelete.status, 404);
    assert.deepEqual(database.rows.get('m-a'), original);
  });
});

test('database failures are non-success responses', async () => {
  const database = new FakeDatabase([memoryRow('m-a', 'project-a')]);
  database.failNext = { operation: 'update', error: { code: 'XX000', message: 'synthetic database failure' } };
  await withApp(database, async app => {
    const response = await app.request('PUT', '/api/memories/m-a', {
      projectId: 'project-a', content: 'not saved'
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.ok, false);
    assert.doesNotMatch(response.body.error, /synthetic database failure/);
    assert.equal(database.rows.get('m-a').content, 'synthetic content');
  });
});

test('batch validation wins over unavailable database for malformed project input', async () => {
  await withApp(undefined, async app => {
    const post = await app.request('POST', '/api/memories', { projectId: '   ', memories: [{ id: 'synthetic' }] });
    const sync = await app.request('POST', '/api/memories/sync', { projectId: 17, memories: [] });
    const invalidMetadata = await app.request('POST', '/api/memories', { projectId: 'project-a', memories: [{ id: 'synthetic', metadata: [] }] });
    assert.equal(post.status, 400);
    assert.equal(sync.status, 400);
    assert.equal(invalidMetadata.status, 400);
  });
});

test('batch validation and known ownership conflicts happen before any write', async () => {
  const database = new FakeDatabase([memoryRow('foreign-id', 'project-b')]);
  await withApp(database, async app => {
    const duplicate = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'same-id', content: 'one' },
        { id: 'same-id', content: 'two' }
      ]
    });
    assert.equal(duplicate.status, 400);
    assert.equal(database.operations.length, 0);

    const invalid = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [{ id: 'valid' }, null]
    });
    assert.equal(invalid.status, 400);
    assert.equal(database.operations.length, 0);

    const conflict = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [{ id: 'foreign-id', content: 'must reject' }]
    });
    assert.equal(conflict.status, 409);
    assert.equal(database.rows.get('foreign-id').project_id, 'project-b');
    assert.equal(database.operations.filter(op => op.operation === 'insert' || op.operation === 'update').length, 0);
  });
});

test('preflight ownership conflict reports only submitted conflict IDs', async () => {
  const database = new FakeDatabase([
    memoryRow('foreign-id', 'project-b'),
    memoryRow('not-submitted', 'project-c')
  ]);
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [{ id: 'foreign-id', content: 'fictional' }]
    });
    assert.equal(response.status, 409);
    assert.equal(response.body.preflight, true);
    assert.deepEqual(response.body.conflictIds, ['foreign-id']);
    assert.equal(response.body.project_id, undefined);
    assert.equal(response.body.metadata, undefined);
    assert.equal(database.rows.get('foreign-id').project_id, 'project-b');
    assert.equal(database.rows.get('not-submitted').project_id, 'project-c');
    assert.equal(database.operations.filter(op => op.operation === 'insert' || op.operation === 'update').length, 0);
  });
});

test('batch updates same-owner rows conditionally and skips unchanged rows', async () => {
  const unchanged = memoryRow('same', 'project-a', 'same content');
  const changed = memoryRow('changed', 'project-a', 'old content');
  const database = new FakeDatabase([unchanged, changed]);
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'same', content: 'same content', type: 'aem', layer: 'ai_emotional', metadata: { fixture: 'same' } },
        { id: 'changed', content: 'new content', type: 'aem', layer: 'ai_emotional', metadata: { fixture: 'changed' } }
      ]
    });
    assert.equal(response.status, 200);
    assert.equal(database.rows.get('changed').content, 'new content');
    assert.equal(database.operations.some(op => op.operation === 'upsert'), false);
    const updates = database.operations.filter(op => op.operation === 'update');
    assert.equal(updates.length, 1);
    assert.deepEqual(filterColumns(updates[0]), ['id', 'project_id']);
  });
});

test('client-shaped bookkeeping changes do not cause a semantic memory update', async () => {
  const database = new FakeDatabase([{
    ...memoryRow('bookkeeping-id', 'project-a', 'same content'),
    metadata: {
      fixture: 'business-value',
      _syncedAt: '2026-12-01T00:00:00.000Z',
      created_at: '2026-12-01T00:00:00.000Z',
      updated_at: '2026-12-01T00:00:00.000Z'
    }
  }]);
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [{
        id: 'bookkeeping-id',
        content: 'same content',
        type: 'aem',
        layer: 'ai_emotional',
        metadata: {
          fixture: 'business-value',
          _syncedAt: '2026-12-02T00:00:00.000Z',
          created_at: '2026-12-02T00:00:00.000Z',
          updated_at: '2026-12-02T00:00:00.000Z'
        }
      }]
    });
    assert.equal(response.status, 200);
    assert.equal(response.body.skipped, 1);
    assert.equal(database.operations.filter(op => op.operation === 'update').length, 0);
  });
});

test('ordinary insert rejection reports every new ID after an earlier update succeeds', async () => {
  const database = new FakeDatabase([memoryRow('existing', 'project-a', 'old')]);
  database.beforeInsert = async () => ({ code: '23514', message: 'synthetic constraint rejection' });
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'existing', content: 'new existing' },
        { id: 'new-a', content: 'new A' },
        { id: 'new-b', content: 'new B' }
      ]
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.partial, true);
    assert.deepEqual(response.body.writtenIds, ['existing']);
    assert.deepEqual(response.body.failedIds, ['new-a', 'new-b']);
    assert.deepEqual(response.body.uncertainIds, []);
    assert.equal(response.body.insertOutcome, 'rejected');
    assert.equal(database.rows.get('existing').content, 'new existing');
    assert.equal(database.rows.has('new-a'), false);
    assert.equal(database.rows.has('new-b'), false);
  });
});

test('ordinary insert transport uncertainty is separate from explicit rejection', async () => {
  const database = new FakeDatabase([memoryRow('existing', 'project-a', 'old')]);
  database.beforeInsert = async () => ({ code: 'NETWORK_UNKNOWN', message: 'synthetic transport loss', outcomeUnknown: true });
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'existing', content: 'new existing' },
        { id: 'new-a', content: 'new A' },
        { id: 'new-b', content: 'new B' }
      ]
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.partial, true);
    assert.deepEqual(response.body.writtenIds, ['existing']);
    assert.deepEqual(response.body.failedIds, []);
    assert.deepEqual(response.body.uncertainIds, ['new-a', 'new-b']);
    assert.equal(response.body.insertOutcome, 'unknown');
  });
});

test('locked PostgREST SDK status zero marks insert outcome uncertain and keeps prior writes', async () => {
  const { database } = makePostgrestSdkDatabase({
    rows: [memoryRow('existing', 'project-a', 'old')],
    insertOutcome: 'unknown'
  });
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'existing', content: 'new existing' },
        { id: 'new-a', content: 'new A' },
        { id: 'new-b', content: 'new B' }
      ]
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.partial, true);
    assert.deepEqual(response.body.writtenIds, ['existing']);
    assert.deepEqual(response.body.failedIds, []);
    assert.deepEqual(response.body.uncertainIds, ['new-a', 'new-b']);
    assert.equal(response.body.insertOutcome, 'unknown');
  });
});

test('locked PostgREST SDK SQL rejection marks insert IDs failed, not uncertain', async () => {
  const { database } = makePostgrestSdkDatabase({
    rows: [memoryRow('existing', 'project-a', 'old')],
    insertOutcome: 'rejected'
  });
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'existing', content: 'new existing' },
        { id: 'new-a', content: 'new A' },
        { id: 'new-b', content: 'new B' }
      ]
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.partial, true);
    assert.deepEqual(response.body.writtenIds, ['existing']);
    assert.deepEqual(response.body.failedIds, ['new-a', 'new-b']);
    assert.deepEqual(response.body.uncertainIds, []);
    assert.equal(response.body.insertOutcome, 'rejected');
  });
});

test('locked PostgREST SDK status zero marks conditional update uncertain', async () => {
  const { database } = makePostgrestSdkDatabase({
    rows: [
      memoryRow('confirmed', 'project-a', 'old confirmed'),
      memoryRow('uncertain', 'project-a', 'old uncertain')
    ],
    unknownUpdateId: 'uncertain'
  });
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'confirmed', content: 'new confirmed' },
        { id: 'uncertain', content: 'new uncertain' }
      ]
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.partial, true);
    assert.deepEqual(response.body.writtenIds, ['confirmed']);
    assert.deepEqual(response.body.failedIds, []);
    assert.deepEqual(response.body.uncertainIds, ['uncertain']);
  });
});

test('concurrent same-owner insert conflict rechecks and conditionally converges', async () => {
  const database = new FakeDatabase();
  database.beforeInsert = async query => {
    database.rows.set('race-id', memoryRow('race-id', 'project-a', 'concurrent old'));
    return null;
  };
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [{ id: 'race-id', content: 'desired content' }]
    });
    assert.equal(response.status, 200);
    assert.equal(database.rows.get('race-id').project_id, 'project-a');
    assert.equal(database.rows.get('race-id').content, 'desired content');
    assert.equal(database.operations.some(op => op.operation === 'upsert'), false);
    const updates = database.operations.filter(op => op.operation === 'update');
    assert.equal(updates.length, 1);
    assert.deepEqual(filterColumns(updates[0]), ['id', 'project_id']);
  });
});

test('concurrent foreign insert conflict is rejected without changing the foreign row', async () => {
  const database = new FakeDatabase();
  database.beforeInsert = async () => {
    database.rows.set('race-id', memoryRow('race-id', 'project-b', 'foreign content'));
    return null;
  };
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [{ id: 'race-id', content: 'must not move' }]
    });
    assert.equal(response.status, 409);
    assert.equal(response.body.ok, false);
    assert.equal(database.rows.get('race-id').project_id, 'project-b');
    assert.equal(database.rows.get('race-id').content, 'foreign content');
    assert.equal(database.operations.filter(op => op.operation === 'update').length, 0);
  });
});

test('recheck failure after a duplicate insert reports confirmed and uncertain results', async () => {
  const database = new FakeDatabase([memoryRow('existing', 'project-a', 'old')]);
  database.beforeInsert = async () => {
    database.rows.set('raced', memoryRow('raced', 'project-a', 'concurrent value'));
    database.failNext = { operation: 'select', error: { code: 'XX000', message: 'synthetic recheck failure' } };
    return null;
  };
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'existing', content: 'new existing' },
        { id: 'raced', content: 'desired raced' }
      ]
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.partial, true);
    assert.deepEqual(response.body.writtenIds, ['existing']);
    assert.deepEqual(response.body.uncertainIds, ['raced']);
    assert.equal(response.body.recheckFailed, true);
    assert.equal(database.rows.get('existing').content, 'new existing');
    assert.equal(database.rows.get('raced').content, 'concurrent value');
  });
});

test('partial batch failure is not reported as full success', async () => {
  const database = new FakeDatabase([
    memoryRow('first', 'project-a', 'old first'),
    memoryRow('second', 'project-a', 'old second')
  ]);
  database.beforeUpdate = async query => {
    const id = query.filters.find(filter => filter.column === 'id').value;
    if (id === 'second') return { code: 'XX000', message: 'synthetic write failure' };
    return null;
  };
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: [
        { id: 'first', content: 'new first' },
        { id: 'second', content: 'new second' }
      ]
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.partial, true);
    assert.equal(response.body.written, 1);
    assert.equal(database.rows.get('first').content, 'new first');
    assert.equal(database.rows.get('second').content, 'old second');
  });
});

test('retry after a partial failure converges same-owner rows without moving ownership', async () => {
  const database = new FakeDatabase([memoryRow('retry-id', 'project-a', 'old')]);
  let fail = true;
  database.beforeUpdate = async () => fail ? { code: 'XX000', message: 'synthetic transient failure' } : null;
  await withApp(database, async app => {
    const body = { projectId: 'project-a', memories: [{ id: 'retry-id', content: 'desired' }] };
    const first = await app.request('POST', '/api/memories', body);
    assert.equal(first.status, 500);
    fail = false;
    const retry = await app.request('POST', '/api/memories', body);
    assert.equal(retry.status, 200);
    assert.equal(database.rows.get('retry-id').project_id, 'project-a');
    assert.equal(database.rows.get('retry-id').content, 'desired');
  });
});

test('batch size is bounded before database work', async () => {
  const database = new FakeDatabase();
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories', {
      projectId: 'project-a', memories: Array.from({ length: 501 }, (_, index) => ({ id: `id-${index}` }))
    });
    assert.equal(response.status, 400);
    assert.equal(database.operations.length, 0);
  });
});

test('legacy replacement sync validates before delete and keeps replacement semantics', async () => {
  const database = new FakeDatabase([memoryRow('existing', 'project-a')]);
  await withApp(database, async app => {
    const duplicate = await app.request('POST', '/api/memories/sync', {
      projectId: 'project-a', memories: [{ id: 'dup' }, { id: 'dup' }]
    });
    assert.equal(duplicate.status, 400);
    assert.equal(database.rows.has('existing'), true);
    assert.equal(database.operations.some(op => op.operation === 'delete'), false);

    const foreignDatabase = new FakeDatabase([memoryRow('foreign', 'project-b')]);
    await withApp(foreignDatabase, async foreignApp => {
      const conflict = await foreignApp.request('POST', '/api/memories/sync', {
        projectId: 'project-a', memories: [{ id: 'foreign' }]
      });
      assert.equal(conflict.status, 409);
      assert.equal(foreignDatabase.operations.some(op => op.operation === 'delete'), false);
    });

    const success = await app.request('POST', '/api/memories/sync', {
      projectId: 'project-a', memories: [{ id: 'replacement', content: 'new replacement' }]
    });
    assert.equal(success.status, 200);
    assert.equal(database.rows.has('existing'), false);
    assert.equal(database.rows.get('replacement').project_id, 'project-a');
    assert.equal(database.rows.get('replacement').content, 'new replacement');
  });
});

test('legacy replacement reports insert failure after delete as partial failure', async () => {
  const database = new FakeDatabase([memoryRow('existing', 'project-a')]);
  database.failNext = { operation: 'insert', error: { code: 'XX000', message: 'synthetic insert failure' } };
  await withApp(database, async app => {
    const response = await app.request('POST', '/api/memories/sync', {
      projectId: 'project-a', memories: [{ id: 'replacement' }]
    });
    assert.equal(response.status, 500);
    assert.equal(response.body.ok, false);
    assert.equal(response.body.partial, true);
    assert.equal(response.body.deletedBeforeFailure, true);
  });
});

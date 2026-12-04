'use strict';

const express = require('express');
const { isDeepStrictEqual } = require('node:util');
const { buildMemoryRows, normalizeMemoryId } = require('./memories-persistence');

const MAX_MEMORY_BATCH_SIZE = 500;
const MEMORY_UPDATE_CONCURRENCY = 8;
const MEMORY_SELECT = 'id, project_id, content, type, layer, starred, metadata';
const MUTABLE_MEMORY_FIELDS = ['content', 'type', 'starred', 'metadata'];
const SYNC_BOOKKEEPING_FIELDS = new Set([
  // These fields are row identity/columns copied into the client object by
  // mergeFromSupabase; source business metadata remains nested/preserved.
  'id',
  'type',
  'starred',
  '_syncedAt',
  '_syncVersion',
  '_cloudUpdatedAt',
  '_cloudVersion',
  '_contentSource',
  // These snake_case values are database-row backfills added by the client
  // merge step. CamelCase createdAt/updatedAt remain source metadata.
  'created_at',
  'updated_at'
]);

class MemoryRouteError extends Error {
  constructor(statusCode, code, message, details = {}) {
    super(message);
    this.name = 'MemoryRouteError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

function isNonBlankString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function assertProjectId(projectId) {
  if (!isNonBlankString(projectId)) {
    throw new MemoryRouteError(400, 'INVALID_PROJECT_ID', 'projectId must be a non-empty string');
  }
}

function assertMemoryShape(memory, index) {
  if (!memory || typeof memory !== 'object' || Array.isArray(memory)) {
    throw new MemoryRouteError(400, 'INVALID_MEMORY', `memory at index ${index} must be an object`);
  }

  const id = normalizeMemoryId(memory.id);
  if (id === null) {
    throw new MemoryRouteError(400, 'INVALID_MEMORY_ID', `memory at index ${index} must include a non-empty id`);
  }
  for (const field of ['content', 'summary', 'type', 'layer']) {
    if (memory[field] !== undefined && memory[field] !== null && typeof memory[field] !== 'string') {
      throw new MemoryRouteError(400, 'INVALID_MEMORY_FIELD', `${field} must be a string`);
    }
  }
  if (memory.starred !== undefined && typeof memory.starred !== 'boolean') {
    throw new MemoryRouteError(400, 'INVALID_MEMORY_FIELD', 'starred must be a boolean');
  }
  if (memory.metadata !== undefined && memory.metadata !== null && (typeof memory.metadata !== 'object' || Array.isArray(memory.metadata))) {
    throw new MemoryRouteError(400, 'INVALID_MEMORY_METADATA', 'metadata must be JSON object data');
  }
  return id;
}

function validateMemoryBatch(projectId, memories, { allowEmpty = false } = {}) {
  assertProjectId(projectId);
  if (!Array.isArray(memories)) {
    throw new MemoryRouteError(400, 'INVALID_MEMORY_BATCH', 'memories must be an array');
  }
  if (!allowEmpty && memories.length === 0) {
    throw new MemoryRouteError(400, 'EMPTY_MEMORY_BATCH', 'memories must not be empty');
  }
  if (memories.length > MAX_MEMORY_BATCH_SIZE) {
    throw new MemoryRouteError(400, 'MEMORY_BATCH_TOO_LARGE', `memories must contain at most ${MAX_MEMORY_BATCH_SIZE} items`);
  }

  const ids = new Set();
  memories.forEach((memory, index) => {
    const id = assertMemoryShape(memory, index);
    if (ids.has(id)) {
      throw new MemoryRouteError(400, 'DUPLICATE_MEMORY_ID', `duplicate memory id at index ${index}`);
    }
    ids.add(id);
  });
  return buildMemoryRows(projectId, memories);
}

function responseForError(error, defaults = {}) {
  const status = error.statusCode || defaults.statusCode || 500;
  const publicMessage = status >= 500 && status !== 503
    ? 'memory database operation failed'
    : (error.message || 'memory request failed');
  const body = Object.assign({
    ok: false,
    code: error.code || defaults.code || 'MEMORY_DATABASE_ERROR',
    error: publicMessage
  }, error.details || {});
  return { status, body };
}

function databaseError(error, result) {
  const wrapped = new MemoryRouteError(500, 'MEMORY_DATABASE_ERROR', error && error.message ? error.message : 'database operation failed');
  wrapped.outcome = isUnknownDatabaseOutcome(error, result) ? 'unknown' : 'rejected';
  wrapped.databaseResult = result || null;
  return wrapped;
}

function isUnknownDatabaseOutcome(error, result) {
  const sdkTransportUnknown = result && result.status === 0 && result.data === null && result.error;
  return Boolean(sdkTransportUnknown || (error && (
    error.outcomeUnknown === true ||
    error.uncertain === true ||
    error.code === 'NETWORK_UNKNOWN'
  )));
}

function failureRecord(id, error, source, result) {
  const normalized = error instanceof MemoryRouteError ? error : databaseError(error, result);
  return {
    id,
    error: normalized,
    outcome: normalized.outcome || 'rejected',
    source: source || 'update'
  };
}

function getDatabaseOrThrow(getDatabase) {
  const database = getDatabase();
  if (!database) throw new MemoryRouteError(503, 'MEMORY_DATABASE_UNAVAILABLE', 'Supabase not connected');
  return database;
}

async function readExistingRows(database, ids) {
  if (ids.length === 0) return [];
  const result = await database.from('memories').select(MEMORY_SELECT).in('id', ids);
  if (result.error) throw databaseError(result.error, result);
  return Array.isArray(result.data) ? result.data : [];
}

function findForeignRows(rows, projectId) {
  return rows.filter(row => row.project_id !== projectId);
}

function ownershipConflict(details = {}) {
  return new MemoryRouteError(409, 'MEMORY_PROJECT_CONFLICT', 'memory ownership conflict', details);
}

function normalizeMetadataForCompare(metadata) {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return metadata;
  return Object.fromEntries(Object.entries(metadata).filter(([key]) => !SYNC_BOOKKEEPING_FIELDS.has(key)));
}

function rowPayloadEqual(existing, desired) {
  return MUTABLE_MEMORY_FIELDS.every(field => {
    if (field === 'metadata') {
      return isDeepStrictEqual(
        normalizeMetadataForCompare(existing[field]),
        normalizeMetadataForCompare(desired[field])
      );
    }
    return isDeepStrictEqual(existing[field], desired[field]);
  });
}

async function runBounded(items, worker, concurrency) {
  const results = [];
  let nextIndex = 0;
  async function consume() {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      try {
        results[index] = { item: items[index], value: await worker(items[index]) };
      } catch (error) {
        results[index] = { item: items[index], error };
      }
    }
  }
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(Array.from({ length: workerCount }, consume));
  return results;
}

async function updateMemoryConditionally(database, projectId, row) {
  const updates = {
    content: row.content,
    type: row.type,
    starred: row.starred,
    metadata: row.metadata,
    updated_at: row.updated_at
  };
  const result = await database.from('memories')
    .update(updates)
    .eq('id', row.id)
    .eq('project_id', projectId)
    .select('id');
  if (result.error) throw databaseError(result.error, result);
  if (!Array.isArray(result.data) || result.data.length === 0) {
    throw ownershipConflict({ lostIds: [row.id] });
  }
  return row.id;
}

async function performConditionalUpdates(database, projectId, rows) {
  const results = await runBounded(rows, row => updateMemoryConditionally(database, projectId, row), MEMORY_UPDATE_CONCURRENCY);
  const writtenIds = [];
  const failures = [];
  results.forEach(result => {
    if (result.error) failures.push(failureRecord(result.item.id, result.error, 'update'));
    else writtenIds.push(result.value);
  });
  return { writtenIds, failures };
}

async function insertRows(database, rows) {
  if (rows.length === 0) return { data: [], error: null };
  try {
    return await database.from('memories').insert(rows);
  } catch (error) {
    const unknown = new Error(error && error.message ? error.message : 'database insert outcome unknown');
    unknown.code = error && error.code;
    unknown.outcomeUnknown = true;
    return { success: false, data: null, error: unknown, status: 0, statusText: '' };
  }
}

async function executeBatch(database, projectId, memories, validatedRows) {
  const rows = validatedRows || validateMemoryBatch(projectId, memories);
  const existingRows = await readExistingRows(database, rows.map(row => row.id));
  const foreignRows = findForeignRows(existingRows, projectId);
  if (foreignRows.length > 0) throw ownershipConflict({
    preflight: true,
    conflictCount: foreignRows.length,
    conflictIds: foreignRows.map(row => row.id)
  });

  const existingById = new Map(existingRows.map(row => [row.id, row]));
  const existingToUpdate = [];
  const newRows = [];
  const skippedIds = [];
  rows.forEach(row => {
    const existing = existingById.get(row.id);
    if (!existing) newRows.push(row);
    else if (rowPayloadEqual(existing, row)) skippedIds.push(row.id);
    else existingToUpdate.push(row);
  });

  const updateResult = await performConditionalUpdates(database, projectId, existingToUpdate);
  let writtenIds = updateResult.writtenIds.slice();
  const failures = updateResult.failures.slice();

  if (newRows.length > 0) {
    const insertResult = await insertRows(database, newRows);
    if (!insertResult.error) {
      writtenIds = writtenIds.concat(newRows.map(row => row.id));
    } else if (insertResult.error.code === '23505') {
      // A concurrent primary-key collision is not permission to upsert. Re-read
      // the ids and only update rows that now prove the same project owner.
      let rechecked;
      try {
        rechecked = await readExistingRows(database, rows.map(row => row.id));
      } catch (error) {
        throw new MemoryRouteError(500, 'MEMORY_BATCH_PARTIAL_FAILURE', 'memory batch recheck failed', {
          partial: writtenIds.length > 0 || skippedIds.length > 0,
          written: writtenIds.length,
          writtenIds,
          confirmedIds: skippedIds.concat(writtenIds),
          failedIds: [],
          uncertainIds: newRows.map(row => row.id),
          skipped: skippedIds.length,
          recheckFailed: true
        });
      }
      const recheckedForeign = findForeignRows(rechecked, projectId);
      if (recheckedForeign.length > 0) {
        throw ownershipConflict({
          conflictCount: recheckedForeign.length,
          partial: writtenIds.length > 0 || skippedIds.length > 0,
          written: writtenIds.length,
          writtenIds,
          confirmedIds: skippedIds.concat(writtenIds),
          failedIds: newRows.map(row => row.id),
          uncertainIds: []
        });
      }
      const recheckedById = new Map(rechecked.map(row => [row.id, row]));
      const sameOwnerRows = [];
      const stillAbsentRows = [];
      newRows.forEach(row => {
        const existing = recheckedById.get(row.id);
        if (!existing) stillAbsentRows.push(row);
        else if (!rowPayloadEqual(existing, row)) sameOwnerRows.push(row);
        else skippedIds.push(row.id);
      });
      const retryUpdates = await performConditionalUpdates(database, projectId, sameOwnerRows);
      writtenIds = writtenIds.concat(retryUpdates.writtenIds);
      failures.push(...retryUpdates.failures);
      if (stillAbsentRows.length > 0) {
        const retryInsert = await insertRows(database, stillAbsentRows);
        if (retryInsert.error) {
          failures.push(...stillAbsentRows.map(row => failureRecord(row.id, retryInsert.error, 'insert', retryInsert)));
        } else {
          writtenIds = writtenIds.concat(stillAbsentRows.map(row => row.id));
        }
      }
    } else {
      failures.push(...newRows.map(row => failureRecord(row.id, insertResult.error, 'insert', insertResult)));
    }
  }

  if (failures.length > 0) {
    const conflict = failures.find(failure => failure.error.statusCode === 409);
    const error = conflict ? ownershipConflict({ lostIds: failures.map(failure => failure.id) }) : new MemoryRouteError(500, 'MEMORY_BATCH_PARTIAL_FAILURE', 'memory batch write failed');
    const failedIds = failures.filter(failure => failure.outcome !== 'unknown').map(failure => failure.id);
    const uncertainIds = failures.filter(failure => failure.outcome === 'unknown').map(failure => failure.id);
    const confirmedIds = skippedIds.concat(writtenIds);
    const insertFailures = failures.filter(failure => failure.source === 'insert');
    error.details = Object.assign({}, error.details, {
      partial: confirmedIds.length > 0,
      written: writtenIds.length,
      writtenIds,
      confirmedIds,
      failedIds,
      uncertainIds,
      skipped: skippedIds.length,
      skippedIds
    });
    if (insertFailures.length > 0) {
      const hasUnknown = insertFailures.some(failure => failure.outcome === 'unknown');
      const hasRejected = insertFailures.some(failure => failure.outcome !== 'unknown');
      error.details.insertOutcome = hasUnknown && hasRejected ? 'mixed' : hasUnknown ? 'unknown' : 'rejected';
    }
    throw error;
  }

  return {
    ok: true,
    count: rows.length,
    written: writtenIds.length,
    writtenIds,
    confirmedIds: skippedIds.concat(writtenIds),
    skipped: skippedIds.length,
    skippedIds
  };
}

async function executeReplacementSync(database, projectId, memories, validatedRows) {
  const rows = validatedRows || validateMemoryBatch(projectId, memories, { allowEmpty: true });
  const existingRows = await readExistingRows(database, rows.map(row => row.id));
  const foreignRows = findForeignRows(existingRows, projectId);
  if (foreignRows.length > 0) throw ownershipConflict({
    preflight: true,
    conflictCount: foreignRows.length,
    conflictIds: foreignRows.map(row => row.id)
  });

  const deleteResult = await database.from('memories').delete().eq('project_id', projectId);
  if (deleteResult.error) throw databaseError(deleteResult.error, deleteResult);
  if (rows.length === 0) return { ok: true, count: 0, deleted: true };

  const insertResult = await insertRows(database, rows);
  if (insertResult.error) {
    throw new MemoryRouteError(500, 'MEMORY_SYNC_PARTIAL_FAILURE', 'memory replacement insert failed', {
      partial: true,
      deletedBeforeFailure: true,
      written: Array.isArray(insertResult.data) ? insertResult.data.length : 0
    });
  }
  return { ok: true, count: rows.length, deleted: true };
}

function createMemoryRouter(options = {}) {
  const router = express.Router();
  const getDatabase = options.getDatabase || (() => options.database);

  router.get('/api/memories/:projectId', async (req, res) => {
    try {
      assertProjectId(req.params.projectId);
      const database = getDatabaseOrThrow(getDatabase);
      const result = await database.from('memories')
        .select('*')
        .eq('project_id', req.params.projectId)
        .order('created_at', { ascending: false });
      if (result.error) throw databaseError(result.error, result);
      const data = Array.isArray(result.data) ? result.data : [];
      res.json({
        aems: data.filter(memory => memory.layer === 'ai_emotional'),
        usms: data.filter(memory => memory.layer === 'user_starred'),
        dlbs: data.filter(memory => memory.layer === 'diary_litter'),
        total: data.length
      });
    } catch (error) {
      const response = responseForError(error);
      res.status(response.status).json(response.body);
    }
  });

  router.post('/api/memories', async (req, res) => {
    try {
      const { projectId, memories } = req.body || {};
      const rows = validateMemoryBatch(projectId, memories);
      const database = getDatabaseOrThrow(getDatabase);
      const result = await executeBatch(database, projectId, memories, rows);
      res.json(result);
    } catch (error) {
      const response = responseForError(error);
      res.status(response.status).json(response.body);
    }
  });

  router.put('/api/memories/:id', async (req, res) => {
    try {
      const { projectId } = req.body || {};
      assertProjectId(projectId);
      const database = getDatabaseOrThrow(getDatabase);
      const updates = { updated_at: new Date().toISOString() };
      for (const field of MUTABLE_MEMORY_FIELDS) {
        if (req.body && req.body[field] !== undefined) updates[field] = req.body[field];
      }
      if (updates.content !== undefined && typeof updates.content !== 'string') {
        throw new MemoryRouteError(400, 'INVALID_MEMORY_FIELD', 'content must be a string');
      }
      if (updates.type !== undefined && typeof updates.type !== 'string') {
        throw new MemoryRouteError(400, 'INVALID_MEMORY_FIELD', 'type must be a string');
      }
      if (updates.starred !== undefined && typeof updates.starred !== 'boolean') {
        throw new MemoryRouteError(400, 'INVALID_MEMORY_FIELD', 'starred must be a boolean');
      }
      if (updates.metadata !== undefined && updates.metadata !== null && (typeof updates.metadata !== 'object' || Array.isArray(updates.metadata))) {
        throw new MemoryRouteError(400, 'INVALID_MEMORY_METADATA', 'metadata must be JSON object data');
      }
      const result = await database.from('memories')
        .update(updates)
        .eq('id', req.params.id)
        .eq('project_id', projectId)
        .select('id');
      if (result.error) throw databaseError(result.error, result);
      if (!Array.isArray(result.data) || result.data.length === 0) {
        throw new MemoryRouteError(404, 'MEMORY_NOT_FOUND', 'memory not found');
      }
      res.json({ ok: true, updated: 1 });
    } catch (error) {
      const response = responseForError(error);
      res.status(response.status).json(response.body);
    }
  });

  router.delete('/api/memories/:id', async (req, res) => {
    try {
      const projectId = req.query.projectId;
      assertProjectId(projectId);
      const database = getDatabaseOrThrow(getDatabase);
      const result = await database.from('memories')
        .delete()
        .eq('id', req.params.id)
        .eq('project_id', projectId)
        .select('id');
      if (result.error) throw databaseError(result.error, result);
      if (!Array.isArray(result.data) || result.data.length === 0) {
        throw new MemoryRouteError(404, 'MEMORY_NOT_FOUND', 'memory not found');
      }
      res.json({ ok: true, deleted: 1 });
    } catch (error) {
      const response = responseForError(error);
      res.status(response.status).json(response.body);
    }
  });

  router.post('/api/memories/sync', async (req, res) => {
    try {
      const { projectId, memories } = req.body || {};
      const rows = validateMemoryBatch(projectId, memories, { allowEmpty: true });
      const database = getDatabaseOrThrow(getDatabase);
      const result = await executeReplacementSync(database, projectId, memories, rows);
      res.json(result);
    } catch (error) {
      const response = responseForError(error);
      res.status(response.status).json(response.body);
    }
  });

  return router;
}

module.exports = {
  MAX_MEMORY_BATCH_SIZE,
  MEMORY_UPDATE_CONCURRENCY,
  createMemoryRouter,
  validateMemoryBatch
};

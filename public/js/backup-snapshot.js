/*
 * WarmBuddy local persistent-state snapshot contract.
 * This module deliberately does not depend on MemoryModule, AppCore, Codex,
 * sync, fetch, or any runtime memory view.
 */
var BackupSnapshotModule = (function() {
  'use strict';

  var HEADER = 'WB-LOCAL-SNAPSHOT/1';
  var FORMAT_VERSION = 1;
  var KEY_POLICY_VERSION = 'wb-local-persisted-v1';
  var JSON_VALUE_UNDEFINED_ENCODING = 'json-value-undefined-v1';
  var DEFAULT_MAX_ATTEMPTS = 3;
  var LOCALFORAGE_EXACT_KEYS = ['warmbuddy-store', 'mm_migrated_v3', 'userLocation'];
  var LOCALSTORAGE_EXACT_KEYS = ['warmbuddy-store', 'userLocation'];
  var SNAPSHOT_MESSAGE = '此版本支持快照检查，配套恢复功能尚未开放。';

  function makeError(code, message, details) {
    return { code: code, message: message, details: details || null };
  }

  function isSidecarKey(key) {
    var value = String(key || '');
    return value.indexOf('codex-session-v1:') === 0 ||
      value.indexOf('codex-pending-disconnect-v1:') === 0;
  }

  function classifyKey(backend, key) {
    var value = String(key || '');
    if (isSidecarKey(value)) {
      return { managed: false, reason: 'codex-session-sidecar' };
    }
    if (backend === 'localforage') {
      if (LOCALFORAGE_EXACT_KEYS.indexOf(value) >= 0) return { managed: true };
      if (/^mm_cache_.+$/.test(value)) return { managed: true };
      if (/^warmbuddy-memory-.+$/.test(value)) return { managed: true };
      if (value.indexOf('warmbuddy-memory-') === 0) {
        return { managed: false, reason: 'malformed-legacy-memory-key' };
      }
      if (value.indexOf('warmbuddy-') === 0) {
        return { managed: false, reason: 'unknown-warmbuddy-key' };
      }
      return { managed: false, reason: 'unknown-storage-key' };
    }
    if (LOCALSTORAGE_EXACT_KEYS.indexOf(value) >= 0) return { managed: true };
    return { managed: false, reason: 'unsupported-localStorage-key' };
  }

  function expectedKeys(backend) {
    return backend === 'localforage' ? LOCALFORAGE_EXACT_KEYS.slice() : LOCALSTORAGE_EXACT_KEYS.slice();
  }

  function arrayEqual(left, right) {
    if (left.length !== right.length) return false;
    for (var i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return false;
    }
    return true;
  }

  function sortedKeys(keys) {
    return keys.slice().sort();
  }

  function assertJsonValue(value, path, stack) {
    var kind = typeof value;
    if (value === null || kind === 'string' || kind === 'boolean') return;
    if (kind === 'number') {
      if (!isFinite(value)) throw makeError('UNSUPPORTED_VALUE', '不可无损编码的数值：' + path);
      return;
    }
    if (kind !== 'object') throw makeError('UNSUPPORTED_VALUE', '不可无损编码的值：' + path);
    stack = stack || [];
    if (stack.indexOf(value) >= 0) throw makeError('UNSUPPORTED_VALUE', '检测到循环值：' + path);
    stack.push(value);
    if (Array.isArray(value)) {
      for (var ai = 0; ai < value.length; ai++) {
        if (typeof value[ai] === 'undefined') throw makeError('UNSUPPORTED_VALUE', '数组含 undefined：' + path);
        assertJsonValue(value[ai], path + '[' + ai + ']', stack);
      }
    } else {
      if (Object.prototype.toString.call(value) !== '[object Object]') {
        throw makeError('UNSUPPORTED_VALUE', '仅支持 JSON 对象、数组和标量：' + path);
      }
      var keys = Object.keys(value);
      for (var oi = 0; oi < keys.length; oi++) {
        if (typeof value[keys[oi]] === 'undefined') {
          throw makeError('UNSUPPORTED_VALUE', '对象含 undefined：' + path + '.' + keys[oi]);
        }
        assertJsonValue(value[keys[oi]], path + '.' + keys[oi], stack);
      }
    }
    stack.pop();
  }

  function assertExtendedValue(value, path, stack) {
    var kind = typeof value;
    if (kind === 'undefined' || value === null || kind === 'string' || kind === 'boolean') return;
    if (kind === 'number') {
      if (!isFinite(value)) throw makeError('UNSUPPORTED_VALUE', '不可无损编码的数值：' + path);
      return;
    }
    if (kind !== 'object') throw makeError('UNSUPPORTED_VALUE', '不可无损编码的值：' + path);
    stack = stack || [];
    if (stack.indexOf(value) >= 0) throw makeError('UNSUPPORTED_VALUE', '检测到循环值：' + path);
    stack.push(value);
    if (Array.isArray(value)) {
      for (var ai = 0; ai < value.length; ai++) {
        if (ai in value) assertExtendedValue(value[ai], path + '[' + ai + ']', stack);
      }
    } else {
      if (Object.prototype.toString.call(value) !== '[object Object]') {
        throw makeError('UNSUPPORTED_VALUE', '仅支持 JSON 对象、数组和标量：' + path);
      }
      var keys = Object.keys(value);
      for (var oi = 0; oi < keys.length; oi++) {
        assertExtendedValue(value[keys[oi]], path + '.' + keys[oi], stack);
      }
    }
    stack.pop();
  }

  function containsUndefined(value, stack) {
    if (typeof value === 'undefined') return true;
    if (value === null || typeof value !== 'object') return false;
    stack = stack || [];
    if (stack.indexOf(value) >= 0) return false;
    stack.push(value);
    var found = false;
    if (Array.isArray(value)) {
      for (var ai = 0; ai < value.length && !found; ai++) {
        if (!(ai in value)) found = true;
        else found = containsUndefined(value[ai], stack);
      }
    } else {
      var keys = Object.keys(value);
      for (var oi = 0; oi < keys.length && !found; oi++) {
        found = containsUndefined(value[keys[oi]], stack);
      }
    }
    stack.pop();
    return found;
  }

  function jsonValueEncoding(value, path) {
    assertExtendedValue(value, path);
    return containsUndefined(value) ? JSON_VALUE_UNDEFINED_ENCODING : 'json-value';
  }

  function encodeExtendedValue(value, path, stack) {
    var kind = typeof value;
    if (kind === 'undefined') return { type: 'undefined' };
    if (value === null) return { type: 'null' };
    if (kind === 'string' || kind === 'boolean') return { type: kind, value: value };
    if (kind === 'number') {
      if (!isFinite(value)) throw makeError('UNSUPPORTED_VALUE', '不可无损编码的数值：' + path);
      return { type: 'number', value: value };
    }
    if (kind !== 'object') throw makeError('UNSUPPORTED_VALUE', '不可无损编码的值：' + path);
    path = path || '$';
    stack = stack || [];
    if (stack.indexOf(value) >= 0) throw makeError('UNSUPPORTED_VALUE', '检测到循环值：' + path);
    stack.push(value);
    var output;
    if (Array.isArray(value)) {
      var items = [];
      for (var ai = 0; ai < value.length; ai++) {
        items.push(ai in value ? encodeExtendedValue(value[ai], path + '[' + ai + ']', stack) : { type: 'hole' });
      }
      output = { type: 'array', items: items };
    } else {
      if (Object.prototype.toString.call(value) !== '[object Object]') {
        throw makeError('UNSUPPORTED_VALUE', '仅支持 JSON 对象、数组和标量：' + path);
      }
      output = { type: 'object', properties: Object.keys(value).sort().map(function(key) {
        return [key, encodeExtendedValue(value[key], path + '.' + key, stack)];
      }) };
    }
    stack.pop();
    return output;
  }

  function hasExactKeys(value, expected) {
    var keys = Object.keys(value);
    if (keys.length !== expected.length) return false;
    for (var i = 0; i < expected.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(value, expected[i])) return false;
    }
    return true;
  }

  function invalidExtendedNode(path, reason) {
    throw makeError('UNSUPPORTED_ENCODING', 'undefined 编码节点无效：' + path + '：' + reason);
  }

  function decodeExtendedValue(node, path, stack) {
    path = path || '$';
    if (!node || typeof node !== 'object' || Array.isArray(node) || typeof node.type !== 'string') {
      invalidExtendedNode(path, '缺少 type');
    }
    if (node.type === 'undefined' || node.type === 'null' || node.type === 'hole') {
      if (!hasExactKeys(node, ['type'])) invalidExtendedNode(path, '标量节点字段不正确');
      if (node.type === 'undefined') return undefined;
      if (node.type === 'null') return null;
      invalidExtendedNode(path, 'hole 只能出现在数组中');
    }
    if (node.type === 'string' || node.type === 'boolean' || node.type === 'number') {
      if (!hasExactKeys(node, ['type', 'value'])) invalidExtendedNode(path, '标量节点字段不正确');
      if (node.type === 'string' && typeof node.value !== 'string') invalidExtendedNode(path, 'string value 无效');
      if (node.type === 'boolean' && typeof node.value !== 'boolean') invalidExtendedNode(path, 'boolean value 无效');
      if (node.type === 'number' && (typeof node.value !== 'number' || !isFinite(node.value))) invalidExtendedNode(path, 'number value 无效');
      return node.value;
    }
    stack = stack || [];
    if (stack.indexOf(node) >= 0) invalidExtendedNode(path, '检测到循环节点');
    stack.push(node);
    var output;
    if (node.type === 'array') {
      if (!hasExactKeys(node, ['type', 'items']) || !Array.isArray(node.items)) invalidExtendedNode(path, 'array 节点字段不正确');
      output = new Array(node.items.length);
      for (var ai = 0; ai < node.items.length; ai++) {
        var item = node.items[ai];
        if (item && item.type === 'hole') {
          if (!hasExactKeys(item, ['type'])) invalidExtendedNode(path + '[' + ai + ']', 'hole 节点字段不正确');
          continue;
        }
        output[ai] = decodeExtendedValue(item, path + '[' + ai + ']', stack);
      }
    } else if (node.type === 'object') {
      if (!hasExactKeys(node, ['type', 'properties']) || !Array.isArray(node.properties)) invalidExtendedNode(path, 'object 节点字段不正确');
      output = Object.create(null);
      var seenKeys = new Set();
      for (var pi = 0; pi < node.properties.length; pi++) {
        var property = node.properties[pi];
        if (!Array.isArray(property) || property.length !== 2 || typeof property[0] !== 'string') {
          invalidExtendedNode(path + '.properties[' + pi + ']', '属性条目无效');
        }
        if (seenKeys.has(property[0])) invalidExtendedNode(path + '.' + property[0], '属性重复');
        seenKeys.add(property[0]);
        output[property[0]] = decodeExtendedValue(property[1], path + '.' + property[0], stack);
      }
    } else {
      invalidExtendedNode(path, '未知节点类型：' + node.type);
    }
    stack.pop();
    return output;
  }

  function canonicalize(value) {
    if (Array.isArray(value)) return value.map(canonicalize);
    if (value && typeof value === 'object') {
      var output = Object.create(null);
      Object.keys(value).sort().forEach(function(key) {
        output[key] = canonicalize(value[key]);
      });
      return output;
    }
    return value;
  }

  function canonicalStringify(value) {
    assertJsonValue(value, '$');
    return JSON.stringify(canonicalize(value));
  }

  function cloneJson(value) {
    if (Array.isArray(value)) return value.map(cloneJson);
    if (value && typeof value === 'object') {
      var output = Object.create(null);
      Object.keys(value).forEach(function(key) { output[key] = cloneJson(value[key]); });
      return output;
    }
    return value;
  }

  function encodeForComparison(record) {
    return canonicalStringify(encodeExtendedValue(record, '$'));
  }

  function encodeSnapshotForWire(snapshot) {
    var output = cloneJson(snapshot);
    ['localforage', 'localStorage'].forEach(function(backend) {
      var sourceEntry = snapshot.backends && snapshot.backends[backend];
      var outputEntry = output.backends && output.backends[backend];
      if (!sourceEntry || !outputEntry || !Array.isArray(sourceEntry.records) || !Array.isArray(outputEntry.records)) return;
      sourceEntry.records.forEach(function(record, index) {
        if (backend === 'localforage' && record.encoding === JSON_VALUE_UNDEFINED_ENCODING &&
            Object.prototype.hasOwnProperty.call(record, 'value')) {
          outputEntry.records[index].value = encodeExtendedValue(record.value, backend + '/' + record.key);
        }
      });
    });
    return output;
  }

  function decodeSnapshotFromWire(snapshot) {
    var output = cloneJson(snapshot);
    if (!snapshot.backends || typeof snapshot.backends !== 'object') return output;
    ['localforage', 'localStorage'].forEach(function(backend) {
      var sourceEntry = snapshot.backends[backend];
      var outputEntry = output.backends && output.backends[backend];
      if (backend !== 'localforage' || !sourceEntry || !outputEntry || !Array.isArray(sourceEntry.records)) return;
      sourceEntry.records.forEach(function(record, index) {
        if (record && record.encoding === JSON_VALUE_UNDEFINED_ENCODING &&
            Object.prototype.hasOwnProperty.call(record, 'value')) {
          outputEntry.records[index].value = decodeExtendedValue(record.value, backend + '/' + record.key);
        }
      });
    });
    return output;
  }

  function getClock(options) {
    return options.clock || function() { return new Date(); };
  }

  function timestamp(clock) {
    var value = clock();
    var date = value instanceof Date ? value : new Date(value);
    if (isNaN(date.getTime())) throw makeError('CLOCK_FAILED', '无法取得有效采集时间');
    return date.toISOString();
  }

  function getSnapshotId(options, startedAt) {
    if (options.idFactory) return String(options.idFactory());
    if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
    return 'wb-' + startedAt + '-' + Math.random().toString(36).slice(2);
  }

  function safeBackendInfo(backend, adapter) {
    var info = { instance: backend === 'localforage' ? 'global-localforage' : 'window.localStorage' };
    if (backend === 'localforage') {
      try { info.driver = typeof adapter.driver === 'function' ? String(adapter.driver()) : 'unavailable'; }
      catch (error) { info.driver = 'unavailable'; info.driverError = String(error && error.message || error); }
      try { info.name = typeof adapter.config === 'function' ? adapter.config('name') || null : null; }
      catch (error2) { info.name = null; info.nameError = String(error2 && error2.message || error2); }
      try { info.storeName = typeof adapter.config === 'function' ? adapter.config('storeName') || null : null; }
      catch (error3) { info.storeName = null; info.storeNameError = String(error3 && error3.message || error3); }
    } else {
      info.driver = 'native-localStorage';
    }
    return info;
  }

  async function enumerate(backend, adapter) {
    try {
      var keys;
      if (backend === 'localforage') {
        keys = await adapter.keys();
      } else {
        keys = [];
        var length = adapter.length;
        for (var i = 0; i < length; i++) keys.push(adapter.key(i));
      }
      if (!Array.isArray(keys) || keys.some(function(key) { return typeof key !== 'string'; })) {
        throw new Error('键枚举结果不是字符串数组');
      }
      if (new Set(keys).size !== keys.length) throw new Error('键枚举包含重复键');
      return { ok: true, keys: keys };
    } catch (error) {
      return { ok: false, error: makeError('ENUMERATION_FAILED', backend + ' 键枚举失败：' + String(error && error.message || error)) };
    }
  }

  function classifications(backend, keys) {
    var managed = [];
    var exclusions = [];
    keys.forEach(function(key) {
      var classification = classifyKey(backend, key);
      if (classification.managed) managed.push(key);
      else exclusions.push({ backend: backend, key: key, reason: classification.reason });
    });
    expectedKeys(backend).forEach(function(key) {
      if (managed.indexOf(key) < 0) managed.push(key);
    });
    return { managed: managed, exclusions: exclusions };
  }

  function makeMissingRecord(key) {
    return { key: key, status: 'missing', encoding: null };
  }

  async function readRecords(backend, adapter, keys, enumeratedKeys) {
    var records = [];
    for (var i = 0; i < keys.length; i++) {
      var key = keys[i];
      if (enumeratedKeys.indexOf(key) < 0) {
        records.push(makeMissingRecord(key));
        continue;
      }
      try {
        if (backend === 'localforage') {
          var value = await adapter.getItem(key);
          if (value === null) {
            records.push({ key: key, status: 'null', encoding: 'json-value', value: null });
          } else {
            records.push({ key: key, status: 'present', encoding: jsonValueEncoding(value, key), value: value });
          }
        } else {
          var rawValue = adapter.getItem(key);
          if (rawValue === null) records.push(makeMissingRecord(key));
          else if (typeof rawValue !== 'string') throw makeError('UNSUPPORTED_VALUE', 'localStorage 值不是字符串：' + key);
          else records.push({ key: key, status: 'present', encoding: 'utf8-string', rawValue: rawValue });
        }
      } catch (error) {
        if (error && error.code === 'UNSUPPORTED_VALUE') throw error;
        throw makeError('READ_FAILED', backend + ' 读取失败：' + key + '：' + String(error && error.message || error));
      }
    }
    return records;
  }

  function recordsEqual(left, right) {
    if (left.length !== right.length) return false;
    for (var i = 0; i < left.length; i++) {
      if (encodeForComparison(left[i]) !== encodeForComparison(right[i])) return false;
    }
    return true;
  }

  async function captureAttempt(localforage, localStorage) {
    var lfStart = await enumerate('localforage', localforage);
    if (!lfStart.ok) return { ok: false, error: lfStart.error };
    var lsStart = await enumerate('localStorage', localStorage);
    if (!lsStart.ok) return { ok: false, error: lsStart.error };
    var lfClass = classifications('localforage', lfStart.keys);
    var lsClass = classifications('localStorage', lsStart.keys);
    var lfFirst;
    var lsFirst;
    try {
      lfFirst = await readRecords('localforage', localforage, lfClass.managed, lfStart.keys);
      lsFirst = await readRecords('localStorage', localStorage, lsClass.managed, lsStart.keys);
    } catch (error) {
      return { ok: false, error: error.code ? error : makeError('READ_FAILED', String(error && error.message || error)) };
    }
    var lfSecond;
    var lsSecond;
    try {
      lfSecond = await readRecords('localforage', localforage, lfClass.managed, lfStart.keys);
      lsSecond = await readRecords('localStorage', localStorage, lsClass.managed, lsStart.keys);
    } catch (error2) {
      return { ok: false, error: error2.code ? error2 : makeError('READ_FAILED', String(error2 && error2.message || error2)) };
    }
    var lfEnd = await enumerate('localforage', localforage);
    if (!lfEnd.ok) return { ok: false, error: lfEnd.error };
    var lsEnd = await enumerate('localStorage', localStorage);
    if (!lsEnd.ok) return { ok: false, error: lsEnd.error };
    if (!arrayEqual(sortedKeys(lfStart.keys), sortedKeys(lfEnd.keys)) ||
        !arrayEqual(sortedKeys(lsStart.keys), sortedKeys(lsEnd.keys))) {
      return { ok: false, unstable: true };
    }
    if (!recordsEqual(lfFirst, lfSecond) || !recordsEqual(lsFirst, lsSecond)) {
      return { ok: false, unstable: true };
    }
    return {
      ok: true,
      backends: {
        localforage: { info: safeBackendInfo('localforage', localforage), records: lfFirst },
        localStorage: { info: safeBackendInfo('localStorage', localStorage), records: lsFirst }
      },
      exclusions: lfClass.exclusions.concat(lsClass.exclusions)
    };
  }

  async function capture(options) {
    options = options || {};
    var localforage = options.localforage || (typeof window !== 'undefined' ? window.localforage : globalThis.localforage);
    var localStorage = options.localStorage || (typeof window !== 'undefined' ? window.localStorage : globalThis.localStorage);
    if (!localforage || !localStorage) return { ok: false, error: makeError('STORAGE_UNAVAILABLE', '无法取得本机持久存储适配器') };
    var clock = getClock(options);
    var startedAt;
    try { startedAt = timestamp(clock); } catch (timeError) { return { ok: false, error: timeError }; }
    var maxAttempts = Math.max(1, Number(options.maxAttempts || DEFAULT_MAX_ATTEMPTS));
    var attempt = 0;
    var lastUnstable = false;
    while (attempt < maxAttempts) {
      attempt++;
      var read = await captureAttempt(localforage, localStorage);
      if (read.ok) {
        var endedAt;
        try { endedAt = timestamp(clock); } catch (endError) { return { ok: false, error: endError }; }
        var snapshot = {
          formatVersion: FORMAT_VERSION,
          keyPolicyVersion: KEY_POLICY_VERSION,
          snapshotId: getSnapshotId(options, startedAt),
          capture: {
            startedAt: startedAt,
            endedAt: endedAt,
            attempts: attempt,
            complete: true,
            consistency: {
              strategy: 'bounded-reread-and-key-set-check',
              maxAttempts: maxAttempts,
              stable: true,
              atomic: false
            }
          },
          scope: { name: 'device-persisted-state', cloudFetched: false },
          backends: read.backends,
          exclusions: read.exclusions,
          integrity: {
            algorithm: 'SHA-256',
            encoding: 'hex-lowercase',
            utf8: 'TextEncoder',
            scope: 'json-body-with-integrity-digest-null',
            digest: null
          }
        };
        return { ok: true, snapshot: snapshot };
      }
      if (read.unstable) { lastUnstable = true; continue; }
      return { ok: false, error: read.error };
    }
    return { ok: false, error: makeError(lastUnstable ? 'CAPTURE_UNSTABLE' : 'CAPTURE_FAILED', lastUnstable ? '采集期间键或值持续变化，未生成快照' : '快照采集失败') };
  }

  async function digest(text) {
    if (typeof TextEncoder === 'undefined' || typeof crypto === 'undefined' || !crypto.subtle) {
      throw makeError('UNSUPPORTED_ENCODING', '当前环境不支持确定性的 UTF-8 或 SHA-256 编码');
    }
    var bytes = new TextEncoder().encode(text);
    var hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash)).map(function(byte) { return byte.toString(16).padStart(2, '0'); }).join('');
  }

  function bodyForDigest(snapshot) {
    var copy = cloneJson(snapshot);
    if (!copy.integrity) copy.integrity = {};
    copy.integrity.digest = null;
    return copy;
  }

  function requiredSnapshotFields(snapshot) {
    var required = ['formatVersion', 'keyPolicyVersion', 'snapshotId', 'capture', 'scope', 'backends', 'exclusions', 'integrity'];
    for (var i = 0; i < required.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(snapshot, required[i])) return required[i];
    }
    return null;
  }

  function validateRecords(snapshot) {
    if (snapshot.formatVersion !== FORMAT_VERSION || snapshot.keyPolicyVersion !== KEY_POLICY_VERSION) {
      return makeError('UNKNOWN_VERSION', '不支持的快照格式或键规则版本');
    }
    if (typeof snapshot.snapshotId !== 'string' || !snapshot.snapshotId) {
      return makeError('MISSING_FIELD', 'snapshotId 缺失或不是字符串');
    }
    if (!snapshot.capture || typeof snapshot.capture !== 'object' || snapshot.capture.complete !== true ||
        typeof snapshot.capture.startedAt !== 'string' || typeof snapshot.capture.endedAt !== 'string') {
      return makeError('MISSING_FIELD', 'capture 缺少采集时间或 complete 标记');
    }
    if (!Number.isInteger(snapshot.capture.attempts) || snapshot.capture.attempts < 1 ||
        !snapshot.capture.consistency || typeof snapshot.capture.consistency !== 'object') {
      return makeError('INVALID_CONSISTENCY', 'capture 缺少有效尝试次数或一致性声明');
    }
    var consistency = snapshot.capture.consistency;
    if (consistency.strategy !== 'bounded-reread-and-key-set-check' ||
        !Number.isInteger(consistency.maxAttempts) || consistency.maxAttempts < 1 ||
        snapshot.capture.attempts > consistency.maxAttempts || consistency.stable !== true || consistency.atomic !== false) {
      return makeError('INVALID_CONSISTENCY', 'capture 一致性声明不符合有界重读契约');
    }
    if (!snapshot.scope || typeof snapshot.scope !== 'object' || snapshot.scope.name !== 'device-persisted-state' ||
        snapshot.scope.cloudFetched !== false) {
      return makeError('MISSING_FIELD', 'scope 缺失或不是本机持久状态');
    }
    if (!Array.isArray(snapshot.exclusions)) return makeError('MISSING_FIELD', 'exclusions 缺失或不是数组');
    var backendNames = ['localforage', 'localStorage'];
    var actualBackends = Object.keys(snapshot.backends || {}).sort();
    if (!arrayEqual(actualBackends, backendNames.slice().sort())) {
      return makeError('INVALID_BACKEND', '快照包含未知 backend');
    }
    for (var bi = 0; bi < backendNames.length; bi++) {
      var backend = backendNames[bi];
      var entry = snapshot.backends[backend];
      if (!entry || !Array.isArray(entry.records)) return makeError('MISSING_FIELD', '缺少 backend records：' + backend);
      if (!entry.info || typeof entry.info !== 'object' || typeof entry.info.instance !== 'string' ||
          typeof entry.info.driver !== 'string') {
        return makeError('MISSING_FIELD', 'backend 缺少必要元数据：' + backend);
      }
      if (backend === 'localforage') {
        if (!Object.prototype.hasOwnProperty.call(entry.info, 'name') ||
            !Object.prototype.hasOwnProperty.call(entry.info, 'storeName')) {
          return makeError('MISSING_FIELD', 'localforage 缺少 name 或 storeName 元数据');
        }
        if (entry.info.name !== null && typeof entry.info.name !== 'string') {
          return makeError('INVALID_BACKEND_INFO', 'localforage name 元数据无效');
        }
        if (entry.info.storeName !== null && typeof entry.info.storeName !== 'string') {
          return makeError('INVALID_BACKEND_INFO', 'localforage storeName 元数据无效');
        }
      } else if (entry.info.instance !== 'window.localStorage' || entry.info.driver !== 'native-localStorage') {
        return makeError('INVALID_BACKEND_INFO', 'localStorage backend 元数据无效');
      }
      var seen = new Set();
      for (var ri = 0; ri < entry.records.length; ri++) {
        var record = entry.records[ri];
        if (!record || typeof record.key !== 'string' || typeof record.status !== 'string') {
          return makeError('MISSING_FIELD', '记录缺少 key 或 status');
        }
        if (!classifyKey(backend, record.key).managed) {
          return makeError('KEY_POLICY_MISMATCH', '记录违反键规则：' + backend + '/' + record.key);
        }
        if (seen.has(record.key)) return makeError('DUPLICATE_BACKEND_KEY', '同一 backend 出现重复键：' + backend + '/' + record.key);
        seen.add(record.key);
        if (record.status === 'present' || record.status === 'null') {
          if (backend === 'localStorage' && record.status === 'null') {
            return makeError('INVALID_STATUS', 'localStorage 不支持 null 记录状态');
          }
          if (backend === 'localforage') {
            if (record.status === 'null' && record.encoding !== 'json-value') {
              return makeError('UNSUPPORTED_ENCODING', 'localforage null 记录不支持该编码：' + record.encoding);
            }
            if (record.status === 'present' && record.encoding !== 'json-value' && record.encoding !== JSON_VALUE_UNDEFINED_ENCODING) {
              return makeError('UNSUPPORTED_ENCODING', '不支持的编码：' + record.encoding);
            }
            if (!Object.prototype.hasOwnProperty.call(record, 'value')) return makeError('MISSING_FIELD', 'localforage 记录缺少 value');
            if (Object.prototype.hasOwnProperty.call(record, 'rawValue')) return makeError('INVALID_PAYLOAD', 'localforage 记录不应带 rawValue');
            if (record.status === 'null' && record.value !== null) return makeError('NULL_VALUE_REQUIRED', 'localforage null 记录的 value 必须为 null');
            if (record.status === 'present' && record.value === null) return makeError('PRESENT_NULL_VALUE', 'localforage present 记录不能使用 null value');
            try {
              if (record.encoding === JSON_VALUE_UNDEFINED_ENCODING) assertExtendedValue(record.value, backend + '/' + record.key);
              else assertJsonValue(record.value, backend + '/' + record.key);
            }
            catch (error) { return error.code ? error : makeError('UNSUPPORTED_ENCODING', 'localforage 值无法编码'); }
          } else {
            if (record.encoding !== 'utf8-string') return makeError('UNSUPPORTED_ENCODING', '不支持的编码：' + record.encoding);
            if (Object.prototype.hasOwnProperty.call(record, 'value')) return makeError('INVALID_PAYLOAD', 'localStorage 记录不应带 value');
            if (typeof record.rawValue !== 'string') return makeError('UNSUPPORTED_ENCODING', 'localStorage 记录缺少原始 UTF-8 字符串');
          }
        } else if (record.status === 'missing') {
          if (record.encoding !== null) return makeError('UNSUPPORTED_ENCODING', 'missing 记录不应带编码');
          if (Object.prototype.hasOwnProperty.call(record, 'value') || Object.prototype.hasOwnProperty.call(record, 'rawValue')) {
            return makeError('MISSING_PAYLOAD', 'missing 记录不应带 value 或 rawValue');
          }
        } else {
          return makeError('INVALID_STATUS', '未知记录状态：' + record.status);
        }
      }
      var requiredKeys = expectedKeys(backend);
      for (var ei = 0; ei < requiredKeys.length; ei++) {
        if (!seen.has(requiredKeys[ei])) return makeError('MISSING_FIXED_KEY', 'backend 缺少固定键记录：' + backend + '/' + requiredKeys[ei]);
      }
    }
    return null;
  }

  function storeRecord(backendData) {
    return backendData.records.filter(function(record) { return record.key === 'warmbuddy-store'; })[0] || null;
  }

  function storeContentState(backend, record) {
    if (!record || record.status === 'missing') {
      return { state: 'missing', comparable: false, value: null, error: null };
    }
    if (record.status === 'null') {
      return { state: 'null', comparable: false, value: null, error: null };
    }
    if (record.status !== 'present') {
      return { state: 'invalid', comparable: false, value: null, error: backend + ' warmbuddy-store 状态无效' };
    }
    if (backend === 'localforage') {
      return { state: 'parsed', comparable: true, value: record.value, error: null };
    }
    try {
      return { state: 'parsed', comparable: true, value: JSON.parse(record.rawValue), error: null };
    } catch (error) {
      return { state: 'parse-failed', comparable: false, value: null, error: 'localStorage warmbuddy-store 无法解析为 JSON' };
    }
  }

  function projectLabelsFromStore(value) {
    if (!value || !Array.isArray(value.projects)) return [];
    return value.projects.map(function(project) {
      if (!project || typeof project !== 'object') return String(project);
      var id = Object.prototype.hasOwnProperty.call(project, 'id') ? String(project.id) : '';
      var name = Object.prototype.hasOwnProperty.call(project, 'name') ? String(project.name) : '';
      return name ? id + ' / ' + name : id;
    });
  }

  function previewSnapshot(snapshot) {
    var lfStore = storeRecord(snapshot.backends.localforage);
    var lsStore = storeRecord(snapshot.backends.localStorage);
    var lfState = storeContentState('localforage', lfStore);
    var lsState = storeContentState('localStorage', lsStore);
    var storeComparison = 'not-comparable';
    if (lfState.comparable && lsState.comparable) {
      storeComparison = encodeForComparison(lfState.value) === encodeForComparison(lsState.value) ? 'same' : 'different';
    }
    var anomalies = [];
    if (lfState.error) anomalies.push(lfState.error);
    if (lsState.error) anomalies.push(lsState.error);
    var allRecords = snapshot.backends.localforage.records.concat(snapshot.backends.localStorage.records);
    var presentCount = allRecords.filter(function(record) { return record.status === 'present' || record.status === 'null'; }).length;
    var cacheProjectIds = snapshot.backends.localforage.records.filter(function(record) {
      return record.status !== 'missing' && /^mm_cache_.+$/.test(record.key);
    }).map(function(record) { return record.key.slice('mm_cache_'.length); });
    return {
      message: SNAPSHOT_MESSAGE,
      scope: snapshot.scope.name,
      cloudFetched: snapshot.scope.cloudFetched,
      entryCount: presentCount,
      projectLabels: projectLabelsFromStore(lfState.value).concat(projectLabelsFromStore(lsState.value)),
      cacheProjectIds: cacheProjectIds,
      store: {
        localforage: lfStore ? lfStore.status : 'missing',
        localStorage: lsStore ? lsStore.status : 'missing',
        comparison: storeComparison,
        difference: storeComparison === 'different',
        content: { localforage: lfState.state, localStorage: lsState.state },
        raw: { localforage: lfStore, localStorage: lsStore },
        readPriority: 'localforage 的 warmbuddy-store 非 null 值优先，否则使用 localStorage fallback'
      },
      exclusions: snapshot.exclusions,
      anomalies: anomalies,
      completeCoverage: true
    };
  }

  function previewLegacy(data) {
    var keys = Object.keys(data);
    var storeValue = null;
    if (typeof data['warmbuddy-store'] === 'string') {
      try { storeValue = JSON.parse(data['warmbuddy-store']); } catch (error) { /* preview only */ }
    } else if (data['warmbuddy-store'] && typeof data['warmbuddy-store'] === 'object') {
      storeValue = data['warmbuddy-store'];
    }
    return {
      message: '旧版扁平 JSON 缺少完整缓存及迁移状态；本次仅预览，不执行清理或写入。文件仍可保留用于后续恢复处理。',
      completeCoverage: false,
      entryCount: keys.length,
      projectLabels: projectLabelsFromStore(storeValue),
      keys: keys,
      exclusions: [],
      anomalies: []
    };
  }

  async function inspect(text) {
    if (typeof text !== 'string') return { ok: false, error: makeError('INVALID_INPUT', '导入材料不是文本') };
    var firstLine = text.split(/\r?\n/, 1)[0];
    if (firstLine.indexOf('WB-LOCAL-SNAPSHOT/') === 0 && firstLine !== HEADER) {
      return { ok: false, error: makeError('UNKNOWN_VERSION', '不支持的快照版本：' + firstLine) };
    }
    if (firstLine === HEADER) {
      var separator = text.indexOf('\n');
      if (separator < 0) return { ok: false, error: makeError('MALFORMED_HEADER', '快照缺少 JSON 正文') };
      var bodyText = text.slice(separator + 1).trim();
      var snapshot;
      try { snapshot = JSON.parse(bodyText); }
      catch (error) { return { ok: false, error: makeError('INVALID_JSON', '快照 JSON 正文损坏') }; }
      if (!snapshot || Array.isArray(snapshot) || typeof snapshot !== 'object') {
        return { ok: false, error: makeError('INVALID_FORMAT', '快照正文必须是 JSON 对象') };
      }
      var missing = requiredSnapshotFields(snapshot);
      if (missing) return { ok: false, error: makeError('MISSING_FIELD', '快照缺少必要字段：' + missing) };
      if (snapshot.formatVersion !== FORMAT_VERSION || snapshot.keyPolicyVersion !== KEY_POLICY_VERSION) {
        return { ok: false, error: makeError('UNKNOWN_VERSION', '不支持的快照格式或键规则版本') };
      }
      if (!snapshot.capture || !snapshot.scope || snapshot.capture.complete !== true || snapshot.scope.cloudFetched !== false) {
        return { ok: false, error: makeError('INCOMPLETE_SNAPSHOT', '该材料不是可检查的完整本机快照') };
      }
      if (!snapshot.integrity || snapshot.integrity.algorithm !== 'SHA-256' ||
          snapshot.integrity.encoding !== 'hex-lowercase' || snapshot.integrity.utf8 !== 'TextEncoder' ||
          snapshot.integrity.scope !== 'json-body-with-integrity-digest-null' ||
          !/^[0-9a-f]{64}$/.test(snapshot.integrity.digest || '')) {
        return { ok: false, error: makeError('UNSUPPORTED_ENCODING', '快照完整性编码或摘要规则不受支持') };
      }
      var decodedSnapshot;
      try { decodedSnapshot = decodeSnapshotFromWire(snapshot); }
      catch (decodeError) { return { ok: false, error: decodeError.code ? decodeError : makeError('UNSUPPORTED_ENCODING', 'undefined 编码无法解码') }; }
      var recordError = validateRecords(decodedSnapshot);
      if (recordError) return { ok: false, error: recordError };
      var expectedDigest;
      try { expectedDigest = await digest(canonicalStringify(bodyForDigest(snapshot))); }
      catch (digestError) { return { ok: false, error: digestError.code ? digestError : makeError('UNSUPPORTED_ENCODING', '无法验证快照摘要') }; }
      if (expectedDigest !== snapshot.integrity.digest) {
        return { ok: false, error: makeError('DIGEST_MISMATCH', '快照摘要不匹配，材料可能已损坏') };
      }
      return { ok: true, kind: 'snapshot', snapshot: decodedSnapshot, preview: previewSnapshot(decodedSnapshot) };
    }
    var data;
    try { data = JSON.parse(text); }
    catch (error2) { return { ok: false, error: makeError('INVALID_JSON', '文件不是有效 JSON') }; }
    if (!data || Array.isArray(data) || typeof data !== 'object') {
      return { ok: false, error: makeError('INVALID_FORMAT', '旧版导入材料必须是 JSON 对象') };
    }
    return { ok: true, kind: 'legacy', data: data, preview: previewLegacy(data) };
  }

  async function serialize(snapshot) {
    if (!snapshot || snapshot.formatVersion !== FORMAT_VERSION || !snapshot.capture || !snapshot.capture.complete) {
      throw makeError('INCOMPLETE_SNAPSHOT', '不完整快照不能序列化');
    }
    var recordError = validateRecords(snapshot);
    if (recordError) throw recordError;
    var output = encodeSnapshotForWire(snapshot);
    output.integrity = output.integrity || {};
    output.integrity.algorithm = 'SHA-256';
    output.integrity.encoding = 'hex-lowercase';
    output.integrity.utf8 = 'TextEncoder';
    output.integrity.scope = 'json-body-with-integrity-digest-null';
    output.integrity.digest = null;
    output.integrity.digest = await digest(canonicalStringify(bodyForDigest(output)));
    return HEADER + '\n' + canonicalStringify(output) + '\n';
  }

  return {
    HEADER: HEADER,
    FORMAT_VERSION: FORMAT_VERSION,
    KEY_POLICY_VERSION: KEY_POLICY_VERSION,
    JSON_VALUE_UNDEFINED_ENCODING: JSON_VALUE_UNDEFINED_ENCODING,
    SNAPSHOT_MESSAGE: SNAPSHOT_MESSAGE,
    capture: capture,
    serialize: serialize,
    inspect: inspect,
    preview: previewSnapshot
  };
})();

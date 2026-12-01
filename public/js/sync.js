/**
 * WarmBuddy SyncModule v1.0
 * ── Backend synchronization, system events polling, config sync ──
 */

var SyncModule = (function() {
  'use strict';

  // ═══════════════════════════════════════════
  //  Internal state
  // ═══════════════════════════════════════════
  var _messageSyncTimers = { normal: Object.create(null), codex: Object.create(null) };
  var SYNC_BATCH_SIZE = 20;
  var CODEX_PROJECT_ID = 'codex-code-test';
  var CODEX_RUNTIME = 'codex-gateway';
  var CODEX_SYNC_STATUSES = { running: true, completed: true, failed: true, canceled: true, unknown: true };
  var CODEX_TERMINAL_STATUSES = { completed: true, failed: true, canceled: true, unknown: true };
  var CODEX_PULL_MAX_PAGES = 1000;
  var CODEX_RECEIPT_PROFILE = 'github-mcp-v1';

  function isCodexProject(project) {
    return !!project && project.id === CODEX_PROJECT_ID && project.runtime === CODEX_RUNTIME;
  }

  function codexMessageStatus(message) {
    return message && message._codexTurnStatus && CODEX_SYNC_STATUSES[message._codexTurnStatus]
      ? message._codexTurnStatus : 'unknown';
  }

  function receiptContract() {
    if (typeof CodexReceiptContract === 'undefined' || !CodexReceiptContract ||
        typeof CodexReceiptContract.normalizeReceiptSet !== 'function' ||
        typeof CodexReceiptContract.compactReceiptSet !== 'function') {
      var unavailable = new Error('CODEX_RECEIPT_CONTRACT_UNAVAILABLE');
      unavailable.code = 'CODEX_RECEIPT_CONTRACT_UNAVAILABLE';
      throw unavailable;
    }
    return CodexReceiptContract;
  }

  function receiptOptions(profile) {
    if (profile === undefined) return undefined;
    if (profile !== CODEX_RECEIPT_PROFILE) {
      var unsupported = new Error('CODEX_RECEIPT_PROFILE_UNSUPPORTED');
      unsupported.code = 'CODEX_RECEIPT_PROFILE_UNSUPPORTED';
      throw unsupported;
    }
    return { profile: CODEX_RECEIPT_PROFILE };
  }

  function normalizeCodexReceipts(receipts, profile) {
    try {
      return receiptContract().normalizeReceiptSet(receipts, receiptOptions(profile));
    } catch (error) {
      if (error && error.code === 'CODEX_RECEIPT_CONTRACT_UNAVAILABLE') throw error;
      var invalid = new Error('CODEX_SYNC_INVALID_REQUEST');
      invalid.code = 'CODEX_SYNC_INVALID_REQUEST';
      throw invalid;
    }
  }

  function compactCodexReceipts(receipts, profile) {
    try {
      return receiptContract().compactReceiptSet(receipts, receiptOptions(profile));
    } catch (error) {
      if (error && error.code === 'CODEX_RECEIPT_CONTRACT_UNAVAILABLE') throw error;
      var invalid = new Error('CODEX_SYNC_INVALID_REQUEST');
      invalid.code = 'CODEX_SYNC_INVALID_REQUEST';
      throw invalid;
    }
  }

  function hasOwn(value, key) {
    return Object.prototype.hasOwnProperty.call(value, key);
  }

  function codexReceiptMetadata(message) {
    var hasProfile = hasOwn(message, '_codexReceiptProfile');
    var hasReceipts = hasOwn(message, '_codexReceipts') && message._codexReceipts !== undefined;
    if (hasProfile && message._codexReceiptProfile !== CODEX_RECEIPT_PROFILE) {
      var unsupported = new Error('CODEX_RECEIPT_PROFILE_UNSUPPORTED');
      unsupported.code = 'CODEX_RECEIPT_PROFILE_UNSUPPORTED';
      throw unsupported;
    }
    if (hasProfile && !hasReceipts) {
      var missing = new Error('CODEX_RECEIPT_PROFILE_REQUIRES_RECEIPTS');
      missing.code = 'CODEX_RECEIPT_PROFILE_REQUIRES_RECEIPTS';
      throw missing;
    }
    return {
      hasProfile: hasProfile,
      hasReceipts: hasReceipts,
      profile: hasProfile ? CODEX_RECEIPT_PROFILE : undefined,
      receipts: hasReceipts ? compactCodexReceipts(message._codexReceipts, hasProfile ? CODEX_RECEIPT_PROFILE : undefined) : undefined
    };
  }

  function codexMetadata(message) {
    var metadata = {
      runtime: CODEX_RUNTIME,
      turnId: String(message._codexTurnId || message.id),
      turnStatus: codexMessageStatus(message),
      messageIndex: Number.isInteger(message._codexMessageIndex) ? message._codexMessageIndex : 0,
      updatedAt: message._codexUpdatedAt || message.createdAt || new Date().toISOString()
    };
    if (typeof message.contentType === 'string' && message.contentType.trim()) metadata.contentType = message.contentType;
    else if (message.contentType !== undefined && message.contentType !== null && typeof message.contentType !== 'string') metadata.contentType = message.contentType;
    if (Number.isInteger(message._codexVersion)) metadata.version = message._codexVersion;
    if (message._codexWriterId) metadata.writerId = String(message._codexWriterId);
    var receiptMetadata = codexReceiptMetadata(message);
    if (receiptMetadata.hasProfile) metadata.receiptProfile = receiptMetadata.profile;
    if (receiptMetadata.hasReceipts) metadata.receipts = receiptMetadata.receipts;
    return metadata;
  }

  function isNewerCodexRow(existing, incoming) {
    var oldStatus = existing && existing._codexTurnStatus;
    var nextStatus = incoming && incoming._codexTurnStatus;
    var oldVersion = Number.isInteger(existing && existing._codexVersion) ? existing._codexVersion : 0;
    var nextVersion = Number.isInteger(incoming && incoming._codexVersion) ? incoming._codexVersion : 0;
    if (nextVersion !== oldVersion && (oldVersion > 0 || nextVersion > 0)) return nextVersion > oldVersion;
    if (CODEX_TERMINAL_STATUSES[oldStatus] && !CODEX_TERMINAL_STATUSES[nextStatus]) return false;
    if (!CODEX_TERMINAL_STATUSES[oldStatus] && CODEX_TERMINAL_STATUSES[nextStatus]) return true;
    if (oldVersion === 0 && nextVersion === 0) {
      var oldTime = new Date(existing._codexUpdatedAt || existing.createdAt || 0).getTime();
      var nextTime = new Date(incoming._codexUpdatedAt || incoming.createdAt || 0).getTime();
      if (nextTime !== oldTime) return nextTime > oldTime;
    }
    var rank = function(status) { return status === 'completed' ? 5 : status === 'failed' ? 4 : status === 'canceled' ? 3 : status === 'unknown' ? 2 : 1; };
    var oldRank = rank(oldStatus), nextRank = rank(nextStatus);
    if (nextRank !== oldRank) return nextRank > oldRank;
    var oldKey = JSON.stringify([existing.role || '', existing.text || '', existing._codexWriterId || '']);
    var nextKey = JSON.stringify([incoming.role || '', incoming.text || '', incoming._codexWriterId || '']);
    return nextKey > oldKey;
  }

  // ═══════════════════════════════════════════
  //  Todo sync
  // ═══════════════════════════════════════════
  function syncTodosToBackend(projectId) {
    var store = AppCore.getStore();
    var proj = projectId
      ? (store.projects || []).find(function(item) { return item.id === projectId; })
      : getActiveProject();
    if (!proj) return;
    fetch(AppCore.BACKEND_URL + '/api/todos/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: proj.id,
        todos: store.todos.map(function(t) {
          var isoTime = null;
          var raw = t.time || '';
          if (raw && /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(raw)) {
            var cleaned = raw.replace(' ', 'T').replace(/[Zz]$/, '').replace(/[+-]\d{2}:\d{2}$/, '').replace(/[+-]\d{4}$/, '');
            isoTime = new Date(cleaned).toISOString();
          } else if (raw && /^\d{1,2}:\d{2}$/.test(raw)) {
            var today = new Date();
            var parts = raw.split(':'); var h = parseInt(parts[0]), m = parseInt(parts[1]);
            today.setHours(h, m, 0, 0);
            isoTime = today.toISOString();
          } else if (t.deadline && /^\d{4}-\d{2}-\d{2}$/.test(t.deadline)) {
            isoTime = new Date(t.deadline + 'T23:59:00Z').toISOString();
          }
          return {
            id: t.id, title: t.text || t.title,
            time: isoTime, creator: t.creator || 'user',
            chat_id: t.chatId || '',
            triggered: t.triggered || false, done: t.done || false
          };
        })
      })
    }).catch(function(e) { console.warn('[sync-todos] Failed:', e.message); });
  }

  function fetchTodosFromBackend(projectId) {
    if (!projectId) return;
    var store = AppCore.getStore();
    fetch(AppCore.BACKEND_URL + '/api/todos/' + encodeURIComponent(projectId))
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (!data.todos || !data.todos.length) return;
        var backendTodos = data.todos;
        var merged = false;
        for (var i = 0; i < backendTodos.length; i++) {
          var bt = backendTodos[i];
          var existing = store.todos.find(function(t) { return t.id === bt.id; });
          if (existing) {
            if (bt.done !== undefined) existing.done = bt.done;
            if (bt.triggered !== undefined) existing.triggered = bt.triggered;
          } else {
            store.todos.unshift({
              id: bt.id, text: bt.title, done: bt.done || false,
              time: bt.time || '', type: bt.time && /^\d{4}-\d{2}-\d{2}/.test(bt.time) ? 'long' : 'short',
              creator: bt.creator || 'user', chatId: bt.chat_id || '',
              createdAt: bt.created_at, triggered: bt.triggered || false,
              projectId: projectId
            });
            merged = true;
          }
        }
        if (merged) { AppCore.saveStore(); if (typeof renderTodos === 'function') renderTodos(); }
        console.log('[fetch-todos] Loaded ' + backendTodos.length + ' todos from backend');
      }).catch(function(e) { console.warn('[fetch-todos] Failed:', e.message); });
  }

  // ═══════════════════════════════════════════
  //  Config sync
  // ═══════════════════════════════════════════
  function resolveSyncOwner(projectId, chatId) {
    var store = AppCore.getStore();
    var explicit = projectId !== undefined || chatId !== undefined;
    if (explicit && (typeof projectId !== 'string' || !projectId || typeof chatId !== 'string' || !chatId)) {
      console.warn('[sync] owner is incomplete; skipping sync');
      return null;
    }
    var proj = explicit
      ? (store.projects || []).find(function(item) { return item.id === projectId; })
      : getActiveProject();
    if (!proj) {
      if (explicit) console.warn('[sync] owner project is unavailable; skipping sync');
      return null;
    }
    var selectedChatId = explicit ? chatId : store.activeChat;
    var chat = (proj.chats || []).find(function(item) { return item.id === selectedChatId; }) || null;
    if (explicit && !chat) {
      console.warn('[sync] owner chat is unavailable; skipping sync');
      return null;
    }
    return { project: proj, chat: chat, explicit: explicit };
  }

  function captureSyncOwner(projectId, chatId) {
    var context = resolveSyncOwner(projectId, chatId);
    if (!context || !context.project || !context.chat) {
      console.warn('[sync] owner chat is unavailable; skipping sync');
      return null;
    }
    return { projectId: context.project.id, chatId: context.chat.id };
  }

  function scheduleOwnerSync(queueName, delay, owner, callback) {
    var key = owner.projectId + '\u0000' + owner.chatId;
    var queue = _messageSyncTimers[queueName];
    if (queue[key]) clearTimeout(queue[key]);
    queue[key] = setTimeout(function() {
      delete queue[key];
      callback(owner);
    }, delay);
  }

  function buildChatContextSummary(projectId, chatId) {
    var context = resolveSyncOwner(projectId, chatId);
    if (!context) return '';
    var store = AppCore.getStore();
    var proj = context.project;
    var chat = context.chat;
    var parts = [];
    var cml = proj.id
      ? (MemoryModule.getOwnedCML ? MemoryModule.getOwnedCML(proj.id) : MemoryModule.getCML(proj.id))
      : null;
    if (cml && cml.aiEmotionalMemories && cml.aiEmotionalMemories.length > 0) {
      var recentAEM = cml.aiEmotionalMemories.slice(0, 3);
      var aemLines = [];
      for (var i = 0; i < recentAEM.length; i++) {
        var a = recentAEM[i];
        aemLines.push('- ' + (a.summary || a.content || '').slice(0, 60));
      }
      if (aemLines.length > 0) parts.push('最近情绪记忆：\n' + aemLines.join('\n'));
    }
    if (chat && chat.messages && chat.messages.length > 0) {
      var recent = chat.messages.filter(function(m) { return m.role === 'user' || m.role === 'ai'; }).slice(-16);
      if (recent.length > 0) {
        var lines = [];
        for (var i2 = 0; i2 < recent.length; i2++) {
          var m = recent[i2];
          var role = m.role === 'user' ? '用户' : '暖伴';
          var text = (m.text || '').slice(0, 80).replace(/\n/g, ' ');
          lines.push(role + ': ' + text);
        }
        parts.push('最近对话：\n' + lines.join('\n'));
      }
    }
    return parts.join('\n\n');
  }

  function syncProjectConfigToBackend(updateChatTime, projectId, chatId) {
    var store = AppCore.getStore();
    var context = resolveSyncOwner(projectId, chatId);
    if (!context) return;
    var proj = context.project;
    var chat = context.chat;
    if (proj.id === 'claude-code-test' || proj.runtime === 'agent-gateway' || proj.id === 'codex-code-test' || proj.runtime === 'codex-gateway') return;
    var cfg = (context.explicit ? proj.apiConfig : getActiveApiConfig()) || {};
    var apiKey = cfg.apiKey || (context.explicit ? '' : store.apiKey || '');
    var endpoint = cfg.endpoint || (context.explicit ? '' : store.apiEndpoint || 'https://api.deepseek.com/v1/chat/completions');
    var enabledVal = cfg.enabled !== false;
    var ais = chat && chat.aiSettings ? chat.aiSettings : (context.explicit ? {} : getActiveChatAiSettings());
    var config = {
      apiKey: apiKey, endpoint: endpoint, model: cfg.model || 'deepseek-chat',
      enabled: enabledVal,
      aiName: context.explicit ? (proj.aiName || store.aiName || 'warmbuddy') : getAIName(),
      _chatId: chat ? chat.id : '',
      systemPrompt: proj.preference || '',
      chatSummary: buildChatContextSummary(proj.id, chat && chat.id),
      coreOverview: (function() {
        if (typeof MemoryModule !== 'undefined' && MemoryModule.getCoreOverview) {
          var co = MemoryModule.getCoreOverview(proj.id);
          if (co && co.text) return co.text;
        }
        return (proj.coreOverview && proj.coreOverview.text) || '';
      })(),
      timezoneOffset: -(new Date().getTimezoneOffset()),
      _windowSettings: {
        autoWeather: ais.autoWeather || false,
        webSearch: ais.webSearch || false
      },
      weatherText: (store.weather && store.weather.text) ? store.weather.text : '',
      _userStatus: proj._userStatus || ''
    };
    if (updateChatTime) {
      config.lastUserMessageTime = new Date().toISOString();
      config.chatSummaryUpdatedAt = new Date().toISOString();
    }
    fetch(AppCore.BACKEND_URL + '/api/projects/sync-configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: proj.id, config: config })
    }).catch(function(e) { console.warn('[sync-config] Failed:', e.message); });
  }

  // ═══════════════════════════════════════════
  //  Message sync
  // ═══════════════════════════════════════════
  function syncCodexMessagesToBackend(projectId, chatId) {
    var store = AppCore.getStore();
    var project = store.projects.find(function(item) { return item.id === projectId; });
    var chat = project && project.chats.find(function(item) { return item.id === chatId; });
    if (!isCodexProject(project) || !chat || !Array.isArray(chat.messages)) return Promise.resolve();
    var pending = chat.messages.filter(function(message) {
      return (message.role === 'user' || message.role === 'ai' || message.role === 'assistant') &&
        message._codexRuntime === CODEX_RUNTIME && message._codexTurnId &&
        (!message._synced || message._syncDirty);
    });
    if (!pending.length) return Promise.resolve();
    var batches = [];
    for (var i = 0; i < pending.length; i += SYNC_BATCH_SIZE) batches.push(pending.slice(i, i + SYNC_BATCH_SIZE));
    var chain = Promise.resolve();
    batches.forEach(function(batch) {
      chain = chain.then(function() {
        var snapshots = batch.map(function(message) {
          var metadata = codexMetadata(message);
          return {
            message: message,
            id: message.id,
            role: message.role,
            text: message.text || '',
            createdAt: message.createdAt || new Date().toISOString(),
            version: Number.isInteger(message._codexVersion) ? message._codexVersion : 0,
            status: codexMessageStatus(message),
            updatedAt: message._codexUpdatedAt || message.createdAt || '',
            writerId: message._codexWriterId || '',
            tokenUsage: message._tokenUsage || 0,
            metadata: metadata,
            metadataJson: JSON.stringify(metadata)
          };
        });
        var rows = snapshots.map(function(snapshot) {
          var message = snapshot.message;
          return {
            project_id: projectId,
            window_id: chatId,
            message_id: snapshot.id,
            role: snapshot.role === 'ai' || snapshot.role === 'assistant' ? 'assistant' : 'user',
            content: snapshot.text,
            token_usage: snapshot.tokenUsage,
            created_at: snapshot.createdAt,
            metadata: snapshot.metadata
          };
        });
        return fetch(AppCore.BACKEND_URL + '/api/codex/sync-messages', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ receiptProfile: CODEX_RECEIPT_PROFILE, messages: rows })
        }).then(function(response) {
          return response.json().catch(function(error) {
            if (!response.ok) return {};
            throw error;
          }).then(function(data) {
            var accepted = data && Array.isArray(data.syncedMessageIds) ? data.syncedMessageIds : [];
            var changed = false;
            accepted.forEach(function(id) {
              var snapshot = snapshots.find(function(item) { return item.id === id; });
              var current = chat.messages.find(function(item) { return item.id === id; });
              if (!snapshot || !current) return;
              if (current.text !== snapshot.text || codexMessageStatus(current) !== snapshot.status ||
                  (Number.isInteger(current._codexVersion) ? current._codexVersion : 0) !== snapshot.version ||
                  (current._codexUpdatedAt || current.createdAt || '') !== snapshot.updatedAt ||
                  (current._codexWriterId || '') !== snapshot.writerId) return;
              var currentMetadata;
              try { currentMetadata = JSON.stringify(codexMetadata(current)); } catch (_) { return; }
              if (currentMetadata !== snapshot.metadataJson) return;
              current._synced = true;
              current._syncDirty = false;
              changed = true;
            });
            if (changed) AppCore.saveStore();
            if (!response.ok) throw new Error('HTTP ' + response.status);
          });
        });
      });
    });
    return chain.catch(function(error) {
      console.warn('[codex-sync] upload failed:', error.message);
      return false;
    });
  }

  function scheduleCodexMessageSync(projectId, chatId) {
    var owner = captureSyncOwner(projectId, chatId);
    if (!owner) return;
    scheduleOwnerSync('codex', 500, owner, function(capturedOwner) {
      syncCodexMessagesToBackend(capturedOwner.projectId, capturedOwner.chatId);
    });
  }

  function codexCloudMessageToLocal(row) {
    var metadata = row.metadata || {};
    var hasProfile = hasOwn(metadata, 'receiptProfile');
    var hasReceipts = hasOwn(metadata, 'receipts') && metadata.receipts !== undefined;
    if (hasProfile && metadata.receiptProfile !== CODEX_RECEIPT_PROFILE) {
      var unsupported = new Error('CODEX_RECEIPT_PROFILE_UNSUPPORTED');
      unsupported.code = 'CODEX_RECEIPT_PROFILE_UNSUPPORTED';
      throw unsupported;
    }
    if (hasProfile && !hasReceipts) {
      var missing = new Error('CODEX_RECEIPT_PROFILE_REQUIRES_RECEIPTS');
      missing.code = 'CODEX_RECEIPT_PROFILE_REQUIRES_RECEIPTS';
      throw missing;
    }
    var profile = hasProfile ? CODEX_RECEIPT_PROFILE : undefined;
    var receipts = hasReceipts ? normalizeCodexReceipts(metadata.receipts, profile) : undefined;
    var parts = getLocalTimestampParts(row.createdAt);
    var result = {
      id: row.messageId, role: row.role === 'assistant' ? 'ai' : 'user', text: row.content || '',
      date: parts.date, time: parts.time, createdAt: row.createdAt,
      _codexRuntime: CODEX_RUNTIME, _codexTurnId: metadata.turnId || row.messageId,
      _codexTurnStatus: CODEX_SYNC_STATUSES[metadata.turnStatus] ? metadata.turnStatus : 'unknown',
      _codexMessageIndex: Number.isInteger(metadata.messageIndex) ? metadata.messageIndex : 0,
      _codexUpdatedAt: metadata.updatedAt || row.createdAt,
      _codexVersion: Number.isInteger(metadata.version) ? metadata.version : 0,
      _codexWriterId: metadata.writerId || '', _synced: true, _syncDirty: false,
      _codexRemote: true
    };
    if (hasProfile) result._codexReceiptProfile = profile;
    if (hasReceipts) result._codexReceipts = receipts;
    return result;
  }

  function ensureCodexCloudChat(project, windowId) {
    var chat = project.chats.find(function(item) { return item.id === windowId; });
    if (chat) return chat;
    chat = {
      id: windowId, name: 'Codex Local · ' + String(windowId).slice(0, 20),
      aiSettings: { autoDateTime: true, autoWeather: false, aiVoice: false, webSearch: false },
      emailEnabled: false, enabledTools: [], customPromptRound: 0, customPromptStates: {},
      sharedMemoryIds: [], weeklyExports: [], artifacts: [], messages: [], chatTokens: 0,
      lastConversationDate: null, lastActiveDate: null, lastInteractionTime: null,
      _messageCount: 0, _lastSummaryIdx: 0, _sharedMemoryLoaded: true
    };
    project.chats.push(chat);
    return chat;
  }

  function mergeCodexNewMessage(chat, incoming, appendState) {
    var sameTurn = chat.messages.filter(function(message) {
      return message && message._codexTurnId === incoming._codexTurnId;
    });
    if (sameTurn.length > 0) {
      var targetIndex = chat.messages.length;
      for (var i = 0; i < chat.messages.length; i++) {
        if (chat.messages[i]._codexTurnId === incoming._codexTurnId &&
            Number(chat.messages[i]._codexMessageIndex || 0) > Number(incoming._codexMessageIndex || 0)) {
          targetIndex = i;
          break;
        }
      }
      if (targetIndex === chat.messages.length) {
        for (var j = chat.messages.length - 1; j >= 0; j--) {
          if (chat.messages[j]._codexTurnId === incoming._codexTurnId) {
            targetIndex = j + 1;
            break;
          }
        }
      }
      chat.messages.splice(targetIndex, 0, incoming);
      return;
    }
    var chatTime = (typeof ChatTimeModule !== 'undefined' && ChatTimeModule) ||
      (AppCore.getModule && AppCore.getModule('chatTime'));
    if (chatTime && chatTime.getTimeInfo && appendState && appendState.allTrusted) {
      var incomingInfo = chatTime.getTimeInfo(incoming);
      if (!appendState.lastInfo && incomingInfo) {
        chat.messages.push(incoming);
        appendState.lastInfo = incomingInfo;
        return;
      }
      if (appendState.lastInfo && incomingInfo && incomingInfo.sortValue >= appendState.lastInfo.sortValue) {
        chat.messages.push(incoming);
        appendState.lastInfo = incomingInfo;
        return;
      }
      appendState.allTrusted = false;
    }
    if (chatTime && chatTime.mergeNewMessages) chat.messages = chatTime.mergeNewMessages(chat.messages, [incoming]);
    else chat.messages.push(incoming);
  }

  function assertCodexReceiptSnapshotCompatible(existing, incoming) {
    if (!hasOwn(existing, '_codexReceiptProfile')) return;
    if (!hasOwn(incoming, '_codexReceiptProfile') || !hasOwn(incoming, '_codexReceipts') ||
        incoming._codexReceiptProfile !== existing._codexReceiptProfile) {
      var mismatch = new Error('CODEX_RECEIPT_PROFILE_SNAPSHOT_MISMATCH');
      mismatch.code = 'CODEX_RECEIPT_PROFILE_SNAPSHOT_MISMATCH';
      throw mismatch;
    }
  }

  function applyCodexCloudSnapshot(existing, incoming) {
    if (!hasOwn(incoming, '_codexReceiptProfile')) delete existing._codexReceiptProfile;
    if (!hasOwn(incoming, '_codexReceipts')) delete existing._codexReceipts;
    Object.assign(existing, incoming);
  }

  function mergeCodexCloudMessages(project, rows) {
    var changed = false;
    var chatTime = (typeof ChatTimeModule !== 'undefined' && ChatTimeModule) ||
      (AppCore.getModule && AppCore.getModule('chatTime'));
    var appendStates = Object.create(null);
    (rows || []).forEach(function(row) {
      if (row.projectId !== CODEX_PROJECT_ID || !row.windowId || !row.messageId) return;
      var incoming = codexCloudMessageToLocal(row);
      var chat = ensureCodexCloudChat(project, row.windowId);
      var appendState = appendStates[chat.id];
      if (!appendState) {
        var allTrusted = !!(chatTime && chatTime.getTimeInfo && chat.messages.every(function(message) {
          return message && message.contentType !== 'dateDivider' && chatTime.getTimeInfo(message);
        }));
        appendState = appendStates[chat.id] = {
          allTrusted: allTrusted,
          lastInfo: allTrusted && chat.messages.length ? chatTime.getTimeInfo(chat.messages[chat.messages.length - 1]) : null
        };
      }
      var existing = chat.messages.find(function(message) { return message.id === incoming.id; });
      if (existing) {
        assertCodexReceiptSnapshotCompatible(existing, incoming);
        if (!isNewerCodexRow(existing, incoming)) return;
        var wasLocal = existing._codexLocalDevice === true;
        applyCodexCloudSnapshot(existing, incoming);
        if (wasLocal && incoming._codexTurnStatus === 'running') existing._codexLocalDevice = true;
      } else {
        mergeCodexNewMessage(chat, incoming, appendState);
      }
      chat._messageCount = chat.messages.length;
      changed = true;
    });
    if (changed) {
      AppCore.saveStore();
      var store = AppCore.getStore();
      if (store.activeProject === project.id && typeof renderChatMessages === 'function') renderChatMessages(true);
    }
    return changed;
  }

  async function pullCodexConversationMessages(projectId) {
    var store = AppCore.getStore();
    var project = store.projects.find(function(item) { return item.id === projectId; });
    if (!isCodexProject(project)) return { complete: true, rows: 0 };
    var cursor = '';
    var rowsSeen = 0;
    var complete = false;
    for (var page = 0; page < CODEX_PULL_MAX_PAGES; page++) {
      var url = AppCore.BACKEND_URL + '/api/codex/conversation-messages?projectId=' + encodeURIComponent(CODEX_PROJECT_ID) +
        '&receiptProfile=' + encodeURIComponent(CODEX_RECEIPT_PROFILE) + '&limit=100';
      if (cursor) url += '&cursor=' + encodeURIComponent(cursor);
      var response = await fetch(url);
      if (!response.ok) throw new Error('HTTP ' + response.status);
      var data = await response.json();
      var rows = Array.isArray(data.messages) ? data.messages : [];
      mergeCodexCloudMessages(project, rows);
      rowsSeen += rows.length;
      if (!data.nextCursor || rows.length === 0) { complete = true; break; }
      if (String(data.nextCursor) === cursor) throw new Error('CODEX_SYNC_INVALID_CURSOR');
      cursor = String(data.nextCursor);
    }
    if (!complete) console.warn('[codex-sync] conversation pagination reached its safety bound before completion');
    return { complete: complete, rows: rowsSeen };
  }

  function syncMessagesToBackend(projectId, chatId) {
    var store = AppCore.getStore();
    var context = resolveSyncOwner(projectId, chatId);
    if (!context) return;
    var proj = context.project;
    var chat = context.chat;
    if (!chat || !chat.messages) return;
    if (isCodexProject(proj)) return syncCodexMessagesToBackend(proj.id, chat.id);
    var unsynced = [];
    for (var i = 0; i < chat.messages.length; i++) {
      var m = chat.messages[i];
      if (m._synced || !m.id) continue;
      if (m.role !== 'user' && m.role !== 'ai') continue;
      if (m._isHandoffNote) continue;
      unsynced.push({
        project_id: proj.id,
        window_id: chat.id,
        message_id: m.id,
        role: m.role === 'ai' ? 'assistant' : 'user',
        content: m.text || '',
        token_usage: m._tokenUsage || 0,
        created_at: m.createdAt || new Date().toISOString(),
        metadata: { contentType: m.contentType || '' }
      });
    }
    if (unsynced.length === 0) return;
    var totalSynced = 0;
    function sendBatch(idx) {
      if (idx >= unsynced.length) {
        if (totalSynced > 0) {
          console.log('[sync-msgs] Synced ' + totalSynced + ' messages (batched)');
          AppCore.saveStore();
        }
        return;
      }
      var batch = unsynced.slice(idx, idx + SYNC_BATCH_SIZE);
      fetch(AppCore.BACKEND_URL + '/api/sync-messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ messages: batch })
      }).then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.synced > 0) {
            totalSynced += data.synced;
            var confirmedIds = Array.isArray(data.syncedMessageIds) ? data.syncedMessageIds : null;
            for (var j = 0; j < batch.length; j++) {
              if (confirmedIds && confirmedIds.indexOf(batch[j].message_id) < 0) continue;
              var msg = chat.messages.find(function(m2) { return m2.id === batch[j].message_id; });
              if (msg) msg._synced = true;
            }
          }
          sendBatch(idx + SYNC_BATCH_SIZE);
        })
        .catch(function(e) {
          console.warn('[sync-msgs] Batch failed (' + (idx / SYNC_BATCH_SIZE + 1) + '), retrying next round');
        });
    }
    sendBatch(0);
  }

  function scheduleMessageSync(projectId, chatId) {
    var owner = captureSyncOwner(projectId, chatId);
    if (!owner) return;
    scheduleOwnerSync('normal', 2000, owner, function(capturedOwner) {
      syncMessagesToBackend(capturedOwner.projectId, capturedOwner.chatId);
    });
  }

  function getLocalTimestampParts(isoString) {
    var d = new Date(isoString);
    if (isNaN(d.getTime())) return { date: '', time: '' };
    return {
      date: d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'),
      time: String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0')
    };
  }

  function cloudMessageToLocal(row) {
    var metadata = row.metadata || {};
    var parts = getLocalTimestampParts(row.createdAt);
    var role = row.role === 'assistant' ? 'ai' : (row.role || 'system');
    return {
      id: row.messageId,
      role: role,
      text: row.content || '',
      date: parts.date,
      time: parts.time,
      createdAt: row.createdAt,
      _proactive: !!metadata.proactive,
      _todoWake: metadata.action_type === 'todo_wake',
      _desireType: metadata.drive_key || '',
      contentType: metadata.content_type || metadata.contentType || '',
      _synced: true,
      _proactiveMessageId: row.messageId
    };
  }

  function findExistingCloudMessage(chat, localMessage) {
    var exact = chat.messages.find(function(m) { return m.id === localMessage.id; });
    if (exact) return exact;
    // Reconcile bubbles created by older builds, whose IDs were generated during polling.
    return chat.messages.find(function(m) {
      var legacySystemNotice = m.role === 'system' && localMessage.role === 'system';
      return (m._proactive || legacySystemNotice) && m.role === localMessage.role &&
        (m.text || '') === localMessage.text &&
        (!localMessage.time || (m.time || '').indexOf(localMessage.time) >= 0);
    }) || null;
  }

  function mergeCloudMessages(proj, rows) {
    var store = AppCore.getStore();
    var changed = false;
    var chatTime = (typeof ChatTimeModule !== 'undefined' && ChatTimeModule) ||
      (AppCore.getModule && AppCore.getModule('chatTime'));
    (rows || []).forEach(function(row) {
      var localMessage = cloudMessageToLocal(row);
      var chat = proj.chats.find(function(c) { return c.id === row.windowId; });
      if (!chat) chat = proj.chats[proj.chats.length - 1];
      if (!chat || !localMessage.id) return;
      var existing = findExistingCloudMessage(chat, localMessage);
      if (existing) {
        var needsUpdate = existing.id !== localMessage.id || existing.role !== localMessage.role ||
          existing.text !== localMessage.text || existing.createdAt !== localMessage.createdAt ||
          existing._synced !== true;
        if (needsUpdate) {
          Object.assign(existing, localMessage);
          changed = true;
        }
      } else {
        chat.messages = chatTime && chatTime.mergeNewMessages
          ? chatTime.mergeNewMessages(chat.messages, [localMessage])
          : chat.messages.concat([localMessage]);
        changed = true;
      }
    });
    if (changed) {
      AppCore.saveStore();
      if (proj.id === store.activeProject && typeof renderChatMessages === 'function') renderChatMessages(true);
    }
    return changed;
  }

  function pullChatMessages(projectId) {
    if (!projectId) return Promise.resolve();
    var store = AppCore.getStore();
    var proj = store.projects.find(function(p) { return p.id === projectId; });
    if (!proj) return Promise.resolve();
    if (isCodexProject(proj)) return pullCodexConversationMessages(projectId).catch(function(e) {
      console.warn('[codex-sync] conversation read failed:', e.message);
    });
    var targetChatId = projectId === store.activeProject
      ? store.activeChat
      : (proj._lastActiveChat || (proj.chats.length ? proj.chats[proj.chats.length - 1].id : ''));
    var since = proj._lastChatMessagePoll || '';
    var querySince = since;
    if (since) {
      var sinceDate = new Date(since);
      if (!isNaN(sinceDate.getTime())) querySince = new Date(sinceDate.getTime() - 1000).toISOString();
    }
    var url = AppCore.BACKEND_URL + '/api/chat-messages?projectId=' + encodeURIComponent(projectId);
    if (targetChatId) url += '&targetWindowId=' + encodeURIComponent(targetChatId);
    if (querySince) url += '&since=' + encodeURIComponent(querySince);
    return fetch(url).then(function(r) { return r.json(); }).then(function(data) {
      var rows = data.messages || [];
      mergeCloudMessages(proj, rows);
      var maxCreatedAt = rows.reduce(function(max, row) {
        return row.createdAt && row.createdAt > max ? row.createdAt : max;
      }, since || '');
      if (maxCreatedAt) proj._lastChatMessagePoll = maxCreatedAt;
      if (rows.length) AppCore.saveStore();
    }).catch(function(e) {
      console.warn('[pull-chat-messages] Failed:', e.message);
    });
  }

  // ═══════════════════════════════════════════
  //  Project state reconciliation
  // ═══════════════════════════════════════════
  async function pullAllProjectEnabledStates() {
    var store = AppCore.getStore();
    try {
      var resp = await fetch(AppCore.BACKEND_URL + '/api/projects/configs');
      var data = await resp.json();
      if (data.configs) {
        for (var i = 0; i < store.projects.length; i++) {
          var proj = store.projects[i];
          var backendCfg = data.configs[proj.id];
          if (backendCfg) {
            if (!proj.apiConfig) proj.apiConfig = {};
            proj.apiConfig.enabled = backendCfg.enabled;
          }
        }
      }
    } catch (e) {
      console.warn('[pull] Failed to pull project configs:', e.message);
    }
  }

  async function reconcileFromBackend() {
    var store = AppCore.getStore();
    var proj = getActiveProject();
    if (!proj) return;
    var statusChanged = false;
    try {
      var resp = await fetch(AppCore.BACKEND_URL + '/api/projects/sync-configs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: proj.id })
      });
      var data = await resp.json();
      if (data.config && data.config.enabled !== undefined) {
        if (!proj.apiConfig) proj.apiConfig = {};
        proj.apiConfig.enabled = data.config.enabled;
      }
      if (data.config && data.config._desireState) {
        var backendDS = data.config._desireState;
        if (!proj.desireSystem) {
          proj.desireSystem = {
            drives: { resonance: 0, exploration: 0, possession: 0, guardianship: 0, intimacy: 0, confirmation: 0, devotion: 0 },
            driveHistory: [], pendingActions: [], actionHistory: []
          };
        }
        if (backendDS.drives) {
          var mergedDrives = {};
          var keys = Object.keys(proj.desireSystem.drives);
          for (var k = 0; k < keys.length; k++) { mergedDrives[keys[k]] = proj.desireSystem.drives[keys[k]]; }
          var bdKeys = Object.keys(backendDS.drives);
          for (var k2 = 0; k2 < bdKeys.length; k2++) { mergedDrives[bdKeys[k2]] = backendDS.drives[bdKeys[k2]]; }
          proj.desireSystem.drives = mergedDrives;
        }
        if (backendDS.lastCheck) {
          proj.desireSystem.lastPassiveCheck = backendDS.lastCheck;
        }
        console.log('[reconcile] Desire state reconciled from backend:', JSON.stringify(proj.desireSystem.drives));
      }
      if (data.config && data.config._userStatus !== undefined && !proj._userStatus) {
        proj._userStatus = data.config._userStatus;
      }
      if (data.config && data.config._aiStatus !== undefined) {
        if (proj._aiStatus !== data.config._aiStatus) {
          proj._aiStatus = data.config._aiStatus;
          proj._aiStatusChanged = true;
          statusChanged = true;
        }
      }
      if (statusChanged) {
        AppCore.saveStore();
        if (typeof renderChatMessages === 'function') renderChatMessages(true);
      }
      pollSystemEvents();
      store.projects.forEach(function(project) { pullChatMessages(project.id); });
      pollCloudData(proj.id);
      fetchTodosFromBackend(proj.id);
    } catch (e) {
      console.warn('[reconcile] Failed:', e.message);
    }
  }

  // ═══════════════════════════════════════════
  //  Cloud polling
  // ═══════════════════════════════════════════
  function pollCloudData(projectId) {
    var diaryModule = AppCore.getModule('diary');
    if (diaryModule && diaryModule.syncPending) diaryModule.syncPending();
    if (!projectId) return;
    var store = AppCore.getStore();
    pullChatMessages(projectId);
    // Litter thoughts
    fetch(AppCore.BACKEND_URL + '/api/litter-thoughts?projectId=' + encodeURIComponent(projectId))
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.thoughts && data.thoughts.length) {
          var merged = false;
          for (var i = 0; i < data.thoughts.length; i++) {
            var t = data.thoughts[i];
            if (!store.litterThoughts.find(function(lt) { return lt.id === t.id; })
              && (!store._dismissedLitterIds || store._dismissedLitterIds.indexOf(t.id) === -1)) {
              store.litterThoughts.unshift({
                id: t.id, content: t.content, date: t.date, time: t.time,
                sourceChatId: t.chatId, sourceWindow: t.sourceWindow, _proactive: t.proactive
              });
              merged = true;
            }
          }
          if (merged) { store.litterThoughts.sort(function(a, b) { return (b.date || '').localeCompare(a.date || ''); }); AppCore.saveStore(); }
        }
      }).catch(function() {});
    // Diary entries
    fetch(AppCore.BACKEND_URL + '/api/diary-entries?projectId=' + encodeURIComponent(projectId))
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.entries && data.entries.length) {
          var merged2 = false;
          for (var j = 0; j < data.entries.length; j++) {
            var e = data.entries[j];
            if (!store.diaries.find(function(d) { return d.id === e.id; })) {
              store.diaries.unshift({
                id: e.id, date: e.date, time: e.time, title: e.title,
                content: e.content, mood: e.mood, author: e.author,
                replies: e.replies || [], sourceChatId: e.chatId || '', sourceProjectId: e.projectId || projectId,
                visibilityMode: e.visibilityMode || 'selected', visibleChatIds: e.visibleChatIds || [],
                _proactive: e.proactive, createdAt: e.createdAt
              });
              merged2 = true;
            }
          }
          if (merged2) { store.diaries.sort(function(a, b) { return (b.date || '').localeCompare(a.date || ''); }); AppCore.saveStore(); }
        }
      }).catch(function() {});
    pullDiaryDeliveries(projectId, store.activeChat);
  }

  function pullDiaryDeliveries(projectId, chatId) {
    if (!projectId || !chatId) return Promise.resolve();
    var store = AppCore.getStore();
    if (!Array.isArray(store.diaryDeliveries)) store.diaryDeliveries = [];
    return fetch(AppCore.BACKEND_URL + '/api/diary-deliveries?targetProjectId=' + encodeURIComponent(projectId) + '&targetChatId=' + encodeURIComponent(chatId))
      .then(function(r) { return r.json(); })
      .then(function(data) {
        (data.deliveries || []).forEach(function(raw) {
          var d = { id: raw.id, diaryId: raw.diaryId || raw.diary_id, targetProjectId: raw.targetProjectId || raw.target_project_id, targetChatId: raw.targetChatId || raw.target_chat_id,
            deliveryType: raw.deliveryType || raw.delivery_type, status: raw.status, createdAt: raw.createdAt || raw.created_at, consumedAt: raw.consumedAt || raw.consumed_at };
          if (raw.diary && !store.diaries.some(function(x) { return x.id === raw.diary.id; })) {
            store.diaries.unshift({ id: raw.diary.id, date: raw.diary.date, time: raw.diary.time, title: raw.diary.title,
              content: raw.diary.content, mood: raw.diary.mood, author: raw.diary.author, sourceChatId: raw.diary.chatId || '', sourceProjectId: raw.diary.projectId || '',
              visibilityMode: raw.diary.visibilityMode || 'selected', visibleChatIds: raw.diary.visibleChatIds || [], replies: raw.diary.replies || [], createdAt: raw.diary.createdAt });
          }
          var old = store.diaryDeliveries.filter(function(x) { return x.id === d.id; })[0];
          if (old) { old.status = d.status; old.consumedAt = d.consumedAt; }
          else store.diaryDeliveries.push({ id: d.id, diaryId: d.diaryId, targetProjectId: d.targetProjectId, targetChatId: d.targetChatId,
            deliveryType: d.deliveryType, status: d.status, createdAt: d.createdAt, consumedAt: d.consumedAt });
        });
        AppCore.saveStore();
      }).catch(function() {});
  }

  // ═══════════════════════════════════════════
  //  Desire state sync
  // ═══════════════════════════════════════════
  async function syncDesireStateToBackend(force) {
    var store = AppCore.getStore();
    var proj = getActiveProject(); if (!proj || !proj.desireSystem) return;
    var ds = proj.desireSystem;
    var chat = getActiveChatObj();
    try {
      var since = store._lastEventPoll || '';
      var resp = await fetch(AppCore.BACKEND_URL + '/api/system-events?projectId=' + encodeURIComponent(proj.id) + '&since=' + encodeURIComponent(since));
      var data = await resp.json();
      if (data.events && data.events.length) {
        for (var i = 0; i < data.events.length; i++) {
          var evt = data.events[i];
          if (evt.driveKey && evt.postDecayValue !== undefined && evt.postDecayValue !== null && proj.desireSystem && proj.desireSystem.drives) {
            if (proj.desireSystem.drives[evt.driveKey] > evt.postDecayValue) {
              console.log('[sync-desire] Applying post-decay before sync:', evt.driveKey, proj.desireSystem.drives[evt.driveKey], '→', evt.postDecayValue);
              proj.desireSystem.drives[evt.driveKey] = evt.postDecayValue;
            }
          }
        }
      }
    } catch (e) { /* non-critical */ }

    var syncDrives = {};
    for (var dk in ds.drives) { if (dk !== 'confirmation') syncDrives[dk] = ds.drives[dk]; }
    var desireState = { drives: syncDrives, lastCheck: ds.lastPassiveCheck };
    if (ds._frontendTriggerTime) {
      desireState._frontendTriggerTime = ds._frontendTriggerTime;
      desireState._frontendTriggerDrive = ds._frontendTriggerDrive;
    }
    fetch(AppCore.BACKEND_URL + '/api/projects/sync-configs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: proj.id, config: { _desireState: desireState, _chatId: chat ? chat.id : '' } })
    }).then(function(r) {
      if (ds._justTriggered) { ds._justTriggered = false; AppCore.saveStore(); }
    }).catch(function(e) { console.warn('[sync-desire] Failed:', e.message); });
  }

  // ═══════════════════════════════════════════
  //  System events polling
  // ═══════════════════════════════════════════
  function pollSystemEvents() {
    var store = AppCore.getStore();
    if (!store.projects.length) return;
    var activeProj = getActiveProject();
    var activeChanged = false;
    var projects = store.projects.filter(function(proj) { return !proj._eventPollInFlight; });
    var pending = projects.length;
    if (!pending) return;

    function processEvents(proj, events) {
      if (!Array.isArray(proj._processedEventIds)) proj._processedEventIds = [];
      for (var i = 0; i < events.length; i++) {
        var evt = events[i];
        if (evt.id && proj._processedEventIds.indexOf(String(evt.id)) >= 0) continue;
        if (evt.id) {
          proj._processedEventIds.push(String(evt.id));
          if (proj._processedEventIds.length > 500) proj._processedEventIds.shift();
        }
        var chat = proj.chats.find(function(c) { return c.id === evt.chatId; });
        if (!chat) chat = proj.chats[proj.chats.length - 1];
        if (evt.type === 'todo') {
          if (evt.todoTitle && evt.todoId) {
            if (!store.todos.find(function(t) { return t.id === evt.todoId; })) {
              store.todos.unshift({ id: evt.todoId, text: evt.todoTitle, done: false, time: evt.timestamp, type: 'short', creator: 'ai', chatId: evt.chatId || '', createdAt: evt.timestamp, projectId: proj.id });
              AppCore.saveStore();
            }
          } else if (evt.content) {
            var todoMatch = evt.content.match(/\[\[TODO:([^\]|]+)(?:\|([^\]]+))?\]\]/);
            if (todoMatch) {
              var newId = 't' + AppCore.gid('');
              store.todos.unshift({ id: newId, text: todoMatch[1].trim(), done: false, time: todoMatch[2] || '--:--', type: 'short', creator: 'ai', chatId: evt.chatId || '', createdAt: evt.timestamp, projectId: proj.id });
              AppCore.saveStore();
            }
          }
        } else if (evt.type === 'litter') {
          if (evt.content) {
            var litterText = evt.content.replace(/^LITTER:\s*/i, '').trim();
            if (litterText) {
              if (!store.litterThoughts.some(function(lt) { return lt._eventId === evt.id; })) {
                store.litterThoughts.unshift({ id: 'lt' + AppCore.gid(''), content: litterText, date: evt.timestamp.slice(0, 10), time: toLocalDisplayTime(evt.timestamp), sourceChatId: evt.chatId || '', sourceWindow: chat ? chat.name || '' : '', _proactive: true, _eventId: evt.id });
              }
            }
          }
        } else if (evt.type === 'diary') {
        } else if (evt.type === 'todo_wake') {
          if (evt.todoId) {
            var todo = store.todos.find(function(t2) { return t2.id === evt.todoId; });
            if (todo) { todo.triggered = true; AppCore.saveStore(); }
          }
        } else if (evt.type === 'status' || evt.type === 'ai_status_change') {
          if (evt.content) {
            proj._aiStatus = evt.content;
            proj._aiStatusChanged = true;
            AppCore.saveStore();
          }
        }
        if (evt.driveKey && evt.postDecayValue !== undefined && evt.postDecayValue !== null && proj.desireSystem && proj.desireSystem.drives) {
          proj.desireSystem.drives[evt.driveKey] = evt.postDecayValue;
        }
        if (proj === activeProj) activeChanged = true;
      }
    }

    for (var pi = 0; pi < projects.length; pi++) {
      (function(proj) {
        proj._eventPollInFlight = true;
        if (!proj._lastEventPoll) {
          proj._lastEventPoll = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
        }
        var since = proj._lastEventPoll;
        var fetchedEvents = [];
        var pollSucceeded = false;
        fetch(AppCore.BACKEND_URL + '/api/system-events?projectId=' + encodeURIComponent(proj.id) + '&since=' + encodeURIComponent(since))
          .then(function(r) { return r.json(); })
          .then(function(data) {
            pollSucceeded = true;
            fetchedEvents = data.events || [];
            if (fetchedEvents.length) processEvents(proj, fetchedEvents);
            pullChatMessages(proj.id);
          }).catch(function() {})
          .finally(function() {
            proj._eventPollInFlight = false;
            if (pollSucceeded) {
              var maxTimestamp = fetchedEvents.reduce(function(max, evt) {
                return evt.timestamp && evt.timestamp > max ? evt.timestamp : max;
              }, '');
              var cursorTime = maxTimestamp ? new Date(maxTimestamp).getTime() : Date.now();
              proj._lastEventPoll = new Date(cursorTime - 1000).toISOString();
            }
            pending--;
            if (pending === 0) {
              AppCore.saveStore();
              if (activeChanged && typeof renderChatMessages === 'function') renderChatMessages();
            }
          });
      })(store.projects[pi]);
    }
  }

  // ═══════════════════════════════════════════
  //  Init
  // ═══════════════════════════════════════════
  function init() {
    console.log('[SyncModule] ✅ initialized');
    // Timers are set up by init() in index.html (called after AppCore.init)
    // This module only provides the functions; the calling code manages intervals.
  }

  // ═══════════════════════════════════════════
  //  Public API
  // ═══════════════════════════════════════════
  return {
    init: init,

    syncTodosToBackend: syncTodosToBackend,
    fetchTodosFromBackend: fetchTodosFromBackend,
    buildChatContextSummary: buildChatContextSummary,
    syncProjectConfigToBackend: syncProjectConfigToBackend,
    syncMessagesToBackend: syncMessagesToBackend,
    scheduleMessageSync: scheduleMessageSync,
    syncCodexMessagesToBackend: syncCodexMessagesToBackend,
    scheduleCodexMessageSync: scheduleCodexMessageSync,
    pullCodexConversationMessages: pullCodexConversationMessages,
    mergeCodexCloudMessages: mergeCodexCloudMessages,
    normalizeCodexReceipts: normalizeCodexReceipts,
    pullChatMessages: pullChatMessages,
    pullAllProjectEnabledStates: pullAllProjectEnabledStates,
    reconcileFromBackend: reconcileFromBackend,
    pollCloudData: pollCloudData,
    pullDiaryDeliveries: pullDiaryDeliveries,
    syncDesireStateToBackend: syncDesireStateToBackend,
    pollSystemEvents: pollSystemEvents
  };
})();

// Register with AppCore
AppCore.register('sync', SyncModule);

/**
 * WarmBuddy Backup Module
 * ── Data export/import (full backup + memory JSON) ──
 */

var BackupModule = (function() {
  'use strict';

  function isCodexSidecarKey(key) {
    var value = String(key || '');
    return (typeof CodexModule !== 'undefined' && CodexModule.isCodexSidecarKey && CodexModule.isCodexSidecarKey(value)) ||
      value.indexOf('codex-session-v1:') === 0 || value.indexOf('codex-pending-disconnect-v1:') === 0;
  }

  function isBackupDataKey(key) {
    return !!key && !isCodexSidecarKey(key) && (key.startsWith('warmbuddy-') || key === 'userLocation');
  }

  // ── Local helpers ──

  function getChatObjById(cid) {
    var store = AppCore.getStore();
    for (var pi = 0; pi < store.projects.length; pi++) {
      var p = store.projects[pi];
      for (var ci = 0; ci < p.chats.length; ci++) {
        if (p.chats[ci].id === cid) return p.chats[ci];
      }
    }
    return null;
  }

  // ── Core export/import ──

  async function exportAllData() {
    if (typeof BackupSnapshotModule === 'undefined') {
      UIModule.toast('❌ 快照模块不可用，未生成导出文件');
      return { ok: false, error: { code: 'MODULE_UNAVAILABLE', message: '快照模块不可用' } };
    }
    var captured = await BackupSnapshotModule.capture();
    if (!captured.ok) {
      UIModule.toast('❌ 本机持久材料导出失败：' + captured.error.code);
      return captured;
    }
    var text;
    try {
      text = await BackupSnapshotModule.serialize(captured.snapshot);
    } catch (error) {
      UIModule.toast('❌ 快照编码失败：' + (error.code || 'ENCODING_FAILED'));
      return { ok: false, error: error };
    }
    var date = new Date().toISOString().slice(0, 10);
    var filename = 'warmbuddy_local_snapshot_' + date + '.wb-snapshot';
    var blob = new Blob([text], { type: 'application/x-warmbuddy-snapshot' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
    UIModule.toast('\u{1F4E5} 本机持久材料已导出，请妥善保存');
    return { ok: true, snapshot: captured.snapshot, text: text, filename: filename };
  }

  function importAllData() {
    console.log('[import] importAllData called');
    var input = document.createElement('input');
    input.type = 'file'; input.accept = '.wb-snapshot,.json';
    var completion = new Promise(function(resolve) {
      input.onchange = function(e) {
      var file = e.target.files[0];
      if (!file) { input.remove(); resolve({ ok: false, error: { code: 'NO_FILE', message: '未选择文件' } }); return; }
      console.log('[import] file selected:', file.name, file.size);
      var reader = new FileReader();
      reader.onload = async function(ev) {
        try {
          var inspected = await BackupSnapshotModule.inspect(ev.target.result);
          if (!inspected.ok) {
            showImportError(inspected.error);
            resolve(inspected);
            return;
          }
          showImportPreview(inspected);
          resolve(inspected);
        } catch (err) {
          var failure = { ok: false, error: { code: 'IMPORT_CHECK_FAILED', message: '导入检查失败' } };
          showImportError(failure.error);
          resolve(failure);
        }
      };
      reader.readAsText(file);
      input.remove();
      };
    });
    input.click();
    return completion;
  }

  async function executeImport() {
    UIModule.toast('此版本支持快照检查，配套恢复功能尚未开放');
    return { ok: false, error: { code: 'RESTORE_NOT_OPEN', message: '配套恢复功能尚未开放' } };
  }

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function listHtml(items, emptyText) {
    if (!items || !items.length) return escapeHtml(emptyText || '无');
    return '<ul>' + items.map(function(item) { return '<li>' + escapeHtml(item) + '</li>'; }).join('') + '</ul>';
  }

  function contentStateLabel(state) {
    var labels = {
      missing: '缺失',
      'null': '明确为 null',
      parsed: '可解析',
      'parse-failed': '解析失败',
      invalid: '状态无效'
    };
    return labels[state] || '未知状态';
  }

  function contentStateReason(state) {
    var reasons = {
      missing: '未找到该 Store 记录',
      'null': '存储值明确为 null',
      parsed: '内容可解析为 JSON',
      'parse-failed': '原始字符串无法解析为 JSON',
      invalid: '记录状态不符合快照格式',
      unknown: '未提供内容状态'
    };
    return reasons[state] || reasons.unknown;
  }

  function comparisonLabel(comparison) {
    if (comparison === 'same') return '两份内容一致。';
    if (comparison === 'different') return '两份内容不同。';
    return '两份材料暂无法比较。';
  }

  function showImportPreview(inspected) {
    var preview = inspected.preview;
    var body = '<div style="font-size:14px;color:var(--text);line-height:1.6;">';
    if (inspected.kind === 'snapshot') {
      var store = preview.store || {};
      var content = store.content || {};
      var localforageContent = content.localforage || 'unknown';
      var localStorageContent = content.localStorage || 'unknown';
      var anomalies = preview.anomalies || [];
      body += '<p>' + escapeHtml(preview.message) + '</p>';
      body += '<p>范围：' + escapeHtml(preview.scope) + '；cloudFetched=' + escapeHtml(preview.cloudFetched) + '。<br>持久条目：' + escapeHtml(preview.entryCount) + '。</p>';
      body += '<p>项目/缓存：' + listHtml(preview.projectLabels, '未解析到项目') + listHtml(preview.cacheProjectIds, '未发现 mm_cache 项目') + '</p>';
      body += '<p>双 Store：localforage=' + escapeHtml(store.localforage) + '，localStorage=' + escapeHtml(store.localStorage) + '；' +
        comparisonLabel(store.comparison) + '<br>' +
        '内容状态：localforage=' + escapeHtml(contentStateLabel(localforageContent)) + '（' + escapeHtml(contentStateReason(localforageContent)) + '）；' +
        'localStorage=' + escapeHtml(contentStateLabel(localStorageContent)) + '（' + escapeHtml(contentStateReason(localStorageContent)) + '）。<br>' +
        escapeHtml(store.readPriority) + '</p>';
      body += '<p>排除项：' + escapeHtml((preview.exclusions || []).length) + '。</p>';
      body += anomalies.length ? '<p>异常说明：</p>' + listHtml(anomalies, '无') : '<p>异常：无。</p>';
      body += '<p><strong>此版本支持快照检查，配套恢复功能尚未开放。</strong> 不会覆盖现有数据。</p>';
    } else {
      body += '<p>' + escapeHtml(preview.message) + '</p>';
      body += '<p>文件条目：' + escapeHtml(preview.entryCount) + '；键名：</p>' + listHtml(preview.keys, '无');
      body += '<p>此入口已收敛为只读预览；文件仍可保留用于后续恢复处理。</p>';
    }
    body += '</div>';
    UIModule.showModal(inspected.kind === 'snapshot' ? '本机快照检查' : '旧版备份预览', body, [
      { label: '关闭', cls: 'cancel', onclick: UIModule.closeModal }
    ]);
  }

  function showImportError(error) {
    var message = error && error.message ? error.message : '文件格式无效，请检查导入材料';
    UIModule.showModal('导入检查失败', '<p style="font-size:14px;color:var(--text);line-height:1.6;">' + escapeHtml(message) + '</p>', [
      { label: '关闭', cls: 'cancel', onclick: UIModule.closeModal }
    ]);
    UIModule.toast('❌ 导入检查失败（文件无效）：' + escapeHtml(error && error.code || 'INVALID_FILE'));
  }

  function clearAll() {
    var store = AppCore.getStore();
    UIModule.showModal('Clear All Data',
      '<p style="font-size:14px;color:var(--text);line-height:1.6;">确定要清除所有数据吗？此操作不可撤销。</p>',
      [
        { label: 'cancel', cls: 'cancel', onclick: UIModule.closeModal },
        { label: 'clear all', cls: 'confirm', onclick: function() {
          if (typeof CodexModule !== 'undefined' && CodexModule.invalidateAll) CodexModule.invalidateAll();
          localforage.keys().then(function(keys) {
            return Promise.all(keys.filter(isCodexSidecarKey).map(function(key) { return localforage.removeItem(key); }));
          }).catch(function() {});
          store.todos = [];
          store.litterThoughts = [];
          store.books = [];
          store.diaries = [];
          store.projects = [{
            id: 'p1', name: 'default', preference: '',
            apiConfig: { apiKey: '', endpoint: 'https://api.deepseek.com/v1/chat/completions', model: 'deepseek-chat', enabled: true },
            memories: [],
            chats: [{
              id: 'c1', name: 'default', sharedMemoryIds: [], weeklyExports: [],
              messages: [], chatTokens: 0, lastConversationDate: null, lastActiveDate: null, lastInteractionTime: null
            }]
          }];
          store.tokenUsage.used = 0;
          store.tokenUsage.history = [];
          store.activeProject = 'p1';
          store.activeChat = 'c1';
          AppCore.saveStore();
          store._importing = true;
          UIModule.closeModal();
          renderAll();
          UIModule.toast('All data cleared');
        }}
      ]
    );
  }

  // ── Memory JSON import ──

  function handleMemoryImport(event) {
    var file = event.target.files[0];
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function(e) {
      try {
        var data = JSON.parse(e.target.result);
        importMemoriesJSON(data);
      } catch (err) {
        UIModule.toast('Invalid JSON file');
      }
    };
    reader.readAsText(file);
    event.target.value = '';
  }

  function importMemoriesJSON(data) {
    var store = AppCore.getStore();
    var proj = AppCore.getActiveProject();
    if (!proj) return;
    var result = MemoryModule.importJSON(proj.id, data);

    if (result.added > 0 || result.updated > 0) {
      var cml = MemoryModule.getCML(proj.id);
      if (cml) {
        if (!proj.coreMemoryLayers) proj.coreMemoryLayers = { aiEmotionalMemories: [], userStarredMemories: [], diaryAndLitterbox: [] };
        proj.coreMemoryLayers.aiEmotionalMemories = cml.aiEmotionalMemories;
        proj.coreMemoryLayers.userStarredMemories = cml.userStarredMemories;
        proj.coreMemoryLayers.diaryAndLitterbox = cml.diaryAndLitterbox;
      }
    }

    if (result.total === 0) { UIModule.toast('No valid memories found in file'); return; }
    if (result.added === 0 && result.updated === 0) { UIModule.toast('No new memories to import (all duplicates)'); return; }
    UIModule.toast('已导入：新增 ' + result.added + '条、更新 ' + result.updated + '条、跳过 ' + result.skipped + '条');
    AppCore.saveStore();
    renderMemoryPanelBody();
  }

  // ── Weekly export ──

  function triggerExport(chatId, exportType) {
    var store = AppCore.getStore();
    var chat = getChatObjById(chatId);
    var proj = AppCore.getActiveProject();
    if (!chat) return;
    var wk = AppCore.weekLabel();
    var now = new Date();
    var tzOffset = '+08:00';
    var exportDateTime = now.getFullYear() + '-' +
      String(now.getMonth() + 1).padStart(2, '0') + '-' +
      String(now.getDate()).padStart(2, '0') + 'T' +
      String(now.getHours()).padStart(2, '0') + ':' +
      String(now.getMinutes()).padStart(2, '0') + ':' +
      String(now.getSeconds()).padStart(2, '0') + tzOffset;

    var cml = MemoryModule.getCML(proj.id);

    var exportData = {
      exportMeta: {
        exportedAt: exportDateTime,
        exportType: exportType,
        week: wk,
        windowId: chatId,
        chatId: chatId,
        projectId: store.activeProject,
        schemaVersion: '2.0'
      },
      aiEmotionalMemories: cml.aiEmotionalMemories || [],
      userStarredMemories: cml.userStarredMemories || [],
      diaryAndLitterbox: cml.diaryAndLitterbox || []
    };

    var jsonStr = JSON.stringify(exportData, null, 2);
    chat.weeklyExports.push({
      week: wk,
      date: AppCore.fmtDate().iso,
      exportDateTime: exportDateTime,
      type: exportType,
      aemCount: (cml.aiEmotionalMemories || []).length,
      usmCount: (cml.userStarredMemories || []).length,
      dlbCount: (cml.diaryAndLitterbox || []).length,
      jsonData: jsonStr
    });

    MemoryModule.save(proj.id);

    renderMemoryPanelBody();
    var label = exportType === 'weekly_auto' ? '每周自动导出' : '手动导出';
    UIModule.toast(label + '完成');
    AppCore.saveStore();
  }

  function checkWeeklyExport() {
    var chat = AppCore.getActiveChatObj();
    if (!chat) return;
    var currentWeek = AppCore.weekLabel();
    var today = new Date();
    var alreadyExported = chat.weeklyExports && chat.weeklyExports.some(function(e) {
      return e.week === currentWeek && e.type === 'weekly_auto';
    });
    if (alreadyExported) return;
    if (today.getDay() === 1 || !chat._lastAutoExportCheck) {
      triggerExport(chat.id, 'weekly_auto');
      chat._lastAutoExportCheck = today.toISOString();
    }
  }

  // ── Render ──

  function renderAll() {
    renderHome();
    renderProjectList();
    renderChatMessages();
    renderBookshelf();
    renderDiary();
  }

  // ═══════════════════════════════════════════
  //  Public API
  // ═══════════════════════════════════════════

  return {
    init: function() {},
    exportData: exportAllData,
    importData: importAllData,
    executeImport: executeImport,
    clearAll: clearAll,
    handleMemoryImport: handleMemoryImport,
    importMemoriesJSON: importMemoriesJSON,
    triggerExport: triggerExport,
    checkWeeklyExport: checkWeeklyExport,
    renderAll: renderAll
  };

})();

AppCore.register('backup', BackupModule);

/**
 * WarmBuddy Artifacts Module
 * ── File attachments, artifact extraction, inline viewing ──
 */

var ArtifactsModule = (function() {
  'use strict';

  // ── Module-private state ──
  var currentArtifactId = null;
  var _pendingFiles = [];

  // ═══════════════════════════════════════════
  //  Private: data URI to Blob
  // ═══════════════════════════════════════════

  function dataURItoBlob(dataURI, mimeType) {
    if (dataURI.startsWith('data:')) {
      var parts = dataURI.split(',');
      var byteStr = atob(parts[1]);
      var arr = new Uint8Array(byteStr.length);
      for (var i = 0; i < byteStr.length; i++) arr[i] = byteStr.charCodeAt(i);
      return new Blob([arr], { type: mimeType || 'application/octet-stream' });
    }
    return new Blob([dataURI], { type: mimeType || 'text/html' });
  }

  // ═══════════════════════════════════════════
  //  Private: remove a pending file from preview
  // ═══════════════════════════════════════════

  function removePendingFile(fid) {
    _pendingFiles = _pendingFiles.filter(function(f) { return f !== fid; });
    ArtifactsModule.renderPreview();
  }

  // ═══════════════════════════════════════════
  //  Public: handle file attach from input
  // ═══════════════════════════════════════════

  function handleChatFileAttach(event) {
    var files = event.target.files;
    if (!files || files.length === 0) { event.target.value = ''; return; }
    var chat = AppCore.getActiveChatObj();
    if (!chat) { UIModule.toast('请先打开一个对话'); event.target.value = ''; return; }
    if (!chat.artifacts) chat.artifacts = [];
    var processed = 0;
    for (var i = 0; i < files.length; i++) {
      var file = files[i];
      if (file.size > 5 * 1024 * 1024) { UIModule.toast('"' + file.name + '" 超过 5MB 限制，已跳过'); continue; }
      var reader = new FileReader();
      reader.onload = (function(f) {
        return function(e) {
          var content = e.target.result;
          var artifact = {
            id: 'art_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
            type: 'file',
            name: f.name,
            mimeType: f.type || 'application/octet-stream',
            content: content,
            size: f.size,
            source: 'user',
            sourceMsgId: null,
            createdAt: new Date().toISOString()
          };
          chat.artifacts.push(artifact);
          _pendingFiles.push(artifact.id);
          processed++;
          if (processed === files.length) {
            AppCore.saveStore();
            ArtifactsModule.renderPreview();
            UIModule.toast('已附加 ' + processed + ' 个文件');
          }
        };
      })(file);
      reader.readAsDataURL(file);
    }
    event.target.value = '';
  }

  // ═══════════════════════════════════════════
  //  Public: render file attachment preview
  // ═══════════════════════════════════════════

  function renderPreview() {
    var area = AppCore.$('fileAttachPreview');
    if (!area) return;
    if (_pendingFiles.length === 0) { area.innerHTML = ''; area.style.display = 'none'; return; }
    var chat = AppCore.getActiveChatObj();
    area.style.display = 'flex';
    area.innerHTML = _pendingFiles.map(function(fid) {
      var art = chat && chat.artifacts ? chat.artifacts.find(function(a) { return a.id === fid; }) : null;
      if (!art) return '';
      var isImg = art.mimeType && art.mimeType.startsWith('image/');
      return '<div class="file-attach-chip">' +
        (isImg ? '<img src="' + art.content + '" style="width:24px;height:24px;object-fit:cover;border-radius:4px;">' : '<span style="font-size:16px;">📎</span>') +
        '<span style="font-size:11px;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">' + AppCore.escapeHtml(art.name) + '</span>' +
        '<button data-action="removePendingFile" data-args="' + fid + '" style="background:none;border:none;cursor:pointer;font-size:12px;color:var(--text-lighter);">✕</button>' +
        '</div>';
    }).join('');
  }

  // ═══════════════════════════════════════════
  //  Public: inject file markers into text
  // ═══════════════════════════════════════════

  function injectMarkers(text) {
    if (_pendingFiles.length === 0) return text;
    var markers = _pendingFiles.map(function(fid) { return '[[FILE:' + fid + ']]'; }).join('');
    _pendingFiles = [];
    renderPreview();
    return text + markers;
  }

  // ═══════════════════════════════════════════
  //  Private: build artifact card HTML (safe, pre-built)
  // ═══════════════════════════════════════════

  function buildCardHtml(artifact) {
    if (artifact.type === 'html') {
      var displayName = AppCore.escapeHtml(artifact.name || 'HTML Card');
      var size = (typeof artifact.size === 'number') ? artifact.size : new Blob([artifact.content || '']).size;
      var sizeText = size > 1024 ? (size / 1024).toFixed(1) + ' KB' : size + ' B';
      // Minimal document-outline SVG icon (white, 20×20 viewport)
      var iconSvg = '<svg width="22" height="22" viewBox="0 0 20 20" fill="none" xmlns="http://www.w3.org/2000/svg">' +
        '<path d="M5.5 1.5H13L17.5 6V18.5H5.5V1.5Z" stroke="white" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<path d="M13 1.5V6H17.5" stroke="white" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>' +
        '<line x1="8" y1="10.5" x2="15" y2="10.5" stroke="white" stroke-width="1.2" stroke-linecap="round"/>' +
        '<line x1="8" y1="13.5" x2="15" y2="13.5" stroke="white" stroke-width="1.2" stroke-linecap="round"/>' +
        '<line x1="8" y1="16.5" x2="12" y2="16.5" stroke="white" stroke-width="1.2" stroke-linecap="round"/>' +
        '</svg>';
      return '<div class="artifact-card-inline" data-action="openArtifactById" data-args="' + artifact.id + '">' +
        '<div class="artifact-card-icon">' + iconSvg + '</div>' +
        '<div class="artifact-card-info">' +
          '<div class="artifact-card-title" title="' + displayName + '">' + displayName + '</div>' +
          '<div class="artifact-card-meta">HTML · ' + sizeText + '</div>' +
        '</div>' +
        '</div>';
    }
    return '';
  }

  // ═══════════════════════════════════════════
  //  Public: extract artifact markers → store artifacts + return placeholder-text
  //  Called at RENDER time (plan B). Uses ◙ART_n◙ placeholders that survive
  //  sanitizeDisplayText / escapeHtml, then replaced with card HTML afterwards.
  // ═══════════════════════════════════════════

  function sharedContextScan(text) {
    if (typeof ChatModule === 'undefined' || !ChatModule.scanDisplayContexts) {
      console.warn('[artifacts] shared display scanner unavailable; leaving artifact text unchanged');
      return null;
    }
    return ChatModule.scanDisplayContexts(text);
  }

  function extractFromText(text) {
    var cardMap = [];
    var chat = AppCore.getActiveChatObj();
    if (!chat) return { text: text, cards: [] };
    if (!chat.artifacts) chat.artifacts = [];

    var scan = sharedContextScan(String(text || ''));
    if (!scan) return { text: text, cards: [] };

    // First pass: find-or-create artifacts
    var matches = [];
    var savedNew = false;
    scan.artifactRanges.forEach(function(range) {
      var marker = text.slice(range.start, range.end);
      var header = marker.match(/^<!--\s*ARTIFACT_START:(html|file):([\s\S]*?)-->/i);
      if (!header) return;
      var type = header[1].toLowerCase();
      var name = header[2].trim();
      var content = marker.slice(header[0].length, -'<!--ARTIFACT_END-->'.length).trim();
      // Try to find existing artifact by matching content (idempotent)
      var existing = chat.artifacts.find(function(a) {
        return a.type === type && a.name === name && a.content.trim() === content;
      });
      if (existing) {
        matches.push(existing);
      } else {
        var id = 'art_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
        var artifact = {
          id: id, type: type, name: name,
          mimeType: type === 'html' ? 'text/html' : 'application/octet-stream',
          content: content,
          size: new Blob([content]).size,
          source: 'ai',
          sourceMsgId: null,
          createdAt: new Date().toISOString()
        };
        chat.artifacts.push(artifact);
        matches.push(artifact);
        savedNew = true;
      }
    });

    // Second pass: replace markers with placeholders
    var idx = 0;
    var replacements = [];
    scan.artifactRanges.forEach(function(range) {
      var art = matches[idx++];
      if (!art) return '';
      var placeholder = '◙ART_' + (cardMap.length) + '◙';
      cardMap.push({ placeholder: placeholder, cardHtml: buildCardHtml(art) });
      replacements.push({ start: range.start, end: range.end, value: placeholder });
    });
    var cleanedText = replaceRanges(text, replacements);

    // Third pass: normalize baked legacy cards (old `<div class="artifact-card-inline" onclick=...>` blocks).
    // The srcdoc attribute holds the raw HTML with all quotes escaped as `&quot;`,
    // so `srcdoc="[^"]*"` safely consumes it (and its inner `<div>`/`</div>`) without
    // tripping over the nested divs that broke the old non-greedy regex.
    var bakedRegex = /<div class="artifact-card-inline"\s+onclick="openArtifactById\('([^']+)'\)"[^>]*>\s*<iframe\b[^>]*srcdoc="[^"]*"[^>]*>\s*<\/iframe>[\s\S]*?<\/div>\s*<\/div>/g;
    cleanedText = cleanedText.replace(bakedRegex, function(full, artId) {
      var art = chat.artifacts.find(function(a) { return a.id === artId; });
      if (!art) { console.warn('[artifacts] 旧卡片引用的 artifact 缺失，已删除卡片:', artId); return ''; }
      var placeholder = '◙ART_' + (cardMap.length) + '◙';
      cardMap.push({ placeholder: placeholder, cardHtml: buildCardHtml(art) });
      return placeholder;
    });

    if (savedNew) AppCore.saveStore();
    return { text: cleanedText, cards: cardMap };
  }

  // ═══════════════════════════════════════════
  //  Public: check if AI is generating an artifact
  // ═══════════════════════════════════════════

  function isGeneratingArtifact(text) {
    var scan = sharedContextScan(String(text || ''));
    return !!scan && scan.incompleteArtifactRanges.length > 0;
  }

  // ═══════════════════════════════════════════
  //  Public: resolve [[FILE:xxx]] refs in text
  // ═══════════════════════════════════════════

  function resolveRefs(text, options) {
    if (!text) return text;
    options = options || {};
    var chat = AppCore.getActiveChatObj();
    var artifacts = chat ? (chat.artifacts || []) : [];
    if (artifacts.length === 0) return options.asPlaceholders ? { text: text, cards: [] } : text;
    var scan = sharedContextScan(String(text));
    if (!scan) return options.asPlaceholders ? { text: text, cards: [] } : text;
    var refs = [];
    var fileCards = [];
    var refRe = /\[\[FILE:([^\[\]]+)\]\]/gi;
    var match;
    while ((match = refRe.exec(scan.maskedText)) !== null) {
      var start = match.index;
      var end = start + match[0].length;
      if (scan.protectedRanges.some(function(range) { return start < range.end && end > range.start; })) continue;
      refs.push({ start: start, end: end, artId: match[1] });
    }
    var resolvedText = replaceRanges(text, refs.map(function(ref) {
      var artId = ref.artId;
      var art = artifacts.find(function(a) { return a.id === artId; });
      if (!art) return { start: ref.start, end: ref.end, value: text.slice(ref.start, ref.end) };
      var cardHtml;
      if (art.mimeType && art.mimeType.startsWith('image/')) {
        cardHtml = '<div class="artifact-msg-image" data-action="openArtifactById" data-args="' + art.id + '"><img src="' + art.content + '" style="max-width:200px;max-height:200px;border-radius:8px;cursor:pointer;" title="' + AppCore.escapeHtml(art.name) + '"><div style="font-size:10px;color:var(--text-lighter);margin-top:2px;">🖼 ' + AppCore.escapeHtml(art.name) + '</div></div>';
      } else {
        cardHtml = '<div class="artifact-msg-file" data-action="openArtifactById" data-args="' + art.id + '" style="display:inline-flex;align-items:center;gap:6px;padding:6px 10px;border:1px solid var(--border);border-radius:8px;cursor:pointer;background:var(--bg);margin:4px 0;">' +
          '<span style="font-size:18px;">📎</span>' +
          '<span style="font-size:11px;color:var(--text);">' + AppCore.escapeHtml(art.name) + '</span>' +
          '<span style="font-size:9px;color:var(--text-lighter);">' + (art.size > 1024 ? (art.size / 1024).toFixed(1) + 'KB' : art.size + 'B') + '</span>' +
          '</div>';
      }
      if (options.asPlaceholders) {
        var placeholder = '◙FILE_' + fileCards.length + '◙';
        fileCards.push({ placeholder: placeholder, cardHtml: cardHtml });
        return { start: ref.start, end: ref.end, value: placeholder };
      }
      return { start: ref.start, end: ref.end, value: cardHtml };
    }));
    return options.asPlaceholders ? { text: resolvedText, cards: fileCards } : resolvedText;
  }

  function replaceRanges(text, replacements) {
    var sorted = (replacements || []).slice().sort(function(a, b) { return a.start - b.start; });
    var result = '';
    var cursor = 0;
    sorted.forEach(function(replacement) {
      if (replacement.start < cursor) return;
      result += text.slice(cursor, replacement.start) + replacement.value;
      cursor = replacement.end;
    });
    return result + text.slice(cursor);
  }

  // ═══════════════════════════════════════════
  //  Public: open artifact viewer
  // ═══════════════════════════════════════════

  function openViewer(id) {
    var chat = AppCore.getActiveChatObj();
    var artifact = chat && chat.artifacts ? chat.artifacts.find(function(a) { return a.id === id; }) : null;
    if (!artifact) return;
    currentArtifactId = id;
    AppCore.$('artifactToolbarTitle').textContent = artifact.name || 'Artifact';
    AppCore.$('artifactFrame').style.display = 'none';
    AppCore.$('artifactImgWrap').style.display = 'none';
    AppCore.$('artifactFileInfo').style.display = 'none';
    if (artifact.type === 'html') {
      AppCore.$('artifactFrame').style.display = 'block';
      AppCore.$('artifactFrame').srcdoc = artifact.content;
    } else if (artifact.mimeType && artifact.mimeType.startsWith('image/')) {
      AppCore.$('artifactImgWrap').style.display = 'flex';
      AppCore.$('artifactImg').src = artifact.content;
    } else {
      AppCore.$('artifactFileInfo').style.display = 'flex';
      AppCore.$('artifactFileName').textContent = artifact.name;
      AppCore.$('artifactFileSize').textContent = artifact.size > 1024 ? (artifact.size / 1024).toFixed(1) + ' KB' : artifact.size + ' B';
    }
    AppCore.$('artifactOverlay').classList.add('show');
  }

  // ═══════════════════════════════════════════
  //  Public: close artifact viewer
  // ═══════════════════════════════════════════

  function closeViewer() {
    AppCore.$('artifactOverlay').classList.remove('show');
    AppCore.$('artifactFrame').srcdoc = '';
    currentArtifactId = null;
  }

  // ═══════════════════════════════════════════
  //  Public: download artifact
  // ═══════════════════════════════════════════

  function downloadArtifact() {
    var chat = AppCore.getActiveChatObj();
    var artifact = chat && chat.artifacts ? chat.artifacts.find(function(a) { return a.id === currentArtifactId; }) : null;
    if (!artifact) return;
    var blob = dataURItoBlob(artifact.content, artifact.mimeType);
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = artifact.name || 'artifact';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  // ═══════════════════════════════════════════
  //  Public: open artifact in new tab
  // ═══════════════════════════════════════════

  function openNewTab() {
    var chat = AppCore.getActiveChatObj();
    var artifact = chat && chat.artifacts ? chat.artifacts.find(function(a) { return a.id === currentArtifactId; }) : null;
    if (!artifact) return;
    var blob = dataURItoBlob(artifact.content, artifact.mimeType);
    var url = URL.createObjectURL(blob);
    window.open(url, '_blank');
  }

  // ═══════════════════════════════════════════
  //  Public: delete artifact
  // ═══════════════════════════════════════════

  function deleteArtifact(id) {
    var chat = AppCore.getActiveChatObj();
    if (!chat || !chat.artifacts) return;
    chat.artifacts = chat.artifacts.filter(function(a) { return a.id !== id; });
    AppCore.saveStore();
    if (currentMemoryTab === 'artifacts') renderMemoryPanelBody();
    if (currentArtifactId === id) ArtifactsModule.closeViewer();
    UIModule.toast('Artifact 已删除');
  }

  // ═══════════════════════════════════════════
  //  Init — event delegation for artifact actions
  // ═══════════════════════════════════════════

  function init() {
    document.addEventListener('click', function(event) {
      var target = event.target.closest('[data-action]');
      if (!target) return;
      var action = target.getAttribute('data-action');
      var args = target.getAttribute('data-args') || '';

      switch (action) {
        case 'openArtifactById':
          ArtifactsModule.openViewer(args);
          break;
        case 'removePendingFile':
          removePendingFile(args);
          break;
      }
    });

    console.log('[ArtifactsModule] ✅ initialized');
  }

  // ═══════════════════════════════════════════
  //  Public API
  // ═══════════════════════════════════════════

  return {
    init: init,
    injectMarkers: injectMarkers,
    extractFromText: extractFromText,
    resolveRefs: resolveRefs,
    isGeneratingArtifact: isGeneratingArtifact,
    openViewer: openViewer,
    closeViewer: closeViewer,
    download: downloadArtifact,
    openNewTab: openNewTab,
    deleteArtifact: deleteArtifact,
    renderPreview: renderPreview,
    handleChatFileAttach: handleChatFileAttach
  };
})();

AppCore.register('artifacts', ArtifactsModule);

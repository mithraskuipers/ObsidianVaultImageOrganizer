/*!
 * Obsidian Vault Image Organizer - core.js
 * --------------------------------
 * Shared foundation: constants, state, DOM/log/modal helpers, IndexedDB
 * persistence, vault selection, vault-wide indexing, reference parsing +
 * resolution, a vault-wide fuzzy image search (used when a reference is
 * broken so the Repair step can find the file wherever it actually lives),
 * and the safety guards that every write/delete in features.js must go
 * through:
 *
 *   - safeWriteMarkdown: backs up the note's current content before any
 *     write, and REFUSES the write outright if the new content is shorter
 *     or empty relative to the original. A markdown file is never destroyed.
 *   - safeDeleteImageFile: re-checks references immediately before deleting
 *     and only ever removes files with a recognised image extension.
 *
 * Everything is exposed on window.VO for features.js to consume.
 */
(function () {
  'use strict';

  // ===========================================================================
  // Constants
  // ===========================================================================
  var IMAGE_EXTENSIONS = ['.webp', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.bmp', '.avif', '.tif', '.tiff', '.heic', '.heif', '.ico'];
  var ATTACH_FOLDER = 'attachments';
  var BACKUP_FOLDER = '.vault-organizer-backups';
  var EXT_PATTERN = 'webp|png|jpe?g|gif|svg|bmp|avif|tiff?|heic|heif|ico';
  // Wiki embeds: group 1 = path/name, group 2 = optional |size or |alias suffix.
  var REGEX_WIKI = new RegExp('!\\[\\[([^\\]|#]+\\.(?:' + EXT_PATTERN + '))((?:[|#][^\\]]*)?)\\]\\]', 'gi');
  // Capture URLs and optional quoted Markdown titles without treating the
  // title text as part of the filename.
  var REGEX_STANDARD = new RegExp('!\\[([^\\]]*)\\]\\(\\s*(<[^>]+>|[^)]*?\\.(?:' + EXT_PATTERN + '))(?:\\s+(?:"[^"]*"|\'[^\']*\'))?\\s*\\)', 'gi');

  // ===========================================================================
  // State
  // ===========================================================================
  var state = {
    rootHandle: null,
    pendingHandle: null,
    mdFiles: [],            // {path, name, handle, dirPath, dirHandle}
    canvasFiles: [],        // .canvas files (can embed images by path)
    imageIndex: new Map(),  // lowercase filename -> [entry]
    pathIndex: new Map(),   // lowercase full path -> first entry
    exactPathIndex: new Map(), // exact path spelling -> entry
    pathCollisions: new Map(), // lowercase paths with case-only collisions
    allDirs: [],             // {name, handle, path, parentHandle, parentPath}
    indexWarnings: []        // folders that could not be enumerated
  };
  var activeOperationCount = 0;
  var operationButtonIds = ['btnRunAudit', 'btnScanRepairs', 'btnScanOrphans', 'btnScanDuplicates', 'btnScanEmptyFolders', 'btnApplyRepairs', 'btnDeleteOrphans', 'btnDeleteDuplicates', 'btnDeleteEmptyFolders', 'btnOrganize', 'orgRescan', 'orgBtnAgain', 'orgBtnRemoveNow'];
  function beginOperation() {
    if (activeOperationCount) return false;
    activeOperationCount++;
    operationButtonIds.forEach(function (id) { var b = $(id); if (b) b.disabled = true; });
    if (btnSelectVault) btnSelectVault.disabled = true;
    if (btnReconnect) btnReconnect.disabled = true;
    return true;
  }
  function endOperation() {
    activeOperationCount = Math.max(0, activeOperationCount - 1);
    if (activeOperationCount) return;
    operationButtonIds.forEach(function (id) { var b = $(id); if (b) b.disabled = false; });
    if (btnSelectVault) btnSelectVault.disabled = false;
    if (btnReconnect) btnReconnect.disabled = false;
    enableActionButtons(!!state.rootHandle);
  }

  // ===========================================================================
  // Tiny event hub. 'connected' fires when a vault becomes usable, 'pending'
  // when a previously used vault can be reconnected. A listener added after
  // the event already happened is called straight away.
  // ===========================================================================
  var listeners = {};
  function on(evt, fn) {
    (listeners[evt] = listeners[evt] || []).push(fn);
    if (evt === 'connected' && state.rootHandle) fn(state.rootHandle);
    if (evt === 'pending' && state.pendingHandle && !state.rootHandle) fn(state.pendingHandle);
  }
  function emit(evt, arg) {
    (listeners[evt] || []).forEach(function (fn) { fn(arg); });
  }

  // ===========================================================================
  // Small DOM helpers
  // ===========================================================================
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, html) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html !== undefined) n.innerHTML = html;
    return n;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function formatBytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / (1024 * 1024)).toFixed(2) + ' MB';
  }

  // ===========================================================================
  // Activity log
  // ===========================================================================
  var logCountEl = $('logCount');
  var logBodyEl = $('logBody');
  var logDrawerEl = $('logDrawer');
  var logToggleEl = $('logToggle');
  var logN = 0;
  function log(msg, level) {
    logN++;
    logCountEl.textContent = String(logN);
    var line = el('div', 'log-line log-' + (level || 'info'), escapeHtml(msg));
    logBodyEl.appendChild(line);
    logBodyEl.scrollTop = logBodyEl.scrollHeight;
  }
  logToggleEl.addEventListener('click', function () {
    var open = logDrawerEl.classList.toggle('open');
    logToggleEl.textContent = (open ? 'Hide activity log ' : 'Show activity log ');
    var span = document.createElement('span');
    span.id = 'logCount';
    span.textContent = String(logN);
    logToggleEl.appendChild(span);
    logCountEl = span;
  });

  // ===========================================================================
  // Modal (returns a Promise<boolean>)
  // ===========================================================================
  var modalOverlay = $('modalOverlay');
  var modalTitle = $('modalTitle');
  var modalBody = $('modalBody');
  var modalCancel = $('modalCancel');
  var modalConfirm = $('modalConfirm');
  function confirmModal(title, bodyHtml, confirmLabel) {
    return new Promise(function (resolve) {
      var previousFocus = document.activeElement;
      modalTitle.textContent = title;
      modalBody.innerHTML = bodyHtml;
      modalConfirm.textContent = confirmLabel || 'Confirm';
      var destructive = /delete|remove permanently|remove originals/i.test(modalConfirm.textContent);
      modalConfirm.classList.toggle('btn-danger', destructive);
      modalConfirm.classList.toggle('btn-primary', !destructive);
      modalOverlay.hidden = false;
      modalCancel.focus();
      function cleanup(result) {
        modalOverlay.hidden = true;
        modalCancel.removeEventListener('click', onCancel);
        modalConfirm.removeEventListener('click', onConfirm);
        document.removeEventListener('keydown', onKeyDown, true);
        if (previousFocus && previousFocus.focus) previousFocus.focus();
        resolve(result);
      }
      function onCancel() { cleanup(false); }
      function onConfirm() { cleanup(true); }
      function onKeyDown(event) {
        if (event.key === 'Escape') { event.preventDefault(); cleanup(false); return; }
        if (event.key === 'Tab') {
          var focusable = [modalCancel, modalConfirm];
          var first = focusable[0], last = focusable[focusable.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      }
      modalCancel.addEventListener('click', onCancel);
      modalConfirm.addEventListener('click', onConfirm);
      document.addEventListener('keydown', onKeyDown, true);
    });
  }

  // ===========================================================================
  // IndexedDB persistence (remembers the last vault)
  // ===========================================================================
  var DB_NAME = 'vault-organizer';
  var STORE = 'handles';
  function idbOpen() {
    return new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = function () { req.result.createObjectStore(STORE); };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
  }
  function idbSet(key, val) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(val, key);
        tx.oncomplete = function () { resolve(); };
        tx.onerror = function () { reject(tx.error); };
      });
    });
  }
  function idbGet(key) {
    return idbOpen().then(function (db) {
      return new Promise(function (resolve, reject) {
        var tx = db.transaction(STORE, 'readonly');
        var r = tx.objectStore(STORE).get(key);
        r.onsuccess = function () { resolve(r.result); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }

  // ===========================================================================
  // Browser / context capability checks
  // ===========================================================================
  var supported = !!window.showDirectoryPicker;
  if (!supported) $('unsupportedBanner').hidden = false;
  if (window.self !== window.top) $('iframeBanner').hidden = false;

  // ===========================================================================
  // Vault selection
  // ===========================================================================
  var vaultPill = $('vaultPill');
  var vaultLabel = $('vaultLabel');
  var btnSelectVault = $('btnSelectVault');
  var btnReconnect = $('btnReconnect');
  var indexSummary = $('indexSummary');
  var workflowTitleEl = $('workflowTitle');
  var workflowTaskEl = $('workflowTask');
  var workflowKickerEl = $('workflowKicker');
  var workflowSafetyEl = $('workflowSafety');
  var workflowSteps = {
    audit: { number: '1', mode: 'READ-ONLY', title: 'Start with an audit', task: 'Select a vault to see what needs attention.', safety: 'Nothing changes during Audit' },
    repair: { number: '2', mode: 'REVIEW + APPLY', title: 'Repair only what is understood', task: 'Review unique matches and choose among same-name files before applying fixes.', safety: 'Notes are backed up before writing' },
    organize: { number: '3', mode: 'COPY + REWRITE', title: 'Give each note a local attachments folder', task: 'Review the plan, then copy images and rewrite links.', safety: 'Originals are optional and verified before removal' },
    cleanup: { number: '4', mode: 'REVIEW + REMOVE', title: 'Clean up what is no longer needed', task: 'Scan first, select deliberately, and delete only confirmed leftovers.', safety: 'Unreadable files block destructive cleanup' }
  };
  function setWorkflowStatus(step, task) {
    var meta = workflowSteps[step] || workflowSteps.audit;
    if (workflowKickerEl) workflowKickerEl.textContent = 'STEP ' + meta.number + ' / ' + meta.mode;
    if (workflowTitleEl) workflowTitleEl.textContent = meta.title;
    if (workflowTaskEl) workflowTaskEl.textContent = task || meta.task;
    if (workflowSafetyEl) workflowSafetyEl.textContent = meta.safety;
  }

  function setVaultConnected(name) {
    vaultPill.classList.add('vault-pill-connected');
    vaultLabel.textContent = name;
    enableActionButtons(true);
    setWorkflowStatus('audit', 'Vault connected. The read-only audit is starting…');
    emit('connected', state.rootHandle);
  }
  function enableActionButtons(on) {
    ['btnRunAudit', 'btnScanRepairs', 'btnScanOrphans', 'btnScanDuplicates', 'btnScanEmptyFolders']
      .forEach(function (id) { var b = $(id); if (b) b.disabled = !on; });
  }

  btnSelectVault.addEventListener('click', function () {
    if (activeOperationCount) return;
    if (!supported) return;
    var pickerOpenedAt = Date.now();
    window.showDirectoryPicker({ mode: 'readwrite' }).then(function (handle) {
      return connectVaultHandle(handle);
    }).catch(function (e) {
      if (!e || e.name !== 'AbortError') {
        log('Could not open folder: ' + e.message, 'err');
        return;
      }
      // Chrome throws this exact same AbortError both when the user simply
      // cancels the dialog AND when it refuses to grant access to a folder
      // it treats as too sensitive - specifically the whole home directory,
      // Desktop, or Documents folder (subfolders inside them are fine, only
      // the folder itself is blocked). Both cases are indistinguishable by
      // error name alone, but a dialog closed instantly is almost always a
      // real cancel, while one that took real browsing time before
      // "succeeding" silently is almost always this block - so use elapsed
      // time as a heuristic to warn only in the latter case.
      if (Date.now() - pickerOpenedAt > 800) {
        log('Folder picker closed without selecting a vault. If you picked your Home, Desktop, or Documents folder directly, Chrome blocks sharing those specific folders for security - pick a subfolder instead (e.g. the vault folder one level in), or move the vault out of them.', 'warn');
      }
    });
  });

  function connectVaultHandle(handle) {
    state.rootHandle = handle;
    setVaultConnected(handle.name);
    btnReconnect.hidden = true;
    log('Vault selected: ' + handle.name, 'ok');
    return idbSet('lastVault', handle).catch(function (e) {
      log('Vault connected, but the browser could not remember it for next time: ' + e.message, 'warn');
    });
  }
  var appWindow = document.querySelector('.app-window');
  if (appWindow) {
    ['dragenter', 'dragover'].forEach(function (name) {
      appWindow.addEventListener(name, function (event) {
        if (!state.rootHandle && event.dataTransfer && Array.prototype.indexOf.call(event.dataTransfer.types, 'Files') !== -1) {
          event.preventDefault(); appWindow.classList.add('vault-drop-ready');
        }
      });
    });
    ['dragleave', 'dragend'].forEach(function (name) {
      appWindow.addEventListener(name, function (event) {
        if (!event.relatedTarget || !appWindow.contains(event.relatedTarget)) appWindow.classList.remove('vault-drop-ready');
      });
    });
    appWindow.addEventListener('drop', function (event) {
      appWindow.classList.remove('vault-drop-ready');
      if (state.rootHandle || !event.dataTransfer) return;
      event.preventDefault();
      var item = Array.prototype.find.call(event.dataTransfer.items || [], function (entry) { return entry.kind === 'file' && typeof entry.getAsFileSystemHandle === 'function'; });
      if (!item) { log('To open a vault, choose its folder with the button in the title bar.', 'warn'); return; }
      item.getAsFileSystemHandle().then(function (handle) {
        if (!handle || handle.kind !== 'directory') { log('Drop a vault folder, not an individual file.', 'warn'); return; }
        return handle.requestPermission({ mode: 'readwrite' }).then(function (permission) {
          if (permission !== 'granted') { log('Folder access was not granted. Choose the vault with the title bar button to try again.', 'warn'); return; }
          return connectVaultHandle(handle);
        });
      }).catch(function (e) { log('Could not open the dropped folder: ' + e.message, 'err'); });
    });
  }

  if (supported && window.self === window.top) {
    idbGet('lastVault').then(function (handle) {
      if (handle) {
        state.pendingHandle = handle;
        btnReconnect.hidden = false;
        btnReconnect.textContent = 'Reconnect: ' + handle.name;
        emit('pending', handle);
      }
    }).catch(function () { /* ignore - first run, no DB entry yet */ });
  }

  btnReconnect.addEventListener('click', function () {
    if (activeOperationCount) return;
    if (!state.pendingHandle) return;
    state.pendingHandle.queryPermission({ mode: 'readwrite' }).then(function (perm) {
      if (perm === 'granted') return 'granted';
      return state.pendingHandle.requestPermission({ mode: 'readwrite' });
    }).then(function (perm) {
      if (perm !== 'granted') { log('Permission was not granted for the last vault.', 'warn'); return; }
      state.rootHandle = state.pendingHandle;
      setVaultConnected(state.rootHandle.name);
      btnReconnect.hidden = true;
      log('Reconnected to vault: ' + state.rootHandle.name, 'ok');
    }).catch(function (e) { log('Reconnect failed: ' + e.message, 'err'); });
  });

  // ===========================================================================
  // Step / subtab navigation
  // ===========================================================================
  document.querySelectorAll('.step').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelectorAll('.step').forEach(function (b) {
        b.classList.remove('active');
        b.removeAttribute('aria-current');
      });
      document.querySelectorAll('.panel').forEach(function (p) { p.classList.remove('active'); });
      btn.classList.add('active');
      btn.setAttribute('aria-current', 'step');
      $('panel-' + btn.dataset.step).classList.add('active');
      setWorkflowStatus(btn.dataset.step);
      var search = $('quickSearch');
      if (search) search.value = '';
      filterCurrentResults('');
    });
  });
  function filterCurrentResults(query) {
    var panel = document.querySelector('.panel.active');
    if (!panel) return;
    var q = String(query || '').trim().toLocaleLowerCase();
    panel.querySelectorAll('.file-group,.dup-group,tbody tr').forEach(function (item) {
      item.hidden = !!q && !item.textContent.toLocaleLowerCase().includes(q);
    });
  }
  var quickSearch = $('quickSearch');
  if (quickSearch) {
    quickSearch.addEventListener('input', function () { filterCurrentResults(quickSearch.value); });
    document.addEventListener('keydown', function (event) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault(); quickSearch.focus(); quickSearch.select();
      } else if (event.key === 'Escape' && document.activeElement === quickSearch) {
        quickSearch.value = ''; filterCurrentResults(''); quickSearch.blur();
      }
    });
  }
  document.querySelectorAll('[data-goto]').forEach(function (btn) {
    btn.addEventListener('click', function () {
      document.querySelector('.step[data-step="' + btn.dataset.goto + '"]').click();
      window.scrollTo(0, 0);
    });
  });
  document.querySelectorAll('.subtab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      var group = btn.closest('.subtabs');
      group.querySelectorAll('.subtab').forEach(function (b) { b.classList.remove('active'); });
      document.querySelectorAll('.subpanel').forEach(function (p) {
        if (p.id === 'sub-' + btn.dataset.sub) p.classList.add('active'); else p.classList.remove('active');
      });
      btn.classList.add('active');
    });
  });

  // ===========================================================================
  // Path helpers
  // ===========================================================================
  function getExt(name) {
    var i = name.lastIndexOf('.');
    return i === -1 ? '' : name.slice(i).toLowerCase();
  }
  function normalizeRelative(baseDirPath, relPath) {
    var relNorm = relPath.replace(/\\/g, '/');
    try { relNorm = decodeURIComponent(relNorm); } catch (e) { /* leave as-is if not encoded */ }
    var baseSegs = baseDirPath === '' ? [] : baseDirPath.split('/');
    var relSegs = relNorm.split('/').filter(function (s) { return s.length > 0; });
    var segs = baseSegs.slice();
    relSegs.forEach(function (s) {
      if (s === '.') return;
      if (s === '..') { if (segs.length > 0) segs.pop(); return; }
      segs.push(s);
    });
    return segs.join('/');
  }
  function dirHops(a, b) {
    var as = a === '' ? [] : a.split('/');
    var bs = b === '' ? [] : b.split('/');
    var min = Math.min(as.length, bs.length);
    var c = 0;
    for (var i = 0; i < min; i++) {
      if (as[i].toLowerCase() === bs[i].toLowerCase()) c++; else break;
    }
    return (as.length - c) + (bs.length - c);
  }
  function isSystemFolder(name) {
    var lower = String(name).toLowerCase();
    return lower === '.git' || lower === '.obsidian' || lower === BACKUP_FOLDER.toLowerCase();
  }
  // Relative path from a markdown file's directory to a target vault path,
  // used by Repair when rewriting standard-style ![]() references.
  function relativize(fromDirPath, toPath) {
    var fromSegs = fromDirPath === '' ? [] : fromDirPath.split('/');
    var toSegs = toPath.split('/');
    var toFile = toSegs.pop();
    var i = 0;
    while (i < fromSegs.length && i < toSegs.length && fromSegs[i] === toSegs[i]) i++;
    var ups = fromSegs.length - i;
    var down = toSegs.slice(i);
    var parts = [];
    for (var k = 0; k < ups; k++) parts.push('..');
    parts = parts.concat(down);
    parts.push(toFile);
    return parts.length ? parts.join('/') : toFile;
  }

  // ===========================================================================
  // Recursive walk of the vault, building mdFiles / imageIndex / pathIndex
  // ===========================================================================
  function walkAsync(dirHandle, dirPath, out) {
    var iterator = dirHandle.entries();
    function step() {
      return iterator.next().then(function (res) {
        if (res.done) return Promise.resolve();
        var name = res.value[0];
        var handle = res.value[1];
        var entryPath = dirPath ? dirPath + '/' + name : name;
        if (handle.kind === 'directory') {
          if (isSystemFolder(name)) return step();
          out.dirs.push({ name: name, handle: handle, path: entryPath, parentHandle: dirHandle, parentPath: dirPath });
          return walkAsync(handle, entryPath, out).then(step);
        } else {
          out.files.push({ name: name, handle: handle, path: entryPath, parentHandle: dirHandle, parentPath: dirPath });
          return step();
        }
      }).catch(function (e) {
        var failedPath = dirPath || '(vault root)';
        out.errors.push({ path: failedPath, message: e && e.message ? e.message : 'access denied' });
        // A single inaccessible child folder must not hide the rest of the
        // vault. The root itself is different: without it, the index is not
        // trustworthy and the caller should show a clear failure.
        if (!dirPath) return Promise.reject(e);
        log('Could not scan folder ' + failedPath + ': ' + (e.message || 'access denied'), 'warn');
        return Promise.resolve();
      });
    }
    return step();
  }

  function buildIndexes() {
    log('Building file indexes…', 'info');
    state.mdFiles = [];
    state.imageIndex = new Map();
    state.pathIndex = new Map();
    state.exactPathIndex = new Map();
    state.pathCollisions = new Map();
    state.allDirs = [];
    state.canvasFiles = [];
    var out = { dirs: [], files: [], errors: [] };
    return walkAsync(state.rootHandle, '', out).then(function () {
      state.allDirs = out.dirs;
      state.indexWarnings = out.errors;
      out.files.forEach(function (f) {
        if (f.name.toLowerCase().endsWith('.md')) {
          state.mdFiles.push({ path: f.path, name: f.name, handle: f.handle, dirPath: f.parentPath, dirHandle: f.parentHandle });
        } else if (f.name.toLowerCase().endsWith('.canvas')) {
          state.canvasFiles.push({ path: f.path, name: f.name, handle: f.handle, dirPath: f.parentPath });
        } else {
          var ext = getExt(f.name);
          if (IMAGE_EXTENSIONS.indexOf(ext) !== -1) {
            var entry = { path: f.path, name: f.name, handle: f.handle, dirPath: f.parentPath, dirHandle: f.parentHandle };
            registerImageEntry(entry);
          }
        }
      });
      var totalImages = 0;
      state.imageIndex.forEach(function (arr) { totalImages += arr.length; });
      log('Markdown files: ' + state.mdFiles.length + '  |  unique image names: ' + state.imageIndex.size + '  (' + totalImages + ' files total)', 'ok');
      indexSummary.hidden = false;
      indexSummary.innerHTML = '<b>' + state.mdFiles.length + '</b> notes &nbsp;·&nbsp; <b>' + totalImages + '</b> images &nbsp;·&nbsp; <b>' + state.imageIndex.size + '</b> unique names' +
        (out.errors.length ? ' &nbsp;·&nbsp; <span class="index-warning">' + out.errors.length + ' folder' + (out.errors.length === 1 ? '' : 's') + ' skipped</span>' : '');
      if (out.errors.length) {
        log('Index completed with warnings: ' + out.errors.length + ' folder(s) could not be scanned. See the activity log.', 'warn');
      }
    });
  }

  function findImageByExactPath(path) {
    if (state.exactPathIndex.has(path)) return state.exactPathIndex.get(path);
    var key = path.toLowerCase();
    if (state.pathCollisions.has(key)) return null;
    return state.pathIndex.get(key) || null;
  }

  function registerImageEntry(entry) {
    var exact = entry.path;
    var key = exact.toLowerCase();
    state.exactPathIndex.set(exact, entry);
    if (!state.pathIndex.has(key)) state.pathIndex.set(key, entry);
    else {
      var first = state.pathIndex.get(key);
      if (first.path !== exact && !state.pathCollisions.has(key)) state.pathCollisions.set(key, [first, entry]);
      else if (state.pathCollisions.has(key)) state.pathCollisions.get(key).push(entry);
    }
    var nameKey = entry.name.toLowerCase();
    if (!state.imageIndex.has(nameKey)) state.imageIndex.set(nameKey, []);
    var entries = state.imageIndex.get(nameKey);
    if (!entries.some(function (candidate) { return candidate.path === exact; })) entries.push(entry);
  }

  function getOrCreateDir(parentHandle, name) {
    return parentHandle.getDirectoryHandle(name, { create: true });
  }

  // ===========================================================================
  // Reference parsing + resolution
  // ===========================================================================
  // perRaw=false (default): one entry per distinct image name/target, which is
  // what Audit and Repair count. perRaw=true: one entry per distinct raw
  // reference text (so ![[a.png]] and ![[a.png|300]] are both returned),
  // which is what Organize needs in order to rewrite every variant.
  function parseRefs(content, perRaw) {
    var refs = [];
    var seen = new Set();
    var m;
    REGEX_WIKI.lastIndex = 0;
    while ((m = REGEX_WIKI.exec(content))) {
      var rawInner = m[1];
      var fileName = rawInner.split('/').pop().split('\\').pop();
      var wkey = perRaw ? 'raw:' + m[0] : 'wiki:' + fileName.toLowerCase();
      if (!seen.has(wkey)) {
        seen.add(wkey);
        refs.push({ raw: m[0], isOnline: false, fileName: fileName, relPath: null, isWiki: true, inner: rawInner, suffix: m[2] || '' });
      }
    }
    REGEX_STANDARD.lastIndex = 0;
    while ((m = REGEX_STANDARD.exec(content))) {
      var target = m[2].trim().replace(/^<|>$/g, '');
      var isOnline = /^https?:\/\//i.test(target);
      var skey = perRaw ? 'raw:' + m[0] : 'std:' + target.toLowerCase();
      if (!seen.has(skey)) {
        seen.add(skey);
        var sFileName = target.split('/').pop().split('\\').pop();
        refs.push({ raw: m[0], alt: m[1], isOnline: isOnline, fileName: sFileName, relPath: isOnline ? null : target, isWiki: false, inner: null, suffix: '' });
      }
    }
    return refs;
  }

  // Resolve exact note-relative and vault-relative paths first. A filename
  // fallback is accepted only when unique; same-name candidates stay
  // ambiguous until the user chooses one in Repair.
  function resolveRef(ref, mdDirPath) {
    if (ref.isWiki && (ref.inner.indexOf('/') !== -1 || ref.inner.indexOf('\\') !== -1)) {
      var innerPath = ref.inner.replace(/\\/g, '/');
      var wikiRelative = normalizeRelative(mdDirPath, innerPath);
      var wikiExact = findImageByExactPath(wikiRelative) || findImageByExactPath(normalizeRelative('', innerPath));
      if (wikiExact) return { found: true, sourcePath: wikiExact.path, sourceEntry: wikiExact, isClean: false, strategy: 'wiki path' };
    }
    if (ref.isWiki && ref.inner.indexOf('/') === -1 && ref.inner.indexOf('\\') === -1) {
      var besideNote = findImageByExactPath((mdDirPath ? mdDirPath + '/' : '') + ref.fileName);
      if (besideNote) return { found: true, sourcePath: besideNote.path, sourceEntry: besideNote, isClean: false, strategy: 'same folder' };
    }
    var attachPath = (mdDirPath ? mdDirPath + '/' : '') + ATTACH_FOLDER + '/' + ref.fileName;
    var exact = findImageByExactPath(attachPath);
    if (exact) return { found: true, sourcePath: exact.path, sourceEntry: exact, isClean: true, strategy: 'attachments' };

    if (ref.relPath) {
      var resolvedPath = normalizeRelative(mdDirPath, ref.relPath);
      var exact2 = findImageByExactPath(resolvedPath);
      if (exact2) return { found: true, sourcePath: resolvedPath, sourceEntry: exact2, isClean: false, strategy: 'relative path' };
    }

    var key = ref.fileName.toLowerCase();
    if (state.imageIndex.has(key)) {
      var candidates = state.imageIndex.get(key);
      if (candidates.length > 1) {
        return { found: false, ambiguous: true, candidates: candidates.slice().sort(function (a, b) {
          var hopDiff = dirHops(mdDirPath, a.dirPath) - dirHops(mdDirPath, b.dirPath);
          return hopDiff || a.path.localeCompare(b.path);
        }), sourcePath: null, sourceEntry: null, isClean: false, strategy: 'ambiguous filename' };
      }
      var only = candidates[0];
      return { found: true, sourcePath: only.path, sourceEntry: only, isClean: false, strategy: 'unique filename in vault' };
    }
    return { found: false, sourcePath: null, sourceEntry: null, isClean: false, strategy: null };
  }

  // ===========================================================================
  // Fuzzy filename matching - used by Repair when a reference can't be
  // resolved by exact filename at all (e.g. a typo, renamed extension, or
  // mangled path). Searches every image filename indexed anywhere in the
  // vault and returns the closest matches by edit distance, never auto-
  // applied - the user always picks/confirms in the UI.
  // ===========================================================================
  function levenshtein(a, b) {
    a = a.toLowerCase(); b = b.toLowerCase();
    var m = a.length, n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    var prev = new Array(n + 1);
    var cur = new Array(n + 1);
    for (var j = 0; j <= n; j++) prev[j] = j;
    for (var i = 1; i <= m; i++) {
      cur[0] = i;
      for (j = 1; j <= n; j++) {
        var cost = a[i - 1] === b[j - 1] ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      var tmp = prev; prev = cur; cur = tmp;
    }
    return prev[n];
  }

  function findFuzzyCandidates(ref, maxDistance) {
    var name = ref.fileName;
    var base = name.replace(/\.[^.]+$/, '');
    var results = [];
    state.imageIndex.forEach(function (entries) {
      entries.forEach(function (entry) {
        var entryBase = entry.name.replace(/\.[^.]+$/, '');
        var d = levenshtein(base, entryBase);
        if (d <= maxDistance) results.push({ entry: entry, distance: d });
      });
    });
    results.sort(function (x, y) { return x.distance - y.distance || x.entry.path.length - y.entry.path.length; });
    // de-dupe by path, cap at 5 suggestions
    var seen = new Set(), out = [];
    results.forEach(function (r) {
      if (seen.has(r.entry.path)) return;
      seen.add(r.entry.path);
      if (out.length < 5) out.push(r);
    });
    return out;
  }

  // ===========================================================================
  // Reference sets - every name/path referenced by any note (used by Cleanup
  // to decide what's orphaned), plus resolvedPaths - the set of *specific*
  // physical file paths that references currently resolve to, via the same
  // resolveRef logic Audit uses.
  //
  // referencedNames/referencedPaths answer "is this filename/path mentioned
  // anywhere?" - a broad, conservative check that's correct for Orphans
  // (ambiguity about which same-named file a bare wikilink points to should
  // block deletion of every copy sharing that name). It is the wrong check
  // for Duplicates: redundant copies routinely share a filename with the
  // canonical copy being kept (e.g. a Consolidate leftover), so
  // referencedNames ends up true for them too even though deleting them is
  // the entire point. resolvedPaths instead records which *specific* file
  // each reference currently resolves to, so a redundant duplicate is only
  // treated as still needed when something genuinely resolves to that exact
  // path.
  // ===========================================================================
  function buildReferenceSets() {
    var referencedNames = new Set();
    var referencedPaths = new Set();
    var resolvedPaths = new Set();
    var unreadable = false;
    var n = state.mdFiles.length;
    var i = 0;
    function step() {
      if (i >= n) return Promise.resolve();
      var md = state.mdFiles[i];
      return md.handle.getFile().then(function (file) { return file.text(); }).then(function (content) {
        // Cleanup is intentionally more conservative than Audit: plain
        // Markdown links, wiki links, frontmatter, and other textual mentions
        // should keep a file from being called orphaned or deleted.
        collectImageMentions(content, md.dirPath, referencedNames, referencedPaths, resolvedPaths);
        parseRefs(content).filter(function (r) { return !r.isOnline; }).forEach(function (ref) {
          referencedNames.add(ref.fileName.toLowerCase());
          if (ref.relPath) referencedPaths.add(normalizeRelative(md.dirPath, ref.relPath).toLowerCase());
          var resolved = resolveRef(ref, md.dirPath);
          if (resolved.found) resolvedPaths.add(resolved.sourcePath.toLowerCase());
        });
        i++;
        return step();
      }).catch(function (e) {
        log('Read error in ' + md.path + ': ' + e.message, 'err');
        unreadable = true;
        i++;
        return step();
      });
    }
    function canvasStep(j) {
      if (j >= state.canvasFiles.length) return Promise.resolve();
      var canvas = state.canvasFiles[j];
      return canvas.handle.getFile().then(function (file) { return file.text(); }).then(function (content) {
        // Canvas image nodes store their file path as a JSON string rather
        // than a Markdown embed. Track both the spelling and the resolved
        // physical path so cleanup cannot remove canvas-only images.
        var re = /["']([^"'\r\n]*\.(?:webp|png|jpe?g|gif|svg|bmp|avif|tiff?|heic|heif|ico))["']/gi;
        var m;
        while ((m = re.exec(content))) {
          var rawPath = m[1].replace(/\\/g, '/');
          var name = rawPath.split('/').pop().toLowerCase();
          referencedNames.add(name);
          var relative = normalizeRelative(canvas.dirPath, rawPath).toLowerCase();
          var rooted = normalizeRelative('', rawPath).toLowerCase();
          referencedPaths.add(relative);
          referencedPaths.add(rooted);
          var resolved = findImageByExactPath(relative) || findImageByExactPath(rooted);
          if (resolved) resolvedPaths.add(resolved.path.toLowerCase());
        }
      }).catch(function (e) {
        log('Read error in ' + canvas.path + ': ' + e.message, 'err');
        unreadable = true;
      }).then(function () { return canvasStep(j + 1); });
    }
    return step().then(function () { return canvasStep(0); }).then(function () {
      return { referencedNames: referencedNames, referencedPaths: referencedPaths, resolvedPaths: resolvedPaths, unreadable: unreadable };
    });
  }

  function collectImageMentions(text, dirPath, referencedNames, referencedPaths, resolvedPaths) {
    var normalized = text.replace(/%20/g, ' ').replace(/\\/g, '/');
    var re = /[^\n\r"'()\[\]<>|#:,*]{1,300}?\.(?:webp|png|jpe?g|gif|svg|bmp|avif|tiff?|heic|heif|ico)/gi;
    var match;
    while ((match = re.exec(normalized))) {
      var raw = match[0];
      var starts = [0];
      for (var k = 0; k < raw.length; k++) if (raw.charAt(k) === ' ') starts.push(k + 1);
      starts.forEach(function (start) {
        var candidate = raw.slice(start).trim();
        if (!candidate) return;
        var name = candidate.split('/').pop().toLowerCase();
        referencedNames.add(name);
        var relative = normalizeRelative(dirPath, candidate).toLowerCase();
        var rooted = normalizeRelative('', candidate).toLowerCase();
        referencedPaths.add(relative);
        referencedPaths.add(rooted);
        var exact = findImageByExactPath(relative) || findImageByExactPath(rooted);
        if (exact) resolvedPaths.add(exact.path.toLowerCase());
      });
    }
  }

  // ===========================================================================
  // SAFETY GUARDS
  // ===========================================================================

  // safeWriteMarkdown: NEVER destroys a markdown file.
  //  1. Writes a timestamped backup of the original content to
  //     <BACKUP_FOLDER>/ (mirroring the note's path) before touching the file.
  //  2. Refuses outright - throws, writes nothing - if the new content is
  //     empty, or shorter than some sane fraction of the original. A note
  //     should only ever grow or stay the same rough size from a reference
  //     rewrite; a big shrink almost certainly means something went wrong
  //     upstream (bad regex match, truncated read, etc).
  //  3. No-ops (skipped:true) if old and new content are identical.
  function safeWriteMarkdown(mdRef, originalContent, newContent) {
    if (newContent === originalContent) return Promise.resolve({ skipped: true });
    if (newContent.trim().length === 0) {
      return Promise.reject(new Error('refused: new content is empty'));
    }
    // allow shrinkage from removing trailing whitespace etc, but never let
    // a rewrite blow away the bulk of a note
    if (originalContent.length > 0 && newContent.length < originalContent.length * 0.5) {
      return Promise.reject(new Error('refused: new content is less than half the original size (' + newContent.length + ' vs ' + originalContent.length + ' chars)'));
    }
    // Refuse to overwrite edits made after the scan snapshot was captured.
    return mdRef.handle.getFile().then(function (file) { return file.text(); }).then(function (currentContent) {
      if (currentContent !== originalContent) {
        throw new Error('refused: note changed since it was scanned; run Audit/Organize again to review the latest content');
      }
      return backupMarkdown(mdRef, originalContent);
    }).then(function () {
      return mdRef.handle.createWritable().then(function (writable) {
        return writable.write(newContent).then(function () { return writable.close(); });
      });
    }).then(function () { return { skipped: false }; });
  }

  function backupMarkdown(mdRef, content) {
    var ts = new Date().toISOString().replace(/[:.]/g, '-');
    var backupRelDir = BACKUP_FOLDER + (mdRef.dirPath ? '/' + mdRef.dirPath : '');
    var segs = backupRelDir.split('/').filter(function (s) { return s.length > 0; });
    var dirChain = Promise.resolve(state.rootHandle);
    segs.forEach(function (seg) {
      dirChain = dirChain.then(function (h) { return getOrCreateDir(h, seg); });
    });
    return dirChain.then(function (dirHandle) {
      function createUniqueBackup(suffix) {
        var backupName = mdRef.name + '.' + ts + (suffix ? '-' + suffix : '') + '.bak';
        return dirHandle.getFileHandle(backupName).then(function () {
          return createUniqueBackup(suffix + 1);
        }).catch(function (e) {
          if (!e || e.name !== 'NotFoundError') throw e;
          return dirHandle.getFileHandle(backupName, { create: true });
        });
      }
      return createUniqueBackup(0).then(function (fh) {
        return fh.createWritable().then(function (writable) {
          return writable.write(content).then(function () { return writable.close(); });
        });
      });
    });
  }

  // safeDeleteImageFile: re-checks the file is still a recognised image
  // extension before deleting (defence in depth - never deletes a .md or
  // anything else, no matter what gets passed in). Callers are additionally
  // expected to re-check references right before calling this.
  function safeDeleteImageFile(entry) {
    var ext = getExt(entry.name);
    if (IMAGE_EXTENSIONS.indexOf(ext) === -1) {
      return Promise.reject(new Error('refused: not a recognised image extension (' + entry.name + ')'));
    }
    // Re-fetch the entry immediately before deletion. This prevents a stale
    // scan result from deleting a path that no longer exists or has changed
    // kind since the scan.
    return entry.dirHandle.getFileHandle(entry.name).then(function (current) {
      return entry.dirHandle.removeEntry(current.name);
    });
  }

  // ===========================================================================
  // Progress helper
  // ===========================================================================
  function setProgress(prefix, text, pct) {
    $(prefix + 'ProgressText') && ($(prefix + 'ProgressText').textContent = text);
    var pctEl = $(prefix + 'ProgressPct');
    var fillEl = $(prefix + 'ProgressFill');
    if (pctEl) pctEl.textContent = (pct == null ? '' : Math.round(pct) + '%');
    if (fillEl) {
      fillEl.style.width = (pct == null ? 0 : pct) + '%';
      var track = fillEl.parentElement;
      if (track) {
        if (pct == null) track.removeAttribute('aria-valuenow');
        else track.setAttribute('aria-valuenow', String(Math.round(pct)));
        if (text) track.setAttribute('aria-valuetext', text);
      }
    }
  }

  // ===========================================================================
  // Export
  // ===========================================================================
  window.VO = {
    IMAGE_EXTENSIONS: IMAGE_EXTENSIONS,
    ATTACH_FOLDER: ATTACH_FOLDER,
    BACKUP_FOLDER: BACKUP_FOLDER,
    state: state,
    $: $, el: el, escapeHtml: escapeHtml, formatBytes: formatBytes,
    log: log, confirmModal: confirmModal, setProgress: setProgress, setWorkflowStatus: setWorkflowStatus, on: on,
    beginOperation: beginOperation, endOperation: endOperation,
    getExt: getExt, normalizeRelative: normalizeRelative, relativize: relativize, dirHops: dirHops, isSystemFolder: isSystemFolder,
    buildIndexes: buildIndexes, findImageByExactPath: findImageByExactPath, registerImageEntry: registerImageEntry, getOrCreateDir: getOrCreateDir,
    parseRefs: parseRefs, resolveRef: resolveRef, findFuzzyCandidates: findFuzzyCandidates,
    buildReferenceSets: buildReferenceSets,
    safeWriteMarkdown: safeWriteMarkdown, safeDeleteImageFile: safeDeleteImageFile
  };
})();

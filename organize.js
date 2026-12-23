/*!
 * Obsidian Vault Image Organizer - organize.js
 * --------------------------------------------
 * The one-click flow. Select a vault and it:
 *
 *   1. Scan      - finds every .md note and every image it embeds, and plans
 *                  what would change. Read-only, runs automatically.
  *   2. Copy      - for every note, copies each resolved image into an
 *                  attachments/ folder next to that note and rewrites the
 *                  reference. Every copy is recorded in a ledger.
 *   3. Verify    - re-reads the whole vault from disk.
 *   4. Remove    - deletes an original image ONLY when all of these hold:
 *                    - this run copied it (it is in the ledger),
 *                    - no note still resolves to it,
 *                    - no note or .canvas file still mentions its path,
 *                    - at least one copy is byte-identical to it right now.
 *
 * An image shared by several notes is copied next to each of them, and the
 * original is only removed after every note has its own copy.
 *
 * Every note write goes through VO.safeWriteMarkdown (backup + never-shrink
 * guard) and every delete through VO.safeDeleteImageFile.
 *
 * Depends on core.js (window.VO).
 */
(function () {
  'use strict';

  var VO = window.VO;
  var $ = VO.$, el = VO.el, escapeHtml = VO.escapeHtml;
  var log = VO.log, confirmModal = VO.confirmModal, setProgress = VO.setProgress;

  var VIEWS = ['orgConnect', 'orgScanning', 'orgPlan', 'orgRunning', 'orgDone'];
  var MAX_NOTES_SHOWN = 200;

  var plan = null;      // result of the last scan
  var lastRun = null;   // { ledger, stats } of the last organize run
  var busy = false;
  var createdThisRun = new Set();   // copies made by this run are never treated as originals

  // ===========================================================================
  // Small helpers
  // ===========================================================================
  function show(id) { VIEWS.forEach(function (v) { $(v).hidden = (v !== id); }); }
  function low(s) { return String(s).toLowerCase(); }
  function attachDirOf(md) { return (md.dirPath ? md.dirPath + '/' : '') + VO.ATTACH_FOLDER; }
  function readText(handle) { return handle.getFile().then(function (f) { return f.text(); }); }
  function plural(n, one, many) { return n + ' ' + (n === 1 ? one : many); }
  function tick() { return new Promise(function (r) { setTimeout(r, 0); }); }

  function sameBytes(fa, fb) {
    if (fa.size !== fb.size) return Promise.resolve(false);
    return Promise.all([fa.arrayBuffer(), fb.arrayBuffer()]).then(function (bufs) {
      var a = new Uint8Array(bufs[0]), b = new Uint8Array(bufs[1]);
      for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
      return true;
    });
  }

  function getFileHandleIfExists(dirHandle, name) {
    return dirHandle.getFileHandle(name).catch(function (e) {
      if (e && e.name === 'NotFoundError') return null;
      throw e;
    });
  }

  // ===========================================================================
  // Locating the image a reference points at.
  // Explicit paths win, then the note's own attachments/ folder, then a
  // unique same-named image anywhere in the vault.
  // ===========================================================================
  function locate(ref, md) {
    var S = VO.state;
    var tries = [];
    if (ref.isWiki) {
      var inner = ref.inner.replace(/\\/g, '/');
      if (inner.indexOf('/') !== -1) {
        tries.push(VO.normalizeRelative(md.dirPath, inner));
        tries.push(VO.normalizeRelative('', inner));
      }
    } else if (ref.relPath) {
      tries.push(VO.normalizeRelative(md.dirPath, ref.relPath));
      tries.push(VO.normalizeRelative('', ref.relPath));
    }
    for (var i = 0; i < tries.length; i++) {
      var hit = VO.findImageByExactPath(tries[i]);
      if (hit) return hit;
    }
    var inPlace = VO.findImageByExactPath(attachDirOf(md) + '/' + ref.fileName);
    if (inPlace) return inPlace;

    var list = S.imageIndex.get(low(ref.fileName));
    if (!list || list.length === 0) return null;
    // Same-name copies cannot be distinguished safely by proximity alone.
    // Leave them for Repair, where the user can choose the intended file.
    if (list.length > 1) return null;
    var best = null, bestHops = Infinity, bestLen = Infinity;
    list.forEach(function (c) {
      var hops = VO.dirHops(md.dirPath, c.dirPath);
      var len = c.path.length;
      if (hops < bestHops || (hops === bestHops && len < bestLen) ||
          (hops === bestHops && len === bestLen && (!best || c.path < best.path))) {
        best = c; bestHops = hops; bestLen = len;
      }
    });
    return best;
  }

  function isInAttachDir(entry, md) {
    return low(entry.dirPath) === low(attachDirOf(md));
  }

  function canonicalRaw(destName, suffix) {
    return '![[' + VO.ATTACH_FOLDER + '/' + destName + (suffix || '') + ']]';
  }

  // ===========================================================================
  // SCAN: build the plan (read-only)
  // ===========================================================================
  function buildPlan() {
    return VO.buildIndexes().then(function () {
      var mds = VO.state.mdFiles;
      var out = {
        noteCount: mds.length, notes: [], refs: 0, online: 0, ready: 0, relink: 0,
        copyPairs: 0, removable: 0, broken: [], ambiguous: [], readErrors: []
      };
      var pairKeys = new Set(), sources = new Set();
      var i = 0;

      function step() {
        if (i >= mds.length) return Promise.resolve();
        var md = mds[i];
        setProgress('orgScan', md.path, ((i + 1) / Math.max(mds.length, 1)) * 100);
        return readText(md.handle).then(function (content) {
          var items = [];
          VO.parseRefs(content, true).forEach(function (ref) {
            if (ref.isOnline) { out.online++; return; }
            out.refs++;
            var src = locate(ref, md);
            if (!src) {
              var sameName = VO.state.imageIndex.get(low(ref.fileName)) || [];
              if (sameName.length > 1) out.ambiguous.push({ note: md.path, raw: ref.raw, candidates: sameName.map(function (entry) { return entry.path; }) });
              else out.broken.push({ note: md.path, raw: ref.raw });
              return;
            }
            var destPath = attachDirOf(md) + '/' + src.name;
            var newRaw = canonicalRaw(src.name, ref.suffix);
            if (isInAttachDir(src, md)) {
              if (ref.raw === newRaw) out.ready++;
              else { out.relink++; items.push({ kind: 'relink', ref: ref, src: src, newRaw: newRaw }); }
            } else {
              pairKeys.add(low(src.path) + '>' + low(destPath));
              sources.add(low(src.path));
              items.push({ kind: 'copy', ref: ref, src: src, destPath: destPath, newRaw: newRaw });
            }
          });
          if (items.length > 0) out.notes.push({ md: md, items: items });
        }).catch(function (e) {
          log('Read error in ' + md.path + ': ' + e.message, 'err');
          out.readErrors.push({ path: md.path, message: e.message });
        }).then(function () {
          i++;
          if (i % 25 === 0) return tick().then(step);
          return step();
        });
      }

      return step().then(function () {
        out.copyPairs = pairKeys.size;
        // Count distinct originals copied and considered for removal. A full
        // vault verification later decides which of them are actually safe.
        out.removable = sources.size;
        return out;
      });
    });
  }

  function scan() {
    if (busy) return Promise.resolve();
    if (!VO.state.rootHandle) { show('orgConnect'); return Promise.resolve(); }
    if (!$('auditProgress').hidden) {   // step 1 is still indexing; wait for it
      return new Promise(function (r) { setTimeout(r, 400); }).then(scan);
    }
    if (!VO.beginOperation()) return Promise.resolve();
    busy = true;
    show('orgScanning');
    setProgress('orgScan', 'Reading your vault...', 0);
    return buildPlan().then(function (p) {
      plan = p;
      renderPlan();
      log('Scan complete: ' + plural(p.noteCount, 'note', 'notes') + ', ' + plural(p.refs, 'image reference', 'image references') +
        ', ' + p.copyPairs + ' to copy, ' + p.broken.length + ' broken', 'ok');
    }).catch(function (e) {
      log('Scan failed: ' + e.message, 'err');
      show('orgConnect');
    }).then(function () { busy = false; VO.endOperation(); });
  }

  // ===========================================================================
  // PLAN VIEW
  // ===========================================================================
  function renderPlan() {
    var p = plan;
    var work = p.copyPairs + p.relink;
    $('orgStatCopy').textContent = p.copyPairs;
    $('orgStatPlace').textContent = p.ready;
    $('orgStatRemove').textContent = p.removable;
    $('orgStatBroken').textContent = p.broken.length;
    $('orgStatAmbiguous').textContent = p.ambiguous.length;

    var incompleteScan = p.readErrors.length > 0 || VO.state.indexWarnings.length > 0;
    if (p.refs === 0 && p.broken.length === 0 && p.ambiguous.length === 0 && !incompleteScan) {
      $('orgPlanTitle').textContent = 'No image references found';
      $('orgPlanSub').textContent = 'Scanned ' + plural(p.noteCount, 'note', 'notes') + '. None of them embed a local image.';
    } else if (p.refs === 0 && p.broken.length === 0 && p.ambiguous.length === 0 && incompleteScan) {
      $('orgPlanTitle').textContent = 'Scan incomplete';
      $('orgPlanSub').textContent = 'No supported embeds were found in readable notes. Resolve access issues before relying on this result.';
    } else if (work === 0 && p.broken.length === 0 && p.ambiguous.length === 0 && !incompleteScan) {
      $('orgPlanTitle').textContent = 'Everything is already organized';
      $('orgPlanSub').textContent = 'Every image in ' + plural(p.noteCount, 'note', 'notes') + ' already sits in an attachments folder next to its note.';
    } else if (work === 0 && incompleteScan) {
      $('orgPlanTitle').textContent = 'Scan incomplete';
      $('orgPlanSub').textContent = 'No safe automatic changes are ready in the readable part of the vault. Resolve access issues and scan again.';
    } else if (work === 0) {
      $('orgPlanTitle').textContent = 'Review unresolved references';
      $('orgPlanSub').textContent = 'No safe copy or relink is ready. Repair the broken links or choose the intended same-name files before organizing.';
    } else {
      $('orgPlanTitle').textContent = 'Ready to organize';
      $('orgPlanSub').textContent = 'Found ' + plural(p.noteCount, 'note', 'notes') + ' with ' + plural(p.refs, 'local image reference', 'local image references') +
        '. ' + plural(p.notes.length, 'note needs', 'notes need') + ' changes.';
    }

    $('orgActionBox').hidden = (work === 0);
    $('orgDeleteOriginals').disabled = !!(p.readErrors.length || VO.state.indexWarnings.length);
    if ($('orgDeleteOriginals').disabled) $('orgDeleteOriginals').checked = false;
    $('btnOrganize').textContent = 'Organize ' + plural(work, 'image', 'images');

    var changes = $('orgChanges');
    var list = $('orgChangeList');
    list.innerHTML = '';
    changes.hidden = (p.notes.length === 0);
    $('orgChangesLabel').textContent = 'Preview: ' + plural(p.notes.length, 'note', 'notes') + ' will change';
    p.notes.slice(0, MAX_NOTES_SHOWN).forEach(function (n) {
      var d = el('details', 'file-group');
      var copies = n.items.filter(function (x) { return x.kind === 'copy'; }).length;
      var links = n.items.length - copies;
      d.appendChild(el('summary', null,
        '<span class="fpath">' + escapeHtml(n.md.path) + '</span>' +
        '<span class="fcounts">' +
          (copies ? '<span class="mini" style="color:var(--amber)">' + copies + ' to copy</span>' : '') +
          (links ? '<span class="mini" style="color:var(--teal)">' + links + ' to relink</span>' : '') +
        '</span>'));
      var rows = el('div', 'ref-rows');
      n.items.forEach(function (it) {
        var row = el('div', 'ref-row');
        row.innerHTML = (it.kind === 'copy' ? '<span class="badge badge-needs">Copy</span>' : '<span class="badge badge-clean">Relink</span>') +
          '<span class="fname">' + escapeHtml(it.src.name) + '</span>' +
          '<span class="found-at">' + escapeHtml(it.kind === 'copy' ? it.src.path : 'already in attachments') + '</span>';
        rows.appendChild(row);
      });
      d.appendChild(rows);
      list.appendChild(d);
    });
    if (p.notes.length > MAX_NOTES_SHOWN) {
      list.appendChild(el('div', 'more-note', '+ ' + (p.notes.length - MAX_NOTES_SHOWN) + ' more notes not shown'));
    }

    var brokenBox = $('orgBrokenBox');
    brokenBox.hidden = (p.broken.length === 0 && p.ambiguous.length === 0 && p.readErrors.length === 0 && VO.state.indexWarnings.length === 0);
    var rowsEl = $('orgBrokenRows');
    rowsEl.innerHTML = '';
    $('orgAttentionHint').textContent = p.ambiguous.length
      ? 'Same-name files need a choice in Repair. Broken references can also be searched there; unresolved references are not changed.'
      : 'Broken references can be searched in Repair. Unresolved references are not changed.';
    p.broken.slice(0, 100).forEach(function (b) {
      rowsEl.appendChild(el('div', 'row', escapeHtml(b.note) + '  \u2192  ' + escapeHtml(b.raw)));
    });
    p.ambiguous.slice(0, 100).forEach(function (b) {
      rowsEl.appendChild(el('div', 'row', 'Ambiguous — choose in Repair: ' + escapeHtml(b.note) + ' → ' + escapeHtml(b.raw) + ' (' + escapeHtml(b.candidates.join(', ')) + ')'));
    });
    if (p.readErrors.length || VO.state.indexWarnings.length) rowsEl.insertBefore(el('div', 'row', 'INCOMPLETE SCAN — ' + p.readErrors.length + ' note(s) unreadable; ' + VO.state.indexWarnings.length + ' folder(s) skipped. Original removal is disabled.'), rowsEl.firstChild);
    if (p.broken.length > 100 || p.ambiguous.length > 100) rowsEl.appendChild(el('div', 'row', 'Additional issues omitted from this preview.'));

    show('orgPlan');
  }

  // ===========================================================================
  // ORGANIZE: copy phase
  // ===========================================================================
  function registerNewImage(entry) {
    VO.registerImageEntry(entry);
  }

  // Puts a copy of src into attachHandle. Reuses an existing file if it is
  // byte-identical; if a different file already owns the name, picks name-1,
  // name-2, ... so nothing is ever overwritten.
  function placeCopy(src, attachHandle, attachPath) {
    return src.handle.getFile().then(function (srcFile) {
      var base = src.name.replace(/\.[^.]+$/, '');
      var ext = src.name.slice(base.length);
      var n = 0;
      function attempt() {
        if (n > 200) return Promise.reject(new Error('too many name collisions for ' + src.name));
        var name = n === 0 ? src.name : base + '-' + n + ext;
        n++;
        return getFileHandleIfExists(attachHandle, name).then(function (existing) {
          if (existing) {
            return existing.getFile().then(function (f) { return sameBytes(srcFile, f); }).then(function (same) {
              if (!same) return attempt();
              return { name: existing.name, path: attachPath + '/' + existing.name, handle: existing, created: false };
            });
          }
          return attachHandle.getFileHandle(name, { create: true }).then(function (h) {
            return h.createWritable().then(function (w) {
              return w.write(srcFile).then(function () { return w.close(); });
            }).then(function () {
              var entry = { path: attachPath + '/' + name, name: name, handle: h, dirPath: attachPath, dirHandle: attachHandle };
              registerNewImage(entry);
              createdThisRun.add(low(entry.path));
              return { name: name, path: entry.path, handle: h, created: true };
            });
          });
        });
      }
      return attempt();
    });
  }

  function track(ledger, src, res, notePath) {
    var k = low(src.path);
    if (createdThisRun.has(k)) return;
    var rec = ledger.get(k);
    if (!rec) { rec = { src: src, copies: new Map(), notes: new Set(), outcome: null, reason: null }; ledger.set(k, rec); }
    rec.copies.set(low(res.path), res);
    rec.notes.add(notePath);
  }

  function processNote(md, ledger, stats) {
    return readText(md.handle).then(function (original) {
      var refs = VO.parseRefs(original, true).filter(function (r) { return !r.isOnline; });
      if (refs.length === 0) return;
      var attachPath = attachDirOf(md);
      var attachHandle = null;
      var swaps = [];
      var chain = Promise.resolve();

      refs.forEach(function (ref) {
        chain = chain.then(function () {
          var src = locate(ref, md);
          if (!src) {
            var matches = VO.state.imageIndex.get(low(ref.fileName)) || [];
            if (matches.length > 1) {
              stats.ambiguous++;
              log('AMBIGUOUS (skipped): ' + ref.fileName + ' in ' + md.path, 'warn');
            } else {
              stats.broken++;
              log('BROKEN (skipped): ' + ref.fileName + ' in ' + md.path, 'warn');
            }
            return;
          }
          var destName = src.name;
          var step = Promise.resolve();
          if (!isInAttachDir(src, md)) {
            step = (attachHandle ? Promise.resolve(attachHandle) : VO.getOrCreateDir(md.dirHandle, VO.ATTACH_FOLDER)).then(function (h) {
              attachHandle = h;
              return placeCopy(src, h, attachPath);
            }).then(function (res) {
              destName = res.name;
              track(ledger, src, res, md.path);
              if (res.created) {
                stats.copied++;
                log('Copied ' + src.path + ' \u2192 ' + res.path, 'ok');
              } else {
                stats.reused++;
              }
            });
          }
          return step.then(function () {
            var newRaw = canonicalRaw(destName, ref.suffix);
            if (newRaw !== ref.raw) swaps.push({ raw: ref.raw, newRaw: newRaw });
          });
        });
      });

      return chain.then(function () {
        if (swaps.length === 0) return;
        // two-pass swap through placeholders so one rewrite can never be
        // picked up by the next one
        var content = original;
        swaps.forEach(function (s, i) { content = content.split(s.raw).join('\u0000' + i + '\u0000'); });
        swaps.forEach(function (s, i) { content = content.split('\u0000' + i + '\u0000').join(s.newRaw); });
        return VO.safeWriteMarkdown(md, original, content).then(function (res) {
          if (!res.skipped) {
            stats.notesUpdated++;
            log('Rewrote ' + plural(swaps.length, 'reference', 'references') + ' in ' + md.path, 'ok');
          }
        });
      });
    });
  }

  function runCopyPhase(ledger, stats) {
    return VO.buildIndexes().then(function () {
      var mds = VO.state.mdFiles;
      var i = 0;
      function step() {
        if (i >= mds.length) return Promise.resolve();
        var md = mds[i];
        setProgress('org', 'Copying images: ' + md.path, ((i + 1) / Math.max(mds.length, 1)) * 65);
        return processNote(md, ledger, stats).catch(function (e) {
          stats.errors++;
          var msg = md.path + ': ' + e.message;
          stats.errorDetails.push(msg);
          log('Error in ' + msg, 'err');
        }).then(function () {
          i++;
          if (i % 10 === 0) return tick().then(step);
          return step();
        });
      }
      return step();
    });
  }

  // ===========================================================================
  // ORGANIZE: verify + remove phase
  // ===========================================================================
  // Every string in the text that looks like an image path, turned into the
  // vault paths it could mean (relative to the file, and from the vault root).
  function mentionedPaths(text, dirPath, into) {
    var norm = text.replace(/%20/g, ' ').replace(/\\/g, '/');
    var re = /[^\n\r"'()\[\]<>|#:,*]{1,300}?\.(?:webp|png|jpe?g|gif|svg|bmp|avif|tiff?|heic|heif|ico)/gi;
    var m;
    while ((m = re.exec(norm))) {
      var s = m[0];
      var starts = [0];
      for (var k = 0; k < s.length; k++) if (s.charAt(k) === ' ') starts.push(k + 1);
      starts.forEach(function (st) {
        var cand = s.slice(st).trim();
        if (!cand) return;
        into.add(low(VO.normalizeRelative(dirPath, cand)));
        into.add(low(VO.normalizeRelative('', cand)));
      });
    }
  }

  function snapshotVault() {
    // Fresh index, then: which source paths do notes resolve to, and which
    // image paths do notes and canvases still mention in any form.
    return VO.buildIndexes().then(function () {
      var resolved = new Map();     // lower path -> first note that resolves to it
      var mentioned = new Set();
      var mds = VO.state.mdFiles, cvs = VO.state.canvasFiles;
      var i = 0;
      function noteStep() {
        if (i >= mds.length) return Promise.resolve();
        var md = mds[i];
        setProgress('org', 'Checking references: ' + md.path, 65 + ((i + 1) / Math.max(mds.length, 1)) * 15);
        return readText(md.handle).then(function (content) {
          var stripped = content;
          VO.parseRefs(content, true).forEach(function (ref) {
            // embeds are judged by where they resolve; only what is left over
            // (frontmatter, plain links, ...) is checked as a path mention
            stripped = stripped.split(ref.raw).join(' ');
            if (ref.isOnline) return;
            var src = locate(ref, md);
            if (src && !resolved.has(low(src.path))) resolved.set(low(src.path), md.path);
          });
          mentionedPaths(stripped, md.dirPath, mentioned);
        }).catch(function (e) {
          // an unreadable note is treated as "might reference anything"
          resolved.set('*unreadable*', md.path);
          log('Read error in ' + md.path + ': ' + e.message, 'err');
        }).then(function () {
          i++;
          if (i % 25 === 0) return tick().then(noteStep);
          return noteStep();
        });
      }
      function canvasStep(j) {
        if (j >= cvs.length) return Promise.resolve();
        return readText(cvs[j].handle).then(function (content) {
          mentionedPaths(content, cvs[j].dirPath, mentioned);
        }).catch(function () {
          resolved.set('*unreadable*', cvs[j].path);
        }).then(function () { return canvasStep(j + 1); });
      }
      return noteStep().then(function () { return canvasStep(0); }).then(function () {
        return { resolved: resolved, mentioned: mentioned, indexIncomplete: VO.state.indexWarnings.length > 0 };
      });
    });
  }

  function verifyCopyExists(rec) {
    return rec.src.handle.getFile().then(function (srcFile) {
      var copies = Array.from(rec.copies.values());
      var idx = 0;
      function next() {
        if (idx >= copies.length) return Promise.resolve(false);
        var c = copies[idx++];
        return c.handle.getFile().then(function (f) { return sameBytes(srcFile, f); }).then(function (same) {
          return same ? true : next();
        }).catch(function () { return next(); });
      }
      return next();
    });
  }

  function runRemovePhase(ledger, stats, removeNow) {
    var recs = Array.from(ledger.values()).filter(function (r) { return r.outcome !== 'removed'; });
    if (!removeNow) {
      recs.forEach(function (r) { r.outcome = 'kept'; r.reason = 'removal was turned off'; });
      return Promise.resolve();
    }
    if (recs.length === 0) return Promise.resolve();
    return snapshotVault().then(function (snap) {
      var i = 0;
      function step() {
        if (i >= recs.length) return Promise.resolve();
        var rec = recs[i];
        setProgress('org', 'Removing originals: ' + rec.src.path, 80 + ((i + 1) / recs.length) * 20);
        var k = low(rec.src.path);
        var reason = null;
        if (snap.indexIncomplete) reason = 'a vault folder could not be scanned, so nothing was removed';
        else if (snap.resolved.has('*unreadable*')) reason = 'a file could not be read, so nothing was removed';
        else if (snap.resolved.has(k)) reason = 'still used by ' + snap.resolved.get(k);
        else if (snap.mentioned.has(k)) reason = 'its path is still mentioned in a note or canvas';

        var p = reason ? Promise.resolve() : verifyCopyExists(rec).then(function (ok) {
          if (!ok) reason = 'no verified identical copy found';
        }).catch(function () { reason = 'original could not be read'; });

        return p.then(function () {
          if (reason) { rec.outcome = 'kept'; rec.reason = reason; stats.kept++; return; }
          return VO.safeDeleteImageFile(rec.src).then(function () {
            rec.outcome = 'removed'; rec.reason = null; stats.removed++;
            log('Removed original: ' + rec.src.path, 'ok');
          }).catch(function (e) {
            rec.outcome = 'kept'; rec.reason = 'delete failed: ' + e.message; stats.kept++;
            log('Could not remove ' + rec.src.path + ': ' + e.message, 'err');
          });
        }).then(function () { i++; return step(); });
      }
      return step();
    });
  }

  // Best-effort record of what was copied and removed, next to the note backups.
  function writeRunLog(ledger, stats) {
    var entries = Array.from(ledger.values()).map(function (r) {
      return {
        original: r.src.path,
        copies: Array.from(r.copies.values()).map(function (c) { return c.path; }),
        outcome: r.outcome, reason: r.reason
      };
    });
    var body = JSON.stringify({ time: new Date().toISOString(), stats: { copied: stats.copied, reused: stats.reused, notesUpdated: stats.notesUpdated, removed: stats.removed, kept: stats.kept }, images: entries }, null, 2);
    var name = 'organize-log-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
    return VO.getOrCreateDir(VO.state.rootHandle, VO.BACKUP_FOLDER).then(function (dir) {
      return dir.getFileHandle(name, { create: true });
    }).then(function (fh) {
      return fh.createWritable().then(function (w) { return w.write(body).then(function () { return w.close(); }); });
    }).then(function () {
      log('Run log saved to ' + VO.BACKUP_FOLDER + '/' + name, 'info');
    }).catch(function (e) {
      log('Could not write run log: ' + e.message, 'warn');
    });
  }

  function newStats() {
    return { notesUpdated: 0, copied: 0, reused: 0, broken: 0, ambiguous: 0, errors: 0, errorDetails: [], removed: 0, kept: 0 };
  }

  function runOrganize(removeAfter) {
    if (busy) return;
    if (!VO.beginOperation()) return;
    busy = true;
    show('orgRunning');
    setProgress('org', 'Starting...', 0);
    var ledger = new Map();
    var stats = newStats();
    createdThisRun = new Set();
    return runCopyPhase(ledger, stats).then(function () {
      return runRemovePhase(ledger, stats, removeAfter);
    }).then(function () {
      var incomplete = !!(plan && (plan.readErrors.length || VO.state.indexWarnings.length));
      if (!removeAfter && incomplete) {
        ledger.forEach(function (r) {
          if (r.outcome === 'kept' && r.reason === 'removal was turned off') r.reason = 'scan was incomplete; original removal is disabled';
        });
      }
      // 'kept' can also be set by the removal-off branch, so count from the ledger
      stats.kept = 0; stats.removed = 0;
      ledger.forEach(function (r) { if (r.outcome === 'removed') stats.removed++; else stats.kept++; });
      lastRun = { ledger: ledger, stats: stats, incomplete: incomplete };
      return writeRunLog(ledger, stats);
    }).then(function () {
      log('Organize complete: ' + stats.copied + ' copied, ' + stats.notesUpdated + ' notes rewritten, ' + stats.removed + ' originals removed, ' + stats.kept + ' kept, ' + stats.errors + ' errors', stats.errors ? 'warn' : 'ok');
      VO.setWorkflowStatus('organize', stats.errors ? 'Organize finished with warnings. Review the results and error details.' : 'Organize complete. Run another audit to verify the new links.');
      renderDone();
    }).catch(function (e) {
      log('Organize failed: ' + e.message, 'err');
      lastRun = { ledger: ledger, stats: stats };
      renderDone();
    }).then(function () { busy = false; VO.endOperation(); });
  }

  function removePending() {
    if (busy || !lastRun) return;
    if (!VO.beginOperation()) return;
    busy = true;
    show('orgRunning');
    setProgress('org', 'Starting...', 80);
    var ledger = lastRun.ledger, stats = lastRun.stats;
    // verification re-reads everything, so a note edited meanwhile is respected
    return runRemovePhase(ledger, stats, true).then(function () {
      stats.kept = 0; stats.removed = 0;
      ledger.forEach(function (r) { if (r.outcome === 'removed') stats.removed++; else stats.kept++; });
      return writeRunLog(ledger, stats);
    }).then(function () {
      renderDone();
    }).catch(function (e) {
      log('Removal failed: ' + e.message, 'err');
      renderDone();
    }).then(function () { busy = false; VO.endOperation(); });
  }

  // ===========================================================================
  // DONE VIEW
  // ===========================================================================
  function renderDone() {
    var st = lastRun.stats, ledger = lastRun.ledger;
    var pending = 0;
    ledger.forEach(function (r) { if (r.outcome === 'kept' && r.reason === 'removal was turned off') pending++; });

    $('orgDoneTitle').textContent = st.errors ? 'Finished with some problems' : 'Done';
    var parts = [plural(st.copied, 'image', 'images') + ' copied'];
    if (st.reused) parts.push(plural(st.reused, 'existing copy', 'existing copies') + ' reused');
    parts.push(plural(st.notesUpdated, 'note', 'notes') + ' updated');
    parts.push(plural(st.removed, 'original', 'originals') + ' removed');
    $('orgDoneSub').textContent = parts.join(', ') + '.';

    $('orgDoneNotes').textContent = st.notesUpdated;
    $('orgDoneCopied').textContent = st.copied;
    $('orgDoneRemoved').textContent = st.removed;
    $('orgDoneKept').textContent = st.kept;
    $('orgDoneBroken').textContent = st.broken;
    $('orgDoneAmbiguous').textContent = st.ambiguous;
    $('orgDoneErrors').textContent = st.errors;

    $('orgBtnRemoveNow').hidden = (pending === 0 || lastRun.incomplete);
    $('orgBtnRemoveNow').textContent = 'Remove ' + plural(pending, 'original', 'originals') + ' now';
    $('orgBtnFixBroken').hidden = (st.broken === 0 && st.ambiguous === 0);

    var errBox = $('orgDoneErrorBox'), errRows = $('orgDoneErrorRows');
    errRows.innerHTML = '';
    errBox.hidden = (st.errorDetails.length === 0);
    st.errorDetails.forEach(function (e) { errRows.appendChild(el('div', 'row', escapeHtml(e))); });

    var tbody = $('orgLedgerBody');
    tbody.innerHTML = '';
    var recs = Array.from(ledger.values()).sort(function (a, b) { return a.src.path < b.src.path ? -1 : a.src.path > b.src.path ? 1 : 0; });
    $('orgLedgerLabel').textContent = 'Copy ledger: ' + plural(recs.length, 'original', 'originals') + ' tracked';
    $('orgLedger').hidden = (recs.length === 0);
    recs.forEach(function (r) {
      var tr = document.createElement('tr');
      var copies = Array.from(r.copies.values()).map(function (c) { return escapeHtml(c.path); }).join('<br>');
      var out = r.outcome === 'removed'
        ? '<span class="pill-copies">removed</span>'
        : '<span class="pill-kept">kept</span><span class="other">' + escapeHtml(r.reason || '') + '</span>';
      tr.innerHTML = '<td class="path">' + escapeHtml(r.src.path) + '</td><td class="path">' + copies + '</td><td>' + out + '</td>';
      tbody.appendChild(tr);
    });

    show('orgDone');
  }

  // ===========================================================================
  // Wiring
  // ===========================================================================
  $('orgBtnSelect').addEventListener('click', function () { $('btnSelectVault').click(); });
  $('orgBtnReconnect').addEventListener('click', function () { $('btnReconnect').click(); });
  $('orgRescan').addEventListener('click', scan);
  $('orgBtnAgain').addEventListener('click', scan);
  $('orgBtnFixBroken').addEventListener('click', function () {
    var tab = document.querySelector('.step[data-step="repair"]');
    if (tab) tab.click();
  });
  $('orgBtnRemoveNow').addEventListener('click', function () {
    var n = 0;
    lastRun.ledger.forEach(function (r) { if (r.outcome === 'kept' && r.reason === 'removal was turned off') n++; });
    confirmModal(
      'Remove ' + plural(n, 'original', 'originals') + '?',
      'Each original is deleted only if no note or canvas still uses it and a byte-identical copy exists in an attachments folder right now. The vault is re-read first. This cannot be undone.',
      'Remove originals'
    ).then(function (ok) { if (ok) removePending(); });
  });

  $('btnOrganize').addEventListener('click', function () {
    if (!plan || busy) return;
    var removeAfter = $('orgDeleteOriginals').checked;
    var work = plan.copyPairs + plan.relink;
    var body =
      '<ul class="modal-list">' +
      '<li>Copies images into an <code>' + VO.ATTACH_FOLDER + '/</code> folder next to each of the <b>' + plan.notes.length + '</b> notes that need it.</li>' +
      '<li>Rewrites image links in those notes. Each note is backed up to <code>' + VO.BACKUP_FOLDER + '/</code> first.</li>' +
      (removeAfter
        ? '<li>Afterwards removes originals that were copied and that nothing uses any more, up to <b>' + plan.removable + '</b>. An image shared by several notes is only removed once every note has its own copy.</li>'
        : '<li>Originals are kept. You can remove them afterwards from the results screen.</li>') +
      '</ul>';
    confirmModal('Organize ' + plural(work, 'image', 'images') + '?', body, 'Organize vault').then(function (ok) {
      if (ok) runOrganize(removeAfter);
    });
  });

  VO.on('pending', function (handle) {
    $('orgBtnReconnect').hidden = false;
    $('orgBtnReconnect').textContent = 'Reconnect: ' + handle.name;
  });
  function organizeTabActive() { return $('panel-organize').classList.contains('active'); }
  VO.on('connected', function () {
    $('orgBtnReconnect').hidden = true;
    if (organizeTabActive()) scan();
  });
  // step 3 scans fresh every time it is opened, so it reflects any repairs
  document.querySelector('.step[data-step="organize"]').addEventListener('click', function () {
    if (VO.state.rootHandle && !busy && $('orgDone').hidden) scan();
  });

  show('orgConnect');
})();

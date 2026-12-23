/*!
 * Obsidian Vault Image Organizer - features.js
 * ------------------------------------
 * The extra tools (the main one-click flow lives in organize.js):
 *   1. Audit       - read-only report of every image reference.
 *   2. Repair       - relinks broken image references to wherever the file
 *                      actually lives anywhere in the vault, fixes messy
 *                      path syntax, and suggests fuzzy matches for refs that
 *                      can't be resolved exactly (never auto-applied).
 *   3. Cleanup      - orphaned images, duplicate images, and empty folders
 *                      (structure cleanup).
 *
 * Every write goes through VO.safeWriteMarkdown (backup + never-shrink
 * guard) and every delete through VO.safeDeleteImageFile. Image references
 * are never guessed at automatically - only deterministic, found-on-disk
 * matches are applied without confirmation; everything else is a suggestion
 * the user has to tick and confirm.
 *
 * Depends on core.js being loaded first (uses window.VO).
 */
(function () {
  'use strict';

  var VO = window.VO;
  var $ = VO.$, el = VO.el, escapeHtml = VO.escapeHtml, formatBytes = VO.formatBytes;
  var log = VO.log, confirmModal = VO.confirmModal, setProgress = VO.setProgress;

  // ===========================================================================
  // AUDIT (read-only)
  // ===========================================================================
  $('btnRunAudit').addEventListener('click', function () {
    if (!VO.beginOperation()) return;
    var btn = $('btnRunAudit');
    btn.disabled = true;
    $('welcomeGuide').hidden = true;
    $('auditEmpty').hidden = true;
    $('auditResults').innerHTML = '';
    $('auditBroken').hidden = true;
    $('auditStats').hidden = true;
    $('auditIndexWarning').hidden = true;
    var prog = $('auditProgress');
    prog.hidden = false;
    setProgress('audit', 'Building indexes…', 0);

    VO.buildIndexes().then(function () {
      if (VO.state.indexWarnings && VO.state.indexWarnings.length) {
        $('auditIndexWarning').hidden = false;
        $('auditIndexWarning').innerHTML = '<strong>Some folders could not be read.</strong> The results below cover the readable part of the vault. Check the activity log and verify access before making cleanup changes.';
      }
      var totals = { refs: 0, clean: 0, needs: 0, broken: 0, ambiguous: 0, online: 0 };
      var brokenList = [];
      var results = [];
      var readErrors = [];
      var n = VO.state.mdFiles.length;
      var i = 0;

      function step() {
        if (i >= n) return Promise.resolve();
        var md = VO.state.mdFiles[i];
        setProgress('audit', md.path, ((i + 1) / Math.max(n, 1)) * 100);
        return md.handle.getFile().then(function (file) { return file.text(); }).then(function (content) {
          var refs = VO.parseRefs(content);
          if (refs.length > 0) {
            var fileResult = { path: md.path, refs: [] };
            refs.forEach(function (ref) {
              totals.refs++;
              if (ref.isOnline) {
                totals.online++;
                fileResult.refs.push({ fileName: ref.fileName, status: 'online' });
                return;
              }
              var r = VO.resolveRef(ref, md.dirPath);
              if (r.ambiguous) {
                totals.ambiguous++;
                fileResult.refs.push({ fileName: ref.fileName, status: 'ambiguous', candidates: r.candidates.map(function (c) { return c.path; }) });
              } else if (!r.found) {
                totals.broken++;
                fileResult.refs.push({ fileName: ref.fileName, status: 'broken' });
                brokenList.push({ path: md.path, raw: ref.raw });
              } else if (r.isClean) {
                totals.clean++;
                fileResult.refs.push({ fileName: ref.fileName, status: 'clean' });
              } else {
                totals.needs++;
                fileResult.refs.push({ fileName: ref.fileName, status: 'needs', foundAt: r.sourcePath });
              }
            });
            results.push(fileResult);
          }
          i++;
          return step();
        }).catch(function (e) {
          log('Read error in ' + md.path + ': ' + e.message, 'err');
          readErrors.push({ path: md.path, message: e.message });
          i++;
          return step();
        });
      }

      return step().then(function () {
        renderAudit(results, totals, brokenList);
        if (readErrors.length || VO.state.indexWarnings.length) {
          $('auditIndexWarning').hidden = false;
          $('auditIndexWarning').innerHTML = '<strong>Audit is incomplete.</strong> ' + readErrors.length + ' note(s) could not be read and ' + VO.state.indexWarnings.length + ' folder(s) could not be scanned. Results cover only readable content; resolve access issues and rescan before cleanup.';
        }
        log('Audit complete - ' + totals.refs + ' refs (' + totals.clean + ' clean, ' + totals.needs + ' need organizing, ' + totals.broken + ' broken, ' + totals.ambiguous + ' need a file choice, ' + totals.online + ' online)', readErrors.length || VO.state.indexWarnings.length ? 'warn' : 'ok');
        VO.setWorkflowStatus('audit', readErrors.length || VO.state.indexWarnings.length ? 'Audit incomplete. Resolve access issues and rescan before cleanup.' : 'Audit complete. Review the counts, then continue to Repair if needed.');
      });
    }).catch(function (e) {
      log('Audit failed: ' + e.message, 'err');
      $('auditEmpty').hidden = false;
      $('auditEmpty').innerHTML = '<strong>Could not read this vault.</strong><br><span class="empty-detail">' + escapeHtml(e.message || 'The folder could not be indexed.') + '</span><br><button id="auditRetry" class="btn btn-primary" style="margin-top:14px">Try again</button>';
      var retry = $('auditRetry');
      if (retry) retry.addEventListener('click', function () { btn.click(); });
      VO.setWorkflowStatus('audit', 'The vault could not be indexed. Check permission or try selecting the vault folder again.');
    }).then(function () {
      prog.hidden = true;
      btn.disabled = false;
      VO.endOperation();
    });
  });

  $('auditSelect').addEventListener('click', function () { $('btnSelectVault').click(); });
  $('welcomeSelectVault').addEventListener('click', function () { $('btnSelectVault').click(); });
  // step 1 starts by itself as soon as a vault is connected
  VO.on('connected', function () { $('btnRunAudit').click(); });

  function statusBadge(status) {
    var map = { clean: 'Clean', needs: 'Needs organizing', broken: 'Broken', ambiguous: 'Choose image', online: 'Online' };
    return '<span class="badge badge-' + status + '">' + map[status] + '</span>';
  }

  function renderAudit(results, totals, brokenList) {
    $('statMdFiles').textContent = VO.state.mdFiles.length;
    $('statTotalRefs').textContent = totals.refs;
    $('statClean').textContent = totals.clean;
    $('statNeeds').textContent = totals.needs;
    $('statBroken').textContent = totals.broken;
    $('statAmbiguous').textContent = totals.ambiguous;
    $('statOnline').textContent = totals.online;
    $('auditStats').hidden = false;

    var container = $('auditResults');
    container.innerHTML = '';
    if (results.length === 0) {
      $('auditEmpty').hidden = false;
      $('auditEmpty').textContent = 'No image references found in this vault.';
    } else {
      results.forEach(function (fr) {
        var counts = { clean: 0, needs: 0, broken: 0, ambiguous: 0, online: 0 };
        fr.refs.forEach(function (r) { counts[r.status]++; });
        var details = el('details', 'file-group');
        var summary = el('summary', null,
          '<span class="fpath">' + escapeHtml(fr.path) + '</span>' +
          '<span class="fcounts">' +
            (counts.broken ? '<span class="mini" style="color:var(--rust)">' + counts.broken + ' broken</span>' : '') +
            (counts.needs ? '<span class="mini" style="color:var(--amber)">' + counts.needs + ' needs</span>' : '') +
            (counts.clean ? '<span class="mini" style="color:var(--teal)">' + counts.clean + ' clean</span>' : '') +
            (counts.ambiguous ? '<span class="mini" style="color:var(--amber)">' + counts.ambiguous + ' need a choice</span>' : '') +
          '</span>'
        );
        details.appendChild(summary);
        var rows = el('div', 'ref-rows');
        fr.refs.forEach(function (r) {
          var row = el('div', 'ref-row');
          row.innerHTML = statusBadge(r.status) + '<span class="fname">' + escapeHtml(r.fileName) + '</span>' +
            (r.foundAt ? '<span class="found-at">' + escapeHtml(r.foundAt) + '</span>' : '') +
            (r.candidates ? '<span class="found-at">Possible files: ' + escapeHtml(r.candidates.join(' · ')) + '</span>' : '');
          rows.appendChild(row);
        });
        details.appendChild(rows);
        container.appendChild(details);
      });
    }

    if (brokenList.length > 0) {
      $('auditBroken').hidden = false;
      var rowsEl = $('auditBrokenRows');
      rowsEl.innerHTML = '';
      brokenList.forEach(function (b) {
        rowsEl.appendChild(el('div', 'row', escapeHtml(b.path) + '  →  ' + escapeHtml(b.raw)));
      });
    }
  }

  // ===========================================================================
  // REPAIR - relinks broken refs to wherever the image actually lives
  // anywhere in the vault, and cleans up path syntax. Never touches refs
  // that are already correct. Fuzzy suggestions are never auto-applied.
  // ===========================================================================
  var repairGroups = []; // {path, dirPath, name, handle, dirHandle, originalContent, fixes:[], suggestions:[]}
  var repairPreviewUrls = [];

  function clearRepairPreviewUrls() {
    repairPreviewUrls.forEach(function (url) { URL.revokeObjectURL(url); });
    repairPreviewUrls = [];
  }

  // What a reference's raw text *should* be, given a deterministic
  // resolution. Returns null when already correct (minimal diffs only).
  function buildIdealRaw(ref, r, mdDirPath) {
    if (!r.found) return null;
    if (ref.isWiki) {
      if (r.strategy === 'attachments') return null; // already correct, don't touch
      var key = r.sourceEntry.name.toLowerCase();
      var sameNameCount = (VO.state.imageIndex.get(key) || []).length;
      var targetInner = sameNameCount === 1 ? r.sourceEntry.name : r.sourcePath;
      return '![[' + targetInner + (ref.suffix || '') + ']]';
    } else {
      var relTarget = VO.relativize(mdDirPath, r.sourcePath);
      var altMatch = /^!\[([^\]]*)\]/.exec(ref.raw);
      var alt = altMatch ? altMatch[1] : '';
      var titleMatch = /\s+(?:"[^"]*"|'[^']*')\s*\)$/.exec(ref.raw);
      return '![' + alt + '](' + relTarget + (titleMatch ? titleMatch[0].replace(/\)$/, '') : '') + ')';
    }
  }

  $('btnScanRepairs').addEventListener('click', function () {
    if (!VO.beginOperation()) return;
    var btn = $('btnScanRepairs');
    btn.disabled = true;
    $('repairEmpty').hidden = true;
    $('repairResults').hidden = true;
    $('repairStats').hidden = true;
    $('repairScanWarning').hidden = true;
    clearRepairPreviewUrls();
    var prog = $('repairProgress');
    prog.hidden = false;
    setProgress('repair', 'Building indexes…', 0);

    VO.buildIndexes().then(function () {
      var n = VO.state.mdFiles.length;
      var i = 0;
      var groups = [];
      var totals = { filesScanned: 0, fixable: 0, suggestions: 0, unmatched: 0, readErrors: 0 };

      function step() {
        if (i >= n) return Promise.resolve();
        var md = VO.state.mdFiles[i];
        setProgress('repair', md.path, ((i + 1) / Math.max(n, 1)) * 100);
        return md.handle.getFile().then(function (file) { return file.text(); }).then(function (content) {
          totals.filesScanned++;
          var refs = VO.parseRefs(content).filter(function (r) { return !r.isOnline; });
          var fixes = [];
          var suggestions = [];
          refs.forEach(function (ref) {
            var r = VO.resolveRef(ref, md.dirPath);
            if (r.found) {
              var proposed = buildIdealRaw(ref, r, md.dirPath);
              if (proposed && proposed !== ref.raw) {
                fixes.push({ ref: ref, newRaw: proposed, strategy: r.strategy });
                totals.fixable++;
              }
            } else {
              var candidates = r.ambiguous
                ? r.candidates.map(function (entry) { return { entry: entry, distance: 0 }; })
                : VO.findFuzzyCandidates(ref, 3);
              if (candidates.length > 0) {
                suggestions.push({ ref: ref, candidates: candidates, exactAmbiguity: !!r.ambiguous });
                totals.suggestions++;
              } else {
                totals.unmatched++;
              }
            }
          });
          if (fixes.length > 0 || suggestions.length > 0) {
            groups.push({
              path: md.path, dirPath: md.dirPath, name: md.name, handle: md.handle, dirHandle: md.dirHandle,
              originalContent: content, fixes: fixes, suggestions: suggestions
            });
          }
          i++;
          return step();
        }).catch(function (e) {
          log('Read error in ' + md.path + ': ' + e.message, 'err');
          totals.readErrors++;
          i++;
          return step();
        });
      }

      return step().then(function () {
        repairGroups = groups;
        renderRepairs(totals);
        if (totals.readErrors || VO.state.indexWarnings.length) {
          $('repairScanWarning').hidden = false;
          $('repairScanWarning').textContent = 'Repair scan incomplete: ' + totals.readErrors + ' note(s) unreadable and ' + VO.state.indexWarnings.length + ' folder(s) skipped. Review access and rescan before relying on these results.';
        }
        log('Repair scan complete - ' + totals.fixable + ' fixable, ' + totals.suggestions + ' possible match(es), ' + totals.unmatched + ' unmatched', 'ok');
        VO.setWorkflowStatus('repair', 'Repair scan complete. Review every proposed change before applying it.');
      });
    }).catch(function (e) {
      log('Repair scan failed: ' + e.message, 'err');
    }).then(function () {
      prog.hidden = true;
      btn.disabled = false;
      VO.endOperation();
    });
  });

  function renderRepairs(totals) {
    clearRepairPreviewUrls();
    $('repairStatFiles').textContent = totals.filesScanned;
    $('repairStatFixable').textContent = totals.fixable;
    $('repairStatSuggestions').textContent = totals.suggestions;
    $('repairStatUnmatched').textContent = totals.unmatched;
    $('repairStats').hidden = false;

    var container = $('repairResults');
    container.innerHTML = '';
    if (repairGroups.length === 0) {
      $('repairEmpty').hidden = false;
      $('repairEmpty').textContent = 'Nothing to fix - every reference that can be resolved already points at the right place.';
      $('repairResults').hidden = true;
      return;
    }

    repairGroups.forEach(function (grp, gi) {
      var details = el('details', 'file-group');
      var summary = el('summary', null,
        '<span class="fpath">' + escapeHtml(grp.path) + '</span>' +
        '<span class="fcounts">' +
          (grp.fixes.length ? '<span class="mini" style="color:var(--teal)">' + grp.fixes.length + ' fixable</span>' : '') +
          (grp.suggestions.length ? '<span class="mini" style="color:var(--amber)">' + grp.suggestions.length + ' possible</span>' : '') +
        '</span>'
      );
      details.appendChild(summary);
      var rows = el('div', 'ref-rows');

      grp.fixes.forEach(function (fx, fi) {
        var row = el('div', 'repair-row');
        row.innerHTML =
          '<input type="checkbox" class="fix-check" checked data-g="' + gi + '" data-f="' + fi + '">' +
          '<div class="rtext"><span class="badge badge-fix">Fix</span> ' +
          '<span class="rfrom">' + escapeHtml(fx.ref.raw) + '</span><span class="rarrow">&rarr;</span><span class="rto">' + escapeHtml(fx.newRaw) + '</span>' +
          '<div class="rnote">matched by ' + escapeHtml(fx.strategy || 'syntax cleanup') + '</div></div>';
        rows.appendChild(row);
      });

      grp.suggestions.forEach(function (sg, si) {
        var row = el('div', 'repair-row');
        var candHtml = sg.candidates.map(function (c, ci) {
          return '<label class="rcandidate"><input type="radio" name="sugg-' + gi + '-' + si + '" class="sugg-radio" data-g="' + gi + '" data-s="' + si + '" data-c="' + ci + '">' +
            '<img class="repair-thumb" loading="lazy" alt="" aria-hidden="true">' +
            escapeHtml(c.entry.path) + ' <span style="opacity:.7">' + (sg.exactAmbiguity ? '(same filename)' : '(similarity: ' + c.distance + ' edit' + (c.distance === 1 ? '' : 's') + ')') + '</span></label>';
        }).join('');
        row.innerHTML =
          '<input type="checkbox" class="sugg-apply" data-g="' + gi + '" data-s="' + si + '">' +
          '<div class="rtext"><span class="badge badge-suggest">' + (sg.exactAmbiguity ? 'Choose the exact file' : 'Possible match') + '</span> <span class="rfrom">' + escapeHtml(sg.ref.raw) + '</span>' +
          '<div class="rcandidates">' + candHtml + '</div>' +
          '<div class="rnote">Not applied automatically - tick the box and confirm the right candidate, then apply.</div></div>';
        Array.prototype.forEach.call(row.querySelectorAll('.rcandidate'), function (label, ci) {
          var img = label.querySelector('.repair-thumb');
          sg.candidates[ci].entry.handle.getFile().then(function (file) {
            if (!img.isConnected) return;
            var url = URL.createObjectURL(file);
            repairPreviewUrls.push(url);
            img.src = url;
          }).catch(function () { if (img.isConnected) img.hidden = true; });
        });
        rows.appendChild(row);
      });

      details.appendChild(rows);
      container.appendChild(details);
    });
    $('repairResults').hidden = false;
  }

  $('repairSelectAll').addEventListener('click', function () {
    document.querySelectorAll('.fix-check').forEach(function (cb) { cb.checked = true; });
  });
  $('repairSelectNone').addEventListener('click', function () {
    document.querySelectorAll('.fix-check').forEach(function (cb) { cb.checked = false; });
  });

  $('btnApplyRepairs').addEventListener('click', function () {
    var toApply = [];
    repairGroups.forEach(function (grp, gi) {
      var replacements = [];
      grp.fixes.forEach(function (fx, fi) {
        var cb = document.querySelector('.fix-check[data-g="' + gi + '"][data-f="' + fi + '"]');
        if (cb && cb.checked) replacements.push({ oldRaw: fx.ref.raw, newRaw: fx.newRaw });
      });
      grp.suggestions.forEach(function (sg, si) {
        var apply = document.querySelector('.sugg-apply[data-g="' + gi + '"][data-s="' + si + '"]');
        if (apply && apply.checked) {
          var radio = document.querySelector('.sugg-radio[data-g="' + gi + '"][data-s="' + si + '"]:checked');
          if (!radio) { log('Skipped suggestion without an explicitly chosen file: ' + sg.ref.raw, 'warn'); return; }
          var ci = Number(radio.dataset.c);
          var chosen = sg.candidates[ci];
          var altMatch = /^!\[([^\]]*)\]/.exec(sg.ref.raw);
          var alt = altMatch ? altMatch[1] : '';
          var titleMatch = !sg.ref.isWiki && /\s+(?:"[^"]*"|'[^']*')\s*\)$/.exec(sg.ref.raw);
          var newRaw = sg.ref.isWiki
            ? '![[' + chosen.entry.path + (sg.ref.suffix || '') + ']]'
            : '![' + alt + '](' + VO.relativize(grp.dirPath, chosen.entry.path) + (titleMatch ? titleMatch[0].replace(/\)$/, '') : '') + ')';
          replacements.push({ oldRaw: sg.ref.raw, newRaw: newRaw });
        }
      });
      if (replacements.length > 0) toApply.push({ grp: grp, replacements: replacements });
    });

    if (toApply.length === 0) { log('No repairs selected to apply.', 'warn'); return; }

    var totalChanges = toApply.reduce(function (s, t) { return s + t.replacements.length; }, 0);
    var listHtml = toApply.map(function (t) { return escapeHtml(t.grp.path) + ' - ' + t.replacements.length + ' change(s)'; }).join('<br>');
    confirmModal(
      'Apply ' + totalChanges + ' fix(es) across ' + toApply.length + ' note(s)?',
      'A backup of each note\'s current content is written to <code>' + VO.BACKUP_FOLDER + '/</code> before it is changed, and the write is refused outright if it would shrink or empty the note.' +
      '<div class="targets">' + listHtml + '</div>',
      'Apply fixes'
    ).then(function (ok) {
      if (!ok) return;
      if (!VO.beginOperation()) return;
      var btn = $('btnApplyRepairs');
      btn.disabled = true;
      var applied = 0, errors = 0;
      var chain = Promise.resolve();
      toApply.forEach(function (t) {
        chain = chain.then(function () {
          var content = t.grp.originalContent;
          t.replacements.forEach(function (r) {
            content = content.split(r.oldRaw).join(r.newRaw);
          });
          var mdRef = { path: t.grp.path, name: t.grp.name, handle: t.grp.handle, dirPath: t.grp.dirPath, dirHandle: t.grp.dirHandle };
          return VO.safeWriteMarkdown(mdRef, t.grp.originalContent, content).then(function (res) {
            if (!res.skipped) {
              applied++;
              log('Repaired ' + t.replacements.length + ' reference(s) in ' + t.grp.path, 'ok');
            }
          }).catch(function (e) {
            errors++;
            log('Repair write refused for ' + t.grp.path + ': ' + e.message, 'err');
          });
        });
      });
      chain.then(function () {
        log('Repair apply complete - ' + applied + ' note(s) updated' + (errors ? ', ' + errors + ' refused/error(s)' : ''), errors ? 'warn' : 'ok');
        VO.setWorkflowStatus('repair', errors ? 'Repair finished with warnings. Check the activity log before continuing.' : 'Repair complete. Continue to Organize when the links look right.');
        btn.disabled = false;
        VO.endOperation();
        $('btnScanRepairs').click(); // rescan so the panel reflects the new state
      });
    });
  });

  // ===========================================================================
  // CLEANUP: ORPHANS
  // ===========================================================================
  var orphanRows = []; // {entry, isLastCopy, otherCopies}

  $('btnScanOrphans').addEventListener('click', function () {
    if (!VO.beginOperation()) return;
    var btn = $('btnScanOrphans');
    btn.disabled = true;
    $('orphansEmpty').hidden = true;
    $('orphansResults').hidden = true;
    $('orphansProgress').hidden = false;
    $('orphansProgressText').textContent = 'Building indexes…';

    VO.buildIndexes().then(function () {
      if (VO.state.indexWarnings.length) throw new Error('cleanup stopped: one or more vault folders could not be scanned; fix access and rescan first');
      $('orphansProgressText').textContent = 'Reading references from notes…';
      return VO.buildReferenceSets();
    }).then(function (sets) {
      if (sets.unreadable) throw new Error('cleanup stopped: one or more notes or canvases could not be read');
      $('orphansProgressText').textContent = 'Finding orphans…';
      orphanRows = [];
      VO.state.imageIndex.forEach(function (entries, key) {
        var nameRef = sets.referencedNames.has(key);
        entries.forEach(function (entry) {
          var pathRef = sets.referencedPaths.has(entry.path.toLowerCase());
          if (!nameRef && !pathRef) {
            var others = entries.filter(function (e2) { return e2 !== entry; });
            orphanRows.push({ entry: entry, isLastCopy: others.length === 0, otherCopies: others });
          }
        });
      });
      orphanRows.sort(function (a, b) { return a.entry.path < b.entry.path ? -1 : a.entry.path > b.entry.path ? 1 : 0; });
      return renderOrphans();
    }).catch(function (e) {
      log('Orphan scan failed: ' + e.message, 'err');
      $('orphansEmpty').hidden = false;
      $('orphansEmpty').textContent = 'Scan stopped: ' + e.message;
    }).then(function () {
      $('orphansProgress').hidden = true;
      btn.disabled = false;
      VO.endOperation();
    });
  });

  function renderOrphans() {
    var tbody = $('orphansTbody');
    tbody.innerHTML = '';
    if (orphanRows.length === 0) {
      $('orphansEmpty').hidden = false;
      $('orphansEmpty').textContent = 'No orphaned images found - vault is clean.';
      log('Orphan scan complete - no orphans found', 'ok');
      VO.setWorkflowStatus('cleanup', 'Orphan scan complete. No unreferenced images were found.');
      return Promise.resolve();
    }

    var sizePromises = orphanRows.map(function (row) {
      return row.entry.handle.getFile().then(function (f) { row.size = f.size; }).catch(function () { row.size = null; });
    });

    return Promise.all(sizePromises).then(function () {
      var totalSize = 0;
      orphanRows.forEach(function (row, idx) {
        if (row.size) totalSize += row.size;
        var tr = document.createElement('tr');
        var copiesLabel = row.isLastCopy
          ? '<span class="pill-last">ONLY FILE WITH THIS NAME</span>'
          : '<span class="pill-copies">' + (row.otherCopies.length + 1) + ' files share this name</span>';
        var others = row.otherCopies.map(function (o) { return '<span class="other">same-name file: ' + escapeHtml(o.path) + '</span>'; }).join('');
        tr.innerHTML =
          '<td><input type="checkbox" class="orphan-check" data-idx="' + idx + '"></td>' +
          '<td class="path">' + escapeHtml(row.entry.path) + others + '</td>' +
          '<td>' + (row.size != null ? formatBytes(row.size) : '-') + '</td>' +
          '<td>' + copiesLabel + '</td>';
        tbody.appendChild(tr);
      });
      $('orphansSummary').textContent = orphanRows.length + ' orphaned file(s) - ' + formatBytes(totalSize) + ' reclaimable';
      $('orphansResults').hidden = false;
      log('Orphan scan complete - ' + orphanRows.length + ' orphan(s), ' + formatBytes(totalSize) + ' reclaimable', 'ok');
      VO.setWorkflowStatus('cleanup', 'Orphan scan complete. Review the selected files before deleting anything.');
    });
  }

  $('orphansSelectAll').addEventListener('click', function () {
    document.querySelectorAll('.orphan-check').forEach(function (cb) { cb.checked = true; });
  });
  $('orphansSelectNone').addEventListener('click', function () {
    document.querySelectorAll('.orphan-check').forEach(function (cb) { cb.checked = false; });
  });
  $('btnDeleteOrphans').addEventListener('click', function () {
    var selected = [];
    document.querySelectorAll('.orphan-check:checked').forEach(function (cb) {
      selected.push(orphanRows[Number(cb.dataset.idx)]);
    });
    if (selected.length === 0) { log('No orphans selected for deletion.', 'warn'); return; }
    var listHtml = selected.map(function (r) { return escapeHtml(r.entry.path); }).join('<br>');
    confirmModal(
      'Permanently delete ' + selected.length + ' file(s)?',
      'Every file is re-checked for references immediately before deletion, and only recognised image files can ever be removed - notes are never touched.<br><br>This cannot be undone.<div class="targets">' + listHtml + '</div>',
      'Delete permanently'
    ).then(function (ok) {
      if (!ok) return;
      if (!VO.beginOperation()) return;
      return VO.buildIndexes().then(function () {
        if (VO.state.indexWarnings.length) throw new Error('one or more vault folders could not be scanned');
        return VO.buildReferenceSets();
      }).then(function (sets) {
        if (VO.state.indexWarnings.length) { log('Skipped deletion: one or more vault folders could not be scanned.', 'warn'); return; }
        if (sets.unreadable) {
          log('Skipped deletion: one or more notes or canvases could not be read.', 'warn');
          return;
        }
        var toDelete = [];
        selected.forEach(function (r) {
          var current = VO.findImageByExactPath(r.entry.path);
          if (!current) { log('Skipped delete (file changed or disappeared since review): ' + r.entry.path, 'warn'); return; }
          var stillReferenced = sets.referencedNames.has(r.entry.name.toLowerCase()) || sets.referencedPaths.has(r.entry.path.toLowerCase());
          if (stillReferenced) {
            log('Skipped delete (now referenced): ' + r.entry.path, 'warn');
          } else {
            toDelete.push({ entry: current, row: r });
          }
        });
        return Promise.all(toDelete.map(function (r) {
          return VO.safeDeleteImageFile(r.entry).then(function () {
            r.deleted = true;
            log('Deleted: ' + r.entry.path, 'ok');
          }).catch(function (e) {
            log('Delete error for ' + r.entry.path + ': ' + e.message, 'err');
          });
        })).then(function () {
          orphanRows = orphanRows.filter(function (r) { return !toDelete.some(function (item) { return item.deleted && item.row === r; }); });
          renderOrphans();
        });
      }).catch(function (e) { log('Skipped deletion: ' + e.message, 'warn'); }).then(function () { VO.endOperation(); });
    });
  });

  // ===========================================================================
  // CLEANUP: DUPLICATES
  // ===========================================================================
  var dupGroups = []; // {canonical, redundant: []}

  function hashImage(handle) {
    return handle.getFile().then(function (file) { return file.arrayBuffer(); }).then(function (buf) {
      return crypto.subtle.digest('SHA-256', buf);
    }).then(function (digest) {
      return Array.prototype.map.call(new Uint8Array(digest), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
    });
  }

  $('btnScanDuplicates').addEventListener('click', function () {
    if (!VO.beginOperation()) return;
    var btn = $('btnScanDuplicates');
    btn.disabled = true;
    $('duplicatesEmpty').hidden = true;
    $('duplicatesResults').hidden = true;
    var prog = $('duplicatesProgress');
    prog.hidden = false;
    setProgress('duplicates', 'Building indexes…', 0);

    VO.buildIndexes().then(function () {
      if (VO.state.indexWarnings.length) throw new Error('cleanup stopped: one or more vault folders could not be scanned; fix access and rescan first');
      var all = [];
      VO.state.imageIndex.forEach(function (arr) { all = all.concat(arr); });
      var hashMap = new Map();
      var n = all.length;
      var i = 0;

      function step() {
        if (i >= n) return Promise.resolve();
        var entry = all[i];
        setProgress('duplicates', 'Hashing ' + (i + 1) + ' / ' + n, ((i + 1) / Math.max(n, 1)) * 100);
        return hashImage(entry.handle).then(function (hash) {
          if (!hashMap.has(hash)) hashMap.set(hash, []);
          hashMap.get(hash).push(entry);
          i++;
          return step();
        }).catch(function (e) {
          log('Hash error for ' + entry.path + ': ' + e.message, 'err');
          i++;
          return step();
        });
      }

      return step().then(function () {
        dupGroups = [];
        hashMap.forEach(function (entries) {
          if (entries.length <= 1) return;
          var sorted = entries.slice().sort(function (a, b) {
            var aScore = a.path.toLowerCase().indexOf(VO.ATTACH_FOLDER + '/') !== -1 ? 0 : 1;
            var bScore = b.path.toLowerCase().indexOf(VO.ATTACH_FOLDER + '/') !== -1 ? 0 : 1;
            if (aScore !== bScore) return aScore - bScore;
            if (a.path.length !== b.path.length) return a.path.length - b.path.length;
            return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
          });
          dupGroups.push({ canonical: sorted[0], redundant: sorted.slice(1) });
        });
        renderDuplicates();
      });
    }).catch(function (e) {
      log('Duplicate scan failed: ' + e.message, 'err');
      $('duplicatesEmpty').hidden = false;
      $('duplicatesEmpty').textContent = 'Scan stopped: ' + e.message;
    }).then(function () {
      prog.hidden = true;
      btn.disabled = false;
      VO.endOperation();
    });
  });

  function renderDuplicates() {
    var container = $('duplicateGroups');
    container.innerHTML = '';
    if (dupGroups.length === 0) {
      $('duplicatesEmpty').hidden = false;
      $('duplicatesEmpty').textContent = 'No duplicate image content found.';
      log('Duplicate scan complete - no duplicates found', 'ok');
      VO.setWorkflowStatus('cleanup', 'Duplicate scan complete. No duplicate image content was found.');
      return;
    }
    var totalRedundant = 0;
    dupGroups.forEach(function (grp, gi) {
      totalRedundant += grp.redundant.length;
      var card = el('div', 'dup-group');
      card.innerHTML = '<div class="keep"><b>Keep</b>' + escapeHtml(grp.canonical.path) + '</div>';
      grp.redundant.forEach(function (r, ri) {
        var row = el('div', 'dup-row');
        row.innerHTML = '<input type="checkbox" class="dup-check" data-g="' + gi + '" data-r="' + ri + '"><span>' + escapeHtml(r.path) + '</span>';
        card.appendChild(row);
      });
      container.appendChild(card);
    });
    $('duplicatesSummary').textContent = dupGroups.length + ' duplicate group(s) - ' + totalRedundant + ' redundant file(s)';
    $('duplicatesResults').hidden = false;
    log('Duplicate scan complete - ' + dupGroups.length + ' group(s), ' + totalRedundant + ' redundant file(s)', 'ok');
    VO.setWorkflowStatus('cleanup', 'Duplicate scan complete. Review which redundant copies should be removed.');
  }

  $('dupSelectAllRedundant').addEventListener('click', function () {
    document.querySelectorAll('.dup-check').forEach(function (cb) { cb.checked = true; });
  });
  $('dupSelectNone').addEventListener('click', function () {
    document.querySelectorAll('.dup-check').forEach(function (cb) { cb.checked = false; });
  });
  $('btnDeleteDuplicates').addEventListener('click', function () {
    var selected = [];
    document.querySelectorAll('.dup-check:checked').forEach(function (cb) {
      var g = Number(cb.dataset.g), r = Number(cb.dataset.r);
      selected.push({ g: g, r: r, entry: dupGroups[g].redundant[r] });
    });
    if (selected.length === 0) { log('No duplicate files selected for deletion.', 'warn'); return; }
    var listHtml = selected.map(function (s) { return escapeHtml(s.entry.path); }).join('<br>');
    confirmModal(
      'Permanently delete ' + selected.length + ' file(s)?',
      'Every file is re-checked for references immediately before deletion, and only recognised image files can ever be removed - notes are never touched.<br><br>This cannot be undone.<div class="targets">' + listHtml + '</div>',
      'Delete permanently'
    ).then(function (ok) {
      if (!ok) return;
      if (!VO.beginOperation()) return;
      return VO.buildIndexes().then(function () {
        if (VO.state.indexWarnings.length) throw new Error('one or more vault folders could not be scanned');
        return VO.buildReferenceSets();
      }).then(function (sets) {
        if (VO.state.indexWarnings.length) { log('Skipped deletion: one or more vault folders could not be scanned.', 'warn'); return; }
        if (sets.unreadable) {
          log('Skipped deletion: one or more notes or canvases could not be read.', 'warn');
          return;
        }
        return Promise.all(selected.map(function (s) {
          var current = VO.findImageByExactPath(s.entry.path);
          var canonical = VO.findImageByExactPath(dupGroups[s.g].canonical.path);
          if (!current || !canonical) {
            log('Skipped delete (file changed or disappeared since review): ' + s.entry.path, 'warn');
            return null;
          }
          // Revalidate both the content match and references against the fresh
          // index after the confirmation dialog, before removing this path.
          return Promise.all([hashImage(current.handle), hashImage(canonical.handle)]).then(function (hashes) {
            if (hashes[0] !== hashes[1]) {
              log('Skipped delete (no longer identical to the kept copy): ' + s.entry.path, 'warn');
              return null;
            }
            if (sets.resolvedPaths.has(current.path.toLowerCase())) {
              log('Skipped delete (still resolves to this file): ' + current.path, 'warn');
              return null;
            }
            return { g: s.g, r: s.r, entry: current };
          });
        })).then(function (checks) {
          var toDelete = checks.filter(Boolean), deleted = [];
          return Promise.all(toDelete.map(function (s) {
            return VO.safeDeleteImageFile(s.entry).then(function () {
              deleted.push(s);
              log('Deleted: ' + s.entry.path, 'ok');
            }).catch(function (e) {
              log('Delete error for ' + s.entry.path + ': ' + e.message, 'err');
            });
          })).then(function () {
          var removedKeys = {};
          deleted.forEach(function (s) { removedKeys[s.g + ':' + s.r] = true; });
          dupGroups.forEach(function (grp, gi) {
            grp.redundant = grp.redundant.filter(function (_, ri) { return !removedKeys[gi + ':' + ri]; });
          });
          dupGroups = dupGroups.filter(function (grp) { return grp.redundant.length > 0; });
          renderDuplicates();
          });
        });
      }).catch(function (e) { log('Skipped deletion: ' + e.message, 'warn'); }).then(function () { VO.endOperation(); });
    });
  });

  // ===========================================================================
  // CLEANUP: EMPTY FOLDERS (structure cleanup)
  // Folders that contain nothing (recursively) - no files, only other empty
  // folders. System folders (.git, .obsidian, the backup folder) are never
  // considered, and only a folder is ever removed, never a file.
  // ===========================================================================
  var emptyFolderRows = []; // {path, name, handle, parentHandle}

  $('btnScanEmptyFolders').addEventListener('click', function () {
    if (!VO.beginOperation()) return;
    var btn = $('btnScanEmptyFolders');
    btn.disabled = true;
    $('emptyFoldersEmpty').hidden = true;
    $('emptyFoldersResults').hidden = true;
    $('emptyFoldersProgress').hidden = false;
    $('emptyFoldersProgressText').textContent = 'Building indexes…';

    VO.buildIndexes().then(function () {
      if (VO.state.indexWarnings.length) throw new Error('cleanup stopped: one or more vault folders could not be scanned; fix access and rescan first');
      $('emptyFoldersProgressText').textContent = 'Checking folder contents…';
      // Deepest-first so a parent can see whether its children are empty.
      var dirs = VO.state.allDirs.slice().sort(function (a, b) { return b.path.split('/').length - a.path.split('/').length; });
      var emptyPaths = {};
      var chain = Promise.resolve();

      function isDirEffectivelyEmpty(d) {
        var iterator = d.handle.entries();
        function step() {
          return iterator.next().then(function (res) {
            if (res.done) return true;
            var name = res.value[0];
            var kind = res.value[1].kind;
            if (kind === 'file') return false;
            var childPath = d.path + '/' + name;
            if (emptyPaths[childPath]) return step();
            return false;
          });
        }
        return step();
      }

      dirs.forEach(function (d) {
        chain = chain.then(function () {
          return isDirEffectivelyEmpty(d).then(function (isEmpty) {
            if (isEmpty) emptyPaths[d.path] = d;
          });
        });
      });

      return chain.then(function () {
        emptyFolderRows = Object.keys(emptyPaths).map(function (p) { return emptyPaths[p]; })
          .sort(function (a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0; });
        renderEmptyFolders();
      });
    }).catch(function (e) {
      log('Empty folder scan failed: ' + e.message, 'err');
      $('emptyFoldersEmpty').hidden = false;
      $('emptyFoldersEmpty').textContent = 'Scan stopped: ' + e.message;
    }).then(function () {
      $('emptyFoldersProgress').hidden = true;
      btn.disabled = false;
      VO.endOperation();
    });
  });

  function renderEmptyFolders() {
    var container = $('emptyFoldersList');
    container.innerHTML = '';
    if (emptyFolderRows.length === 0) {
      $('emptyFoldersEmpty').hidden = false;
      $('emptyFoldersEmpty').textContent = 'No empty folders found - structure is clean.';
      log('Empty folder scan complete - none found', 'ok');
      VO.setWorkflowStatus('cleanup', 'Empty-folder scan complete. The folder structure is clean.');
      return;
    }
    emptyFolderRows.forEach(function (d, idx) {
      var row = el('div', 'folder-row');
      row.innerHTML = '<input type="checkbox" class="folder-check" data-idx="' + idx + '" checked><span>' + escapeHtml(d.path) + '/</span>';
      container.appendChild(row);
    });
    $('emptyFoldersSummary').textContent = emptyFolderRows.length + ' empty folder(s)';
    $('emptyFoldersResults').hidden = false;
    log('Empty folder scan complete - ' + emptyFolderRows.length + ' found', 'ok');
    VO.setWorkflowStatus('cleanup', 'Empty-folder scan complete. Select only folders you are sure can be removed.');
  }

  $('emptyFoldersSelectAll').addEventListener('click', function () {
    document.querySelectorAll('.folder-check').forEach(function (cb) { cb.checked = true; });
  });
  $('emptyFoldersSelectNone').addEventListener('click', function () {
    document.querySelectorAll('.folder-check').forEach(function (cb) { cb.checked = false; });
  });

  function isCurrentlyEmpty(dirHandle) {
    var iterator = dirHandle.entries();
    return iterator.next().then(function (res) { return res.done; });
  }

  $('btnDeleteEmptyFolders').addEventListener('click', function () {
    var selected = [];
    document.querySelectorAll('.folder-check:checked').forEach(function (cb) {
      selected.push(emptyFolderRows[Number(cb.dataset.idx)]);
    });
    if (selected.length === 0) { log('No empty folders selected.', 'warn'); return; }
    // delete deepest-first so a parent's removeEntry sees an empty dir
    selected.sort(function (a, b) { return b.path.split('/').length - a.path.split('/').length; });
    var listHtml = selected.map(function (d) { return escapeHtml(d.path) + '/'; }).join('<br>');
    confirmModal(
      'Permanently delete ' + selected.length + ' empty folder(s)?',
      'Only folders confirmed to contain nothing (recursively - no notes, no images, no other files) are listed. This cannot be undone.<div class="targets">' + listHtml + '</div>',
      'Delete permanently'
    ).then(function (ok) {
      if (!ok) return;
      if (!VO.beginOperation()) return;
      var chain = Promise.resolve();
      var removedPaths = new Set();
      selected.forEach(function (d) {
        chain = chain.then(function () {
          return isCurrentlyEmpty(d.handle).then(function (empty) {
            if (!empty) { log('Skipped folder (it now contains files or folders): ' + d.path, 'warn'); return; }
            return d.parentHandle.removeEntry(d.name, { recursive: false }).then(function () {
              removedPaths.add(d.path);
              log('Removed empty folder: ' + d.path, 'ok');
            });
          }).catch(function (e) {
            log('Could not remove ' + d.path + ': ' + e.message, 'err');
          });
        });
      });
      chain.then(function () {
        emptyFolderRows = emptyFolderRows.filter(function (d) { return !removedPaths.has(d.path); });
        renderEmptyFolders();
        VO.endOperation();
      });
    });
  });

})();

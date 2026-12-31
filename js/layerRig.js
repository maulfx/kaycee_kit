/* ============================================================
   Kaycee CEP Panel — layerRig.js
   Live2D / 2.5D Layer Splitter via Local ComfyUI-See-through API
   Select image layer in AE -> Split -> Auto-Import Pre-Comp Rig
   ============================================================ */

'use strict';

(function (window) {
  var nodeRequire = (typeof window.require === 'function') ? window.require : null;
  var child_process = nodeRequire ? nodeRequire('child_process') : null;
  var fs = nodeRequire ? nodeRequire('fs') : null;
  var path = nodeRequire ? nodeRequire('path') : null;
  var os = nodeRequire ? nodeRequire('os') : null;
  var http = nodeRequire ? nodeRequire('http') : null;
  var https = nodeRequire ? nodeRequire('https') : null;
  var urlMod = nodeRequire ? nodeRequire('url') : null;

  var RIG_PREFS_KEY = 'kaycee_rig_prefs_v1';
  var RIG_QUEUE_KEY = 'kaycee_rig_queue_v1';
  var RIG_HISTORY_KEY = 'kaycee_rig_history_v1';
  var MAX_HISTORY_ITEMS = 12;
  var DEFAULT_COMFY_URL = 'http://127.0.0.1:8188';
  var DEFAULT_LAYERDIFF_MODEL = 'seethroughv0.0.2_layerdiff3d';
  var DEFAULT_DEPTH_MODEL = 'seethroughv0.0.1_marigold';
  var POLL_INTERVAL_MS = 1500;
  var MAX_POLL_MS = 15 * 60 * 1000; // 15 min generous ceiling for 8GB VRAM first run

  var isProcessing = false;
  var pollTimer = null;
  var lastLayerInfo = null;
  var lastManifest = null;
  var lastManifestPath = null;
  var lastOutDir = null;
  var activeHistoryId = null;
  var rigQueue = [];
  var rigHistory = [];
  var currentProgressVal = 0;
  var comfyOnline = false;
  var lastComfyCheckAt = 0;
  var detectedModels = {
    layerdiff: DEFAULT_LAYERDIFF_MODEL,
    depth: DEFAULT_DEPTH_MODEL
  };

  // DOM references
  var elStatusBox, elStatusText, elStatusPercent, elProgressBar;
  var elBtnSplit, elBtnSplitText, elBtnReimport;
  var elBtnQueueAdd, elQueueList, elBtnOpenFolder, elHistoryList;
  var elChkTblr, elChkLama, elChkRecover, elChkRetry, elChkIdle;
  var elLayersList, elComfyBadge;

  function loadRigPrefs() {
    try {
      var raw = localStorage.getItem(RIG_PREFS_KEY);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function saveRigPrefs() {
    try {
      var prev = loadRigPrefs();
      var payload = {
        tblrSplit: elChkTblr ? !!elChkTblr.checked : true,
        useLama: elChkLama ? !!elChkLama.checked : true,
        recoverAccessories: elChkRecover ? !!elChkRecover.checked : true,
        autoRetry: elChkRetry ? !!elChkRetry.checked : true,
        autoIdle: elChkIdle ? !!elChkIdle.checked : false,
        comfyUrl: prev.comfyUrl || DEFAULT_COMFY_URL,
        comfyOutputDir: prev.comfyOutputDir || ''
      };
      localStorage.setItem(RIG_PREFS_KEY, JSON.stringify(payload));
    } catch (e) { }
  }

  function getComfyBaseUrl() {
    var prefs = loadRigPrefs();
    var u = (prefs.comfyUrl || DEFAULT_COMFY_URL).trim().replace(/\/+$/, '');
    return u || DEFAULT_COMFY_URL;
  }

  function getCandidateOutputDirs() {
    var dirs = [];
    var prefs = loadRigPrefs();
    if (prefs.comfyOutputDir) dirs.push(prefs.comfyOutputDir);
    dirs.push('D:\\Comfy-Desktop\\ComfyUI-Installs\\ComfyUI\\ComfyUI\\output');
    dirs.push('D:\\Comfy-Desktop\\ComfyUI-Shared\\output');
    if (os && path) {
      var home = os.homedir ? os.homedir() : (process.env.USERPROFILE || '');
      if (home) {
        dirs.push(path.join(home, 'Documents', 'ComfyUI', 'output'));
        dirs.push(path.join(home, 'ComfyUI', 'output'));
      }
    }
    return dirs;
  }

  function initLayerRig() {
    elStatusBox = document.getElementById('rig-status-box');
    elStatusText = document.getElementById('rig-status-text');
    elStatusPercent = document.getElementById('rig-status-percent');
    elProgressBar = document.getElementById('rig-progress-bar');
    elBtnSplit = document.getElementById('btn-rig-split');
    elBtnSplitText = document.getElementById('btn-rig-split-text');
    elBtnReimport = document.getElementById('btn-rig-reimport');
    elBtnQueueAdd = document.getElementById('btn-rig-queue-add');
    elQueueList = document.getElementById('rig-queue-list');
    elBtnOpenFolder = document.getElementById('btn-rig-open-folder');
    elHistoryList = document.getElementById('rig-history-list');
    elChkTblr = document.getElementById('chk-rig-tblr');
    elChkLama = document.getElementById('chk-rig-lama');
    elChkRecover = document.getElementById('chk-rig-recover');
    elChkRetry = document.getElementById('chk-rig-retry');
    elChkIdle = document.getElementById('chk-rig-idle');
    elLayersList = document.getElementById('rig-layers-list');
    elComfyBadge = document.getElementById('rig-comfy-badge');

    var saved = loadRigPrefs();

    if (elChkTblr && typeof saved.tblrSplit === 'boolean') elChkTblr.checked = saved.tblrSplit;
    if (elChkLama && typeof saved.useLama === 'boolean') elChkLama.checked = saved.useLama;
    if (elChkRecover && typeof saved.recoverAccessories === 'boolean') elChkRecover.checked = saved.recoverAccessories;
    if (elChkRetry && typeof saved.autoRetry === 'boolean') elChkRetry.checked = saved.autoRetry;
    if (elChkIdle && typeof saved.autoIdle === 'boolean') elChkIdle.checked = saved.autoIdle;

    [elChkTblr, elChkLama, elChkRecover, elChkRetry, elChkIdle].forEach(function (el) {
      if (el) el.addEventListener('change', saveRigPrefs);
    });

    window.addEventListener('beforeunload', function () {
      saveRigPrefs();
      saveRigQueue();
      saveRigHistory();
      stopPolling();
    });

    if (elBtnSplit) {
      elBtnSplit.addEventListener('click', startLayerSplit);
    }

    if (elBtnQueueAdd) {
      elBtnQueueAdd.addEventListener('click', addSelectedLayerToQueue);
    }

    if (elBtnOpenFolder) {
      elBtnOpenFolder.addEventListener('click', openActiveRigFolder);
    }

    if (elBtnReimport) {
      elBtnReimport.addEventListener('click', function () {
        if (isProcessing) return;
        if (!lastManifest || !lastManifest.layers || lastManifest.layers.length === 0) {
          alert('Jalankan Split atau pilih item di History terlebih dahulu sebelum Re-Import.');
          return;
        }
        importRigToAE(lastManifest, lastManifestPath, lastLayerInfo);
      });
    }

    loadRigQueue();
    loadRigHistory();
    renderQueueList();
    renderHistoryList();
    syncSplitButtonLabel();
    restoreLatestHistoryIfAvailable();
  }

  // ── Batch Queue & Persistent History Helpers ───────────────
  function loadRigQueue() {
    try {
      var raw = localStorage.getItem(RIG_QUEUE_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      rigQueue = Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      rigQueue = [];
    }
  }

  function saveRigQueue() {
    try { localStorage.setItem(RIG_QUEUE_KEY, JSON.stringify(rigQueue)); } catch (e) { }
  }

  function loadRigHistory() {
    try {
      var raw = localStorage.getItem(RIG_HISTORY_KEY);
      var parsed = raw ? JSON.parse(raw) : [];
      rigHistory = Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      rigHistory = [];
    }
  }

  function saveRigHistory() {
    try { localStorage.setItem(RIG_HISTORY_KEY, JSON.stringify(rigHistory.slice(0, MAX_HISTORY_ITEMS))); } catch (e) { }
  }

  function syncSplitButtonLabel() {
    if (!elBtnSplitText || isProcessing) return;
    elBtnSplitText.textContent = rigQueue.length > 0
      ? ('Split Queue (' + rigQueue.length + ')')
      : 'Split & Import Rig';
  }

  function renderQueueList() {
    if (!elQueueList) return;
    elQueueList.innerHTML = '';
    if (!rigQueue.length) {
      var empty = document.createElement('div');
      empty.className = 'cap-transcript-empty';
      empty.textContent = 'Empty · click + Add for batch';
      elQueueList.appendChild(empty);
      syncSplitButtonLabel();
      return;
    }

    rigQueue.forEach(function (item, idx) {
      var row = document.createElement('div');
      row.className = 'rig-mini-row';
      row.title = item.filePath || item.name;

      var nameSpan = document.createElement('span');
      nameSpan.className = 'rig-mini-name';
      nameSpan.textContent = 'Q' + (idx + 1) + ' · ' + (item.name || 'Image');

      var delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'rig-mini-del';
      delBtn.textContent = '✕';
      delBtn.title = 'Remove from queue';
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (isProcessing) return;
        rigQueue.splice(idx, 1);
        saveRigQueue();
        renderQueueList();
      });

      row.appendChild(nameSpan);
      row.appendChild(delBtn);
      elQueueList.appendChild(row);
    });
    syncSplitButtonLabel();
  }

  function addSelectedLayerToQueue() {
    if (isProcessing) return;
    detectActiveLayer(function (res) {
      if (!res || !res.ok) {
        alert(res && res.error ? res.error : 'Pilih dulu layer gambar di timeline After Effects.');
        return;
      }
      if (!res.filePath || (fs && !fs.existsSync(res.filePath))) {
        alert('File gambar tidak ditemukan di disk: ' + (res.filePath || 'Unknown'));
        return;
      }
      var dup = rigQueue.some(function (q) {
        return q.filePath === res.filePath && q.compId === res.compId && q.index === res.index;
      });
      if (dup) {
        updateProgress(currentProgressVal, 'Already in queue: ' + res.name, true);
        return;
      }
      rigQueue.push({
        id: 'q_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
        name: res.name || 'Image',
        filePath: res.filePath,
        width: res.width || 0,
        height: res.height || 0,
        index: res.index || 0,
        compId: res.compId || 0,
        wasLocked: !!res.wasLocked
      });
      saveRigQueue();
      renderQueueList();
    }, false);
  }

  function addHistoryEntry(entry) {
    rigHistory = rigHistory.filter(function (h) { return h.manifestPath !== entry.manifestPath; });
    rigHistory.unshift(entry);
    if (rigHistory.length > MAX_HISTORY_ITEMS) rigHistory = rigHistory.slice(0, MAX_HISTORY_ITEMS);
    activeHistoryId = entry.id;
    lastOutDir = entry.outDir;
    if (elBtnOpenFolder) elBtnOpenFolder.disabled = !(lastOutDir && fs && fs.existsSync(lastOutDir));
    saveRigHistory();
    renderHistoryList();
  }

  function selectHistoryEntry(entry, silent) {
    if (!entry || !fs || !entry.manifestPath || !fs.existsSync(entry.manifestPath)) {
      if (!silent) {
        alert('Folder cache hasil Rig ini sudah dihapus. Jalankan Split ulang jika diperlukan.');
      }
      return false;
    }
    try {
      var parsed = JSON.parse(fs.readFileSync(entry.manifestPath, 'utf8'));
      lastManifest = parsed;
      lastManifestPath = entry.manifestPath;
      lastOutDir = entry.outDir;
      activeHistoryId = entry.id;
      lastLayerInfo = {
        ok: true,
        name: entry.sourceName || entry.name,
        filePath: entry.sourceFile || '',
        index: entry.targetLayerIndex || 0,
        compId: entry.compId || 0
      };
      renderLayersPreview(parsed);
      renderHistoryList();
      if (elBtnOpenFolder) elBtnOpenFolder.disabled = !(lastOutDir && fs.existsSync(lastOutDir));
      return true;
    } catch (e) {
      if (!silent) alert('Gagal membuka manifest history: ' + e.message);
      return false;
    }
  }

  function restoreLatestHistoryIfAvailable() {
    if (!fs || !rigHistory.length) return;
    for (var i = 0; i < rigHistory.length; i++) {
      if (rigHistory[i].manifestPath && fs.existsSync(rigHistory[i].manifestPath)) {
        selectHistoryEntry(rigHistory[i], true);
        break;
      }
    }
  }

  function renderHistoryList() {
    if (!elHistoryList) return;
    elHistoryList.innerHTML = '';
    if (!rigHistory.length) {
      var empty = document.createElement('div');
      empty.className = 'cap-transcript-empty';
      empty.textContent = 'No past rig results yet';
      elHistoryList.appendChild(empty);
      if (elBtnOpenFolder) elBtnOpenFolder.disabled = !(lastOutDir && fs && fs.existsSync(lastOutDir));
      return;
    }

    rigHistory.forEach(function (entry, idx) {
      var row = document.createElement('div');
      row.className = 'rig-mini-row' + (entry.id === activeHistoryId ? ' active' : '');
      row.title = 'Klik untuk muat ke Hierarchy & Re-Import\n' + (entry.outDir || '');

      var nameSpan = document.createElement('span');
      nameSpan.className = 'rig-mini-name';
      nameSpan.textContent = entry.name || 'Rig';

      var metaSpan = document.createElement('span');
      metaSpan.className = 'rig-mini-meta';
      metaSpan.textContent = (entry.layerCount || 0) + 'L';

      var delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'rig-mini-del';
      delBtn.textContent = '✕';
      delBtn.title = 'Remove from history list';
      delBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        rigHistory.splice(idx, 1);
        if (activeHistoryId === entry.id) activeHistoryId = null;
        saveRigHistory();
        renderHistoryList();
      });

      row.addEventListener('click', function () {
        if (isProcessing) return;
        selectHistoryEntry(entry, false);
      });

      row.appendChild(nameSpan);
      row.appendChild(metaSpan);
      row.appendChild(delBtn);
      elHistoryList.appendChild(row);
    });
    if (elBtnOpenFolder) elBtnOpenFolder.disabled = !(lastOutDir && fs && fs.existsSync(lastOutDir));
  }

  function getRigsBaseDir() {
    if (window.KayceeStorage && typeof window.KayceeStorage.getDir === 'function') {
      return window.KayceeStorage.getDir('rigs');
    }
    var d = path.join(os.tmpdir(), 'kaycee_rigs');
    try { if (fs && !fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }); } catch (e) { }
    return d;
  }

  function openActiveRigFolder() {
    if (!child_process || !fs || !os || !path) return;
    var targetDir = (lastOutDir && fs.existsSync(lastOutDir))
      ? lastOutDir
      : getRigsBaseDir();
    if (!fs.existsSync(targetDir)) {
      alert('Belum ada folder hasil Rig di disk.');
      return;
    }
    if (process.platform === 'win32') child_process.exec('explorer "' + targetDir + '"');
    else if (process.platform === 'darwin') child_process.exec('open "' + targetDir + '"');
  }

  function setSourceLayerLock(layerRes, shouldLock, cb) {
    if (!layerRes || !layerRes.index || typeof window.runJSX !== 'function') {
      if (typeof cb === 'function') cb();
      return;
    }
    var call = 'kaycee_setLayerLock(' + Number(layerRes.index) + ', ' + Number(layerRes.compId || 0) + ', ' + (shouldLock ? 'true' : 'false') + ')';
    window.runJSX(call, function () {
      if (typeof cb === 'function') cb();
    });
  }

  function getPanelRoot() {
    var currentDir = window.location.pathname;
    if (process.platform === 'win32' && currentDir.startsWith('/')) {
      currentDir = currentDir.substring(1);
    }
    return path.dirname(decodeURIComponent(currentDir));
  }

  function getPythonExeForHelper() {
    if (window.KayceeEngineManager && typeof window.KayceeEngineManager.getPythonExecutable === 'function') {
      return window.KayceeEngineManager.getPythonExecutable();
    }
    return 'python';
  }

  function getHelperEnv() {
    if (window.KayceeEngineManager && typeof window.KayceeEngineManager.getCustomEnv === 'function') {
      return window.KayceeEngineManager.getCustomEnv();
    }
    return Object.assign({}, process.env);
  }

  function spawnRecoverHelper(pyArgs, cb) {
    if (!child_process || !fs || !path) {
      cb(null, '');
      return;
    }
    var pyScript = path.join(getPanelRoot(), 'bin', 'recover_accessories.py');
    if (!fs.existsSync(pyScript)) {
      cb(null, '');
      return;
    }
    var proc = child_process.spawn(
      getPythonExeForHelper(),
      [pyScript].concat(pyArgs),
      { windowsHide: true, env: getHelperEnv() }
    );
    var stdoutAcc = '';
    var stderrAcc = '';
    proc.stdout.on('data', function (d) { stdoutAcc += d.toString(); });
    proc.stderr.on('data', function (d) { stderrAcc += d.toString(); });
    proc.on('error', function () { cb(null, stderrAcc); });
    proc.on('close', function () {
      var parsed = null;
      try {
        var lines = stdoutAcc.trim().split(/\r?\n/);
        for (var i = lines.length - 1; i >= 0; i--) {
          var line = lines[i].trim();
          if (line.charAt(0) === '{') {
            parsed = JSON.parse(line);
            break;
          }
        }
      } catch (e) { }
      cb(parsed, stderrAcc);
    });
  }

  function runRetryAudit(sourceFile, built, outDir, cb) {
    var visionCfg = (window.KayceeVisionAPI && typeof window.KayceeVisionAPI.getConfig === 'function')
      ? window.KayceeVisionAPI.getConfig()
      : { provider: 'off', apiKey: '', model: '', customUrl: '' };
    var useVisionApi = !!(visionCfg && visionCfg.provider && visionCfg.provider !== 'off' && visionCfg.apiKey);

    updateProgress(84, 'Auditing anatomy & coverage (Lazer Retry check)...');
    spawnRecoverHelper([
      '--mode', 'audit',
      '--source', sourceFile,
      '--manifest', built.manifestPath,
      '--out', outDir,
      '--api-provider', useVisionApi ? visionCfg.provider : 'off',
      '--api-key', useVisionApi ? visionCfg.apiKey : '',
      '--api-model', useVisionApi ? (visionCfg.model || '') : '',
      '--api-url', useVisionApi ? (visionCfg.customUrl || '') : ''
    ], function (res) {
      cb(res || { ok: false, shouldRetry: false, retryParts: [], retryReasons: [] });
    });
  }

  function runMergeRetry(sourceFile, built1, built2, retryParts, outDir, cb) {
    updateProgress(90, 'Selective merge: adopting missing/better parts...');
    spawnRecoverHelper([
      '--mode', 'merge-retry',
      '--source', sourceFile,
      '--manifest', built1.manifestPath,
      '--retry-manifest', built2.manifestPath,
      '--retry-parts', Array.isArray(retryParts) ? retryParts.join(',') : '',
      '--out', outDir
    ], function (res) {
      if (res && res.ok && res.changed && fs && fs.existsSync(built1.manifestPath)) {
        try {
          var reloaded = JSON.parse(fs.readFileSync(built1.manifestPath, 'utf8'));
          if (reloaded && Array.isArray(reloaded.layers) && reloaded.layers.length > 0) {
            enforceAnatomicalZOrder(reloaded.layers);
            built1.manifest = reloaded;
            fs.writeFileSync(built1.manifestPath, JSON.stringify(reloaded, null, 2), 'utf8');
          }
        } catch (e) { }
      }
      cb(res || { ok: false, adoptedParts: [], swappedParts: [] });
    });
  }

  function runAccessoryRecovery(sourceFile, built, outDir, retrySummary, cb) {
    if (typeof retrySummary === 'function') {
      cb = retrySummary;
      retrySummary = '';
    }
    var wantRecover = elChkRecover ? !!elChkRecover.checked : true;
    var wantRetry = elChkRetry ? !!elChkRetry.checked : true;
    var visionCfg = (window.KayceeVisionAPI && typeof window.KayceeVisionAPI.getConfig === 'function')
      ? window.KayceeVisionAPI.getConfig()
      : { provider: 'off', apiKey: '', model: '', customUrl: '' };
    var useVisionApi = !!(visionCfg && visionCfg.provider && visionCfg.provider !== 'off' && visionCfg.apiKey);

    if ((!wantRecover && !useVisionApi) || !child_process || !fs || !path) {
      cb(retrySummary || '');
      return;
    }

    updateProgress(93, useVisionApi
      ? (wantRetry ? 'Gemini QC + SAM 2.1 Large (2x review)...' : 'Gemini QC + SAM 2.1 Large...')
      : 'Recovering missing accessories (BiRefNet)...');

    spawnRecoverHelper([
      '--mode', 'process',
      '--source', sourceFile,
      '--manifest', built.manifestPath,
      '--out', outDir,
      '--recover', wantRecover ? '1' : '0',
      '--retry', wantRetry ? '1' : '0',
      '--api-provider', useVisionApi ? visionCfg.provider : 'off',
      '--api-key', useVisionApi ? visionCfg.apiKey : '',
      '--api-model', useVisionApi ? (visionCfg.model || '') : '',
      '--api-url', useVisionApi ? (visionCfg.customUrl || '') : ''
    ], function (res, stderrAcc) {
      var qcNote = '';
      try {
        if (res) {
          if (useVisionApi) {
            try {
              var qcLog = path.join(getRigsBaseDir(), 'last_gemini_qc.log');
              fs.writeFileSync(qcLog, JSON.stringify({
                timestamp: new Date().toISOString(),
                model: visionCfg.model,
                qcStatus: res.qcStatus,
                samStatus: res.samStatus || 'skipped',
                reviewPasses: res.reviewPasses || 0,
                rejectedCount: res.rejectedCount || 0,
                retrySummary: retrySummary || 'none',
                detectedLabels: res.detectedLabels || [],
                zOrderFixes: res.zOrderFixes || [],
                recoveredCount: (res.recoveredLayers || []).length,
                stderr: (stderrAcc || '').slice(0, 500)
              }, null, 2), 'utf8');
            } catch (le) { }
            var detCnt = (res.detectedLabels || []).length;
            var samStr = String(res.samStatus || '');
            var samOk = samStr.indexOf('ok') === 0;
            var samTag = samStr.indexOf('sam2.1_l') !== -1 ? 'SAM2-L' : 'SAM2';
            var qcLabel = samOk ? ('Gemini + ' + samTag + ' ✓') : 'Gemini QC ✓';
            var extras = [];
            if (detCnt > 0) extras.push('+' + detCnt + ' obj');
            if ((res.reviewPasses || 0) > 1) extras.push(res.reviewPasses + 'x QC');
            if (retrySummary) extras.push(retrySummary);
            qcNote = (res.qcStatus === 'ok')
              ? (qcLabel + (extras.length ? ' (' + extras.join(' · ') + ')' : ''))
              : ('Gemini QC err' + (retrySummary ? ' · ' + retrySummary : ''));
          } else if (retrySummary) {
            qcNote = retrySummary;
          }

          if (res.ok) {
            var fixes = Array.isArray(res.zOrderFixes) ? res.zOrderFixes : [];
            var appliedAnyFix = false;
            for (var fi = 0; fi < fixes.length; fi++) {
              var fx = fixes[fi];
              if (!fx || !fx.above || !fx.below) continue;
              var lyrA = null, lyrB = null;
              for (var li = 0; li < built.manifest.layers.length; li++) {
                if (built.manifest.layers[li].id === fx.above) lyrA = built.manifest.layers[li];
                if (built.manifest.layers[li].id === fx.below) lyrB = built.manifest.layers[li];
              }
              if (lyrA && lyrB && lyrA !== lyrB) {
                var dB = (typeof lyrB.depthMedian === 'number' && !isNaN(lyrB.depthMedian)) ? lyrB.depthMedian : 0.5;
                var dA = (typeof lyrA.depthMedian === 'number' && !isNaN(lyrA.depthMedian)) ? lyrA.depthMedian : 0.5;
                if (dA >= dB) {
                  lyrA.depthMedian = dB - 0.005;
                  appliedAnyFix = true;
                }
              }
            }
            if (appliedAnyFix) {
              enforceAnatomicalZOrder(built.manifest.layers);
            }

            var recList = Array.isArray(res.recoveredLayers) ? res.recoveredLayers : [];
            for (var ri = 0; ri < recList.length; ri++) {
              var rl = recList[ri];
              if (!rl || !rl.file || !fs.existsSync(rl.file)) continue;
              var layerObj = {
                id: rl.id || ('accessories_' + ri),
                name: rl.name || 'Accessories (Extra)',
                file: rl.file,
                left: Number(rl.left) || 0,
                top: Number(rl.top) || 0,
                right: Number(rl.right) || 0,
                bottom: Number(rl.bottom) || 0,
                depthMedian: rl.placement === 'back' ? 0.999 : 0.001,
                parent: rl.parent || '',
                anchor: [0.5, 0.5],
                enabled: true
              };
              if (rl.placement === 'back') {
                built.manifest.layers.unshift(layerObj);
              } else {
                built.manifest.layers.push(layerObj);
              }
            }

            try {
              fs.writeFileSync(built.manifestPath, JSON.stringify(built.manifest, null, 2), 'utf8');
            } catch (we) { }
          }
        }
      } catch (e) { }
      cb(qcNote);
    });
  }

  // ── Pure Node HTTP/HTTPS Helpers ───────────────────────────
  function httpRequest(opts, bodyBuffer, timeoutMs, cb) {
    if (!http || !urlMod) {
      cb(new Error('Node.js http module tidak tersedia di panel CEP.'));
      return;
    }
    var fullUrl = getComfyBaseUrl() + opts.path;
    var parsed = urlMod.parse(fullUrl);
    var client = (parsed.protocol === 'https:' && https) ? https : http;

    var reqOpts = {
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.path,
      method: opts.method || 'GET',
      headers: opts.headers || {}
    };

    if (bodyBuffer && reqOpts.headers['Content-Length'] === undefined) {
      reqOpts.headers['Content-Length'] = bodyBuffer.length;
    }

    var finished = false;
    function done(err, resData) {
      if (finished) return;
      finished = true;
      cb(err, resData);
    }

    var req = client.request(reqOpts, function (res) {
      var chunks = [];
      res.on('data', function (chunk) { chunks.push(chunk); });
      res.on('end', function () {
        var text = Buffer.concat(chunks).toString('utf8');
        done(null, { statusCode: res.statusCode || 0, text: text });
      });
    });

    req.setTimeout(timeoutMs || 15000, function () {
      req.abort();
      done(new Error('Timeout menghubungi ComfyUI (' + getComfyBaseUrl() + ')'));
    });

    req.on('error', function (err) {
      done(err);
    });

    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  }

  function pickPreferredModel(list, preferredName) {
    if (!Array.isArray(list) || list.length === 0) return preferredName;
    for (var i = 0; i < list.length; i++) {
      if (list[i] === preferredName) return list[i];
    }
    for (var j = 0; j < list.length; j++) {
      var entry = String(list[j] || '');
      if (entry.indexOf(preferredName) !== -1) return entry;
    }
    return list[0];
  }

  function setComfyBadge(text, level) {
    if (!elComfyBadge) return;
    elComfyBadge.textContent = text;
    elComfyBadge.classList.remove('status-ok', 'status-warn', 'status-miss');
    if (level) elComfyBadge.classList.add(level);
  }

  function checkComfyStatus(force, cb) {
    var now = Date.now();
    if (!force && (now - lastComfyCheckAt) < 4000 && typeof cb !== 'function') return;
    lastComfyCheckAt = now;

    if (!http) {
      comfyOnline = false;
      setComfyBadge('No Node', 'status-miss');
      if (typeof cb === 'function') cb(false, 'Node.js tidak aktif.');
      return;
    }

    httpRequest({ path: '/object_info/SeeThrough_LoadLayerDiffModel', method: 'GET' }, null, 3500, function (err, res) {
      if (err || !res || res.statusCode !== 200) {
        comfyOnline = false;
        setComfyBadge('Offline', 'status-miss');
        if (typeof cb === 'function') {
          cb(false, 'ComfyUI Desktop belum aktif di ' + getComfyBaseUrl() + '.\nBuka ComfyUI Desktop terlebih dahulu lalu klik Split & Import Rig.');
        }
        return;
      }

      var ldJson = null;
      try { ldJson = JSON.parse(res.text); } catch (e) { }
      if (!ldJson || !ldJson.SeeThrough_LoadLayerDiffModel) {
        comfyOnline = false;
        setComfyBadge('No Node', 'status-warn');
        if (typeof cb === 'function') {
          cb(false, 'ComfyUI aktif, tapi custom node ComfyUI-See-through belum termuat.');
        }
        return;
      }

      try {
        var ldList = ldJson.SeeThrough_LoadLayerDiffModel.input.required.model[0];
        detectedModels.layerdiff = pickPreferredModel(ldList, DEFAULT_LAYERDIFF_MODEL);
      } catch (e) { }

      httpRequest({ path: '/object_info/SeeThrough_LoadDepthModel', method: 'GET' }, null, 3500, function (err2, res2) {
        if (!err2 && res2 && res2.statusCode === 200) {
          try {
            var dpJson = JSON.parse(res2.text);
            var dpList = dpJson.SeeThrough_LoadDepthModel.input.required.model[0];
            detectedModels.depth = pickPreferredModel(dpList, DEFAULT_DEPTH_MODEL);
          } catch (e) { }
        }
        comfyOnline = true;
        setComfyBadge('Online ✓', 'status-ok');
        if (typeof cb === 'function') cb(true, '');
      });
    });
  }

  function guessMimeType(ext) {
    var e = String(ext || '').toLowerCase();
    if (e === '.png') return 'image/png';
    if (e === '.jpg' || e === '.jpeg') return 'image/jpeg';
    if (e === '.webp') return 'image/webp';
    if (e === '.bmp') return 'image/bmp';
    if (e === '.tif' || e === '.tiff') return 'image/tiff';
    return 'application/octet-stream';
  }

  function uploadImageToComfy(filePath, uploadName, cb) {
    fs.readFile(filePath, function (err, fileBuf) {
      if (err) {
        cb(new Error('Gagal membaca gambar dari disk: ' + err.message));
        return;
      }

      var boundary = '----KayceeRigBoundary' + Date.now();
      var ext = path.extname(filePath);
      var mime = guessMimeType(ext);

      var part1 = Buffer.from(
        '--' + boundary + '\r\n' +
        'Content-Disposition: form-data; name="overwrite"\r\n\r\n' +
        'true\r\n' +
        '--' + boundary + '\r\n' +
        'Content-Disposition: form-data; name="image"; filename="' + uploadName + '"\r\n' +
        'Content-Type: ' + mime + '\r\n\r\n',
        'utf8'
      );
      var partEnd = Buffer.from('\r\n--' + boundary + '--\r\n', 'utf8');
      var body = Buffer.concat([part1, fileBuf, partEnd]);

      httpRequest({
        path: '/upload/image',
        method: 'POST',
        headers: {
          'Content-Type': 'multipart/form-data; boundary=' + boundary,
          'Content-Length': body.length
        }
      }, body, 30000, function (reqErr, res) {
        if (reqErr) {
          cb(new Error('Gagal upload gambar ke ComfyUI: ' + reqErr.message));
          return;
        }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          cb(new Error('Upload ditolak ComfyUI (HTTP ' + res.statusCode + '): ' + res.text.slice(0, 260)));
          return;
        }
        try {
          var parsed = JSON.parse(res.text);
          var imgRef = parsed.subfolder ? (parsed.subfolder + '/' + parsed.name) : parsed.name;
          cb(null, imgRef);
        } catch (pe) {
          cb(new Error('Response upload ComfyUI tidak valid: ' + res.text.slice(0, 200)));
        }
      });
    });
  }

  function buildSeeThroughPrompt(uploadedImageRef, jobPrefix, tblrSplit, useLama, seedVal, stepsVal) {
    var seedNum = (typeof seedVal === 'number' && !isNaN(seedVal)) ? seedVal : 42;
    var stepsNum = (typeof stepsVal === 'number' && !isNaN(stepsVal)) ? stepsVal : 40;
    return {
      "27": {
        "class_type": "LoadImage",
        "inputs": {
          "image": uploadedImageRef
        }
      },
      "28": {
        "class_type": "SeeThrough_LoadLayerDiffModel",
        "inputs": {
          "model": detectedModels.layerdiff || DEFAULT_LAYERDIFF_MODEL,
          "vae_ckpt": "",
          "unet_ckpt": "",
          "quant_mode": "none",
          "cache_tag_embeds": true,
          "group_offload": true,
          "auto_download": false
        }
      },
      "29": {
        "class_type": "SeeThrough_LoadDepthModel",
        "inputs": {
          "model": detectedModels.depth || DEFAULT_DEPTH_MODEL,
          "quant_mode": "none",
          "cache_tag_embeds": true,
          "group_offload": true,
          "auto_download": false
        }
      },
      "24": {
        "class_type": "SeeThrough_GenerateLayers",
        "inputs": {
          "image": ["27", 0],
          "layerdiff_model": ["28", 0],
          "seed": seedNum,
          "resolution": 1024,
          "num_inference_steps": stepsNum
        }
      },
      "23": {
        "class_type": "SeeThrough_GenerateDepth",
        "inputs": {
          "layers": ["24", 0],
          "depth_model": ["29", 0],
          "seed": seedNum,
          "resolution_depth": 768
        }
      },
      "20": {
        "class_type": "SeeThrough_PostProcess",
        "inputs": {
          "layers_depth": ["23", 0],
          "tblr_split": !!tblrSplit,
          "use_lama": !!useLama
        }
      },
      "21": {
        "class_type": "SeeThrough_SavePSD",
        "inputs": {
          "parts": ["20", 0],
          "filename_prefix": jobPrefix
        }
      }
    };
  }

  function submitPrompt(promptGraph, cb) {
    var payload = JSON.stringify({
      prompt: promptGraph,
      client_id: 'kaycee_kit_' + Date.now()
    });
    var body = Buffer.from(payload, 'utf8');

    httpRequest({
      path: '/prompt',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': body.length
      }
    }, body, 20000, function (err, res) {
      if (err) {
        cb(new Error('Gagal mengirim workflow ke ComfyUI: ' + err.message));
        return;
      }
      var parsed = null;
      try { parsed = JSON.parse(res.text); } catch (e) { }
      if (res.statusCode < 200 || res.statusCode >= 300 || !parsed || !parsed.prompt_id) {
        var detail = (parsed && (parsed.error && parsed.error.message ? parsed.error.message : JSON.stringify(parsed.node_errors || parsed))) || res.text.slice(0, 320);
        cb(new Error('ComfyUI menolak prompt (HTTP ' + res.statusCode + '): ' + detail));
        return;
      }
      cb(null, parsed.prompt_id);
    });
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function extractComfyErrorMessage(entry) {
    try {
      var msgs = (entry.status && entry.status.messages) || [];
      for (var i = msgs.length - 1; i >= 0; i--) {
        var item = msgs[i];
        if (item && item[0] === 'execution_error' && item[1]) {
          var info = item[1];
          return (info.node_type ? ('[' + info.node_type + '] ') : '') +
            (info.exception_message || info.exception_type || 'Execution error');
        }
      }
    } catch (e) { }
    return 'ComfyUI execution failed. Cek log console ComfyUI Desktop.';
  }

  function pollHistory(promptId, startedAt, onDone, onError, isRetryPass) {
    stopPolling();
    if ((Date.now() - startedAt) > MAX_POLL_MS) {
      onError('Timeout menunggu See-through selesai (>15 menit). Cek ComfyUI Desktop.');
      return;
    }

    httpRequest({ path: '/history/' + encodeURIComponent(promptId), method: 'GET' }, null, 10000, function (err, res) {
      if (err) {
        pollTimer = setTimeout(function () {
          pollHistory(promptId, startedAt, onDone, onError, isRetryPass);
        }, POLL_INTERVAL_MS);
        return;
      }

      var elapsedSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
      if (isRetryPass) {
        var rPct = Math.min(90, 85 + Math.round((elapsedSec / 140) * 5));
        updateProgress(rPct, 'Retry Seed 2: regenerating missing/broken parts (' + elapsedSec + 's)...');
      } else {
        var pct = Math.min(81, 20 + Math.round((elapsedSec / 180) * 60));
        var stage = elapsedSec < 25
          ? 'Loading See-through models'
          : (elapsedSec < 95 ? 'Decomposing anime layers (40 steps)' : 'Estimating depth & inpainting');
        updateProgress(pct, stage + ' (' + elapsedSec + 's)...');
      }

      var hist = null;
      try { hist = JSON.parse(res.text); } catch (e) { }
      var entry = hist && hist[promptId];

      if (entry && entry.status) {
        if (entry.status.status_str === 'error') {
          onError(extractComfyErrorMessage(entry));
          return;
        }
        if (entry.status.completed || entry.status.status_str === 'success') {
          onDone(entry);
          return;
        }
      }

      pollTimer = setTimeout(function () {
        pollHistory(promptId, startedAt, onDone, onError, isRetryPass);
      }, POLL_INTERVAL_MS);
    });
  }

  function findLayersJsonForPrefix(jobPrefix) {
    var dirs = getCandidateOutputDirs();
    for (var i = 0; i < dirs.length; i++) {
      var d = dirs[i];
      if (!fs || !fs.existsSync(d)) continue;

      // 1. Check latest log written by SeeThrough_SavePSD
      try {
        var logFile = path.join(d, 'seethrough_psd_info.log');
        if (fs.existsSync(logFile)) {
          var loggedName = fs.readFileSync(logFile, 'utf8').trim();
          if (loggedName && loggedName.indexOf(jobPrefix + '_') === 0) {
            var candidate = path.join(d, loggedName);
            if (fs.existsSync(candidate)) {
              return { outputDir: d, jsonPath: candidate };
            }
          }
        }
      } catch (e) { }

      // 2. Fallback: scan dir for matching prefix *_layers.json
      try {
        var files = fs.readdirSync(d);
        var matches = files.filter(function (f) {
          return f.indexOf(jobPrefix + '_') === 0 && f.slice(-12) === '_layers.json';
        }).sort();
        if (matches.length > 0) {
          return { outputDir: d, jsonPath: path.join(d, matches[matches.length - 1]) };
        }
      } catch (e) { }
    }
    return null;
  }

  function getLayerParentTag(tag, availableSet) {
    var t = String(tag || '').toLowerCase();
    var headTarget = availableSet['face'] ? 'face' : (availableSet['head'] ? 'head' : '');

    if (t === 'face' || t === 'head' || t === 'neck' || t === 'topwear' ||
      t === 'bottomwear' || t === 'legwear' || t === 'footwear' ||
      t === 'neckwear' || t === 'tail' || t === 'wings' || t === 'objects' ||
      t.indexOf('handwear') === 0 || t === 'hairb' || t === 'back hair') {
      return '';
    }

    if (t === 'hairf' || t === 'front hair' || t === 'hair' ||
      t === 'headwear' || t === 'eyewear' || t === 'earwear' ||
      t === 'nose' || t === 'mouth' || t === 'eyes' ||
      t.indexOf('eye') === 0 || t.indexOf('brow') === 0 ||
      t.indexOf('irides') === 0 || t.indexOf('ear') === 0) {
      return (headTarget && headTarget !== tag) ? headTarget : '';
    }

    return '';
  }

  function getLayerAnchorFraction(tag) {
    var t = String(tag || '').toLowerCase();
    if (t === 'hairf' || t === 'front hair' || t === 'hairb' || t === 'back hair' || t === 'hair') {
      return [0.5, 0.12];
    }
    if (t === 'head' || t === 'face' || t === 'headwear') {
      return [0.5, 0.85];
    }
    return [0.5, 0.5];
  }

  function formatDisplayName(tag) {
    var map = {
      hairf: 'Front Hair',
      hairb: 'Back Hair',
      'front hair': 'Front Hair',
      'back hair': 'Back Hair',
      eyer: 'Eye R',
      eyel: 'Eye L',
      browr: 'Brow R',
      browl: 'Brow L',
      'irides-r': 'Iris R',
      'irides-l': 'Iris L',
      'eyewhite-r': 'Eyewhite R',
      'eyewhite-l': 'Eyewhite L',
      'eyelash-r': 'Eyelash R',
      'eyelash-l': 'Eyelash L',
      'eyebrow-r': 'Brow R',
      'eyebrow-l': 'Brow L',
      'ears-r': 'Ear R',
      'ears-l': 'Ear L',
      'handwear-r': 'Hand R',
      'handwear-l': 'Hand L',
      topwear: 'Topwear',
      bottomwear: 'Bottomwear',
      legwear: 'Legwear',
      footwear: 'Footwear',
      neckwear: 'Neckwear',
      headwear: 'Headwear',
      earwear: 'Earwear',
      eyewear: 'Eyewear'
    };
    var key = String(tag || '').toLowerCase();
    if (map[key]) return map[key];
    return String(tag || 'Layer').replace(/(^|\s|[-_])\S/g, function (c) {
      return c.toUpperCase();
    });
  }

  // Fix See-through depth jitter on anatomical face/eye/hair stack.
  // Smaller sortDepth = closer to camera = higher in AE timeline stack.
  function enforceAnatomicalZOrder(layers) {
    if (!Array.isArray(layers) || layers.length === 0) return layers;

    var byTag = {};
    for (var i = 0; i < layers.length; i++) {
      var l = layers[i];
      l._tagLower = String(l.id || '').toLowerCase();
      l._sortDepth = (typeof l.depthMedian === 'number' && !isNaN(l.depthMedian)) ? l.depthMedian : 0.5;
      byTag[l._tagLower] = l;
    }

    function matchTags(pred) {
      var res = [];
      for (var k = 0; k < layers.length; k++) {
        if (pred(layers[k]._tagLower)) res.push(layers[k]);
      }
      return res;
    }

    var faceLyr = byTag['face'] || null;
    var headLyr = byTag['head'] || null;
    var eyewhites = matchTags(function (t) { return t === 'eyewhite' || t.indexOf('eyewhite-') === 0; });
    var irides = matchTags(function (t) { return t === 'irides' || t.indexOf('irides-') === 0; });
    var eyelashes = matchTags(function (t) { return t === 'eyelash' || t.indexOf('eyelash-') === 0; });
    var compEyes = matchTags(function (t) { return t === 'eyes' || t === 'eyel' || t === 'eyer'; });
    var eyebrows = matchTags(function (t) { return t === 'eyebrow' || t.indexOf('eyebrow-') === 0 || t === 'browl' || t === 'browr'; });
    var noses = matchTags(function (t) { return t === 'nose'; });
    var mouths = matchTags(function (t) { return t === 'mouth'; });
    var ears = matchTags(function (t) { return t === 'ears' || t.indexOf('ears-') === 0 || t === 'earl' || t === 'earr' || t === 'earwear'; });
    var eyewear = matchTags(function (t) { return t === 'eyewear'; });
    var headwear = matchTags(function (t) { return t === 'headwear'; });
    var frontHair = matchTags(function (t) { return t === 'hairf' || t === 'front hair'; });
    var backHair = matchTags(function (t) { return t === 'hairb' || t === 'back hair'; });
    var necks = matchTags(function (t) { return t === 'neck'; });
    var bodies = matchTags(function (t) { return t === 'topwear' || t === 'neckwear' || t === 'bottomwear'; });

    // Pick reference depth for the face plane
    var faceDepth = null;
    if (faceLyr) {
      faceDepth = faceLyr._sortDepth;
    } else if (headLyr) {
      faceDepth = headLyr._sortDepth;
    } else if (eyewhites.length > 0) {
      faceDepth = eyewhites[0]._sortDepth + 0.004;
    } else if (irides.length > 0) {
      faceDepth = irides[0]._sortDepth + 0.008;
    }

    if (faceDepth !== null) {
      // Head silhouette stays just behind face so it never hides facial parts
      if (headLyr && faceLyr) {
        headLyr._sortDepth = Math.max(headLyr._sortDepth, faceDepth + 0.002);
      }

      // Ears & earwear stay behind face
      ears.forEach(function (l) {
        l._sortDepth = Math.max(l._sortDepth, faceDepth + 0.004);
      });

      // Strict eye & facial feature stack (always above face):
      // face < eyewhite < nose/mouth < irides (pupil/iris) < eyelash < front hair < eyebrow < eyewear
      eyewhites.forEach(function (l) { l._sortDepth = faceDepth - 0.004; });
      noses.forEach(function (l) { l._sortDepth = faceDepth - 0.006; });
      mouths.forEach(function (l) { l._sortDepth = faceDepth - 0.007; });
      irides.forEach(function (l) { l._sortDepth = faceDepth - 0.008; });
      compEyes.forEach(function (l) { l._sortDepth = faceDepth - 0.008; });
      eyelashes.forEach(function (l) { l._sortDepth = faceDepth - 0.012; });

      var topHairDepth = faceDepth - 0.014;
      frontHair.forEach(function (l) {
        l._sortDepth = Math.min(l._sortDepth, faceDepth - 0.014);
        if (l._sortDepth < topHairDepth) topHairDepth = l._sortDepth;
      });

      var topBrowDepth = Math.min(faceDepth - 0.015, topHairDepth - 0.001);
      eyebrows.forEach(function (l) {
        l._sortDepth = Math.min(l._sortDepth, topBrowDepth);
      });

      // Keep frontal headwear (sleep mask, headband, hat, front bows) ABOVE front hair
      // unless See-through clearly placed it far behind the head (e.g., halo behind head).
      var topHeadDepth = topBrowDepth;
      headwear.forEach(function (l) {
        if (l._sortDepth <= faceDepth + 0.05) {
          l._sortDepth = Math.min(l._sortDepth, topBrowDepth - 0.002);
          if (l._sortDepth < topHeadDepth) topHeadDepth = l._sortDepth;
        }
      });

      eyewear.forEach(function (l) {
        l._sortDepth = Math.min(l._sortDepth, topHeadDepth - 0.002);
      });
    }

    // Back hair must always stay behind face, head, ears, neck, and torso
    if (backHair.length > 0) {
      var behindRef = 0.5;
      var refGroup = [].concat(faceLyr ? [faceLyr] : [], headLyr ? [headLyr] : [], ears, necks, bodies);
      for (var r = 0; r < refGroup.length; r++) {
        if (refGroup[r]._sortDepth > behindRef) behindRef = refGroup[r]._sortDepth;
      }
      backHair.forEach(function (l) {
        l._sortDepth = Math.max(l._sortDepth, behindRef + 0.020);
      });
    }

    // Sort descending (largest depth = furthest back = added first to AE = bottom of timeline stack)
    layers.sort(function (a, b) {
      return b._sortDepth - a._sortDepth;
    });

    for (var c = 0; c < layers.length; c++) {
      delete layers[c]._tagLower;
      delete layers[c]._sortDepth;
    }
    return layers;
  }

  function buildManifestFromSeeThrough(found, outDir) {
    var raw = fs.readFileSync(found.jsonPath, 'utf8');
    var st = JSON.parse(raw);
    var srcLayers = Array.isArray(st.layers) ? st.layers : [];

    var availableSet = {};
    for (var a = 0; a < srcLayers.length; a++) {
      availableSet[srcLayers[a].name] = true;
    }

    var layers = [];
    for (var i = 0; i < srcLayers.length; i++) {
      var s = srcLayers[i];
      var srcPng = path.join(found.outputDir, s.filename);
      if (!fs.existsSync(srcPng)) continue;

      var dstPng = path.join(outDir, s.filename);
      try {
        fs.copyFileSync(srcPng, dstPng);
      } catch (ce) {
        dstPng = srcPng;
      }

      layers.push({
        id: s.name,
        name: formatDisplayName(s.name),
        file: dstPng,
        left: Number(s.left) || 0,
        top: Number(s.top) || 0,
        right: Number(s.right) || 0,
        bottom: Number(s.bottom) || 0,
        depthMedian: Number(s.depth_median) || 1,
        parent: getLayerParentTag(s.name, availableSet),
        anchor: getLayerAnchorFraction(s.name),
        enabled: true
      });
    }

    enforceAnatomicalZOrder(layers);

    var manifest = {
      engine: 'seethrough',
      width: Number(st.width) || 1024,
      height: Number(st.height) || 1024,
      layers: layers
    };

    var manifestPath = path.join(outDir, 'manifest.json');
    try {
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    } catch (e) { }

    return { manifest: manifest, manifestPath: manifestPath };
  }

  // ── AE Layer Detection ─────────────────────────────────────
  function detectActiveLayer(callback, previewOnly) {
    if (isProcessing && typeof callback !== 'function') return;
    if (previewOnly) checkComfyStatus(false);
    if (typeof window.runJSX !== 'function') return;

    var expr = previewOnly ? 'kaycee_getSelectedImageLayer(true)' : 'kaycee_getSelectedImageLayer(false)';
    window.runJSX(expr, function (rawResult) {
      try {
        var res = JSON.parse(rawResult);
        var titleEl = document.getElementById('rig-layer-title');
        var nameEl = document.getElementById('rig-source-name');
        var dimEl = document.getElementById('rig-source-dim');
        if (res && res.ok) {
          lastLayerInfo = res;
          var nm = res.name || 'Image Layer';
          if (titleEl) { titleEl.textContent = nm; titleEl.title = nm; }
          if (nameEl) { nameEl.textContent = nm; nameEl.title = nm; }
          if (dimEl) { dimEl.textContent = (res.width && res.height) ? (res.width + '×' + res.height) : '--'; }
        } else {
          lastLayerInfo = null;
          if (titleEl) { titleEl.textContent = 'Image · Live2D Rig'; titleEl.title = (res && res.error) ? res.error : ''; }
          if (nameEl) { nameEl.textContent = 'No Selection'; nameEl.title = (res && res.error) ? res.error : ''; }
          if (dimEl) { dimEl.textContent = '--'; }
        }
        if (typeof callback === 'function') callback(res);
      } catch (err) {
        console.error('[Kaycee LayerRig] Parse error:', err);
      }
    });
  }

  function updateProgress(percent, statusText, allowReset) {
    if (typeof percent === 'number') {
      if (allowReset || percent > currentProgressVal) {
        currentProgressVal = Math.max(0, Math.min(100, percent));
      }
    }
    if (elStatusBox) elStatusBox.classList.remove('collapsed');
    if (elProgressBar) elProgressBar.style.width = currentProgressVal + '%';
    if (elStatusPercent) elStatusPercent.textContent = Math.round(currentProgressVal) + '%';
    if (elStatusText && statusText) elStatusText.textContent = statusText;
  }

  function renderLayersPreview(manifest) {
    if (!elLayersList) return;
    elLayersList.innerHTML = '';

    var layers = (manifest && Array.isArray(manifest.layers)) ? manifest.layers : [];
    if (layers.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'cap-transcript-empty';
      empty.textContent = 'Run Split to inspect extracted layers';
      elLayersList.appendChild(empty);
      if (elBtnReimport) elBtnReimport.disabled = true;
      return;
    }

    if (elBtnReimport) elBtnReimport.disabled = false;

    // Show top-to-bottom matching AE stack order
    for (var i = layers.length - 1; i >= 0; i--) {
      (function (lyr) {
        if (lyr.enabled === undefined) lyr.enabled = true;
        var row = document.createElement('label');
        row.className = 'rig-layer-row';
        row.title = lyr.file || lyr.name;

        var chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.checked = !!lyr.enabled;
        chk.addEventListener('change', function () {
          lyr.enabled = this.checked;
        });

        var nameSpan = document.createElement('span');
        nameSpan.className = 'rig-layer-name';
        nameSpan.textContent = lyr.name;

        var parentSpan = document.createElement('span');
        parentSpan.className = 'rig-layer-parent';
        parentSpan.textContent = lyr.parent ? ('→ ' + formatDisplayName(lyr.parent)) : 'root';

        row.appendChild(chk);
        row.appendChild(nameSpan);
        row.appendChild(parentSpan);
        elLayersList.appendChild(row);
      })(layers[i]);
    }
  }

  function setButtonBusy(label) {
    if (elBtnSplit) {
      elBtnSplit.disabled = true;
      elBtnSplit.classList.add('processing');
      if (elBtnSplitText) elBtnSplitText.textContent = label || 'Splitting Layers...';
    }
    if (elBtnReimport) elBtnReimport.disabled = true;
    if (elBtnQueueAdd) elBtnQueueAdd.disabled = true;
  }

  function resetProcessingState() {
    isProcessing = false;
    stopPolling();
    if (elBtnSplit) {
      elBtnSplit.disabled = false;
      elBtnSplit.classList.remove('processing');
      syncSplitButtonLabel();
    }
    if (elBtnQueueAdd) elBtnQueueAdd.disabled = false;
    if (elBtnReimport) {
      elBtnReimport.disabled = !(lastManifest && lastManifest.layers && lastManifest.layers.length > 0);
    }
  }

  function writeErrorLog(msg) {
    try {
      if (!fs || !path || !os) return '';
      var dir = getRigsBaseDir();
      fs.mkdirSync(dir, { recursive: true });
      var logPath = path.join(dir, 'last_rig_error.log');
      fs.writeFileSync(logPath, '[' + new Date().toISOString() + ']\n' + msg + '\n', 'utf8');
      return logPath;
    } catch (e) {
      return '';
    }
  }

  function handleFailure(msg) {
    var logPath = writeErrorLog(msg);
    updateProgress(0, 'Failed', true);
    alert('Layer Rig failed:\n' + msg + (logPath ? ('\n\nLog: ' + logPath) : ''));
    resetProcessingState();
  }

  function runSingleRigJob(layerRes, batchLabel, isLastInBatch, onDone, onFail) {
    var sourceFile = layerRes.filePath;
    if (!sourceFile || !fs.existsSync(sourceFile)) {
      onFail('File gambar tidak ditemukan di disk: ' + (sourceFile || 'Unknown'));
      return;
    }

    var prefixTag = batchLabel ? (batchLabel + ' · ') : '';
    var acquiredLock = false;

    function restoreLockIfNeeded(doneCb) {
      if (acquiredLock && !layerRes.wasLocked) {
        setSourceLayerLock(layerRes, false, doneCb);
      } else if (typeof doneCb === 'function') {
        doneCb();
      }
    }

    function failJob(msg) {
      restoreLockIfNeeded(function () { onFail(msg); });
    }

    // Auto-lock source layer while running to prevent accidental edits (restored automatically on failure)
    var lockStep = function (next) {
      if (!layerRes.wasLocked && layerRes.index) {
        acquiredLock = true;
        setSourceLayerLock(layerRes, true, next);
      } else {
        next();
      }
    };

    lockStep(function () {
      var jobId = String(Date.now());
      var jobPrefix = 'kaycee_' + jobId;
      var baseName = path.basename(sourceFile, path.extname(sourceFile)).replace(/[^a-zA-Z0-9_-]/g, '_');
      var outDir = path.join(getRigsBaseDir(), baseName + '_' + jobId);
      try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { }

      var uploadName = jobPrefix + path.extname(sourceFile).toLowerCase();
      currentProgressVal = 0;
      setButtonBusy(prefixTag + 'Uploading...');
      updateProgress(12, prefixTag + 'Uploading AE layer to ComfyUI...', true);

      uploadImageToComfy(sourceFile, uploadName, function (upErr, uploadedRef) {
        if (upErr) {
          failJob(upErr.message);
          return;
        }

        var tblrSplit = elChkTblr ? !!elChkTblr.checked : true;
        var useLama = elChkLama ? !!elChkLama.checked : true;
        var wantAutoRetry = elChkRetry ? !!elChkRetry.checked : true;
        var promptGraph = buildSeeThroughPrompt(uploadedRef, jobPrefix, tblrSplit, useLama, 42, 40);

        setButtonBusy(prefixTag + 'See-through...');
        updateProgress(18, prefixTag + 'Queuing See-through (40 steps · 8GB safe)...');

        submitPrompt(promptGraph, function (subErr, promptId) {
          if (subErr) {
            failJob(subErr.message);
            return;
          }

          updateProgress(20, prefixTag + 'See-through running in ComfyUI...');
          pollHistory(
            promptId,
            Date.now(),
            function () {
              updateProgress(82, prefixTag + 'Reading extracted PNG layers...');
              var found = findLayersJsonForPrefix(jobPrefix);
              if (!found) {
                failJob(
                  'See-through selesai, tetapi file ' + jobPrefix + '_*_layers.json tidak ditemukan di folder output ComfyUI.\n' +
                  'Folder yang dicek:\n' + getCandidateOutputDirs().join('\n')
                );
                return;
              }

              try {
                var built = buildManifestFromSeeThrough(found, outDir);
                if (!built.manifest.layers || built.manifest.layers.length === 0) {
                  failJob('Tidak ada layer PNG valid yang ditemukan di ' + found.jsonPath);
                  return;
                }

                var finishWithRecovery = function (retrySummary) {
                  runAccessoryRecovery(sourceFile, built, outDir, retrySummary, function (qcNote) {
                    lastManifest = built.manifest;
                    lastManifestPath = built.manifestPath;
                    lastOutDir = outDir;
                    lastLayerInfo = layerRes;
                    addHistoryEntry({
                      id: 'h_' + jobId,
                      name: (layerRes.name || baseName).replace(/\.[^.]+$/, ''),
                      layerCount: built.manifest.layers.length,
                      createdAt: Date.now(),
                      outDir: outDir,
                      manifestPath: built.manifestPath,
                      sourceFile: sourceFile,
                      sourceName: layerRes.name || baseName,
                      compId: layerRes.compId || 0,
                      targetLayerIndex: layerRes.index || 0
                    });
                    renderLayersPreview(built.manifest);
                    importRigToAE(built.manifest, built.manifestPath, layerRes, {
                      qcNote: qcNote || '',
                      suppressSound: !isLastInBatch,
                      skipReset: !isLastInBatch,
                      onComplete: function (ok, errMsg) {
                        if (!ok) {
                          failJob(errMsg || 'AE import failed');
                        } else {
                          onDone();
                        }
                      }
                    });
                  });
                };

                if (!wantAutoRetry) {
                  finishWithRecovery('');
                  return;
                }

                // Lazer Parts Selective Retry Audit (checks missing ear, >4.2% gap, or Gemini broken core parts)
                runRetryAudit(sourceFile, built, outDir, function (auditRes) {
                  if (!auditRes || !auditRes.shouldRetry) {
                    finishWithRecovery('');
                    return;
                  }

                  var retryPrefix = jobPrefix + '_r2';
                  var retryDir = path.join(outDir, 'retry_pass2');
                  try { fs.mkdirSync(retryDir, { recursive: true }); } catch (e) { }

                  var retryGraph = buildSeeThroughPrompt(uploadedRef, retryPrefix, tblrSplit, useLama, 1337, 40);
                  setButtonBusy(prefixTag + 'Retrying (Seed 2)...');
                  updateProgress(85, prefixTag + 'Auto Retry (Seed 2) for missing/broken parts...', true);

                  submitPrompt(retryGraph, function (rSubErr, rPromptId) {
                    if (rSubErr) {
                      finishWithRecovery('Retry skipped');
                      return;
                    }
                    pollHistory(
                      rPromptId,
                      Date.now(),
                      function () {
                        var found2 = findLayersJsonForPrefix(retryPrefix);
                        if (!found2) {
                          finishWithRecovery('Retry kept P1');
                          return;
                        }
                        try {
                          var built2 = buildManifestFromSeeThrough(found2, retryDir);
                          runMergeRetry(sourceFile, built, built2, auditRes.retryParts || [], outDir, function (mergeRes) {
                            var adoptedCnt = (mergeRes && Array.isArray(mergeRes.adoptedParts)) ? mergeRes.adoptedParts.length : 0;
                            var swappedCnt = (mergeRes && Array.isArray(mergeRes.swappedParts)) ? mergeRes.swappedParts.length : 0;
                            var totalUp = adoptedCnt + swappedCnt;
                            var rSummary = totalUp > 0 ? ('Retry +' + totalUp + 'p') : 'Retry kept P1';
                            finishWithRecovery(rSummary);
                          });
                        } catch (mErr) {
                          finishWithRecovery('Retry kept P1');
                        }
                      },
                      function () {
                        finishWithRecovery('Retry kept P1');
                      },
                      true
                    );
                  });
                });
              } catch (bErr) {
                failJob('Gagal membaca hasil See-through: ' + bErr.message);
              }
            },
            function (pollErr) {
              failJob(pollErr);
            }
          );
        });
      });
    });
  }

  function startLayerSplit() {
    if (isProcessing) return;
    if (!fs || !path || !os || !http) {
      alert('Node.js tidak aktif di panel CEP ini. Pastikan --enable-nodejs ada di manifest.xml.');
      return;
    }

    // Batch mode when items are registered in Queue
    if (rigQueue.length > 0) {
      isProcessing = true;
      currentProgressVal = 0;
      setButtonBusy('Connecting to ComfyUI...');
      updateProgress(5, 'Checking local ComfyUI-See-through...', true);

      checkComfyStatus(true, function (ok, errMsg) {
        if (!ok) {
          handleFailure(errMsg);
          return;
        }
        var totalBatch = rigQueue.length;
        var doneCount = 0;

        function nextQueued() {
          if (rigQueue.length === 0) {
            updateProgress(100, 'Batch Complete (' + doneCount + '/' + totalBatch + ' rigs)! 🎉', true);
            resetProcessingState();
            return;
          }
          var item = rigQueue[0];
          var label = 'Q' + (doneCount + 1) + '/' + totalBatch;
          var isLast = (rigQueue.length === 1);
          runSingleRigJob(
            item,
            label,
            isLast,
            function () {
              rigQueue.shift();
              saveRigQueue();
              renderQueueList();
              doneCount++;
              nextQueued();
            },
            function (failMsg) {
              handleFailure(label + ' (' + (item.name || 'Image') + '):\n' + failMsg);
            }
          );
        }

        nextQueued();
      });
      return;
    }

    // Single immediate mode on active AE layer selection
    detectActiveLayer(function (layerRes) {
      if (!layerRes || !layerRes.ok) {
        alert(layerRes && layerRes.error ? layerRes.error : 'Pilih dulu layer gambar di After Effects.');
        return;
      }

      isProcessing = true;
      currentProgressVal = 0;
      setButtonBusy('Connecting to ComfyUI...');
      updateProgress(5, 'Checking local ComfyUI-See-through...', true);

      checkComfyStatus(true, function (ok, errMsg) {
        if (!ok) {
          handleFailure(errMsg);
          return;
        }
        runSingleRigJob(
          layerRes,
          '',
          true,
          function () { resetProcessingState(); },
          function (failMsg) { handleFailure(failMsg); }
        );
      });
    }, false);
  }

  function reloadMainJSX(callback) {
    try {
      var jsxPath = path.join(getPanelRoot(), 'jsx', 'main.jsx').replace(/\\/g, '/');
      var evalCode = 'try { $.evalFile(new File(' + JSON.stringify(jsxPath) + ')); "ok"; } catch(e) { e.toString(); }';
      window.runJSX(evalCode, function () {
        if (typeof callback === 'function') callback();
      });
    } catch (e) {
      if (typeof callback === 'function') callback();
    }
  }

  function importRigToAE(manifest, manifestPath, layerRes, opts) {
    opts = opts || {};
    if (!manifest || !manifest.layers || !fs || !path || !os) return;
    var enabledLayers = manifest.layers.filter(function (l) { return l.enabled !== false; });
    if (enabledLayers.length === 0) {
      alert('Centang minimal 1 layer untuk di-import.');
      if (typeof opts.onComplete === 'function') opts.onComplete(false, 'No layers enabled');
      return;
    }

    isProcessing = true;
    setButtonBusy('Importing Pre-Comp Rig...');
    updateProgress(95, 'Creating AE Pre-Comp hierarchy...', false);

    var payload = {
      sourceName: (layerRes && layerRes.name) ? layerRes.name : 'Character',
      sourceFile: (layerRes && layerRes.filePath) ? layerRes.filePath.replace(/\\/g, '/') : '',
      compId: (layerRes && layerRes.compId) ? layerRes.compId : 0,
      targetLayerIndex: (layerRes && layerRes.index) ? layerRes.index : 0,
      width: manifest.width || 1024,
      height: manifest.height || 1024,
      applyEyeMattes: true,
      addIdleRig: elChkIdle ? !!elChkIdle.checked : false,
      layers: enabledLayers
    };

    var outDir = getRigsBaseDir();
    try { fs.mkdirSync(outDir, { recursive: true }); } catch (e) { }
    var payloadFile = path.join(outDir, 'import_' + Date.now() + '.json');

    try {
      fs.writeFileSync(payloadFile, JSON.stringify(payload), 'utf8');
    } catch (e) {
      if (typeof opts.onComplete === 'function') opts.onComplete(false, 'Gagal menulis payload import rig: ' + e.message);
      else handleFailure('Gagal menulis payload import rig: ' + e.message);
      return;
    }

    var safePath = payloadFile.replace(/\\/g, '/');
    reloadMainJSX(function () {
      window.runJSX('kaycee_importRigLayers(' + JSON.stringify(safePath) + ')', function (rawRes) {
        var ok = false;
        var errText = '';
        try {
          var res = JSON.parse(rawRes);
          if (res && res.ok) {
            ok = true;
            var qcSuffix = opts.qcNote ? (' · ' + opts.qcNote) : '';
            updateProgress(100, 'Rig Ready (' + (res.count || enabledLayers.length) + 'L' + qcSuffix + ')! 🎉', true);
            if (!opts.suppressSound && window.KayceeNotify) window.KayceeNotify.playDone();
          } else {
            errText = 'AE Rig Import error: ' + (res ? res.error : rawRes);
          }
        } catch (e) {
          errText = 'Response error from AE: ' + rawRes;
        }

        if (typeof opts.onComplete === 'function') {
          opts.onComplete(ok, errText);
        } else {
          if (!ok) handleFailure(errText);
          else if (!opts.skipReset) resetProcessingState();
        }
      });
    });
  }

  window.KayceeLayerRig = {
    init: initLayerRig,
    detect: detectActiveLayer,
    checkComfy: checkComfyStatus
  };
})(window);

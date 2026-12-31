/* ============================================================
   Kaycee CEP Panel — bgRemover.js
   Handles AI Image Background Removal (u2netp & BiRefNet)
   and Auto-Importing Cutout PNG directly into AE timeline.
   ============================================================ */

'use strict';

(function (window) {
  // Detect Node.js environment in CEP
  var nodeRequire = (typeof window.require === 'function') ? window.require : null;
  var child_process = nodeRequire ? nodeRequire('child_process') : null;
  var fs = nodeRequire ? nodeRequire('fs') : null;
  var path = nodeRequire ? nodeRequire('path') : null;
  var os = nodeRequire ? nodeRequire('os') : null;

  var BG_PREFS_KEY = 'kaycee_bg_prefs_v1';
  var currentSelectedLayer = null;
  var selectedModel = 'isnet'; // 'isnet' (Fast Quality) or 'birefnet' (Studio Quality)
  var isProcessing = false;

  // DOM elements
  var elStatusBox, elStatusText, elStatusPercent, elProgressBar, elBtnRemove, elBtnText;
  var elChkHideOriginal, elChkInvert, elChkFillReplace;
  var elBtnBrushMode, elBtnFillMask, elBtnFillMaskText, elBtnCleanBubble, elBtnCleanBubbleText, elMaskBadge, elMaskHint;

  function loadBgPrefs() {
    try {
      var raw = localStorage.getItem(BG_PREFS_KEY);
      if (!raw) return {};
      var parsed = JSON.parse(raw);
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) {
      return {};
    }
  }

  function saveBgPrefs() {
    try {
      var payload = {
        model: (selectedModel === 'birefnet') ? 'birefnet' : 'isnet',
        hideOriginal: elChkHideOriginal ? !!elChkHideOriginal.checked : true,
        invertBg: elChkInvert ? !!elChkInvert.checked : false,
        replaceOnFill: elChkFillReplace ? !!elChkFillReplace.checked : false
      };
      localStorage.setItem(BG_PREFS_KEY, JSON.stringify(payload));
    } catch (e) {}
  }

  function syncCutoutButtonLabel() {
    if (!elBtnText || isProcessing) return;
    var isInv = elChkInvert && elChkInvert.checked;
    elBtnText.textContent = isInv ? 'Extract BG Cutout & Import' : 'Remove Background & Import';
  }

  function syncBgModelUI(modelCards) {
    var isStudio = (selectedModel === 'birefnet');
    modelCards.forEach(function (c) {
      var m = c.getAttribute('data-model') || 'isnet';
      c.classList.toggle('active', m === selectedModel);
    });
    var b = document.getElementById('bg-active-engine-badge');
    var s = document.getElementById('bg-active-engine-sub');
    var r = document.getElementById('bg-right-res');
    if (b) b.textContent = isStudio ? 'Studio Quality ✓' : 'Fast Quality ✓';
    if (s) s.textContent = isStudio ? 'Studio Cutout · Clean Edge' : 'Balanced · Clean Hair Edges';
    if (r) r.textContent = isStudio ? '1024 px SOTA' : '1024 px';
  }

  function initBgRemover() {
    elStatusBox        = document.getElementById('bg-status-box');
    elStatusText       = document.getElementById('bg-status-text');
    elStatusPercent    = document.getElementById('bg-status-percent');
    elProgressBar      = document.getElementById('bg-progress-bar');
    elBtnRemove        = document.getElementById('btn-bg-remove');
    elBtnText          = document.getElementById('btn-bg-remove-text');
    elChkHideOriginal  = document.getElementById('chk-bg-hide-original');
    elChkInvert        = document.getElementById('chk-bg-invert');
    elChkFillReplace   = document.getElementById('chk-bg-fill-replace');
    elBtnBrushMode       = document.getElementById('btn-bg-brush-mode');
    elBtnFillMask        = document.getElementById('btn-bg-fill-mask');
    elBtnFillMaskText    = document.getElementById('btn-bg-fill-mask-text');
    elBtnCleanBubble     = document.getElementById('btn-bg-clean-bubble');
    elBtnCleanBubbleText = document.getElementById('btn-bg-clean-bubble-text');
    elMaskBadge          = document.getElementById('bg-mask-badge');
    elMaskHint           = document.getElementById('bg-mask-hint');

    var saved = loadBgPrefs();

    // Dynamic model selection across all model cards in tab-bg (restored across AE restarts)
    var modelCards = document.querySelectorAll('#tab-bg .model-card');
    if (saved.model === 'birefnet' || saved.model === 'isnet') {
      selectedModel = saved.model;
    }
    syncBgModelUI(modelCards);

    modelCards.forEach(function (card) {
      card.addEventListener('click', function () {
        if (isProcessing) return;
        var modelType = this.getAttribute('data-model') || 'birefnet';
        selectedModel = modelType;
        syncBgModelUI(modelCards);
        saveBgPrefs();
      });
    });

    // Hide original & BG Cutout (invert) toggles (restored across AE restarts)
    if (elChkHideOriginal) {
      if (typeof saved.hideOriginal === 'boolean') {
        elChkHideOriginal.checked = saved.hideOriginal;
      }
      elChkHideOriginal.addEventListener('change', saveBgPrefs);
    }

    if (elChkInvert) {
      if (typeof saved.invertBg === 'boolean') {
        elChkInvert.checked = saved.invertBg;
      }
      syncCutoutButtonLabel();
      elChkInvert.addEventListener('change', function () {
        syncCutoutButtonLabel();
        saveBgPrefs();
      });
    }

    if (elChkFillReplace) {
      if (typeof saved.replaceOnFill === 'boolean') {
        elChkFillReplace.checked = saved.replaceOnFill;
      }
      elChkFillReplace.addEventListener('change', saveBgPrefs);
    }

    window.addEventListener('beforeunload', saveBgPrefs);

    // Action buttons
    if (elBtnRemove) {
      elBtnRemove.addEventListener('click', function () {
        startBackgroundRemoval();
      });
    }
    if (elBtnBrushMode) {
      elBtnBrushMode.addEventListener('click', function () {
        activateBrushOnAELayer();
      });
    }
    if (elBtnFillMask) {
      elBtnFillMask.addEventListener('click', function () {
        startMaskAreaFill();
      });
    }
    if (elBtnCleanBubble) {
      elBtnCleanBubble.addEventListener('click', function () {
        startCleanSpeechBubble();
      });
    }
  }

  function getCustomEnv() {
    var env = Object.assign({}, process.env);
    var userHome = process.env.USERPROFILE || process.env.HOME || '';
    var localApp = process.env.LOCALAPPDATA || (userHome + '\\AppData\\Local');

    var currentDir = window.location.pathname;
    if (process.platform === 'win32' && currentDir.startsWith('/')) {
      currentDir = currentDir.substring(1);
    }
    var panelRoot = path.dirname(decodeURIComponent(currentDir));
    var binDir = path.join(panelRoot, 'bin');

    var extraPaths = [
      binDir,
      path.join(localApp, 'Programs', 'Python', 'Python311', 'Scripts'),
      path.join(localApp, 'Programs', 'Python', 'Python311'),
      path.join(localApp, 'Programs', 'Python', 'Python312', 'Scripts'),
      path.join(localApp, 'Programs', 'Python', 'Python312'),
      path.join(localApp, 'Programs', 'Python', 'Python310', 'Scripts'),
      path.join(localApp, 'Programs', 'Python', 'Python310'),
      path.join(localApp, 'Programs', 'Python', 'Python313', 'Scripts'),
      path.join(localApp, 'Programs', 'Python', 'Python313'),
      'C:\\Program Files\\Python311\\Scripts',
      'C:\\Program Files\\Python311',
      'C:\\Program Files\\Python312\\Scripts',
      'C:\\Program Files\\Python312',
      'C:\\Windows\\System32'
    ];

    var validExtras = extraPaths.filter(function (p) {
      try { return fs && fs.existsSync(p); } catch (e) { return false; }
    });

    var existingPath = env.PATH || env.Path || '';
    env.PATH = validExtras.join(';') + ';' + existingPath;
    env.Path = env.PATH;
    return env;
  }

  function getPythonExecutable() {
    if (process.platform === 'win32') {
      var userHome = process.env.USERPROFILE || process.env.HOME || '';
      var localApp = process.env.LOCALAPPDATA || (userHome + '\\AppData\\Local');
      var candidates = [
        path.join(localApp, 'Programs', 'Python', 'Python311', 'python.exe'),
        path.join(localApp, 'Programs', 'Python', 'Python312', 'python.exe'),
        path.join(localApp, 'Programs', 'Python', 'Python310', 'python.exe'),
        path.join(localApp, 'Programs', 'Python', 'Python313', 'python.exe'),
        'C:\\Program Files\\Python311\\python.exe',
        'C:\\Program Files\\Python312\\python.exe',
        'C:\\Python311\\python.exe'
      ];
      for (var i = 0; i < candidates.length; i++) {
        if (fs && fs.existsSync(candidates[i])) {
          return candidates[i];
        }
      }
    }
    return 'python';
  }

  function getScriptPath(scriptName) {
    var currentDir = window.location.pathname;
    if (process.platform === 'win32' && currentDir.startsWith('/')) {
      currentDir = currentDir.substring(1);
    }
    var panelRoot = path.dirname(decodeURIComponent(currentDir));
    return path.join(panelRoot, 'bin', scriptName || 'remove_bg.py');
  }

  function reloadMainJSX(callback) {
    try {
      var currentDir = window.location.pathname;
      if (process.platform === 'win32' && currentDir.startsWith('/')) {
        currentDir = currentDir.substring(1);
      }
      var panelRoot = path.dirname(decodeURIComponent(currentDir));
      var jsxPath = path.join(panelRoot, 'jsx', 'main.jsx').replace(/\\/g, '/');
      var evalCode = 'try { $.evalFile(new File(' + JSON.stringify(jsxPath) + ')); "ok"; } catch(e) { e.toString(); }';
      window.runJSX(evalCode, function () {
        if (typeof callback === 'function') callback();
      });
    } catch (e) {
      if (typeof callback === 'function') callback();
    }
  }

  /**
   * Ask ExtendScript for selected image layer
   */
  function detectActiveLayer(callback, previewOnly) {
    if (isProcessing && typeof callback !== 'function') return;
    if (typeof window.runJSX !== 'function') return;

    var expr = previewOnly ? 'kaycee_getSelectedImageLayer(true)' : 'kaycee_getSelectedImageLayer(false)';
    window.runJSX(expr, function (rawResult) {
      try {
        var res = JSON.parse(rawResult);
        var titleEl = document.getElementById('bg-layer-title');
        var clipEl  = document.getElementById('bg-source-clip');
        if (res && res.ok) {
          var lName = res.name || res.layerName || 'Cutout Layer';
          currentSelectedLayer = res;
          if (titleEl) {
            titleEl.textContent = lName;
            titleEl.title = lName;
          }
          if (clipEl) {
            clipEl.textContent = lName;
            clipEl.title = lName;
          }
          var mc = (typeof res.maskCount === 'number') ? res.maskCount : 0;
          var bc = (typeof res.brushCount === 'number') ? res.brushCount : 0;
          if (elMaskBadge) {
            if (bc > 0 && mc > 0) elMaskBadge.textContent = bc + 'B · ' + mc + 'M ✓';
            else if (bc > 0) elMaskBadge.textContent = bc + ' Brush ✓';
            else if (mc > 0) elMaskBadge.textContent = mc + ' Mask ✓';
            else elMaskBadge.textContent = 'Brush / Mask';
          }
          if (elMaskHint) {
            var total = bc + mc;
            elMaskHint.textContent = total > 0 ? (total + ' area siap diisi') : 'Brush on AE layer → Fill';
          }
          if (!isProcessing && elBtnRemove) elBtnRemove.disabled = false;
        } else {
          currentSelectedLayer = null;
          if (titleEl) {
            titleEl.textContent = 'Image · Cutout Layer';
            titleEl.title = (res && res.error) ? res.error : '';
          }
          if (clipEl) {
            clipEl.textContent = 'No Selection';
            clipEl.title = (res && res.error) ? res.error : '';
          }
          if (elMaskBadge) elMaskBadge.textContent = 'Brush / Mask';
          if (elMaskHint) elMaskHint.textContent = 'Brush on AE layer → Fill';
        }
        if (typeof callback === 'function') callback(res);
      } catch (err) {
        console.error('[Kaycee BgRemover] Parse error:', err);
      }
    });
  }

  var currentProgressVal = 0;

  function updateProgress(percent, statusText) {
    if (typeof percent === 'number') {
      if (percent > currentProgressVal) {
        currentProgressVal = Math.min(100, percent);
      }
    }
    if (elStatusBox) elStatusBox.classList.remove('collapsed');
    if (elProgressBar) elProgressBar.style.width = currentProgressVal + '%';
    if (elStatusPercent) elStatusPercent.textContent = Math.round(currentProgressVal) + '%';
    if (elStatusText && statusText) elStatusText.textContent = statusText;
  }

  function startBackgroundRemoval() {
    if (isProcessing) return;

    detectActiveLayer(function (layerRes) {
      if (!layerRes || !layerRes.ok) {
        alert(layerRes && layerRes.error ? layerRes.error : 'Please select a valid image layer (PNG, JPG, PSD, etc.) in After Effects first.');
        return;
      }

      var sourceFile = layerRes.filePath;
      if (!sourceFile) {
        alert('Image file not found on disk for selected layer.');
        return;
      }

      if (!child_process || !fs || !path || !os) {
        alert('Node.js is not active in this CEP panel. Ensure --enable-nodejs is set in manifest.xml.');
        return;
      }

      if (!fs.existsSync(sourceFile)) {
        alert('File not found on disk: ' + sourceFile);
        return;
      }

      var invertBg = elChkInvert ? !!elChkInvert.checked : false;
      isProcessing = true;
      if (elBtnRemove) {
        elBtnRemove.disabled = true;
        elBtnRemove.classList.add('processing');
        if (elBtnText) elBtnText.textContent = invertBg ? 'Extracting Background...' : 'Removing Background...';
      }
      if (elBtnBrushMode) elBtnBrushMode.disabled = true;
      if (elBtnFillMask) elBtnFillMask.disabled = true;
      if (elBtnCleanBubble) elBtnCleanBubble.disabled = true;

      var baseQualityLabel = (selectedModel === 'isnet') ? 'Fast Quality' : 'Studio Quality';
      var qualityLabel = invertBg ? ('BG Cutout · ' + baseQualityLabel) : baseQualityLabel;

      currentProgressVal = 0;
      updateProgress(10, 'Initializing...');

      var outDir = (window.KayceeStorage && window.KayceeStorage.getDir)
        ? window.KayceeStorage.getDir('cutouts')
        : path.join(os.tmpdir(), 'kaycee_cutouts');
      try {
        if (!fs.existsSync(outDir)) {
          fs.mkdirSync(outDir, { recursive: true });
        }
      } catch (e) {}

      var baseName = path.basename(sourceFile, path.extname(sourceFile));
      var fileSuffix = invertBg ? '_bgcutout_' : '_cutout_';
      var outputFile = path.join(outDir, baseName + fileSuffix + Date.now() + '.png');

      var pyExe = getPythonExecutable();
      var pyScript = getScriptPath('remove_bg.py');

      var cmdArgs = [
        pyScript,
        '-i', sourceFile,
        '-o', outputFile,
        '-m', selectedModel
      ];
      if (invertBg) cmdArgs.push('--invert');

      updateProgress(20, (invertBg ? 'Starting BG Cutout (' : 'Starting AI Cutout (') + baseQualityLabel + ')...');

      var proc = child_process.spawn(pyExe, cmdArgs, {
        windowsHide: true,
        env: getCustomEnv()
      });

      var logAccumulator = '';

      proc.stdout.on('data', function (data) {
        var str = data.toString();
        logAccumulator += str;

        // Parse progress markers: [PROGRESS:xx] Message
        var lines = str.split(/\r?\n/);
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i].trim();
          var match = line.match(/\[PROGRESS:(\d+)\]\s*(.*)/i);
          if (match) {
            var p = parseInt(match[1], 10);
            var msg = match[2] || 'Processing...';
            updateProgress(p, msg);
          }
        }
      });

      proc.stderr.on('data', function (data) {
        var str = data.toString();
        logAccumulator += str;
        console.warn('[bg-remover stderr]', str);
      });

      proc.on('error', function (err) {
        console.error('[bg-remover spawn error]', err);
        handleFailure('Process launch error: ' + err.message);
      });

      proc.on('close', function (code) {
        if (code === 0 && fs.existsSync(outputFile)) {
          handleSuccess(outputFile, layerRes, qualityLabel);
        } else {
          handleFailure('Background removal failed (Exit code ' + code + '):\n' + logAccumulator);
        }
      });
    });
  }

  function handleSuccess(outputPng, layerRes, qualityLabel) {
    updateProgress(95, 'Importing to After Effects...');

    var hideOriginal = elChkHideOriginal ? elChkHideOriginal.checked : true;
    var layerIndex = layerRes.index || 1;
    var sanitizedPng = outputPng.replace(/\\/g, '/');

    var jsxCall = 'kaycee_importAndAddCutout(' +
      JSON.stringify(sanitizedPng) + ', ' +
      layerIndex + ', ' +
      (hideOriginal ? 'true' : 'false') + ', ' +
      JSON.stringify(qualityLabel) + ')';

    window.runJSX(jsxCall, function (rawRes) {
      try {
        var res = JSON.parse(rawRes);
        if (res && res.ok) {
          updateProgress(100, 'Cutout Imported Successfully! 🎉');
          if (window.KayceeNotify) window.KayceeNotify.playDone();
        } else {
          handleFailure('Failed to import into timeline: ' + (res ? res.error : rawRes));
        }
      } catch (e) {
        handleFailure('Response error from AE: ' + rawRes);
      }
      resetProcessingState();
    });
  }

  function handleFailure(errorMsg) {
    currentProgressVal = 0;
    if (elProgressBar) elProgressBar.style.width = '0%';
    if (elStatusPercent) elStatusPercent.textContent = '0%';
    if (elStatusText) elStatusText.textContent = 'Failed';

    var tip = '';
    var lower = (errorMsg || '').toLowerCase();
    if (lower.indexOf('modulenotfounderror') !== -1 || lower.indexOf('no module named') !== -1) {
      resetProcessingState();
      if (window.KayceeEngineManager && typeof window.KayceeEngineManager.openSetupInSettings === 'function') {
        window.KayceeEngineManager.openSetupInSettings('Bg Remover', 'library AI belum terpasang');
        return;
      }
      tip = '\n\n💡 Solusi:\nLibrary AI belum terpasang.\nBuka Settings (ikon gear) -> klik "Setup AI Engine" (atau jalankan bin/setup-engine.bat).';
    }

    alert('Image background removal failed:\n' + errorMsg + tip);
    resetProcessingState();
  }

  function activateBrushOnAELayer() {
    if (isProcessing) return;
    reloadMainJSX(function () {
      window.runJSX('kaycee_activateBrushOnLayer()', function (rawResult) {
        var res = null;
        try { res = JSON.parse(rawResult); } catch (e) {}
        if (!res || !res.ok) {
          alert(res && res.error ? res.error : 'Pilih dulu layer gambar di timeline AE.');
          return;
        }
        if (elMaskHint) {
          elMaskHint.textContent = res.toolSwitched
            ? 'Coret area kosong di AE → klik Fill Area'
            : 'Tekan Ctrl+B, coret di AE → klik Fill Area';
        }
        if (elStatusText) elStatusText.textContent = 'Brush ready on ' + (res.name || 'layer');
      });
    });
  }

  function startMaskAreaFill() {
    if (isProcessing) return;
    if (!child_process || !fs || !path || !os) {
      alert('Node.js is not active in this CEP panel. Ensure --enable-nodejs is set in manifest.xml.');
      return;
    }

    reloadMainJSX(function () {
      window.runJSX('kaycee_getSelectedImageMasks()', function (rawResult) {
        var res = null;
        try { res = JSON.parse(rawResult); } catch (e) {}
        if (!res || !res.ok) {
          alert(res && res.error ? res.error : 'Pilih dulu layer gambar yang sudah dicoret Brush atau diberi Mask di AE.');
          return;
        }
        if (!res.masks || res.masks.length === 0) {
          alert('Belum ada coretan Brush atau Mask pada layer "' + (res.name || 'Image') + '".\n\nKlik tombol "Brush" lalu coret langsung di area kosong pada layer AE (atau buat Mask pakai Pen Tool G), setelah itu klik "Fill Area".');
          return;
        }

        var sourceFile = res.filePath;
        if (!sourceFile || !fs.existsSync(sourceFile)) {
          alert('File gambar tidak ditemukan di disk: ' + (sourceFile || 'Unknown'));
          return;
        }

        var pyScript = getScriptPath('fill_mask.py');
        if (!fs.existsSync(pyScript)) {
          alert('Script bin/fill_mask.py tidak ditemukan.');
          return;
        }

        isProcessing = true;
        if (elBtnRemove) elBtnRemove.disabled = true;
        if (elBtnBrushMode) elBtnBrushMode.disabled = true;
        if (elBtnFillMask) elBtnFillMask.disabled = true;
        if (elBtnCleanBubble) elBtnCleanBubble.disabled = true;
        if (elBtnFillMaskText) elBtnFillMaskText.textContent = 'Filling...';

        currentProgressVal = 0;
        updateProgress(10, 'Reading AE Brush / Mask strokes...');

        var outDir = (window.KayceeStorage && window.KayceeStorage.getDir)
          ? window.KayceeStorage.getDir('cutouts')
          : path.join(os.tmpdir(), 'kaycee_cutouts');
        try { if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true }); } catch (e) {}

        var stamp = Date.now();
        var baseName = path.basename(sourceFile, path.extname(sourceFile)).replace(/[^a-zA-Z0-9_-]/g, '_');
        var maskJsonFile = path.join(outDir, baseName + '_mask_' + stamp + '.json');
        var outputFile = path.join(outDir, baseName + '_filled_' + stamp + '.png');

        try {
          fs.writeFileSync(maskJsonFile, JSON.stringify({ masks: res.masks }), 'utf8');
        } catch (we) {
          handleFailure('Gagal menyimpan data brush/mask: ' + we.message);
          return;
        }

        var pyExe = getPythonExecutable();
        var proc = child_process.spawn(pyExe, [
          pyScript,
          '-i', sourceFile,
          '-m', maskJsonFile,
          '-o', outputFile
        ], {
          windowsHide: true,
          env: getCustomEnv()
        });

        var logAcc = '';
        proc.stdout.on('data', function (data) {
          var str = data.toString();
          logAcc += str;
          var lines = str.split(/\r?\n/);
          for (var i = 0; i < lines.length; i++) {
            var match = lines[i].trim().match(/\[PROGRESS:(\d+)\]\s*(.*)/i);
            if (match) {
              updateProgress(parseInt(match[1], 10), match[2] || 'Filling area...');
            }
          }
        });
        proc.stderr.on('data', function (data) { logAcc += data.toString(); });
        proc.on('error', function (err) {
          handleFailure('Area fill launch error: ' + err.message);
        });
        proc.on('close', function (code) {
          if (code === 0 && fs.existsSync(outputFile)) {
            var doReplace = elChkFillReplace ? !!elChkFillReplace.checked : false;
            if (doReplace) {
              handleReplaceSuccess(outputFile, res);
            } else {
              handleSuccess(outputFile, res, 'Area Fill');
            }
          } else {
            handleFailure('Area fill failed (Exit code ' + code + '):\n' + logAcc);
          }
        });
      });
    });
  }

  function handleReplaceSuccess(outputPng, layerRes) {
    updateProgress(95, 'Replacing layer footage in AE...');
    var layerIndex = layerRes.index || 1;
    var sanitizedPng = outputPng.replace(/\\/g, '/');
    var jsxCall = 'kaycee_replaceLayerFootage(' + JSON.stringify(sanitizedPng) + ', ' + layerIndex + ')';

    reloadMainJSX(function () {
      window.runJSX(jsxCall, function (rawRes) {
        try {
          var res = JSON.parse(rawRes);
          if (res && res.ok) {
            updateProgress(100, res.replaced ? 'Layer Replaced (Rig Preserved)! 🎉' : 'Area Filled & Imported! 🎉');
            if (window.KayceeNotify) window.KayceeNotify.playDone();
          } else {
            handleFailure('Failed to replace footage: ' + (res ? res.error : rawRes));
          }
        } catch (e) {
          handleFailure('Response error from AE: ' + rawRes);
        }
        resetProcessingState();
      });
    });
  }

  function startCleanSpeechBubble() {
    if (isProcessing) return;
    if (!child_process || !fs || !path || !os) {
      alert('Node.js is not active in this CEP panel. Ensure --enable-nodejs is set in manifest.xml.');
      return;
    }

    var visionCfg = (window.KayceeVisionAPI && typeof window.KayceeVisionAPI.getConfig === 'function')
      ? window.KayceeVisionAPI.getConfig()
      : { apiKey: '' };
    var apiKey = (visionCfg && visionCfg.apiKey) ? String(visionCfg.apiKey).trim() : '';

    reloadMainJSX(function () {
      window.runJSX('kaycee_getSelectedImageMasks()', function (rawResult) {
        var res = null;
        try { res = JSON.parse(rawResult); } catch (e) {}
        if (!res || !res.ok) {
          alert(res && res.error ? res.error : 'Pilih dulu layer gambar panel/manhwa di timeline After Effects.');
          return;
        }

        var sourceFile = res.filePath;
        if (!sourceFile || !fs.existsSync(sourceFile)) {
          alert('File gambar tidak ditemukan di disk: ' + (sourceFile || 'Unknown'));
          return;
        }

        var pyScript = getScriptPath('clean_bubble.py');
        if (!fs.existsSync(pyScript)) {
          alert('Script bin/clean_bubble.py belum disalin ke folder ekstensi Kaycee-Kit.');
          return;
        }

        isProcessing = true;
        if (elBtnRemove) elBtnRemove.disabled = true;
        if (elBtnBrushMode) elBtnBrushMode.disabled = true;
        if (elBtnFillMask) elBtnFillMask.disabled = true;
        if (elBtnCleanBubble) elBtnCleanBubble.disabled = true;
        if (elBtnCleanBubbleText) elBtnCleanBubbleText.textContent = 'Cleaning...';

        currentProgressVal = 0;
        var hasManualMasks = Array.isArray(res.masks) && res.masks.length > 0;
        updateProgress(10, hasManualMasks ? 'Cleaning marked bubble (Gemini AI)...' : 'Auto-detecting & cleaning bubbles (Gemini AI)...');

        var outDir = (window.KayceeStorage && window.KayceeStorage.getDir)
          ? window.KayceeStorage.getDir('cutouts')
          : path.join(os.tmpdir(), 'kaycee_cutouts');
        try { if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true }); } catch (e) {}

        var stamp = Date.now();
        var baseName = path.basename(sourceFile, path.extname(sourceFile)).replace(/[^a-zA-Z0-9_-]/g, '_');
        var outputFile = path.join(outDir, baseName + '_clean_' + stamp + '.png');
        var maskJsonFile = '';

        var cmdArgs = [
          pyScript,
          '-i', sourceFile,
          '-o', outputFile,
          '--api-key', apiKey
        ];

        if (hasManualMasks) {
          maskJsonFile = path.join(outDir, baseName + '_bmask_' + stamp + '.json');
          try {
            fs.writeFileSync(maskJsonFile, JSON.stringify({ masks: res.masks }), 'utf8');
            cmdArgs.push('-m', maskJsonFile);
          } catch (we) {}
        }

        var pyExe = getPythonExecutable();
        var proc = child_process.spawn(pyExe, cmdArgs, {
          windowsHide: true,
          env: getCustomEnv()
        });

        var stdoutAcc = '';
        var logAcc = '';
        proc.stdout.on('data', function (data) {
          var str = data.toString();
          stdoutAcc += str;
          logAcc += str;
          var lines = str.split(/\r?\n/);
          for (var i = 0; i < lines.length; i++) {
            var match = lines[i].trim().match(/\[PROGRESS:(\d+)\]\s*(.*)/i);
            if (match) {
              updateProgress(parseInt(match[1], 10), match[2] || 'Cleaning bubble...');
            }
          }
        });
        proc.stderr.on('data', function (data) { logAcc += data.toString(); });
        proc.on('error', function (err) {
          handleFailure('Clean Bubble launch error: ' + err.message);
        });
        proc.on('close', function (code) {
          if (maskJsonFile) {
            try { fs.unlinkSync(maskJsonFile); } catch (e) {}
          }
          var parsed = null;
          try {
            var outLines = stdoutAcc.trim().split(/\r?\n/);
            for (var li = outLines.length - 1; li >= 0; li--) {
              var ln = outLines[li].trim();
              if (ln.charAt(0) === '{') {
                parsed = JSON.parse(ln);
                break;
              }
            }
          } catch (pe) {}

          if (code === 0 && fs.existsSync(outputFile)) {
            var usedLocal = parsed && parsed.engine === 'local_fallback';
            var tagLabel = usedLocal ? 'Clean Bubble (Local)' : 'Clean Bubble (Gemini AI)';
            if (usedLocal && parsed && parsed.status) {
              console.warn('[Kaycee CleanBubble] Gemini fallback reason:', parsed.status);
            }
            var doReplace = elChkFillReplace ? !!elChkFillReplace.checked : false;
            if (doReplace) {
              handleReplaceSuccess(outputFile, res);
            } else {
              handleSuccess(outputFile, res, tagLabel);
            }
            if (usedLocal && elStatusText) {
              elStatusText.textContent = 'Cleaned (Local fallback, cek log Gemini)';
            }
          } else {
            var errDetail = (parsed && parsed.error) ? parsed.error : logAcc;
            handleFailure('Clean Bubble failed (Exit code ' + code + '):\n' + errDetail);
          }
        });
      });
    });
  }

  function resetProcessingState() {
    isProcessing = false;
    if (elBtnRemove) {
      elBtnRemove.disabled = false;
      elBtnRemove.classList.remove('processing');
      syncCutoutButtonLabel();
    }
    if (elBtnBrushMode) elBtnBrushMode.disabled = false;
    if (elBtnFillMask) {
      elBtnFillMask.disabled = false;
      if (elBtnFillMaskText) elBtnFillMaskText.textContent = 'Fill Area';
    }
    if (elBtnCleanBubble) {
      elBtnCleanBubble.disabled = false;
      if (elBtnCleanBubbleText) elBtnCleanBubbleText.textContent = 'Clean Bubble (AI)';
    }
  }

  // Export to window
  window.KayceeBgRemover = {
    init: initBgRemover,
    detect: detectActiveLayer
  };

})(window);

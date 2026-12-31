/* ============================================================
   Kaycee CEP Panel — autoCaption.js
   CapCut-style Auto Caption (Word-Level Speech-to-Text)
   with editable transcript & instant AE timeline generation.
   ============================================================ */

'use strict';

(function (window) {
  var nodeRequire = (typeof window.require === 'function') ? window.require : null;
  var child_process = nodeRequire ? nodeRequire('child_process') : null;
  var fs = nodeRequire ? nodeRequire('fs') : null;
  var path = nodeRequire ? nodeRequire('path') : null;
  var os = nodeRequire ? nodeRequire('os') : null;

  var CAP_PREFS_KEY = 'kaycee_cap_prefs_v1';
  var selectedQuality = 'fast';       // 'fast' or 'ultra'
  var selectedWordsPerLine = 3;       // custom 1..30
  var isProcessing = false;
  var lastLayerInfo = null;
  var lastRawWords = [];
  var currentCues = [];

  // DOM references
  var elStatusBox, elStatusText, elStatusPercent, elProgressBar;
  var elBtnGenerate, elBtnGenerateText, elBtnApply;
  var elLangSelect, elWordsInput, elBtnWordsDec, elBtnWordsInc, elChkUppercase, elChkWordReveal, elChkOpacityAnim, elFontSize, elPosY;
  var elTranscriptList;

  function loadCapPrefs() {
    var prefs = {};
    try {
      var raw = localStorage.getItem(CAP_PREFS_KEY);
      if (raw) {
        var parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') prefs = parsed;
      }
    } catch (e) {}
    // Backward compatibility with previous standalone keys
    try {
      if (prefs.wordsPerLine === undefined) {
        var oldWords = parseInt(localStorage.getItem('kaycee_cap_words_per_line'), 10);
        if (!isNaN(oldWords) && oldWords >= 1 && oldWords <= 30) prefs.wordsPerLine = oldWords;
      }
      if (prefs.opacityAnim === undefined) {
        var oldOp = localStorage.getItem('kaycee_cap_opacity_anim');
        if (oldOp === '0') prefs.opacityAnim = false;
        else if (oldOp === '1') prefs.opacityAnim = true;
      }
    } catch (e) {}
    return prefs;
  }

  function saveCapPrefs() {
    try {
      var payload = {
        quality: selectedQuality,
        lang: elLangSelect ? elLangSelect.value : 'auto',
        wordsPerLine: selectedWordsPerLine,
        uppercase: elChkUppercase ? !!elChkUppercase.checked : false,
        uppercaseMigrated: true,
        wordReveal: elChkWordReveal ? !!elChkWordReveal.checked : true,
        opacityAnim: elChkOpacityAnim ? !!elChkOpacityAnim.checked : true,
        fontSize: elFontSize ? Math.max(16, Math.min(240, parseInt(elFontSize.value, 10) || 72)) : 72,
        posY: elPosY ? Math.max(10, Math.min(95, parseInt(elPosY.value, 10) || 78)) : 78
      };
      localStorage.setItem(CAP_PREFS_KEY, JSON.stringify(payload));
    } catch (e) {}
  }

  function syncCapQualityUI(qualityCards) {
    qualityCards.forEach(function (c) {
      var m = c.getAttribute('data-model') || 'fast';
      if (m === selectedQuality) c.classList.add('active');
      else c.classList.remove('active');
    });
    var badge = document.getElementById('cap-active-engine-badge');
    if (badge) {
      badge.textContent = (selectedQuality === 'ultra') ? 'Studio Quality ✓' : 'Fast Quality ✓';
    }
  }

  function initAutoCaption() {
    elStatusBox       = document.getElementById('cap-status-box');
    elStatusText      = document.getElementById('cap-status-text');
    elStatusPercent   = document.getElementById('cap-status-percent');
    elProgressBar     = document.getElementById('cap-progress-bar');
    elBtnGenerate     = document.getElementById('btn-cap-generate');
    elBtnGenerateText = document.getElementById('btn-cap-generate-text');
    elBtnApply        = document.getElementById('btn-cap-apply');
    elLangSelect      = document.getElementById('cap-lang');
    elWordsInput      = document.getElementById('cap-words-input');
    elBtnWordsDec     = document.getElementById('btn-cap-words-dec');
    elBtnWordsInc     = document.getElementById('btn-cap-words-inc');
    elChkUppercase    = document.getElementById('chk-cap-uppercase');
    elChkWordReveal   = document.getElementById('chk-cap-word-reveal');
    elChkOpacityAnim  = document.getElementById('chk-cap-opacity-anim');
    elFontSize        = document.getElementById('cap-font-size');
    elPosY            = document.getElementById('cap-pos-y');
    elTranscriptList  = document.getElementById('cap-transcript-list');

    var savedPrefs = loadCapPrefs();

    // Quality cards (Fast Quality / Studio Quality)
    var qualityCards = document.querySelectorAll('#tab-caption .model-card');
    if (savedPrefs.quality === 'fast' || savedPrefs.quality === 'ultra') {
      selectedQuality = savedPrefs.quality;
    }
    syncCapQualityUI(qualityCards);

    qualityCards.forEach(function (card) {
      card.addEventListener('click', function () {
        if (isProcessing) return;
        selectedQuality = this.getAttribute('data-model') || 'fast';
        syncCapQualityUI(qualityCards);
        saveCapPrefs();
      });
    });

    // Language select (persisted across AE restarts)
    if (elLangSelect) {
      if (typeof savedPrefs.lang === 'string') {
        for (var li = 0; li < elLangSelect.options.length; li++) {
          if (elLangSelect.options[li].value === savedPrefs.lang) {
            elLangSelect.value = savedPrefs.lang;
            break;
          }
        }
      }
      elLangSelect.addEventListener('change', function () {
        saveCapPrefs();
      });
    }

    // Custom words-per-caption input & stepper (1–30 words, persisted across AE restarts)
    function applyWordsPerLine(val, syncInput) {
      var parsed = parseInt(val, 10);
      if (isNaN(parsed)) return;
      var clamped = Math.max(1, Math.min(30, parsed));
      selectedWordsPerLine = clamped;
      if (syncInput && elWordsInput) elWordsInput.value = String(clamped);
      saveCapPrefs();
      if (lastRawWords.length > 0) {
        rebuildCuesFromRaw();
      }
    }

    if (typeof savedPrefs.wordsPerLine === 'number' && savedPrefs.wordsPerLine >= 1 && savedPrefs.wordsPerLine <= 30) {
      selectedWordsPerLine = Math.round(savedPrefs.wordsPerLine);
    }

    if (elWordsInput) {
      elWordsInput.value = String(selectedWordsPerLine);

      elWordsInput.addEventListener('input', function () {
        if (isProcessing) return;
        applyWordsPerLine(this.value, false);
      });
      elWordsInput.addEventListener('change', function () {
        if (isProcessing) return;
        var parsed = parseInt(this.value, 10);
        applyWordsPerLine(isNaN(parsed) ? selectedWordsPerLine : parsed, true);
      });
    }

    if (elBtnWordsDec) {
      elBtnWordsDec.addEventListener('click', function () {
        if (isProcessing) return;
        applyWordsPerLine(selectedWordsPerLine - 1, true);
      });
    }

    if (elBtnWordsInc) {
      elBtnWordsInc.addEventListener('click', function () {
        if (isProcessing) return;
        applyWordsPerLine(selectedWordsPerLine + 1, true);
      });
    }

    // Uppercase toggle re-renders preview immediately & persists
    // One-time migration: older versions defaulted ALL CAPS to ON and saved uppercase:true automatically
    if (elChkUppercase) {
      if (savedPrefs.uppercaseMigrated === true && typeof savedPrefs.uppercase === 'boolean') {
        elChkUppercase.checked = savedPrefs.uppercase;
      } else {
        elChkUppercase.checked = false;
        saveCapPrefs();
      }
      elChkUppercase.addEventListener('change', function () {
        saveCapPrefs();
        if (lastRawWords.length > 0) {
          rebuildCuesFromRaw();
        }
      });
    }

    // Word Reveal toggle (centered cumulative word-by-word reveal, persisted across AE restarts)
    if (elChkWordReveal) {
      if (typeof savedPrefs.wordReveal === 'boolean') {
        elChkWordReveal.checked = savedPrefs.wordReveal;
      }
      elChkWordReveal.addEventListener('change', function () {
        saveCapPrefs();
      });
    }

    // Opacity animation toggle (persisted across AE restarts)
    if (elChkOpacityAnim) {
      if (typeof savedPrefs.opacityAnim === 'boolean') {
        elChkOpacityAnim.checked = savedPrefs.opacityAnim;
      }
      elChkOpacityAnim.addEventListener('change', function () {
        saveCapPrefs();
      });
    }

    // Font Size & Pos Y% (persisted across AE restarts)
    if (elFontSize) {
      if (typeof savedPrefs.fontSize === 'number' && !isNaN(savedPrefs.fontSize)) {
        elFontSize.value = String(Math.max(16, Math.min(240, Math.round(savedPrefs.fontSize))));
      }
      elFontSize.addEventListener('change', function () {
        var v = parseInt(this.value, 10);
        if (!isNaN(v)) this.value = String(Math.max(16, Math.min(240, v)));
        saveCapPrefs();
      });
      elFontSize.addEventListener('input', function () { saveCapPrefs(); });
    }

    if (elPosY) {
      if (typeof savedPrefs.posY === 'number' && !isNaN(savedPrefs.posY)) {
        elPosY.value = String(Math.max(10, Math.min(95, Math.round(savedPrefs.posY))));
      }
      elPosY.addEventListener('change', function () {
        var v = parseInt(this.value, 10);
        if (!isNaN(v)) this.value = String(Math.max(10, Math.min(95, v)));
        saveCapPrefs();
      });
      elPosY.addEventListener('input', function () { saveCapPrefs(); });
    }

    window.addEventListener('beforeunload', saveCapPrefs);

    // Main CTA: Transcribe & Generate Captions
    if (elBtnGenerate) {
      elBtnGenerate.addEventListener('click', function () {
        startAutoCaption();
      });
    }

    // Secondary CTA: Apply edited transcript / updated style directly without re-transcribing
    if (elBtnApply) {
      elBtnApply.addEventListener('click', function () {
        if (isProcessing) return;
        if (!currentCues || currentCues.length === 0) {
          alert('Generate captions first before applying edits.');
          return;
        }
        applyCaptionsToAE(true);
      });
    }
  }

  function getPanelRoot() {
    var currentDir = window.location.pathname;
    if (process.platform === 'win32' && currentDir.startsWith('/')) {
      currentDir = currentDir.substring(1);
    }
    return path.dirname(decodeURIComponent(currentDir));
  }

  function getCustomEnv() {
    var env = Object.assign({}, process.env);
    var userHome = process.env.USERPROFILE || process.env.HOME || '';
    var localApp = process.env.LOCALAPPDATA || (userHome + '\\AppData\\Local');
    var binDir = path.join(getPanelRoot(), 'bin');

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
    env.PYTHONIOENCODING = 'utf-8';
    env.HF_HUB_DISABLE_SYMLINKS_WARNING = '1';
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
        if (fs && fs.existsSync(candidates[i])) return candidates[i];
      }
    }
    return 'python';
  }

  function detectActiveLayer(callback, previewOnly) {
    if (isProcessing && typeof callback !== 'function') return;
    if (typeof window.runJSX !== 'function') return;
    var expr = previewOnly ? 'kaycee_getSelectedAudioLayer(true)' : 'kaycee_getSelectedAudioLayer(false)';
    window.runJSX(expr, function (rawResult) {
      try {
        var res = JSON.parse(rawResult);
        var titleEl = document.getElementById('cap-layer-title');
        var clipEl  = document.getElementById('cap-source-clip');
        var durEl   = document.getElementById('cap-source-dur');
        if (res && res.ok) {
          var lName = res.name || res.layerName || 'Audio Layer';
          lastLayerInfo = res;
          if (titleEl) {
            titleEl.textContent = lName;
            titleEl.title = lName;
          }
          if (clipEl) {
            clipEl.textContent = lName;
            clipEl.title = lName;
          }
          if (durEl) {
            durEl.textContent = (typeof res.trimDuration === 'number' && res.trimDuration > 0)
              ? res.trimDuration.toFixed(1) + 's'
              : '--';
          }
        } else {
          lastLayerInfo = null;
          if (titleEl) {
            titleEl.textContent = 'Audio · Caption Layer';
            titleEl.title = (res && res.error) ? res.error : '';
          }
          if (clipEl) {
            clipEl.textContent = 'No Selection';
            clipEl.title = (res && res.error) ? res.error : '';
          }
          if (durEl) durEl.textContent = '--';
        }
        if (typeof callback === 'function') callback(res);
      } catch (err) {
        console.error('[Kaycee AutoCaption] Parse error:', err);
      }
    });
  }

  var currentProgressVal = 0;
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

  // Preserve Whisper segment/lyric-line boundaries on every word token
  function extractWordsWithSegments(parsed) {
    var out = [];
    if (parsed && Array.isArray(parsed.segments) && parsed.segments.length > 0) {
      for (var si = 0; si < parsed.segments.length; si++) {
        var seg = parsed.segments[si];
        if (!seg) continue;
        var segWords = Array.isArray(seg.words) ? seg.words : [];
        if (segWords.length > 0) {
          for (var wi = 0; wi < segWords.length; wi++) {
            var sw = segWords[wi];
            if (!sw || !sw.word || !String(sw.word).trim()) continue;
            out.push({
              word: String(sw.word).trim(),
              start: Number(sw.start) || 0,
              end: Number(sw.end) || ((Number(sw.start) || 0) + 0.04),
              seg: si
            });
          }
        } else if (seg.text && String(seg.text).trim()) {
          var toks = String(seg.text).trim().split(/\s+/);
          var sStart = Number(seg.start) || 0;
          var sEnd = Math.max(sStart + 0.04, Number(seg.end) || (sStart + 0.2));
          var step = Math.max(0.04, (sEnd - sStart) / toks.length);
          for (var ti = 0; ti < toks.length; ti++) {
            var ws = Number((sStart + ti * step).toFixed(3));
            var we = Number(Math.max(ws + 0.03, Math.min(sEnd, ws + step)).toFixed(3));
            out.push({ word: toks[ti], start: ws, end: we, seg: si });
          }
        }
      }
    }
    if (out.length === 0 && parsed && Array.isArray(parsed.words)) {
      for (var i = 0; i < parsed.words.length; i++) {
        var pw = parsed.words[i];
        if (!pw || !pw.word || !String(pw.word).trim()) continue;
        out.push({
          word: String(pw.word).trim(),
          start: Number(pw.start) || 0,
          end: Number(pw.end) || ((Number(pw.start) || 0) + 0.04),
          seg: (typeof pw.seg === 'number') ? pw.seg : -1
        });
      }
    }
    // Keep monotonically non-decreasing word times
    for (var k = 1; k < out.length; k++) {
      if (out[k].start < out[k - 1].start) {
        out[k].start = out[k - 1].end;
      }
      if (out[k].end <= out[k].start) {
        out[k].end = Number((out[k].start + 0.04).toFixed(3));
      }
    }
    return out;
  }

  // Dynamic lyric-aware phrase grouping:
  // Words / Cap acts as a smart target (when > 1), flexing naturally (e.g. 3 -> 2–4 or 5 short words)
  // around musical beats, connectors, and phrase length so lyrics never feel robotic or leave 1-word orphans.
  var DANGLING_END_WORDS = {
    'a': 1, 'an': 1, 'the': 1, 'my': 1, 'your': 1, 'his': 1, 'her': 1, 'its': 1, 'our': 1, 'their': 1,
    'this': 1, 'that': 1, 'these': 1, 'those': 1, 'to': 1, 'of': 1, 'in': 1, 'on': 1, 'at': 1,
    'for': 1, 'with': 1, 'from': 1, 'by': 1, 'into': 1, 'onto': 1, 'about': 1, 'and': 1, 'or': 1,
    'but': 1, 'nor': 1, 'so': 1, 'yet': 1, 'if': 1, 'when': 1, 'while': 1, 'because': 1, 'cause': 1,
    'coz': 1, 'as': 1, 'than': 1, 'like': 1, 'i': 1, 'we': 1, 'they': 1, 'he': 1, 'she': 1,
    'dont': 1, 'cant': 1, 'wont': 1, 'didnt': 1, 'im': 1, 'youre': 1, 'were': 1, 'theyre': 1,
    'di': 1, 'ke': 1, 'dari': 1, 'yang': 1, 'dan': 1, 'atau': 1, 'tapi': 1, 'tetapi': 1, 'namun': 1,
    'untuk': 1, 'buat': 1, 'dengan': 1, 'sama': 1, 'karena': 1, 'karna': 1, 'sebab': 1, 'saat': 1,
    'ketika': 1, 'kalau': 1, 'jika': 1, 'bila': 1, 'agar': 1, 'supaya': 1, 'pada': 1, 'dalam': 1,
    'oleh': 1, 'tentang': 1, 'seperti': 1, 'tak': 1, 'tidak': 1, 'gak': 1, 'nggak': 1, 'ga': 1,
    'bukan': 1, 'jangan': 1, 'sudah': 1, 'udah': 1, 'akan': 1, 'sedang': 1, 'masih': 1, 'belum': 1,
    'sangat': 1, 'terlalu': 1, 'paling': 1, 'seorang': 1, 'sebuah': 1
  };

  var CLAUSE_START_WORDS = {
    'and': 1, 'but': 1, 'or': 1, 'so': 1, 'when': 1, 'while': 1, 'because': 1, 'cause': 1, 'coz': 1,
    'if': 1, 'though': 1, 'although': 1, 'before': 1, 'after': 1, 'until': 1, 'till': 1, 'since': 1,
    'then': 1, 'now': 1, 'yet': 1, 'where': 1, 'who': 1, 'what': 1, 'why': 1, 'how': 1,
    'dan': 1, 'tapi': 1, 'tetapi': 1, 'namun': 1, 'lalu': 1, 'terus': 1, 'trus': 1, 'kemudian': 1,
    'saat': 1, 'ketika': 1, 'kalau': 1, 'jika': 1, 'bila': 1, 'karena': 1, 'karna': 1, 'sebab': 1,
    'sambil': 1, 'sementara': 1, 'sebelum': 1, 'sesudah': 1, 'setelah': 1, 'sampai': 1, 'hingga': 1,
    'biar': 1, 'supaya': 1, 'agar': 1
  };

  function normLexWord(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9\u00c0-\u024f]/g, '');
  }

  function splitPhraseDynamic(phrase, target) {
    var L = phrase.length;
    if (L === 0) return [];
    if (target <= 1) {
      return phrase.map(function (w) { return [w]; });
    }
    if (L <= 2) {
      return [phrase];
    }

    var softMaxChars = Math.max(26, target * 10);
    var shortFlexChars = Math.max(22, target * 7 + 2);

    // Quick whole-phrase check: keep a compact natural lyric line intact (e.g. 4 words when target=3, or 5 very short words)
    var fullChars = 0;
    var maxFullGap = 0;
    for (var fi = 0; fi < L; fi++) {
      fullChars += String(phrase[fi].word || '').length + (fi > 0 ? 1 : 0);
      if (fi > 0) {
        var fg = phrase[fi].start - phrase[fi - 1].end;
        if (fg > maxFullGap) maxFullGap = fg;
      }
    }
    if (L <= target && fullChars <= Math.max(36, target * 13)) {
      return [phrase];
    }
    if (L === target + 1 && fullChars <= Math.max(30, (target + 1) * 10) && maxFullGap < 0.22) {
      return [phrase];
    }
    if (target >= 3 && L === target + 2 && fullChars <= shortFlexChars && maxFullGap < 0.16) {
      return [phrase];
    }

    var minK = Math.max(2, Math.floor(target * 0.65));
    var maxK = target + 1;
    var extraFlexK = target >= 3 ? (target + 2) : maxK;

    // Optimal DP partition of phrase[0..L-1] minimizing rhythmic/grammatical awkwardness
    var bestCost = new Array(L + 1);
    var nextCut = new Array(L + 1);
    for (var idx = 0; idx <= L; idx++) {
      bestCost[idx] = 1e9;
      nextCut[idx] = -1;
    }
    bestCost[L] = 0;

    for (var start = L - 1; start >= 0; start--) {
      var upper = Math.min(L, start + extraFlexK);
      for (var end = start + 1; end <= upper; end++) {
        var k = end - start;
        var isLast = (end === L);

        // Compute chunk char length and max internal breath gap
        var chars = 0;
        var maxInGap = 0;
        for (var ci = start; ci < end; ci++) {
          chars += String(phrase[ci].word || '').length + (ci > start ? 1 : 0);
          if (ci > start) {
            var ig = phrase[ci].start - phrase[ci - 1].end;
            if (ig > maxInGap) maxInGap = ig;
          }
        }

        // Only allow k = target + 2 when words are short and tight
        if (k > maxK && (chars > shortFlexChars || maxInGap >= 0.16)) continue;

        // Strongly avoid 1-word chunks (except if phrase is impossible to split otherwise)
        var cost = 0;
        if (k < minK) {
          cost += (k === 1) ? 8.0 : (minK - k) * 2.2;
        } else if (k === target) {
          cost += 0.0;
        } else if (k === target + 1) {
          cost += 0.35;
        } else if (k === target - 1) {
          cost += 0.45;
        } else if (k === target + 2) {
          cost += 0.85;
        } else {
          cost += Math.abs(k - target) * 1.1;
        }

        if (chars > softMaxChars) {
          cost += (chars - softMaxChars) * 0.35;
        }
        if (maxInGap >= 0.14) {
          cost += maxInGap * 6.0;
        }

        // Evaluate cut boundary quality when not at end of lyric phrase
        if (!isLast) {
          var cutGap = phrase[end].start - phrase[end - 1].end;
          if (cutGap > 0.02) {
            cost -= Math.min(2.5, cutGap * 10.0);
          }
          var endLex = normLexWord(phrase[end - 1].word);
          var nextLex = normLexWord(phrase[end].word);
          if (DANGLING_END_WORDS[endLex]) {
            cost += 2.4;
          }
          if (CLAUSE_START_WORDS[nextLex]) {
            cost -= 1.2;
          }
        }

        var total = cost + bestCost[end];
        if (total < bestCost[start]) {
          bestCost[start] = total;
          nextCut[start] = end;
        }
      }
    }

    var chunks = [];
    var pos = 0;
    while (pos < L) {
      var nxt = nextCut[pos];
      if (nxt <= pos || nxt > L) nxt = Math.min(L, pos + target);
      chunks.push(phrase.slice(pos, nxt));
      pos = nxt;
    }
    return chunks;
  }

  // Group word-level timestamps into dynamic lyric-aware cues respecting natural lyric/sentence boundaries
  function groupWordsIntoCues(words, maxWords, uppercase) {
    var cues = [];
    if (!words || words.length === 0) return cues;

    var limit = Math.max(1, parseInt(maxWords, 10) || 3);

    // Step 1: Segment stream into natural lyric/speech phrases first (Whisper segment, punctuation, breath pauses)
    var phrases = [];
    var curPhrase = [];

    for (var i = 0; i < words.length; i++) {
      var w = words[i];
      if (!w || !w.word) continue;

      if (curPhrase.length > 0) {
        var prev = curPhrase[curPhrase.length - 1];
        var rawPrev = String(prev.word || '').trim();
        var rawCurr = String(w.word || '').trim();
        var gap = w.start - prev.end;
        var isPurePunct = /^[.,!?;:。！？、，；：…]+$/.test(rawCurr);
        var segChanged = (typeof w.seg === 'number' && typeof prev.seg === 'number' && w.seg >= 0 && prev.seg >= 0 && w.seg !== prev.seg);
        var prevStrongEnd = /[.!?。！？…]["'”’)\]]*$/.test(rawPrev);
        var prevClauseEnd = /[,;:、，；：]["'”’)\]]*$/.test(rawPrev);
        var isNewCapitalPhrase = /^[A-ZÀ-ÖØ-Þ]/.test(rawCurr) && !/^I($|['’](m|ve|ll|d)$)/.test(rawCurr);

        if (!isPurePunct && (
          segChanged ||
          prevStrongEnd ||
          (prevClauseEnd && (curPhrase.length >= 2 || gap >= 0.14)) ||
          gap >= 0.34 ||
          (gap >= 0.24 && curPhrase.length >= 2) ||
          (gap >= 0.16 && curPhrase.length >= 2 && isNewCapitalPhrase)
        )) {
          phrases.push(curPhrase);
          curPhrase = [];
        }
      }
      curPhrase.push(w);
    }
    if (curPhrase.length > 0) phrases.push(curPhrase);

    // Step 2: Dynamically partition each lyric phrase around target Words / Cap
    for (var p = 0; p < phrases.length; p++) {
      var chunks = splitPhraseDynamic(phrases[p], limit);
      for (var c = 0; c < chunks.length; c++) {
        var ch = chunks[c];
        if (!ch || ch.length === 0) continue;
        var text = ch.map(function (item) { return uppercase ? item.word.toUpperCase() : item.word; }).join(' ');
        var normWords = ch.map(function (item) {
          return {
            word: uppercase ? item.word.toUpperCase() : item.word,
            start: item.start,
            end: item.end
          };
        });
        cues.push({
          text: text,
          start: normWords[0].start,
          end: normWords[normWords.length - 1].end,
          words: normWords,
          origWords: normWords.map(function (nw) {
            return { word: nw.word, start: nw.start, end: nw.end };
          })
        });
      }
    }

    // Prevent cue overlap while keeping smooth flow
    for (var j = 0; j < cues.length - 1; j++) {
      if (cues[j].end > cues[j + 1].start) {
        cues[j].end = Math.max(cues[j].start + 0.06, cues[j + 1].start - 0.01);
      }
    }
    return cues;
  }

  function formatSec(sec) {
    var s = Math.max(0, Number(sec) || 0);
    var m = Math.floor(s / 60);
    var r = (s % 60).toFixed(1);
    return m > 0 ? (m + ':' + (r < 10 ? '0' : '') + r) : (r + 's');
  }

  function rebuildCuesFromRaw() {
    var upper = elChkUppercase ? !!elChkUppercase.checked : false;
    currentCues = groupWordsIntoCues(lastRawWords, selectedWordsPerLine, upper);
    renderTranscriptEditor();
  }

  function renderTranscriptEditor() {
    if (!elTranscriptList) return;
    elTranscriptList.innerHTML = '';

    if (!currentCues || currentCues.length === 0) {
      var empty = document.createElement('div');
      empty.className = 'cap-transcript-empty';
      empty.textContent = 'Run Generate to preview & edit words';
      elTranscriptList.appendChild(empty);
      if (elBtnApply) elBtnApply.disabled = true;
      return;
    }

    if (elBtnApply) elBtnApply.disabled = false;

    currentCues.forEach(function (cue, idx) {
      var row = document.createElement('div');
      row.className = 'cap-cue-row';

      var badge = document.createElement('span');
      badge.className = 'cap-cue-time';
      badge.textContent = formatSec(cue.start);

      var inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'cap-cue-input';
      inp.value = cue.text;
      inp.setAttribute('data-cue-index', String(idx));
      inp.addEventListener('input', function () {
        updateCueText(idx, this.value);
      });

      row.appendChild(badge);
      row.appendChild(inp);
      elTranscriptList.appendChild(row);
    });
  }

  // Keep word-level timings in sync even when the user adds/edits/deletes words in the transcript box
  function normTokenForAlign(s) {
    return String(s || '').toLowerCase().replace(/[^a-z0-9\u00c0-\u024f\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g, '');
  }

  function updateCueText(cueIndex, newText) {
    var cue = currentCues[cueIndex];
    if (!cue) return;
    cue.text = newText;
    var tokens = newText.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) {
      cue.words = [];
      return;
    }

    var base = (cue.origWords && cue.origWords.length > 0) ? cue.origWords : (cue.words || []);
    var M = tokens.length;
    var N = base.length;
    var tIn = Number(cue.start) || 0;
    var tOut = Math.max(tIn + 0.08, Number(cue.end) || (tIn + 0.2));

    if (N === M) {
      cue.words = tokens.map(function (tok, i) {
        return { word: tok, start: base[i].start, end: base[i].end };
      });
      return;
    }

    if (N === 0) {
      var uStep = (tOut - tIn) / M;
      cue.words = tokens.map(function (tok, i) {
        return {
          word: tok,
          start: Number((tIn + i * uStep).toFixed(3)),
          end: Number((tIn + (i + 1) * uStep).toFixed(3))
        };
      });
      return;
    }

    // LCS alignment against original Whisper words so untouched words retain exact timestamps
    var tn = tokens.map(normTokenForAlign);
    var on = base.map(function (b) { return normTokenForAlign(b.word); });
    var dp = [];
    var i, j;
    for (i = 0; i <= M; i++) {
      dp[i] = [];
      for (j = 0; j <= N; j++) dp[i][j] = 0;
    }
    for (i = M - 1; i >= 0; i--) {
      for (j = N - 1; j >= 0; j--) {
        if (tn[i] && tn[i] === on[j]) dp[i][j] = 1 + dp[i + 1][j + 1];
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }

    var match = [];
    for (i = 0; i < M; i++) match.push(-1);
    i = 0; j = 0;
    var matchedCount = 0;
    while (i < M && j < N) {
      if (tn[i] && tn[i] === on[j]) {
        match[i] = j;
        matchedCount++;
        i++; j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        i++;
      } else {
        j++;
      }
    }

    if (matchedCount === 0) {
      var step0 = (tOut - tIn) / M;
      cue.words = tokens.map(function (tok, idx) {
        return {
          word: tok,
          start: Number((tIn + idx * step0).toFixed(3)),
          end: Number((tIn + (idx + 1) * step0).toFixed(3))
        };
      });
      return;
    }

    var res = [];
    for (i = 0; i < M; i++) {
      res.push(match[i] >= 0 ? [base[match[i]].start, base[match[i]].end] : null);
    }

    i = 0;
    var minSlot = 0.08;
    while (i < M) {
      if (res[i] !== null) { i++; continue; }
      var a = i;
      while (i < M && res[i] === null) i++;
      var b = i - 1;
      var cnt = b - a + 1;

      if (a === 0 && b < M - 1) {
        var nextS = res[b + 1][0];
        if (nextS - tIn >= cnt * minSlot) {
          var spL = (nextS - tIn) / cnt;
          for (var k = 0; k < cnt; k++) res[a + k] = [tIn + k * spL, tIn + (k + 1) * spL];
        } else {
          var eI = b + 1;
          while (eI + 1 < M && res[eI + 1] !== null && (res[eI][1] - tIn) < (eI + 1) * minSlot) eI++;
          var eT = (eI + 1 < M) ? (res[eI + 1] !== null ? res[eI + 1][0] : res[eI][1]) : Math.max(res[eI][1], tOut);
          var spL2 = Math.max(0.02, (eT - tIn) / (eI + 1));
          for (var k2 = 0; k2 <= eI; k2++) res[k2] = [tIn + k2 * spL2, tIn + (k2 + 1) * spL2];
        }
      } else if (a > 0 && b === M - 1) {
        var prevE = res[a - 1][1];
        if (tOut - prevE >= cnt * minSlot) {
          var spT = (tOut - prevE) / cnt;
          for (var t = 0; t < cnt; t++) res[a + t] = [prevE + t * spT, prevE + (t + 1) * spT];
        } else {
          var sI = a - 1;
          while (sI > 0 && (tOut - res[sI][0]) < (M - sI) * minSlot) sI--;
          var sT = res[sI][0];
          var nT = M - sI;
          var spT2 = Math.max(0.02, (tOut - sT) / nT);
          for (var t2 = 0; t2 < nT; t2++) res[sI + t2] = [sT + t2 * spT2, sT + (t2 + 1) * spT2];
        }
      } else if (a > 0 && b < M - 1) {
        var gS = res[a - 1][1];
        var gE = res[b + 1][0];
        if (gE - gS >= cnt * minSlot) {
          var spM = (gE - gS) / cnt;
          for (var m = 0; m < cnt; m++) res[a + m] = [gS + m * spM, gS + (m + 1) * spM];
        } else {
          var mS = res[a - 1][0];
          var mC = cnt + 1;
          var spM2 = Math.max(0.02, (gE - mS) / mC);
          for (var m2 = 0; m2 < mC; m2++) res[a - 1 + m2] = [mS + m2 * spM2, mS + (m2 + 1) * spM2];
        }
      }
    }

    var valid = true;
    for (i = 0; i < M; i++) {
      if (!res[i]) { valid = false; break; }
      if (i > 0 && res[i][0] <= res[i - 1][0] + 0.005) { valid = false; break; }
    }
    if (!valid) {
      var stepF = (tOut - tIn) / M;
      cue.words = tokens.map(function (tok, idx) {
        return {
          word: tok,
          start: Number((tIn + idx * stepF).toFixed(3)),
          end: Number((tIn + (idx + 1) * stepF).toFixed(3))
        };
      });
      return;
    }

    cue.words = tokens.map(function (tok, idx) {
      return {
        word: tok,
        start: Number(res[idx][0].toFixed(3)),
        end: Number(res[idx][1].toFixed(3))
      };
    });
  }

  function setButtonBusy(label) {
    if (elBtnGenerate) {
      elBtnGenerate.disabled = true;
      elBtnGenerate.classList.add('processing');
      if (elBtnGenerateText) elBtnGenerateText.textContent = label || 'Generating Captions...';
    }
    if (elBtnApply) elBtnApply.disabled = true;
  }

  function resetProcessingState() {
    isProcessing = false;
    if (elBtnGenerate) {
      elBtnGenerate.disabled = false;
      elBtnGenerate.classList.remove('processing');
      if (elBtnGenerateText) elBtnGenerateText.textContent = 'Generate & Apply Captions';
    }
    if (elBtnApply) elBtnApply.disabled = !(currentCues && currentCues.length > 0);
  }

  function startAutoCaption() {
    if (isProcessing) return;

    if (!child_process || !fs || !path || !os) {
      alert('Node.js is not active in this CEP panel. Ensure --enable-nodejs is set in manifest.xml.');
      return;
    }

    detectActiveLayer(function (layerRes) {
      if (!layerRes || !layerRes.ok) {
        alert(layerRes && layerRes.error ? layerRes.error : 'Please select an audio or video layer in After Effects first.');
        return;
      }

      var sourceFile = layerRes.filePath;
      if (!sourceFile || !fs.existsSync(sourceFile)) {
        alert('Media file not found on disk: ' + (sourceFile || 'Unknown'));
        return;
      }

      // Sync source display labels
      var titleEl = document.getElementById('cap-layer-title');
      var clipEl  = document.getElementById('cap-source-clip');
      if (titleEl) titleEl.textContent = layerRes.name || 'Audio · Caption Layer';
      if (clipEl)  clipEl.textContent  = layerRes.name || 'AE Selected';

      isProcessing = true;
      setButtonBusy('Transcribing Audio...');
      updateProgress(8, 'Preparing audio...', true);

      var outDir = (window.KayceeStorage && window.KayceeStorage.getDir)
        ? window.KayceeStorage.getDir('captions')
        : path.join(os.tmpdir(), 'kaycee_captions');
      try {
        if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
      } catch (e) {}

      var baseName = path.basename(sourceFile, path.extname(sourceFile)).replace(/[^a-zA-Z0-9_-]/g, '_');
      var outputJson = path.join(outDir, baseName + '_cap_' + Date.now() + '.json');
      var pyExe = getPythonExecutable();
      var pyScript = path.join(getPanelRoot(), 'bin', 'transcribe.py');
      var lang = elLangSelect ? elLangSelect.value : 'auto';

      var cmdArgs = [
        pyScript,
        '-i', sourceFile,
        '-o', outputJson,
        '-m', selectedQuality,
        '-l', lang
      ];
      if (typeof layerRes.trimStart === 'number' && layerRes.trimStart > 0.001) {
        cmdArgs.push('--trim-start', String(layerRes.trimStart));
      }
      if (typeof layerRes.trimDuration === 'number' && layerRes.trimDuration > 0.01) {
        cmdArgs.push('--trim-duration', String(layerRes.trimDuration));
      }

      var proc = child_process.spawn(pyExe, cmdArgs, {
        windowsHide: true,
        env: getCustomEnv()
      });

      var logAcc = '';
      var stderrAcc = '';
      proc.stdout.on('data', function (data) {
        var str = data.toString();
        logAcc += str;
        var lines = str.split(/\r?\n/);
        for (var i = 0; i < lines.length; i++) {
          var m = lines[i].trim().match(/\[PROGRESS:(\d+)\]\s*(.*)/i);
          if (m) {
            var pct = Math.min(92, parseInt(m[1], 10));
            updateProgress(pct, m[2] || 'Transcribing...');
          }
        }
      });

      proc.stderr.on('data', function (data) {
        var s = data.toString();
        stderrAcc += s;
        logAcc += s;
      });

      proc.on('error', function (err) {
        handleFailure('Process launch error: ' + err.message);
      });

      proc.on('close', function (code) {
        if (code === 2 || (logAcc.indexOf('faster_whisper') !== -1 && logAcc.indexOf('ModuleNotFoundError') !== -1)) {
          resetProcessingState();
          updateProgress(0, 'Setup required in Settings', true);
          if (window.KayceeEngineManager && typeof window.KayceeEngineManager.openSetupInSettings === 'function') {
            window.KayceeEngineManager.openSetupInSettings('Auto Caption', 'faster-whisper belum terpasang');
          } else {
            alert('Caption AI engine (faster-whisper) belum terpasang. Buka Settings (ikon gear) -> klik "Setup AI Engine".');
          }
          return;
        }

        if (code !== 0 || !fs.existsSync(outputJson)) {
          var cleanErr = stderrAcc
            .split(/\r?\n/)
            .map(function (l) { return l.trim(); })
            .filter(function (l) {
              return l && l.indexOf('UserWarning:') === -1 && l.indexOf('warnings.warn(') === -1 && l.indexOf('huggingface.co/docs') === -1 && l.indexOf('Developer Mode') === -1;
            })
            .join('\n');
          handleFailure((cleanErr || logAcc || 'Unknown error') + ' (Exit ' + code + ')');
          return;
        }

        try {
          var parsed = JSON.parse(fs.readFileSync(outputJson, 'utf8'));
          lastRawWords = extractWordsWithSegments(parsed);
          if (lastRawWords.length === 0) {
            handleFailure('No speech was detected in the selected audio layer.');
            return;
          }
          rebuildCuesFromRaw();
          applyCaptionsToAE(false);
        } catch (err) {
          handleFailure('Failed to read caption transcript: ' + err.message);
        }
      });
    });
  }

  function applyCaptionsToAE(replaceExisting) {
    if (!currentCues || currentCues.length === 0) return;
    if (!fs || !path || !os) return;

    var activeCues = currentCues.filter(function (c) {
      return c && c.text && c.text.trim().length > 0;
    });
    if (activeCues.length === 0) {
      alert('Transcript is empty.');
      return;
    }

    isProcessing = true;
    setButtonBusy('Applying to Timeline...');
    updateProgress(95, 'Creating caption layers...', false);

    var fontSize = elFontSize ? Math.max(16, Math.min(300, parseInt(elFontSize.value, 10) || 72)) : 72;
    var posY = elPosY ? Math.max(5, Math.min(95, parseInt(elPosY.value, 10) || 78)) : 78;

    var payload = {
      compId: lastLayerInfo ? (lastLayerInfo.compId || 0) : 0,
      baseInPoint: lastLayerInfo ? (Number(lastLayerInfo.inPoint) || 0) : 0,
      sourceName: lastLayerInfo ? (lastLayerInfo.name || 'Audio') : 'Audio',
      fontSize: fontSize,
      posY: posY,
      allCaps: elChkUppercase ? !!elChkUppercase.checked : false,
      wordReveal: elChkWordReveal ? !!elChkWordReveal.checked : true,
      animateOpacity: elChkOpacityAnim ? !!elChkOpacityAnim.checked : true,
      replaceExisting: !!replaceExisting,
      cues: activeCues
    };

    var outDir = path.join(os.tmpdir(), 'kaycee_captions');
    try {
      if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    } catch (e) {}
    var payloadFile = path.join(outDir, 'payload_' + Date.now() + '.json');

    try {
      fs.writeFileSync(payloadFile, JSON.stringify(payload), 'utf8');
    } catch (e) {
      handleFailure('Could not write caption payload: ' + e.message);
      return;
    }

    var safePath = payloadFile.replace(/\\/g, '/');
    reloadMainJSX(function () {
      window.runJSX('kaycee_generateCaptions(' + JSON.stringify(safePath) + ')', function (rawRes) {
        try {
          var res = JSON.parse(rawRes);
          if (res && res.ok) {
            updateProgress(100, 'Added ' + (res.count || activeCues.length) + ' caption layers!', true);
            if (window.KayceeNotify) window.KayceeNotify.playDone();
          } else {
            handleFailure('AE Caption error: ' + (res ? res.error : rawRes));
          }
        } catch (e) {
          handleFailure('Response error from AE: ' + rawRes);
        }
        resetProcessingState();
      });
    });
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

  function handleFailure(msg) {
    updateProgress(0, 'Failed', true);
    alert('Auto Caption failed:\n' + msg);
    resetProcessingState();
  }

  window.KayceeAutoCaption = {
    init: initAutoCaption,
    detect: detectActiveLayer
  };
})(window);

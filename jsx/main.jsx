// ============================================================
// Kaycee CEP — main.jsx  (ExtendScript host-side)
// All functions are exposed as globals callable via evalScript.
// Every function returns a JSON string: {ok:true} or {ok:false,error:"..."}
// ============================================================

// ── Internal helpers ─────────────────────────────────────────

function kaycee_getComp() {
    var comp = app.project.activeItem;
    if (!comp || !(comp instanceof CompItem)) {
        return null;
    }
    return comp;
}

function _ok() {
    return JSON.stringify({ ok: true });
}

function _err(msg) {
    return JSON.stringify({ ok: false, error: String(msg) });
}

// ── Pre-Comp ─────────────────────────────────────────────────
// shift = false → pre-comp each selected layer individually (one by one)
// shift = true  → pre-comp ALL selected layers together into one precomp
// customPrefix  → optional custom name prefix (e.g. "clip" → "clip 1", "clip 2"...)
function kaycee_preComp(shift, customPrefix) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        app.beginUndoGroup("Pre-Comp");

        if (shift) {
            // ── Shift: semua layer jadi satu precomp ──────────────
            var spanIn   = layers[0].inPoint;
            var spanOut  = layers[0].outPoint;
            var topIndex = layers[0].index;
            var ids = [];
            for (var i = 0; i < layers.length; i++) {
                ids.push(layers[i].index);
                if (layers[i].inPoint  < spanIn)   spanIn   = layers[i].inPoint;
                if (layers[i].outPoint > spanOut)   spanOut  = layers[i].outPoint;
                if (layers[i].index    < topIndex)  topIndex = layers[i].index;
            }

            var pcNames = _getUniquePcNames(1, customPrefix, false);
            var pcName = pcNames[0];
            comp.layers.precompose(ids, pcName, true);
            _fixPcLayer(comp, pcName, spanIn, spanOut, topIndex);

        } else {
            // ── No shift: tiap layer diprecomp sendiri-sendiri ────
            // Urutkan layer berdasarkan urutan index aslinya dari atas ke bawah (index terkecil ke terbesar)
            // agar penamaan (1, 2, 3... atau clip 1, clip 2...) konsisten dari layer atas ke bawah.
            var sortedAsc = [];
            for (var s = 0; s < layers.length; s++) sortedAsc.push(layers[s]);
            sortedAsc.sort(function(a, b) { return a.index - b.index; });

            // Alokasikan deretan nama unik untuk setiap layer
            var names = _getUniquePcNames(sortedAsc.length, customPrefix, true);

            var pairs = [];
            for (var k = 0; k < sortedAsc.length; k++) {
                pairs.push({
                    layer: sortedAsc[k],
                    name: names[k]
                });
            }

            // Eksekusi precompose dari index terbesar ke terkecil agar index layer
            // di atasnya tidak tergeser saat proses berjalan.
            pairs.sort(function(a, b) { return b.layer.index - a.layer.index; });

            for (var p = 0; p < pairs.length; p++) {
                var lyr      = pairs[p].layer;
                var spanIn   = lyr.inPoint;
                var spanOut  = lyr.outPoint;
                var topIndex = lyr.index;
                var pcName   = pairs[p].name;
                comp.layers.precompose([lyr.index], pcName, true);
                _fixPcLayer(comp, pcName, spanIn, spanOut, topIndex);
            }
        }

        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Pre-Comp failed: " + e.toString());
    }
}

// Alokasikan deretan nama precomp unik yang belum dipakai di project
function _getUniquePcNames(count, customPrefix, isSingle) {
    var prefix = "";
    if (customPrefix !== undefined && customPrefix !== null) {
        prefix = String(customPrefix).replace(/^\s+/, "").replace(/\s+$/, "");
    }

    var baseName;
    if (prefix.length > 0) {
        var lastChar = prefix.charAt(prefix.length - 1);
        if (lastChar !== ' ' && lastChar !== '_' && lastChar !== '-') {
            baseName = prefix + " ";
        } else {
            baseName = prefix;
        }
    } else {
        baseName = isSingle ? "" : "Pre-Comp ";
    }

    // Kumpulkan seluruh nama item yang ada di project agar lookup O(1)
    var existingNames = {};
    for (var p = 1; p <= app.project.numItems; p++) {
        existingNames[app.project.item(p).name] = true;
    }

    var names = [];
    var num = 1;
    while (names.length < count) {
        var candidate = baseName + num;
        if (!existingNames[candidate]) {
            existingNames[candidate] = true;
            names.push(candidate);
        }
        num++;
    }
    return names;
}

// Cari nama precomp yang belum dipakai di project (backward compatibility)
function _uniquePcName(layerCount, customPrefix) {
    var names = _getUniquePcNames(1, customPrefix, layerCount === 1);
    return names[0];
}

// Fix timing dan posisi stack setelah precompose
function _fixPcLayer(comp, pcName, spanIn, spanOut, topIndex) {
    var pcLayer = null;
    for (var n = 1; n <= comp.numLayers; n++) {
        if (comp.layer(n).name === pcName) { pcLayer = comp.layer(n); break; }
    }
    if (!pcLayer) return;

    // Sesuaikan durasi inner comp agar tidak lebih panjang dari span layer asli
    try { pcLayer.source.duration = spanOut - spanIn; } catch(ex) {}

    // Geser semua layer di dalam inner comp agar mulai dari t=0
    // (offset = spanIn, yaitu posisi start layer precomp di timeline luar)
    try {
        var innerComp = pcLayer.source;
        for (var j = 1; j <= innerComp.numLayers; j++) {
            innerComp.layer(j).startTime -= spanIn;
        }
    } catch(ex) {}

    // Sesuaikan startTime precomp di timeline luar
    pcLayer.startTime = spanIn;

    // Kembalikan posisi precomp ke posisi stack aslinya di timeline luar
    if (pcLayer.index !== topIndex) {
        try {
            var targetLayer = comp.layer(topIndex);
            if (targetLayer) pcLayer.moveBefore(targetLayer);
        } catch(ex) {}
    }
}

// ── Decomp (Un-Precomp) ──────────────────────────────────────
// shift = false → ekstrak layer keluar dari Pre-Comp lalu hapus layer Pre-Comp lama
// shift = true  → ekstrak layer keluar dari Pre-Comp dan simpan Pre-Comp lama (hidden/disabled)
function _isLayerTransformed(lyr, comp) {
    try {
        if (lyr.parent) return true;
        var pos = lyr.transform.position;
        if (pos.numKeys > 0) return true;
        var pv = pos.value;
        if (Math.abs(pv[0] - comp.width / 2) > 0.5 || Math.abs(pv[1] - comp.height / 2) > 0.5) return true;
        if (lyr.threeDLayer && pv.length >= 3 && Math.abs(pv[2]) > 0.5) return true;

        var anc = lyr.transform.anchorPoint;
        if (anc.numKeys > 0) return true;
        var av = anc.value;
        var sw = (lyr.source && lyr.source.width) ? lyr.source.width : comp.width;
        var sh = (lyr.source && lyr.source.height) ? lyr.source.height : comp.height;
        if (Math.abs(av[0] - sw / 2) > 0.5 || Math.abs(av[1] - sh / 2) > 0.5) return true;

        var scl = lyr.transform.scale;
        if (scl.numKeys > 0) return true;
        var sv = scl.value;
        if (Math.abs(sv[0] - 100) > 0.05 || Math.abs(sv[1] - 100) > 0.05) return true;
        if (lyr.threeDLayer && sv.length >= 3 && Math.abs(sv[2] - 100) > 0.05) return true;

        if (lyr.threeDLayer) {
            if (lyr.transform.xRotation.numKeys > 0 || Math.abs(lyr.transform.xRotation.value) > 0.05) return true;
            if (lyr.transform.yRotation.numKeys > 0 || Math.abs(lyr.transform.yRotation.value) > 0.05) return true;
            if (lyr.transform.zRotation.numKeys > 0 || Math.abs(lyr.transform.zRotation.value) > 0.05) return true;
        } else {
            if (lyr.transform.rotation.numKeys > 0 || Math.abs(lyr.transform.rotation.value) > 0.05) return true;
        }
    } catch (e) {}
    return false;
}

function kaycee_deComp(keepOriginal) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var selected = comp.selectedLayers;
        if (!selected || selected.length === 0) return _err("No layers selected.");

        // Kumpulkan hanya layer yang benar-benar Pre-Comp (CompItem)
        var pcLayers = [];
        for (var i = 0; i < selected.length; i++) {
            if (selected[i].source && (selected[i].source instanceof CompItem)) {
                pcLayers.push(selected[i]);
            }
        }
        if (pcLayers.length === 0) {
            return _err("Please select at least one Pre-Comp layer to Decomp.");
        }

        // Proses dari index terbesar ke terkecil agar index di atasnya stabil
        pcLayers.sort(function (a, b) { return b.index - a.index; });

        app.beginUndoGroup("Kaycee Decomp");

        var allExtracted = [];

        for (var p = 0; p < pcLayers.length; p++) {
            var pcLayer = pcLayers[p];
            var innerComp = pcLayer.source;
            if (!innerComp || innerComp.numLayers === 0) continue;

            var pcStart = pcLayer.startTime;
            var pcIn    = pcLayer.inPoint;
            var pcOut   = pcLayer.outPoint;
            var totalInner = innerComp.numLayers;

            // Buat Null helper hanya jika Pre-Comp punya transform/parent non-default
            var helperNull = null;
            if (_isLayerTransformed(pcLayer, comp)) {
                helperNull = comp.layers.addNull();
                helperNull.name = pcLayer.name + " [Decomp Null]";
                helperNull.inPoint = pcIn;
                helperNull.outPoint = pcOut;
                try {
                    if (pcLayer.threeDLayer) helperNull.threeDLayer = true;
                    helperNull.transform.anchorPoint.setValue([50, 50]);
                    if (pcLayer.transform.position.dimensionsSeparated) {
                        helperNull.transform.position.dimensionsSeparated = true;
                        helperNull.transform.xPosition.setValue(pcLayer.transform.xPosition.value);
                        helperNull.transform.yPosition.setValue(pcLayer.transform.yPosition.value);
                        if (pcLayer.threeDLayer) helperNull.transform.zPosition.setValue(pcLayer.transform.zPosition.value);
                    } else {
                        helperNull.transform.position.setValue(pcLayer.transform.position.value);
                    }
                    helperNull.transform.scale.setValue(pcLayer.transform.scale.value);
                    if (pcLayer.threeDLayer) {
                        helperNull.transform.xRotation.setValue(pcLayer.transform.xRotation.value);
                        helperNull.transform.yRotation.setValue(pcLayer.transform.yRotation.value);
                        helperNull.transform.zRotation.setValue(pcLayer.transform.zRotation.value);
                    } else {
                        helperNull.transform.rotation.setValue(pcLayer.transform.rotation.value);
                    }
                    if (pcLayer.parent) helperNull.parent = pcLayer.parent;
                } catch (e) {}
            }

            // Catat info timing & parent dari setiap layer di dalam innerComp
            var meta = {};
            for (var m = 1; m <= totalInner; m++) {
                var srcLyr = innerComp.layer(m);
                meta[m] = {
                    startTime: srcLyr.startTime,
                    inPoint: srcLyr.inPoint,
                    outPoint: srcLyr.outPoint,
                    parentIdx: srcLyr.parent ? srcLyr.parent.index : 0,
                    wasLocked: srcLyr.locked
                };
            }

            // Copy layer dari bawah ke atas (totalInner..1) agar urutan atas-bawah terjaga
            var newMap = {};
            var extractedForThis = [];
            for (var k = totalInner; k >= 1; k--) {
                var src = innerComp.layer(k);
                var wasLocked = src.locked;
                if (wasLocked) { try { src.locked = false; } catch (e) {} }
                src.copyToComp(comp);
                if (wasLocked) { try { src.locked = true; } catch (e) {} }

                var copied = comp.layer(1);
                newMap[k] = copied;
            }

            // Sesuaikan timing, parent, dan pindahkan tepat di atas pcLayer
            for (var idx = 1; idx <= totalInner; idx++) {
                var lyr = newMap[idx];
                var info = meta[idx];
                if (!lyr) continue;

                try { if (lyr.locked) lyr.locked = false; } catch (e) {}

                try {
                    lyr.startTime = info.startTime + pcStart;
                    var desiredIn  = info.inPoint + pcStart;
                    var desiredOut = info.outPoint + pcStart;
                    if (desiredIn < pcIn && pcIn < desiredOut) desiredIn = pcIn;
                    if (desiredOut > pcOut && pcOut > desiredIn) desiredOut = pcOut;
                    lyr.inPoint = desiredIn;
                    lyr.outPoint = desiredOut;
                } catch (e) {}

                try { lyr.moveBefore(pcLayer); } catch (e) {}
                extractedForThis.push(lyr);
                allExtracted.push(lyr);
            }

            // Pulihkan relasi parent antar layer hasil decomp (atau ke helperNull)
            for (var r = 1; r <= totalInner; r++) {
                var rLyr = newMap[r];
                var rInfo = meta[r];
                if (!rLyr) continue;
                try {
                    if (rInfo.parentIdx > 0 && newMap[rInfo.parentIdx]) {
                        rLyr.parent = newMap[rInfo.parentIdx];
                    } else if (helperNull) {
                        rLyr.parent = helperNull;
                    }
                    if (rInfo.wasLocked) rLyr.locked = true;
                } catch (e) {}
            }

            if (helperNull) {
                try { helperNull.moveBefore(extractedForThis[0]); } catch (e) {}
                allExtracted.push(helperNull);
            }

            if (keepOriginal) {
                try { pcLayer.enabled = false; pcLayer.selected = false; } catch (e) {}
            } else {
                try {
                    if (pcLayer.locked) pcLayer.locked = false;
                    pcLayer.remove();
                } catch (e) {}
            }
        }

        // Seleksi semua layer hasil decomp agar langsung terlihat
        for (var d = 1; d <= comp.numLayers; d++) {
            try { comp.layer(d).selected = false; } catch (e) {}
        }
        for (var s = 0; s < allExtracted.length; s++) {
            try { allExtracted[s].selected = true; } catch (e) {}
        }

        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch (ex) {}
        return _err("Decomp failed: " + e.toString());
    }
}

// ── Invert Layer (Flip Horizontal / Vertical) ────────────────
// vertical = false (tanpa Shift) → Flip Horizontal (Scale X * -1)
// vertical = true  (pakai Shift) → Flip Vertical   (Scale Y * -1)
function kaycee_invertLayer(vertical) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        var axis = vertical ? 1 : 0;
        var flipVal = function (v) {
            var arr = [v[0], v[1]];
            if (v.length >= 3) arr.push(v[2]);
            arr[axis] = -arr[axis];
            return arr;
        };

        app.beginUndoGroup(vertical ? "Invert Layer (Vertical)" : "Invert Layer (Horizontal)");

        var flippedCount = 0;
        for (var i = 0; i < layers.length; i++) {
            var lyr = layers[i];
            if (lyr.locked) continue;
            var sc = null;
            try { sc = lyr.transform.scale; } catch (e) { sc = null; }
            if (!sc) continue;

            if (sc.numKeys > 0) {
                for (var k = 1; k <= sc.numKeys; k++) {
                    sc.setValueAtKey(k, flipVal(sc.keyValue(k)));
                }
            } else {
                sc.setValue(flipVal(sc.value));
            }
            flippedCount++;
        }

        app.endUndoGroup();

        if (flippedCount === 0) {
            return _err("No unlocked layers with Scale property could be flipped.");
        }
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch (ex) {}
        return _err("Invert Layer failed: " + e.toString());
    }
}

// ── Motion Tile / Twixtor Pro ─────────────────────────────────
// shift = false → add Twixtor Pro
// shift = true  → add Motion Tile
function kaycee_motionTile(shift) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        app.beginUndoGroup(shift ? "Motion Tile" : "Twixtor Pro");

        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];

            if (shift) {
                // Motion Tile
                // Hitung Tile Center dari tengah layer source (bukan comp)
                // agar layer tidak bergeser saat Output Width/Height diperbesar
                var srcW = (layer.source && layer.source.width)  ? layer.source.width  : comp.width;
                var srcH = (layer.source && layer.source.height) ? layer.source.height : comp.height;
                var tileX = srcW / 2;
                var tileY = srcH / 2;

                var mt = layer.Effects.addProperty("Motion Tile");
                mt.property("Tile Center").setValue([tileX, tileY]);
                mt.property("Tile Width").setValue(100);
                mt.property("Tile Height").setValue(100);
                mt.property("Output Width").setValue(200);
                mt.property("Output Height").setValue(200);
                mt.property("Mirror Edges").setValue(true);
                mt.property("Phase").setValue(0);
                mt.property("Horizontal Phase Shift").setValue(false);
            } else {
                // Twixtor Pro
                var tw = layer.Effects.addProperty("Twixtor Pro");
                if (tw) {
                    function twSet(groupName, propName, val) {
                        try {
                            var g = tw.property(groupName);
                            if (g) { g.property(propName).setValue(val); return; }
                        } catch(ex) {}
                        try { tw.property(propName).setValue(val); } catch(ex2) {}
                    }

                    try { tw.property("Display").setValue(0); } catch(ex) {}
                    try { tw.property("Use GPU").setValue(0); } catch(ex) {}

                    twSet("Source Control", "Input: Fields",     0);
                    twSet("Source Control", "In FPS is Out FPS", false);
                    twSet("Source Control", "Input: Frame Rate", 60);

                    twSet("Track Control", "Motion Vectors", 3); // Best
                    twSet("Track Control", "Image Prep",     1);
                    twSet("Track Control", "Track RGB+A",    false);
                    try {
                        var pm = tw.property("Track Control").property("Plenty Memory?");
                        if (pm) pm.property("Cache Last Motion?").setValue(true);
                    } catch(ex) {
                        twSet("Track Control", "Cache Last Motion?", true);
                    }

                    twSet("Output Control", "Time Remap Mode",        0);
                    twSet("Output Control", "Speed %",                100);
                    twSet("Output Control", "Frame Interp",           2);
                    twSet("Output Control", "Warping",                3);
                    twSet("Output Control", "Motion Blur Compensati", 0);
                } else {
                    app.endUndoGroup();
                    return _err("Twixtor Pro not found. Make sure the plugin is installed.");
                }
            }
        }

        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("M/T failed: " + e.toString());
    }
}

// ── Add Null / Adjustment Layer ───────────────────────────────
// shift = false → add Null, parent selected layers to it
// shift = true  → add Adjustment Layer (lavender, duration matches selection)
function kaycee_addNull(shift) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        app.beginUndoGroup(shift ? "Add Adjustment" : "Add Null");

        var sel    = comp.selectedLayers;
        var hasSel = sel && sel.length > 0;

        // Hitung span dari semua layer yang dipilih
        var spanIn  = hasSel ? Math.min(sel[0].inPoint, sel[0].outPoint) : 0;
        var spanOut = hasSel ? Math.max(sel[0].inPoint, sel[0].outPoint) : comp.duration;
        var topSel  = hasSel ? sel[0] : null;
        for (var i = 1; i < sel.length; i++) {
            var sIn  = Math.min(sel[i].inPoint, sel[i].outPoint);
            var sOut = Math.max(sel[i].inPoint, sel[i].outPoint);
            if (sIn  < spanIn)  spanIn  = sIn;
            if (sOut > spanOut) spanOut = sOut;
            if (sel[i].index < topSel.index) topSel = sel[i];
        }
        var layerDur = spanOut - spanIn;
        var layerIn  = spanIn;
        if (layerDur <= 0) layerDur = comp.duration;

        if (shift) {
            // Adjustment layer
            // Cari nomor unik dulu sebelum solid dibuat
            var adjNum = 1;
            while (true) {
                var adjCandidate = "Adjustment Layer " + adjNum;
                var adjTaken = false;
                for (var p = 1; p <= app.project.numItems; p++) {
                    if (app.project.item(p).name === adjCandidate) { adjTaken = true; break; }
                }
                if (!adjTaken) break;
                adjNum++;
            }
            var adjName = "Adjustment Layer " + adjNum;

            // Gunakan comp.layers.addSolid() dengan warna lavender AE native.
            var adj = comp.layers.addSolid(
                [0.5254901960784314, 0.5254901960784314, 0.7372549019607844],
                adjName,
                comp.width,
                comp.height,
                comp.pixelAspect,
                layerDur
            );
            adj.name = adjName;
            adj.adjustmentLayer = true;
            adj.startTime = layerIn;
            // Set label color ke Lavender (label 8) — sama seperti AE native adjustment layer
            try { adj.label = 5; } catch(ex) {}

            // Move directly above the topmost selected layer
            if (hasSel) {
                adj.moveBefore(topSel);
            }
        } else {
            // Null layer — satu null per layer yang dipilih
            // Proses dari index terbesar ke terkecil agar index tidak bergeser
            var sortedSel = [];
            for (var s = 0; s < sel.length; s++) sortedSel.push(sel[s]);
            sortedSel.sort(function(a, b) { return b.index - a.index; });

            for (var s = 0; s < sortedSel.length; s++) {
                var lyr     = sortedSel[s];
                var lyrDur  = Math.abs(lyr.outPoint - lyr.inPoint);
                var lyrIn   = Math.min(lyr.inPoint, lyr.outPoint);
                if (lyrDur <= 0) lyrDur = comp.duration;

                var nullLayer = comp.layers.addNull(lyrDur);
                nullLayer.startTime = lyrIn;
                nullLayer.transform.position.setValue([comp.width / 2, comp.height / 2]);
                nullLayer.moveBefore(lyr);
                lyr.parent = nullLayer;
            }
        }

        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("NULL/ADJ failed: " + e.toString());
    }
}

// ── Add Adjustment Layer (standalone alias) ───────────────────
function kaycee_addAdjustment() {
    return kaycee_addNull(true);
}

// ── Add Solid / Camera ────────────────────────────────────────
// shift = false → add red Solid, duration matches selection
// shift = true  → add Camera, in/out matches selection
function kaycee_addSolid(shift) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        app.beginUndoGroup(shift ? "Add Camera" : "Add Solid");

        var sel    = comp.selectedLayers;
        var hasSel = sel && sel.length > 0;

        // Hitung span dari semua layer yang dipilih
        var spanIn  = hasSel ? Math.min(sel[0].inPoint, sel[0].outPoint) : 0;
        var spanOut = hasSel ? Math.max(sel[0].inPoint, sel[0].outPoint) : comp.duration;
        var topSel  = hasSel ? sel[0] : null;
        for (var i = 1; i < sel.length; i++) {
            var sIn  = Math.min(sel[i].inPoint, sel[i].outPoint);
            var sOut = Math.max(sel[i].inPoint, sel[i].outPoint);
            if (sIn  < spanIn)  spanIn  = sIn;
            if (sOut > spanOut) spanOut = sOut;
            if (sel[i].index < topSel.index) topSel = sel[i];
        }
        var layerDur = spanOut - spanIn;
        var layerIn  = spanIn;
        if (layerDur <= 0) layerDur = comp.duration;

        if (shift) {
            // Camera
            var cam = comp.layers.addCamera("Camera 1", [comp.width / 2, comp.height / 2]);
            if (hasSel) {
                cam.inPoint  = spanIn;
                cam.outPoint = spanOut;
                cam.moveBefore(topSel);
            }
        } else {
            // White solid + Tint effect (default white)
            // Cari nama unik "Solid 1", "Solid 2", dst.
            var solidNum = 1;
            while (true) {
                var solidCandidate = "Solid " + solidNum;
                var solidTaken = false;
                for (var p = 1; p <= app.project.numItems; p++) {
                    if (app.project.item(p).name === solidCandidate) { solidTaken = true; break; }
                }
                if (!solidTaken) break;
                solidNum++;
            }
            var solidName = "Solid " + solidNum;

            var solid = comp.layers.addSolid(
                [1, 1, 1],
                solidName,
                comp.width,
                comp.height,
                comp.pixelAspect,
                layerDur
            );
            solid.name = solidName;
            solid.startTime = layerIn;
            // Add Tint effect — map black to black, white to white (default)
            try {
                var tint = solid.Effects.addProperty("Tint");
                tint.property("Map Black To").setValue([0, 0, 0]);
                tint.property("Map White To").setValue([1, 1, 1]);
                tint.property("Amount to Tint").setValue(100);
            } catch(ex) {}
            // Move directly above the topmost selected layer
            if (hasSel) {
                solid.moveBefore(topSel);
            } else {
                solid.moveToEnd();
            }
        }

        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("SLD/CMRA failed: " + e.toString());
    }
}

// ── Add Camera (standalone alias) ────────────────────────────
function kaycee_addCamera() {
    return kaycee_addSolid(true);
}

// ── Set Opacity ───────────────────────────────────────────────
function kaycee_setOpacity(val) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        var opVal = parseFloat(val);
        if (isNaN(opVal)) opVal = 100;
        opVal = Math.max(0, Math.min(100, opVal));

        var currentTime = comp.time;

        app.beginUndoGroup("Keyframe Opacity");
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];
            if (layer.locked) layer.locked = false;
            try {
                var opProp = layer.transform.opacity;
                // setValueAtTime activates the stopwatch and creates a keyframe
                opProp.setValueAtTime(currentTime, opVal);
                // Select the opacity property so it's visible in timeline
                layer.selected = true;
                layer.property("Transform").property("Opacity").selected = true;
            } catch (ex) {
                // Camera / light layers don't have opacity — skip silently
            }
        }
        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Opacity keyframe failed: " + e.toString());
    }
}

// ── Fit to Comp ───────────────────────────────────────────────
// shift = false → fill horizontally (scale by width ratio, keep aspect ratio)
// shift = true  → fill vertically   (scale by height ratio, keep aspect ratio)
function kaycee_fitToComp(shift) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        app.beginUndoGroup(shift ? "Fit to Comp (Vertical)" : "Fit to Comp (Horizontal)");
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];
            if (!layer.source) continue;

            var srcW = layer.source.width;
            var srcH = layer.source.height;
            if (!srcW || !srcH) continue;

            var scale;
            if (shift) {
                // Fill vertically — scale so layer height matches comp height
                scale = (comp.height / srcH) * 100;
            } else {
                // Fill horizontally — scale so layer width matches comp width
                scale = (comp.width / srcW) * 100;
            }

            layer.transform.scale.setValue([scale, scale]);
            layer.transform.position.setValue([comp.width / 2, comp.height / 2]);
        }
        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Fit to Comp failed: " + e.toString());
    }
}

// ── D-Pad Position ────────────────────────────────────────────
// px, py are 0.0–1.0 fractions of comp width/height
function kaycee_dpad(px, py) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        app.beginUndoGroup("D-Pad Position");
        for (var i = 0; i < layers.length; i++) {
            layers[i].transform.position.setValue([
                comp.width  * parseFloat(px),
                comp.height * parseFloat(py)
            ]);
        }
        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("D-Pad failed: " + e.toString());
    }
}

// ── Trim to Last Time Remap Keyframe ─────────────────────────
// Untuk setiap layer yang dipilih dan punya Time Remap aktif,
// trim outPoint ke waktu keyframe Time Remap terakhir,
// lalu hapus semua keyframe setelah titik itu (bila ada).
function kaycee_trimToLastRemap() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        app.beginUndoGroup("Trim to Last Remap");

        var trimmed = 0;
        for (var i = 0; i < layers.length; i++) {
            var layer = layers[i];

            // Cari property Time Remap
            var remap = null;
            try { remap = layer.timeRemapEnabled ? layer.property("Time Remap") : null; } catch(ex) {}
            if (!remap || !remap.numKeys || remap.numKeys < 2) continue;

            // Cari keyframe terakhir
            var lastKeyTime = remap.keyTime(remap.numKeys);

            // Hapus semua keyframe setelah keyframe terakhir (jaga-jaga kalau ada)
            // Lakukan dari index tertinggi ke bawah
            for (var k = remap.numKeys; k >= 1; k--) {
                if (remap.keyTime(k) > lastKeyTime) {
                    remap.removeKey(k);
                }
            }

            // Trim outPoint layer ke waktu keyframe terakhir
            layer.outPoint = lastKeyTime;
            trimmed++;
        }

        app.endUndoGroup();

        if (trimmed === 0) {
            return _err("No selected layers have Time Remap enabled.");
        }
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Trim Remap failed: " + e.toString());
    }
}

// ── Delete Layers ─────────────────────────────────────────────
function kaycee_deleteLayers() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        app.beginUndoGroup("Delete Layers");
        // Remove in reverse order to preserve indices
        for (var i = layers.length - 1; i >= 0; i--) {
            layers[i].remove();
        }
        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Delete Layers failed: " + e.toString());
    }
}

// ── Lock / Unlock Layers ──────────────────────────────────────
function kaycee_lockLayers() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        app.beginUndoGroup("Lock Layers");
        for (var i = 0; i < layers.length; i++) {
            layers[i].locked = !layers[i].locked;
        }
        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Lock Layers failed: " + e.toString());
    }
}

// ── Get Composition Size ──────────────────────────────────────
function kaycee_getCompSize() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");
        return JSON.stringify({ ok: true, width: comp.width, height: comp.height, name: comp.name });
    } catch (e) {
        return _err("Get Comp Size failed: " + e.toString());
    }
}

// ── Get Active Composition Info (Size + FPS) ──────────────────
function kaycee_getActiveCompInfo() {
    try {
        if (!app || !app.project) return JSON.stringify({ ok: true, hasComp: false });
        var comp = kaycee_getComp();
        if (!comp) return JSON.stringify({ ok: true, hasComp: false });
        return JSON.stringify({
            ok: true,
            hasComp: true,
            name: comp.name,
            width: comp.width,
            height: comp.height,
            frameRate: comp.frameRate
        });
    } catch (e) {
        return _err("Get Active Comp Info failed: " + e.toString());
    }
}

// ── Get native size of selected layers ───────────────────────
// Returns the source dimensions of all selected layers (unique sizes),
// dan FPS (frameRate) untuk komponen yang bisa dibaca.
// Jika ada banyak layer, kembalikan ukuran unik pertama yang ditemukan dari sumber aslinya.
function kaycee_getSelectedLayerNativeSize() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        var results = [];
        for (var i = 0; i < layers.length; i++) {
            var lyr = layers[i];
            var src = lyr.source;
            if (!src) continue;

            var w = 0, h = 0;
            if (src instanceof CompItem) {
                w = src.width;
                h = src.height;
            } else if (src instanceof FootageItem) {
                w = src.width;
                h = src.height;
            }
            if (w > 0 && h > 0) {
                // Tambah hanya jika ukuran ini belum ada dalam results
                var found = false;
                for (var j = 0; j < results.length; j++) {
                    if (results[j].width === w && results[j].height === h) { found = true; break; }
                }
                if (!found) results.push({ width: w, height: h, name: lyr.name });
            }
        }

        if (results.length === 0) return _err("Selected layers have no readable source dimensions.");

        return JSON.stringify({ ok: true, sizes: results });
    } catch (e) {
        return _err("Get native size failed: " + e.toString());
    }
}

// ── Get native FPS of selected layers ────────────────────────
// Returns unique frame rates from selected layers' sources.
function kaycee_getSelectedLayerNativeFps() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) return _err("No layers selected.");

        var results = [];
        for (var i = 0; i < layers.length; i++) {
            var lyr = layers[i];
            var src = lyr.source;
            if (!src) continue;

            var fps = 0;
            if (src instanceof CompItem) {
                fps = src.frameRate;
            } else if (src instanceof FootageItem) {
                try { fps = src.frameRate; } catch(ex) {}
            }
            if (fps > 0) {
                // Bulatkan ke desimal 3 tempat untuk menghindari floating-point noise
                fps = Math.round(fps * 1000) / 1000;
                var found = false;
                for (var j = 0; j < results.length; j++) {
                    if (results[j].fps === fps) { found = true; break; }
                }
                if (!found) results.push({ fps: fps, name: lyr.name });
            }
        }

        if (results.length === 0) return _err("Selected layers have no readable frame rate.");

        return JSON.stringify({ ok: true, rates: results });
    } catch (e) {
        return _err("Get native FPS failed: " + e.toString());
    }
}

// ── Set Composition Size ──────────────────────────────────────
// Jika ada precomp layer terpilih → ubah SEMUA comp precomp yang dipilih.
// Jika tidak ada precomp layer → ubah active comp.
function kaycee_setCompSize(width, height) {
    try {
        width = parseInt(width, 10);
        height = parseInt(height, 10);
        if (isNaN(width) || width <= 0 || isNaN(height) || height <= 0) {
            return _err("Invalid dimensions: " + width + "x" + height);
        }

        var activeComp = kaycee_getComp();
        if (!activeComp) return _err("No active composition.");

        // Kumpulkan semua comp unik dari precomp layer yang dipilih
        var targetComps = [];
        var seen = {};
        var selLayers = activeComp.selectedLayers;
        for (var i = 0; i < selLayers.length; i++) {
            var src = selLayers[i].source;
            if (src && (src instanceof CompItem) && !seen[src.id]) {
                seen[src.id] = true;
                targetComps.push(src);
            }
        }

        // Fallback ke active comp jika tidak ada precomp layer dipilih
        if (targetComps.length === 0) targetComps.push(activeComp);

        app.beginUndoGroup("Resize Comp to " + width + "x" + height);
        for (var j = 0; j < targetComps.length; j++) {
            targetComps[j].width = width;
            targetComps[j].height = height;
        }
        app.endUndoGroup();

        return JSON.stringify({ ok: true, width: width, height: height, count: targetComps.length });
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Resize Comp failed: " + e.toString());
    }
}

// ── Get Composition FPS ───────────────────────────────────────
function kaycee_getCompFps() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");
        return JSON.stringify({ ok: true, frameRate: comp.frameRate, name: comp.name });
    } catch (e) {
        return _err("Get Comp FPS failed: " + e.toString());
    }
}

// ── Set Composition FPS ───────────────────────────────────────
// Jika ada precomp layer terpilih → ubah FPS SEMUA comp precomp yang dipilih.
// Jika tidak ada precomp layer → ubah active comp.
function kaycee_setCompFps(fps) {
    try {
        fps = parseFloat(fps);
        if (isNaN(fps) || fps <= 0) {
            return _err("Invalid FPS: " + fps);
        }

        var activeComp = kaycee_getComp();
        if (!activeComp) return _err("No active composition.");

        // Kumpulkan semua comp unik dari precomp layer yang dipilih
        var targetComps = [];
        var seen = {};
        var selLayers = activeComp.selectedLayers;
        for (var i = 0; i < selLayers.length; i++) {
            var src = selLayers[i].source;
            if (src && (src instanceof CompItem) && !seen[src.id]) {
                seen[src.id] = true;
                targetComps.push(src);
            }
        }

        // Fallback ke active comp jika tidak ada precomp layer dipilih
        if (targetComps.length === 0) targetComps.push(activeComp);

        app.beginUndoGroup("Change Comp FPS to " + fps);
        for (var j = 0; j < targetComps.length; j++) {
            targetComps[j].frameRate = fps;
        }
        app.endUndoGroup();

        return JSON.stringify({ ok: true, frameRate: fps, count: targetComps.length });
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Change Comp FPS failed: " + e.toString());
    }
}

// ── Audio Separation Helpers ─────────────────────────────────

// Cari file media (audio atau image) di dalam Pre-Comp (dengan dedup comp, maxDepth, & lazy file.exists)
function _findMediaInComp(innerComp, mediaType, currentOffset, visited, depth) {
    if (!innerComp || !(innerComp instanceof CompItem)) return null;
    if (currentOffset === undefined || currentOffset === null) currentOffset = 0;
    if (!visited) visited = {};
    if (depth === undefined || depth === null) depth = 0;
    if (depth > 8 || visited[innerComp.id]) return null;
    visited[innerComp.id] = true;

    for (var i = 1; i <= innerComp.numLayers; i++) {
        var l = innerComp.layer(i);
        if (!l || !l.source) continue;

        if (mediaType === "audio") {
            var isAudActive = true;
            try { if (l.audioEnabled === false) isAudActive = false; } catch (ex) {}
            if (!isAudActive) continue;
        } else if (mediaType === "image") {
            var isVis = true;
            try { if (l.enabled === false) isVis = false; } catch (ex) {}
            if (!isVis) continue;
        }

        // Cek jika layer ini memiliki source FootageItem dengan file di disk (cek ekstensi dulu sebelum disk I/O .exists)
        if ((l.source instanceof FootageItem) && l.source.file) {
            var fPath = l.source.file.fsName;
            var fLower = fPath.toLowerCase();

            if (mediaType === "audio") {
                var hasAud = false;
                try { hasAud = l.hasAudio; } catch(ex) {}
                var isAudioOnlyExt = (
                    fLower.indexOf('.mp3') !== -1 || fLower.indexOf('.wav') !== -1 ||
                    fLower.indexOf('.aac') !== -1 || fLower.indexOf('.m4a') !== -1 ||
                    fLower.indexOf('.flac') !== -1 || fLower.indexOf('.aif') !== -1 ||
                    fLower.indexOf('.aiff') !== -1
                );
                var isVideoExt = (
                    fLower.indexOf('.mp4') !== -1 || fLower.indexOf('.mov') !== -1 ||
                    fLower.indexOf('.avi') !== -1 || fLower.indexOf('.mkv') !== -1 ||
                    fLower.indexOf('.wmv') !== -1
                );
                // Valid jika file audio murni, atau file video yang memiliki track audio aktif
                var isAudioValid = isAudioOnlyExt || (hasAud && isVideoExt) || hasAud;

                if (isAudioValid && l.source.file.exists) {
                    return {
                        layer: l,
                        file: l.source.file,
                        filePath: fPath,
                        offset: currentOffset + l.startTime,
                        width: l.source.width,
                        height: l.source.height
                    };
                }
            } else if (mediaType === "image") {
                var isImageExt = (
                    fLower.indexOf('.png') !== -1 || fLower.indexOf('.jpg') !== -1 ||
                    fLower.indexOf('.jpeg') !== -1 || fLower.indexOf('.webp') !== -1 ||
                    fLower.indexOf('.psd') !== -1 || fLower.indexOf('.tif') !== -1 ||
                    fLower.indexOf('.tiff') !== -1 || fLower.indexOf('.bmp') !== -1
                );
                if (isImageExt && l.source.file.exists) {
                    return {
                        layer: l,
                        file: l.source.file,
                        filePath: fPath,
                        offset: currentOffset + l.startTime,
                        width: l.source.width,
                        height: l.source.height
                    };
                }
            }
        } else if (l.source instanceof CompItem) {
            if (mediaType === "audio") {
                var compHasAud = true;
                try { if (l.hasAudio === false) compHasAud = false; } catch (ex) {}
                if (!compHasAud) continue;
            }
            // Pre-comp bersarang (nested), telusuri ke dalam
            var nested = _findMediaInComp(l.source, mediaType, currentOffset + l.startTime, visited, depth + 1);
            if (nested) return nested;
        }
    }
    return null;
}

// Render/export frame saat ini dari comp/layer ke file PNG sementara
function _exportCompCurrentFrame(comp, lyr) {
    try {
        var tempFolder = Folder.temp;
        var tempFile = new File(tempFolder.fsName + "/kaycee_frame_" + (new Date().getTime()) + ".png");
        if (lyr && lyr.source && (lyr.source instanceof CompItem) && typeof lyr.source.saveFrameToPng === "function") {
            var innerTime = comp.time - lyr.startTime;
            lyr.source.saveFrameToPng(innerTime, tempFile);
            if (tempFile.exists) return tempFile;
        } else if (comp && typeof comp.saveFrameToPng === "function") {
            comp.saveFrameToPng(comp.time, tempFile);
            if (tempFile.exists) return tempFile;
        }
    } catch(e) {}
    return null;
}

// Get currently selected layer's audio file info (supports normal layers & pre-comps)
// previewOnly = true → mode cepat O(1) hanya ambil nama & durasi tanpa telusuri precomp bersarang
function kaycee_getSelectedAudioLayer(previewOnly) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition in After Effects.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) {
            return _err("Please select an audio or video layer in the timeline first.");
        }

        var lyr = layers[0];
        var isPc = !!(lyr.source && (lyr.source instanceof CompItem));
        var isFoot = !!(lyr.source && (lyr.source instanceof FootageItem));

        if (!isPc && !(isFoot && lyr.source.file)) {
            return _err("Layer '" + lyr.name + "' is not a media file on disk (must be audio/video).");
        }

        if (previewOnly) {
            if (isFoot) {
                var pLower = lyr.source.file.fsName.toLowerCase();
                var pIsImg = (pLower.indexOf('.png') !== -1 || pLower.indexOf('.jpg') !== -1 || pLower.indexOf('.jpeg') !== -1 || pLower.indexOf('.webp') !== -1 || pLower.indexOf('.psd') !== -1 || pLower.indexOf('.bmp') !== -1);
                if (pIsImg && !lyr.hasAudio) {
                    return _err("Selected layer '" + lyr.name + "' is not an audio/video layer.");
                }
            }
            var qDur = Math.max(0, lyr.outPoint - lyr.inPoint);
            return JSON.stringify({
                ok: true,
                name: lyr.name,
                filePath: (isFoot && lyr.source.file) ? lyr.source.file.fsName : "",
                hasAudio: !!lyr.hasAudio,
                inPoint: lyr.inPoint,
                outPoint: lyr.outPoint,
                startTime: lyr.startTime,
                trimStart: 0,
                trimDuration: qDur,
                innerOffset: 0,
                index: lyr.index,
                compId: comp.id,
                isPreComp: isPc,
                previewOnly: true
            });
        }

        var file = null;
        var trimStart = 0;    // detik awal di file asli yang perlu dipotong
        var trimDuration = -1; // durasi (detik) yang dipakai; -1 = tidak perlu trim

        if (isFoot && lyr.source.file) {
            // Layer biasa (footage langsung)
            file = lyr.source.file;
            trimStart = lyr.inPoint - lyr.startTime;
            if (trimStart < 0) trimStart = 0;
            trimDuration = lyr.outPoint - lyr.inPoint;
        } else if (isPc) {
            // Layer adalah Pre-Comp: cari file audio di dalamnya
            var found = _findMediaInComp(lyr.source, "audio", 0);
            if (found) {
                file = found.file;
                var precompInnerStart = lyr.inPoint - lyr.startTime;
                trimStart = precompInnerStart - found.offset;
                if (trimStart < 0) trimStart = 0;
                trimDuration = lyr.outPoint - lyr.inPoint;
            } else {
                return _err("Layer Pre-Comp '" + lyr.name + "' tidak berisi file audio/video di dalamnya.");
            }
        }

        var info = {
            ok: true,
            name: lyr.name,
            filePath: file.fsName,
            hasAudio: lyr.hasAudio,
            inPoint: lyr.inPoint,
            outPoint: lyr.outPoint,
            startTime: lyr.startTime,
            trimStart: trimStart,
            trimDuration: trimDuration,
            innerOffset: 0,
            index: lyr.index,
            compId: comp.id,
            isPreComp: isPc
        };

        return JSON.stringify(info);
    } catch (e) {
        return _err("Failed to detect audio layer: " + e.toString());
    }
}

// Import isolated stem files back into AE and align in timeline
// Stem diletakkan tepat di posisi layer asli (inPoint/outPoint) di parent comp
function kaycee_importAndAddStems(vocalsPath, instPath, targetLayerIndex, muteOriginal, qualityLabel, targetLayerName, compId) {
    try {
        var comp = null;
        if (compId) {
            for (var c = 1; c <= app.project.numItems; c++) {
                var it = app.project.item(c);
                if ((it instanceof CompItem) && it.id === compId) {
                    comp = it;
                    break;
                }
            }
        }
        if (!comp) comp = kaycee_getComp();
        if (!comp) return _err("No active composition in After Effects.");

        app.beginUndoGroup("Kaycee Audio Separation Import");

        var targetLayer = null;
        if (targetLayerIndex && targetLayerIndex <= comp.numLayers) {
            var candidate = comp.layer(targetLayerIndex);
            if (!targetLayerName || candidate.name === targetLayerName) {
                targetLayer = candidate;
            }
        }
        if (!targetLayer && targetLayerName) {
            for (var l = 1; l <= comp.numLayers; l++) {
                if (comp.layer(l).name === targetLayerName) {
                    targetLayer = comp.layer(l);
                    break;
                }
            }
        }

        // Posisi stem = persis sama dengan posisi layer asli/precomp di comp
        var inPoint  = targetLayer ? targetLayer.inPoint  : 0;
        var outPoint = targetLayer ? targetLayer.outPoint : comp.duration;
        // startTime stem = inPoint di comp (stem dimulai tepat di awal layer)
        var startTime = inPoint;

        var qLabel = (qualityLabel && qualityLabel !== "") ? qualityLabel : "Fast Quality";
        var importedCount = 0;

        // Import Instrumental Stem (if path provided)
        if (instPath && instPath !== "") {
            var instFile = new File(instPath);
            if (!instFile.exists) {
                app.endUndoGroup();
                return _err("Music file not found on disk: " + instPath);
            }
            var instImport = new ImportOptions(instFile);
            var instItem = app.project.importFile(instImport);
            try { instItem.name = "Music " + qLabel; } catch(e) {}
            var instLayer = comp.layers.add(instItem);
            try { instLayer.name = "Music " + qLabel; } catch(e) {}
            instLayer.startTime = startTime;
            instLayer.inPoint = inPoint;
            instLayer.outPoint = outPoint;
            if (targetLayer) {
                try {
                    instLayer.moveBefore(targetLayer);
                } catch(e) {}
            }
            importedCount++;
        }

        // Import Vocals Stem (if path provided)
        if (vocalsPath && vocalsPath !== "") {
            var vocFile = new File(vocalsPath);
            if (!vocFile.exists) {
                app.endUndoGroup();
                return _err("Vocal file not found on disk: " + vocalsPath);
            }
            var vocImport = new ImportOptions(vocFile);
            var vocItem = app.project.importFile(vocImport);
            try { vocItem.name = "Vocal " + qLabel; } catch(e) {}
            var vocLayer = comp.layers.add(vocItem);
            try { vocLayer.name = "Vocal " + qLabel; } catch(e) {}
            vocLayer.startTime = startTime;
            vocLayer.inPoint = inPoint;
            vocLayer.outPoint = outPoint;
            if (targetLayer) {
                try {
                    vocLayer.moveBefore(targetLayer);
                } catch(e) {}
            }
            importedCount++;
        }

        if (importedCount === 0) {
            app.endUndoGroup();
            return _err("No audio stems were imported. Check if files exist.");
        }

        // Mute original layer's audio if requested
        if (muteOriginal && targetLayer && targetLayer.hasAudio) {
            try {
                targetLayer.audioEnabled = false;
            } catch(e) {}
        }

        app.endUndoGroup();
        return _ok();
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Failed to import audio stems into AE: " + e.toString());
    }
}

// ── AI Image Background Removal (Cutout) ──────────────────────

// Detect currently selected image layer in After Effects (supports normal layers & pre-comps)
function kaycee_getSelectedImageLayer(previewOnly) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition in After Effects.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) {
            return _err("Please select an image layer in the timeline.");
        }

        var lyr = layers[0];
        var filePath = null;
        var width = 0;
        var height = 0;

        if (lyr.source && (lyr.source instanceof FootageItem) && lyr.source.file) {
            var fPath = lyr.source.file.fsName;
            var fLower = fPath.toLowerCase();
            var isImage = (
                fLower.indexOf('.png') !== -1 ||
                fLower.indexOf('.jpg') !== -1 ||
                fLower.indexOf('.jpeg') !== -1 ||
                fLower.indexOf('.webp') !== -1 ||
                fLower.indexOf('.psd') !== -1 ||
                fLower.indexOf('.tif') !== -1 ||
                fLower.indexOf('.tiff') !== -1 ||
                fLower.indexOf('.bmp') !== -1
            );

            if (!isImage) {
                return _err("Selected layer '" + lyr.name + "' is not a supported image file (PNG, JPG, PSD, WebP, etc.).");
            }
            if (!previewOnly && !lyr.source.file.exists) {
                return _err("Image file not found on disk: " + fPath);
            }
            filePath = fPath;
            width = lyr.source.width;
            height = lyr.source.height;

        } else if (lyr.source && (lyr.source instanceof CompItem)) {
            if (previewOnly) {
                return JSON.stringify({
                    ok: true,
                    name: lyr.name,
                    index: lyr.index,
                    filePath: "",
                    width: comp.width,
                    height: comp.height,
                    isPreComp: true,
                    previewOnly: true
                });
            }
            // Pre-Comp layer:
            // 1. Cek apakah ada layer gambar di dalam precomp
            var found = _findMediaInComp(lyr.source, "image", 0);
            if (found) {
                filePath = found.filePath;
                width = found.width;
                height = found.height;
            } else {
                // 2. Render frame saat ini dari comp jika didukung
                var exportedFile = _exportCompCurrentFrame(comp, lyr);
                if (exportedFile) {
                    filePath = exportedFile.fsName;
                    width = comp.width;
                    height = comp.height;
                } else {
                    return _err("Layer Pre-Comp '" + lyr.name + "' tidak berisi file gambar (PNG, JPG, PSD, dll.) di dalamnya.");
                }
            }
        } else {
            return _err("Selected layer '" + lyr.name + "' is not an image footage layer (PNG, JPG, PSD, WebP, etc.).");
        }

        var mCount = 0;
        try {
            var mp0 = lyr.property("ADBE Mask Parade");
            if (mp0) mCount = mp0.numProperties;
        } catch (mcErr) {}

        var bCount = 0;
        try {
            var fx0 = lyr.property("ADBE Effect Parade");
            if (fx0) {
                for (var fi = 1; fi <= fx0.numProperties; fi++) {
                    var eff0 = fx0.property(fi);
                    if (eff0 && eff0.matchName === "ADBE Paint" && eff0.enabled) {
                        var pg0 = eff0.property("ADBE Paint Group");
                        if (pg0) {
                            for (var si = 1; si <= pg0.numProperties; si++) {
                                var st0 = pg0.property(si);
                                if (st0 && st0.enabled) bCount++;
                            }
                        }
                    }
                }
            }
        } catch (bcErr) {}

        return JSON.stringify({
            ok: true,
            name: lyr.name,
            index: lyr.index,
            compId: comp.id,
            wasLocked: !!lyr.locked,
            filePath: filePath,
            width: width,
            height: height,
            maskCount: mCount,
            brushCount: bCount,
            isPreComp: (lyr.source instanceof CompItem)
        });
    } catch (e) {
        return _err("Error detecting image layer: " + e.toString());
    }
}

// Lock or restore lock state on a specific source layer (used for safe Rig auto-lock)
function kaycee_setLayerLock(layerIndex, compId, shouldLock) {
    try {
        var comp = null;
        if (compId) {
            for (var ci = 1; ci <= app.project.numItems; ci++) {
                var item = app.project.item(ci);
                if ((item instanceof CompItem) && item.id === compId) {
                    comp = item;
                    break;
                }
            }
        }
        if (!comp) comp = kaycee_getComp();
        if (!comp) return _err("No active composition.");
        if (!layerIndex || layerIndex < 1 || layerIndex > comp.numLayers) {
            return _err("Layer index out of range.");
        }
        var lyr = comp.layer(layerIndex);
        var prevLocked = !!lyr.locked;
        lyr.locked = !!shouldLock;
        return JSON.stringify({ ok: true, prevLocked: prevLocked, locked: !!lyr.locked });
    } catch (e) {
        return _err("Lock toggle failed: " + e.toString());
    }
}

// Open selected image layer in Layer Viewer & activate AE's native Brush Tool (Ctrl+B)
function kaycee_activateBrushOnLayer() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition in After Effects.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) {
            return _err("Pilih dulu layer gambar di timeline After Effects.");
        }

        var lyr = layers[0];
        if (!lyr.source || !((lyr.source instanceof FootageItem) || (lyr.source instanceof CompItem))) {
            return _err("Layer '" + lyr.name + "' bukan layer gambar.");
        }

        // Open the layer directly in AE's Layer panel so Brush Tool can paint right on it
        try {
            if (typeof lyr.openInViewer === "function") {
                lyr.openInViewer();
            }
        } catch (ovErr) {}

        // Switch active AE tool to native Paintbrush
        var toolSwitched = false;
        try {
            if (typeof ToolType !== "undefined" && ToolType.Tool_Paintbrush !== undefined) {
                app.project.toolType = ToolType.Tool_Paintbrush;
                toolSwitched = true;
            }
        } catch (ttErr) {}

        return JSON.stringify({
            ok: true,
            name: lyr.name,
            toolSwitched: toolSwitched
        });
    } catch (e) {
        return _err("Could not activate Brush mode: " + e.toString());
    }
}

// Read all AE Brush strokes (ADBE Paint) AND Mask paths (ADBE Mask Parade) on selected image layer
function kaycee_getSelectedImageMasks() {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition in After Effects.");

        var layers = comp.selectedLayers;
        if (!layers || layers.length === 0) {
            return _err("Pilih layer gambar yang sudah dicoret Brush atau diberi Mask di After Effects.");
        }

        var lyr = layers[0];
        var baseRaw = kaycee_getSelectedImageLayer(false);
        var baseRes = _capParseJson(baseRaw);
        if (!baseRes || !baseRes.ok) {
            return baseRaw;
        }

        var maskList = [];

        // 1. Read native AE Mask paths (Pen Tool G / Shape Tool Q)
        var masksProp = lyr.property("ADBE Mask Parade");
        if (masksProp && masksProp.numProperties > 0) {
            for (var m = 1; m <= masksProp.numProperties; m++) {
                var mp = masksProp.property(m);
                if (!mp) continue;
                var shapeProp = mp.property("ADBE Mask Shape");
                if (!shapeProp) continue;
                var shape = shapeProp.valueAtTime(comp.time, false);
                if (!shape || !shape.vertices || shape.vertices.length < 2) continue;

                var expVal = 0;
                try { expVal = Number(mp.property("ADBE Mask Offset").valueAtTime(comp.time, false)) || 0; } catch (eExp) {}
                var featherVal = 0;
                try {
                    var fv = mp.property("ADBE Mask Feather").valueAtTime(comp.time, false);
                    featherVal = (fv && fv.length >= 2) ? ((Number(fv[0]) + Number(fv[1])) / 2) : (Number(fv) || 0);
                } catch (eFea) {}

                var verts = [];
                var inT = [];
                var outT = [];
                for (var vi = 0; vi < shape.vertices.length; vi++) {
                    verts.push([Number(shape.vertices[vi][0]), Number(shape.vertices[vi][1])]);
                    inT.push((shape.inTangents && shape.inTangents[vi]) ? [Number(shape.inTangents[vi][0]), Number(shape.inTangents[vi][1])] : [0, 0]);
                    outT.push((shape.outTangents && shape.outTangents[vi]) ? [Number(shape.outTangents[vi][0]), Number(shape.outTangents[vi][1])] : [0, 0]);
                }

                maskList.push({
                    kind: "mask",
                    name: mp.name || ("Mask " + m),
                    closed: !!shape.closed,
                    inverted: !!mp.inverted,
                    expansion: expVal,
                    feather: featherVal,
                    vertices: verts,
                    inTangents: inT,
                    outTangents: outT
                });
            }
        }

        // 2. Read native AE Brush strokes (Paint effect / Ctrl+B)
        var brushCount = 0;
        var fxParade = lyr.property("ADBE Effect Parade");
        if (fxParade && fxParade.numProperties > 0) {
            for (var eIdx = 1; eIdx <= fxParade.numProperties; eIdx++) {
                var eff = fxParade.property(eIdx);
                if (!eff || eff.matchName !== "ADBE Paint" || !eff.enabled) continue;
                var pGroup = eff.property("ADBE Paint Group");
                if (!pGroup || pGroup.numProperties === 0) continue;

                for (var sIdx = 1; sIdx <= pGroup.numProperties; sIdx++) {
                    var stroke = pGroup.property(sIdx);
                    if (!stroke || !stroke.enabled) continue;

                    var sShapeProp = null;
                    try { sShapeProp = stroke.property("ADBE Paint Shape"); } catch (spErr) {}
                    if (!sShapeProp) continue;

                    var sShape = sShapeProp.valueAtTime(comp.time, false);
                    if (!sShape || !sShape.vertices || sShape.vertices.length < 1) continue;

                    var diam = 22;
                    try {
                        var sOpts = stroke.property("ADBE Paint Properties");
                        if (sOpts) {
                            var dp = sOpts.property("ADBE Paint Diameter");
                            if (dp) diam = Math.max(2, Number(dp.valueAtTime(comp.time, false)) || 22);
                        }
                    } catch (dErr) {}

                    var px = 0, py = 0, ax = 0, ay = 0, sx = 100, sy = 100;
                    try {
                        var sTr = stroke.property("ADBE Paint Transform");
                        if (sTr) {
                            var pPos = sTr.property("ADBE Paint Position");
                            if (pPos) { var pv = pPos.valueAtTime(comp.time, false); px = Number(pv[0]) || 0; py = Number(pv[1]) || 0; }
                            var pAnc = sTr.property("ADBE Paint Anchor Point");
                            if (pAnc) { var av = pAnc.valueAtTime(comp.time, false); ax = Number(av[0]) || 0; ay = Number(av[1]) || 0; }
                            var pScl = sTr.property("ADBE Paint Scale");
                            if (pScl) { var sv = pScl.valueAtTime(comp.time, false); sx = Number(sv[0]) || 100; sy = Number(sv[1]) || 100; }
                        }
                    } catch (trErr) {}

                    var scX = sx / 100.0;
                    var scY = sy / 100.0;
                    var bVerts = [];
                    var bIn = [];
                    var bOut = [];
                    for (var bi = 0; bi < sShape.vertices.length; bi++) {
                        var vx = (Number(sShape.vertices[bi][0]) - ax) * scX + px;
                        var vy = (Number(sShape.vertices[bi][1]) - ay) * scY + py;
                        bVerts.push([vx, vy]);
                        var itx = (sShape.inTangents && sShape.inTangents[bi]) ? (Number(sShape.inTangents[bi][0]) * scX) : 0;
                        var ity = (sShape.inTangents && sShape.inTangents[bi]) ? (Number(sShape.inTangents[bi][1]) * scY) : 0;
                        var otx = (sShape.outTangents && sShape.outTangents[bi]) ? (Number(sShape.outTangents[bi][0]) * scX) : 0;
                        var oty = (sShape.outTangents && sShape.outTangents[bi]) ? (Number(sShape.outTangents[bi][1]) * scY) : 0;
                        bIn.push([itx, ity]);
                        bOut.push([otx, oty]);
                    }

                    maskList.push({
                        kind: "brush",
                        name: stroke.name || ("Brush " + sIdx),
                        closed: false,
                        inverted: false,
                        diameter: diam * ((Math.abs(scX) + Math.abs(scY)) * 0.5),
                        expansion: 0,
                        feather: 2.0,
                        vertices: bVerts,
                        inTangents: bIn,
                        outTangents: bOut
                    });
                    brushCount++;
                }
            }
        }

        baseRes.masks = maskList;
        baseRes.maskCount = maskList.length - brushCount;
        baseRes.brushCount = brushCount;
        return JSON.stringify(baseRes);
    } catch (e) {
        return _err("Error reading AE masks/brush strokes: " + e.toString());
    }
}

// Import cutout PNG into project and position exactly over target layer
function kaycee_importAndAddCutout(pngPath, targetLayerIndex, hideOriginal, qualityLabel) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition in After Effects.");

        var targetLayer = null;
        if (targetLayerIndex && targetLayerIndex <= comp.numLayers) {
            targetLayer = comp.layer(targetLayerIndex);
        }

        var pngFile = new File(pngPath);
        if (!pngFile.exists) {
            return _err("Cutout image not found on disk: " + pngPath);
        }

        app.beginUndoGroup("Kaycee AI Background Removal");

        var qLabel = (qualityLabel && qualityLabel !== "") ? qualityLabel : "Cutout";
        var itemName = (targetLayer ? targetLayer.name : "Image") + " (" + qLabel + ")";

        var io = new ImportOptions(pngFile);
        var item = app.project.importFile(io);
        try {
            if (item && item.mainSource && typeof AlphaMode !== "undefined") {
                item.mainSource.alphaMode = AlphaMode.STRAIGHT;
            }
        } catch (amErr) {}
        try { item.name = itemName; } catch(e) {}

        var newLayer = comp.layers.add(item);
        try { newLayer.name = itemName; } catch(e) {}

        if (targetLayer) {
            // Match timing
            newLayer.startTime = targetLayer.startTime;
            newLayer.inPoint = targetLayer.inPoint;
            newLayer.outPoint = targetLayer.outPoint;

            // Copy 2D / 3D transform properties
            try {
                if (targetLayer.threeDLayer) {
                    newLayer.threeDLayer = true;
                }
            } catch(e) {}

            try {
                if (targetLayer.transform.position.dimensionsSeparated) {
                    newLayer.transform.position.dimensionsSeparated = true;
                    newLayer.transform.xPosition.setValue(targetLayer.transform.xPosition.value);
                    newLayer.transform.yPosition.setValue(targetLayer.transform.yPosition.value);
                    if (targetLayer.threeDLayer) {
                        newLayer.transform.zPosition.setValue(targetLayer.transform.zPosition.value);
                    }
                } else {
                    newLayer.transform.position.setValue(targetLayer.transform.position.value);
                }
            } catch(e) {}

            try { newLayer.transform.scale.setValue(targetLayer.transform.scale.value); } catch(e) {}
            try { newLayer.transform.rotation.setValue(targetLayer.transform.rotation.value); } catch(e) {}
            try { newLayer.transform.opacity.setValue(targetLayer.transform.opacity.value); } catch(e) {}
            try { newLayer.transform.anchorPoint.setValue(targetLayer.transform.anchorPoint.value); } catch(e) {}

            // Place directly above original layer
            try {
                newLayer.moveBefore(targetLayer);
            } catch(e) {}

            // Hide original layer if requested
            if (hideOriginal) {
                try {
                    targetLayer.enabled = false;
                } catch(e) {}
            }
        }

        app.endUndoGroup();
        return JSON.stringify({ ok: true, name: newLayer.name, index: newLayer.index });
    } catch (e) {
        try { app.endUndoGroup(); } catch(ex) {}
        return _err("Failed to import cutout into AE: " + e.toString());
    }
}

// Replace selected image layer's PNG footage in-place (preserves Rig anchor, parent, Track Matte & keyframes!)
function kaycee_replaceLayerFootage(pngPath, targetLayerIndex) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("No active composition in After Effects.");

        var targetLayer = null;
        if (targetLayerIndex && targetLayerIndex >= 1 && targetLayerIndex <= comp.numLayers) {
            targetLayer = comp.layer(targetLayerIndex);
        } else if (comp.selectedLayers && comp.selectedLayers.length > 0) {
            targetLayer = comp.selectedLayers[0];
        }
        if (!targetLayer) return _err("Target layer not found in composition.");

        var pngFile = new File(pngPath);
        if (!pngFile.exists) return _err("Filled PNG file not found: " + pngPath);

        // If target is a FootageItem, replace footage cleanly in-place (or replaceSource with fresh Straight Alpha)
        if (targetLayer.source && (targetLayer.source instanceof FootageItem)) {
            app.beginUndoGroup("Kaycee Replace Layer Footage");

            var io = new ImportOptions(pngFile);
            var newFootage = app.project.importFile(io);
            try {
                if (newFootage && newFootage.mainSource && typeof AlphaMode !== "undefined") {
                    newFootage.mainSource.alphaMode = AlphaMode.STRAIGHT;
                }
            } catch (amErr) {}
            try {
                if (targetLayer.source.parentFolder) newFootage.parentFolder = targetLayer.source.parentFolder;
                newFootage.name = targetLayer.name + " (Filled)";
            } catch (fnErr) {}

            // replaceSource keeps position, anchor, scale, rotation, parent, Track Matte, & ALL keyframes intact!
            targetLayer.replaceSource(newFootage, false);

            // Turn off temporary AE Paint brush strokes on the layer so the clean filled image shows immediately
            try {
                var fx = targetLayer.property("ADBE Effect Parade");
                if (fx) {
                    for (var fi = 1; fi <= fx.numProperties; fi++) {
                        var eff = fx.property(fi);
                        if (eff && eff.matchName === "ADBE Paint") {
                            eff.enabled = false;
                        }
                    }
                }
            } catch (pfErr) {}

            app.endUndoGroup();
            return JSON.stringify({ ok: true, replaced: true, name: targetLayer.name, index: targetLayer.index });
        }

        // Fallback for Pre-Comp layers: import above as new layer
        return kaycee_importAndAddCutout(pngPath, targetLayerIndex, true, "Area Fill");
    } catch (e) {
        try { app.endUndoGroup(); } catch (ex) {}
        return _err("Failed to replace layer footage: " + e.toString());
    }
}

// ============================================================
// Auto Caption (Plain AE Text Layers + Per-Word Opacity Reveal)
// ============================================================
function _capParseJson(str) {
    if (typeof JSON !== "undefined" && typeof JSON.parse === "function") {
        return JSON.parse(str);
    }
    return eval("(" + str + ")");
}

function kaycee_generateCaptions(payloadFilePath) {
    try {
        var f = new File(payloadFilePath);
        if (!f.exists) return _err("Caption payload file not found: " + payloadFilePath);
        f.encoding = "UTF-8";
        if (!f.open("r")) return _err("Cannot open caption payload file.");
        var raw = f.read();
        f.close();

        var data = _capParseJson(raw);
        if (!data || !data.cues || data.cues.length === 0) {
            return _err("Caption payload contains no cues.");
        }

        // Resolve target composition (by compId or active comp)
        var comp = null;
        if (data.compId) {
            for (var ci = 1; ci <= app.project.numItems; ci++) {
                var item = app.project.item(ci);
                if ((item instanceof CompItem) && item.id === data.compId) {
                    comp = item;
                    break;
                }
            }
        }
        if (!comp) comp = kaycee_getComp();
        if (!comp) return _err("No active composition in After Effects.");

        var baseIn         = Number(data.baseInPoint) || 0;
        var fontSize       = Math.max(16, Math.min(300, Number(data.fontSize) || 72));
        var posY           = Math.max(5, Math.min(95, Number(data.posY) || 78));
        var allCaps        = (data.allCaps !== undefined) ? !!data.allCaps : false;
        var wordReveal     = (data.wordReveal !== undefined) ? !!data.wordReveal : true;
        var animateOpacity = (data.animateOpacity !== undefined) ? !!data.animateOpacity : true;
        var cues           = data.cues;
        var tagPrefix      = "[KayceeCaption]";

        app.beginUndoGroup("Kaycee Auto Captions");

        // Helpers to capture & restore complete TextDocument styling safely across AE 2020-2026+
        function _captureTextStyle(td) {
            var st = {
                fontObject: null, font: null, fontFamily: null,
                hasFill: true, fillColor: null,
                hasStroke: false, strokeColor: null, strokeWidth: 0, strokeOverFill: false,
                fauxBold: false, fauxItalic: false,
                tracking: null, horizontalScale: null, verticalScale: null
            };
            try { if (td.fontObject) st.fontObject = td.fontObject; } catch (e) {}
            try { if (td.font) st.font = String(td.font); } catch (e) {}
            try {
                if (st.fontObject && st.fontObject.familyName) st.fontFamily = String(st.fontObject.familyName);
                else if (td.fontFamily) st.fontFamily = String(td.fontFamily);
            } catch (e) {}
            try { st.hasFill = !!td.applyFill; if (st.hasFill) st.fillColor = td.fillColor; } catch (e) {}
            try { st.hasStroke = !!td.applyStroke; if (st.hasStroke) { st.strokeColor = td.strokeColor; st.strokeWidth = td.strokeWidth; } } catch (e) {}
            try { if (st.hasStroke) st.strokeOverFill = !!td.strokeOverFill; } catch (e) {}
            try { st.fauxBold = !!td.fauxBold; } catch (e) {}
            try { st.fauxItalic = !!td.fauxItalic; } catch (e) {}
            try { st.tracking = td.tracking; } catch (e) {}
            try { st.horizontalScale = td.horizontalScale; } catch (e) {}
            try { st.verticalScale = td.verticalScale; } catch (e) {}
            return st;
        }

        function _applyFontOnly(td, st) {
            if (!st) return;
            var applied = false;
            try {
                if (st.fontObject) {
                    td.fontObject = st.fontObject;
                    applied = true;
                }
            } catch (e) {}
            try {
                if (st.font && (!applied || td.font !== st.font)) {
                    td.font = st.font;
                }
            } catch (e) {}
            try { td.fauxBold = !!st.fauxBold; } catch (e) {}
            try { td.fauxItalic = !!st.fauxItalic; } catch (e) {}
        }

        function _applyFullStyle(td, st) {
            if (!st) return;
            _applyFontOnly(td, st);
            try {
                td.applyFill = !!st.hasFill;
                if (st.hasFill && st.fillColor) td.fillColor = st.fillColor;
            } catch (e) {}
            try {
                td.applyStroke = !!st.hasStroke;
                if (st.hasStroke && st.strokeColor) {
                    td.strokeColor = st.strokeColor;
                    td.strokeWidth = st.strokeWidth;
                    td.strokeOverFill = !!st.strokeOverFill;
                }
            } catch (e) {}
            try { if (st.tracking !== null && st.tracking !== undefined) td.tracking = st.tracking; } catch (e) {}
            try { if (st.horizontalScale !== null && st.horizontalScale > 0) td.horizontalScale = st.horizontalScale; } catch (e) {}
            try { if (st.verticalScale !== null && st.verticalScale > 0) td.verticalScale = st.verticalScale; } catch (e) {}
        }

        function _isDefaultFallbackFont(fontPs) {
            if (!fontPs) return true;
            var f = String(fontPs).toLowerCase();
            return (f === "myriadpro-regular" || f === "adobeclean-regular");
        }

        // Snapshot existing text layers in active comp BEFORE removing old captions (only used if addText() falls back to MyriadPro)
        var oldCapStyle = null;
        var compTextStyles = [];
        for (var sc = 1; sc <= comp.numLayers; sc++) {
            var scanLyr = comp.layer(sc);
            if (!(scanLyr instanceof TextLayer)) continue;
            try {
                var sProp = scanLyr.property("ADBE Text Properties").property("ADBE Text Document");
                if (!sProp) continue;
                var captured = _captureTextStyle(sProp.value);
                if (scanLyr.comment && scanLyr.comment.indexOf(tagPrefix) === 0) {
                    if (!oldCapStyle) oldCapStyle = captured;
                } else {
                    compTextStyles.push(captured);
                }
            } catch (e) {}
        }

        // Optionally remove previous Kaycee Auto Caption layers on Re-Apply
        if (data.replaceExisting) {
            for (var rm = comp.numLayers; rm >= 1; rm--) {
                var oldLyr = comp.layer(rm);
                if (oldLyr.comment && oldLyr.comment.indexOf(tagPrefix) === 0) {
                    try {
                        if (oldLyr.locked) oldLyr.locked = false;
                        oldLyr.remove();
                    } catch (e) {}
                }
            }
        }

        var centerAnchorExpr =
            "var r = sourceRectAtTime(time, false);\n" +
            "[r.left + r.width / 2, r.top + r.height / 2];";

        // Dynamic horizontal center per revealed word + locked vertical baseline from full phrase
        var centerRevealAnchorExpr =
            "var r = sourceRectAtTime(time, false);\n" +
            "var tRef = Math.max(inPoint, outPoint - 0.001);\n" +
            "var rf = sourceRectAtTime(tRef, false);\n" +
            "var cx = r.width > 0 ? (r.left + r.width / 2) : (rf.left + rf.width / 2);\n" +
            "var cy = rf.height > 0 ? (rf.top + rf.height / 2) : (r.top + r.height / 2);\n" +
            "[cx, cy];";

        // Shared ES3 expression helper: dynamically aligns word timestamps when user adds/edits/deletes words in AE
        var fitWordsHelperJs =
            "function _nw(s){return (''+s).toLowerCase().replace(/[^a-z0-9\\u00c0-\\u024f\\u3040-\\u30ff\\u4e00-\\u9fff\\uac00-\\ud7af]/g,'');}\n" +
            "function _fitW(toks,orig,w,tIn,tOut){\n" +
            "  var M=toks.length,N=w.length,safeOut=Math.max(tIn+0.08,tOut),i,j;\n" +
            "  if(M===0)return [];\n" +
            "  if(N===0){var u0=[],st0=(safeOut-tIn)/M;for(i=0;i<M;i++)u0.push([tIn+i*st0,tIn+(i+1)*st0]);return u0;}\n" +
            "  if(M===N)return w;\n" +
            "  var tn=[];for(i=0;i<M;i++)tn.push(_nw(toks[i]));\n" +
            "  var dp=[];for(i=0;i<=M;i++){dp[i]=[];for(j=0;j<=N;j++)dp[i][j]=0;}\n" +
            "  for(i=M-1;i>=0;i--){for(j=N-1;j>=0;j--){\n" +
            "    if(tn[i]&&tn[i]===orig[j])dp[i][j]=1+dp[i+1][j+1];\n" +
            "    else dp[i][j]=dp[i+1][j]>=dp[i][j+1]?dp[i+1][j]:dp[i][j+1];\n" +
            "  }}\n" +
            "  var match=[];for(i=0;i<M;i++)match.push(-1);\n" +
            "  i=0;j=0;var mc=0;\n" +
            "  while(i<M&&j<N){\n" +
            "    if(tn[i]&&tn[i]===orig[j]){match[i]=j;mc++;i++;j++;}\n" +
            "    else if(dp[i+1][j]>=dp[i][j+1])i++;else j++;\n" +
            "  }\n" +
            "  if(mc===0){var u1=[],st1=(safeOut-tIn)/M;for(i=0;i<M;i++)u1.push([tIn+i*st1,tIn+(i+1)*st1]);return u1;}\n" +
            "  var res=[];for(i=0;i<M;i++)res.push(match[i]>=0?[w[match[i]][0],w[match[i]][1]]:null);\n" +
            "  i=0;var minS=0.08;\n" +
            "  while(i<M){\n" +
            "    if(res[i]!==null){i++;continue;}\n" +
            "    var a=i;while(i<M&&res[i]===null)i++;var b=i-1,cnt=b-a+1;\n" +
            "    if(a===0&&b<M-1){\n" +
            "      var nextS=res[b+1][0];\n" +
            "      if(nextS-tIn>=cnt*minS){var spL=(nextS-tIn)/cnt;for(var k=0;k<cnt;k++)res[a+k]=[tIn+k*spL,tIn+(k+1)*spL];}\n" +
            "      else{\n" +
            "        var eI=b+1;while(eI+1<M&&res[eI+1]!==null&&(res[eI][1]-tIn)<(eI+1)*minS)eI++;\n" +
            "        var eT=(eI+1<M)?(res[eI+1]!==null?res[eI+1][0]:res[eI][1]):Math.max(res[eI][1],safeOut);\n" +
            "        var spL2=Math.max(0.02,(eT-tIn)/(eI+1));\n" +
            "        for(var k2=0;k2<=eI;k2++)res[k2]=[tIn+k2*spL2,tIn+(k2+1)*spL2];\n" +
            "      }\n" +
            "    }else if(a>0&&b===M-1){\n" +
            "      var prevE=res[a-1][1];\n" +
            "      if(safeOut-prevE>=cnt*minS){var spT=(safeOut-prevE)/cnt;for(var t=0;t<cnt;t++)res[a+t]=[prevE+t*spT,prevE+(t+1)*spT];}\n" +
            "      else{\n" +
            "        var sI=a-1;while(sI>0&&(safeOut-res[sI][0])<(M-sI)*minS)sI--;\n" +
            "        var sT=res[sI][0],nT=M-sI,spT2=Math.max(0.02,(safeOut-sT)/nT);\n" +
            "        for(var t2=0;t2<nT;t2++)res[sI+t2]=[sT+t2*spT2,sT+(t2+1)*spT2];\n" +
            "      }\n" +
            "    }else if(a>0&&b<M-1){\n" +
            "      var gS=res[a-1][1],gE=res[b+1][0];\n" +
            "      if(gE-gS>=cnt*minS){var spM=(gE-gS)/cnt;for(var m=0;m<cnt;m++)res[a+m]=[gS+m*spM,gS+(m+1)*spM];}\n" +
            "      else{\n" +
            "        var mS=res[a-1][0],mC=cnt+1,spM2=Math.max(0.02,(gE-mS)/mC);\n" +
            "        for(var m2=0;m2<mC;m2++)res[a-1+m2]=[mS+m2*spM2,mS+(m2+1)*spM2];\n" +
            "      }\n" +
            "    }\n" +
            "  }\n" +
            "  var ok=true;for(i=0;i<M;i++){if(!res[i]){ok=false;break;}if(i>0&&res[i][0]<=res[i-1][0]+0.005){ok=false;break;}}\n" +
            "  if(!ok){var uf=[],stf=(safeOut-tIn)/M;for(i=0;i<M;i++)uf.push([tIn+i*stf,tIn+(i+1)*stf]);return uf;}\n" +
            "  return res;\n" +
            "}\n";

        var createdCount = 0;
        var resolvedBatchStyle = null;
        var styleOverridden = false;

        // Build cues in reverse so cue #1 stays at top of stack cleanly
        for (var i = cues.length - 1; i >= 0; i--) {
            var cue = cues[i];
            if (!cue || !cue.text) continue;

            var cText = String(cue.text);
            var absStart = baseIn + (Number(cue.start) || 0);
            var absEnd   = Math.max(absStart + 0.08, baseIn + (Number(cue.end) || 0.2));

            // addText() inherits After Effects' active font, Character panel styling, & Preferences -> Labels (Text) color
            var txtLayer = comp.layers.addText(cText);
            txtLayer.name = "CAP " + (i + 1) + " · " + cText.substring(0, 22);
            txtLayer.comment = tagPrefix;

            // Resolve intended last-used font & style once on the first created layer so every cue matches cleanly
            var textProp = txtLayer.property("ADBE Text Properties").property("ADBE Text Document");
            var textDoc = textProp.value;

            if (!resolvedBatchStyle) {
                var nativeStyle = _captureTextStyle(textDoc);
                resolvedBatchStyle = nativeStyle;

                // Keep AE's native Character panel font untouched!
                // Only fall back to previous captions / comp text layers if addText() reverted to AE's factory default (MyriadPro-Regular)
                if (_isDefaultFallbackFont(nativeStyle.font)) {
                    var fallbackSrc = null;
                    if (oldCapStyle && !_isDefaultFallbackFont(oldCapStyle.font)) {
                        fallbackSrc = oldCapStyle;
                    } else {
                        for (var cf = 0; cf < compTextStyles.length; cf++) {
                            if (!_isDefaultFallbackFont(compTextStyles[cf].font)) {
                                fallbackSrc = compTextStyles[cf];
                                break;
                            }
                        }
                    }
                    if (fallbackSrc) {
                        resolvedBatchStyle = fallbackSrc;
                        styleOverridden = true;
                    }
                }
            }

            // Apply resolved font/style cleanly & clear stuck AE All Caps (TT) / Small Caps (Tt) when ALL CAPS is OFF
            if (styleOverridden) {
                _applyFullStyle(textDoc, resolvedBatchStyle);
            }
            if (!allCaps) {
                try {
                    if (typeof FontCapsOption !== "undefined") {
                        textDoc.fontCapsOption = FontCapsOption.FONT_NORMAL_CAPS;
                    }
                } catch (capsErr1) {}
                try {
                    if (typeof FontCapsOption !== "undefined" && typeof textDoc.characterRange === "function" && cText.length > 0) {
                        textDoc.characterRange(0, cText.length).fontCapsOption = FontCapsOption.FONT_NORMAL_CAPS;
                    }
                } catch (capsErr2) {}
            }
            textDoc.fontSize = fontSize;
            textDoc.justification = ParagraphJustification.CENTER_JUSTIFY;
            textProp.setValue(textDoc);

            // Verify after commit: if AE (< 24.0 or stubborn Character panel TT) still kept allCaps/smallCaps, resetCharStyle & restore FULL style including fontObject/fauxBold/fauxItalic
            if (!allCaps) {
                var checkDoc = textProp.value;
                var stillCaps = false;
                try { stillCaps = !!(checkDoc.allCaps || checkDoc.smallCaps); } catch (chkErr) {}
                if (stillCaps) {
                    var preResetStyle = resolvedBatchStyle || _captureTextStyle(checkDoc);
                    try {
                        checkDoc.resetCharStyle();
                        checkDoc.text = cText;
                    } catch (e) {}
                    _applyFullStyle(checkDoc, preResetStyle);
                    try { checkDoc.fontSize = fontSize; } catch (e) {}
                    try { checkDoc.justification = ParagraphJustification.CENTER_JUSTIFY; } catch (e) {}
                    try { textProp.setValue(checkDoc); } catch (e) {}
                }
            }

            // Timing
            txtLayer.startTime = absStart;
            txtLayer.inPoint   = absStart;
            txtLayer.outPoint  = absEnd;

            // Build shared word timestamp & normalized original-word tables when Word Reveal or Opacity Anim is enabled
            var words = cue.words || [];
            var tableJs = "[]";
            var origJs  = "[]";
            if ((wordReveal || animateOpacity) && words.length > 0) {
                var pairs = [];
                var origTokens = [];
                for (var wi = 0; wi < words.length; wi++) {
                    var ws = (baseIn + (Number(words[wi].start) || 0)).toFixed(3);
                    var we = (baseIn + (Number(words[wi].end) || 0)).toFixed(3);
                    pairs.push("[" + ws + "," + we + "]");
                    var normTok = String(words[wi].word || "").toLowerCase().replace(/[^a-z0-9\u00c0-\u024f\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g, "");
                    origTokens.push('"' + normTok + '"');
                }
                tableJs = "[" + pairs.join(",") + "]";
                origJs  = "[" + origTokens.join(",") + "]";
            }

            // Optional cumulative word-by-word centered reveal ("i" -> "i got" -> "i got my")
            if (wordReveal && words.length > 0) {
                try {
                    var revealExpr =
                        "var w = " + tableJs + ";\n" +
                        "var orig = " + origJs + ";\n" +
                        fitWordsHelperJs +
                        "var raw = ('' + value).replace(/^\\s+|\\s+$/g, '');\n" +
                        "var tokens = raw ? raw.split(/\\s+/) : [];\n" +
                        "var tw = _fitW(tokens, orig, w, inPoint, outPoint);\n" +
                        "var count = 0;\n" +
                        "for (var i = 0; i < tw.length; i++) {\n" +
                        "  if (time >= tw[i][0]) count = i + 1;\n" +
                        "  else break;\n" +
                        "}\n" +
                        "if (count <= 0 && tokens.length > 0) count = 1;\n" +
                        "tokens.slice(0, count).join(' ');";
                    textProp.expression = revealExpr;
                } catch (revErr) {}
            }

            // Auto-center anchor & lower-third / custom Y position
            try {
                txtLayer.transform.anchorPoint.expression = (wordReveal && words.length > 0)
                    ? centerRevealAnchorExpr
                    : centerAnchorExpr;
            } catch (e) {}
            txtLayer.transform.position.setValue([comp.width / 2, comp.height * (posY / 100)]);

            // Optional per-word opacity fade-in animation (works with Word Reveal ON or OFF & manual AE edits)
            if (animateOpacity && words.length > 0) {
                try {
                    var anims = txtLayer.property("ADBE Text Properties").property("ADBE Text Animators");
                    var anim  = anims.addProperty("ADBE Text Animator");
                    anim.name = "Word Opacity";

                    var aProps = anim.property("ADBE Text Animator Properties");
                    var opP    = aProps.addProperty("ADBE Text Opacity");
                    opP.setValue(0);

                    var sel = anim.property("ADBE Text Selectors").addProperty("ADBE Text Selector");
                    var adv = sel.property("ADBE Text Range Advanced");
                    adv.property("ADBE Text Range Units").setValue(2); // 2 = Index
                    adv.property("ADBE Text Range Type2").setValue(3); // 3 = Words

                    var startExpr =
                        "var w = " + tableJs + ";\n" +
                        "var orig = " + origJs + ";\n" +
                        fitWordsHelperJs +
                        "var tRef = Math.max(inPoint, outPoint - 0.001);\n" +
                        "var fullTxt = ('' + text.sourceText.valueAtTime(tRef)).replace(/^\\s+|\\s+$/g, '');\n" +
                        "var tokens = fullTxt ? fullTxt.split(/\\s+/) : [];\n" +
                        "var tw = _fitW(tokens, orig, w, inPoint, outPoint);\n" +
                        "var pos = 0;\n" +
                        "for (var i = 0; i < tw.length; i++) {\n" +
                        "  var st = tw[i][0];\n" +
                        "  var nextSt = (i + 1 < tw.length) ? tw[i + 1][0] : Math.max(st + 0.06, tw[i][1]);\n" +
                        "  var dur = Math.min(0.12, Math.max(0.02, (nextSt - st) * 0.75));\n" +
                        "  if (time < st) break;\n" +
                        "  var p = Math.min(1, (time - st) / dur);\n" +
                        "  pos = i + p;\n" +
                        "}\n" +
                        "pos;";

                    var endExpr =
                        "var srcTxt = ('' + text.sourceText).replace(/^\\s+|\\s+$/g, '');\n" +
                        "Math.max(1, srcTxt ? srcTxt.split(/\\s+/).length : 1);";

                    sel.property("ADBE Text Index Start").expression = startExpr;
                    sel.property("ADBE Text Index End").expression   = endExpr;
                } catch (animErr) {}
            }

            createdCount++;
        }

        app.endUndoGroup();
        return JSON.stringify({ ok: true, count: createdCount });
    } catch (e) {
        try { app.endUndoGroup(); } catch (ex) {}
        return _err("Auto Caption generation failed: " + e.toString());
    }
}

// ============================================================
// Live2D / 2.5D Layer Rig Importer (Full-Canvas PNGs + Auto-Hierarchy)
// ============================================================
function kaycee_importRigLayers(payloadFilePath) {
    try {
        var f = new File(payloadFilePath);
        if (!f.exists) return _err("Rig payload file not found: " + payloadFilePath);
        f.encoding = "UTF-8";
        if (!f.open("r")) return _err("Cannot open rig payload file.");
        var raw = f.read();
        f.close();

        var data = _capParseJson(raw);
        if (!data || !data.layers || data.layers.length === 0) {
            return _err("Rig payload contains no layers.");
        }

        var parentComp = null;
        if (data.compId) {
            for (var pci = 1; pci <= app.project.numItems; pci++) {
                var pcItem = app.project.item(pci);
                if ((pcItem instanceof CompItem) && pcItem.id === data.compId) {
                    parentComp = pcItem;
                    break;
                }
            }
        }
        if (!parentComp) parentComp = kaycee_getComp();
        var rigW = Math.max(64, Math.round(Number(data.width) || (parentComp ? parentComp.width : 1080)));
        var rigH = Math.max(64, Math.round(Number(data.height) || (parentComp ? parentComp.height : 1080)));
        var rigFps = parentComp ? parentComp.frameRate : 30;
        var rigDur = parentComp ? parentComp.duration : 10;
        var baseName = String(data.sourceName || "Character").replace(/\.[^.]+$/, "");
        var compName = "Rig · " + baseName;

        app.beginUndoGroup("Kaycee Layer Rig Import");

        var folder = null;
        try {
            folder = app.project.items.addFolder(compName);
        } catch (fe) {}

        var rigComp = app.project.items.addComp(compName, rigW, rigH, 1, rigDur, rigFps);
        try { if (folder) rigComp.parentFolder = folder; } catch (fe2) {}

        var layerById = {};
        var importedCount = 0;

        // 0. Optional locked & hidden Original Reference Guide layer at the very bottom (like Lazer Parts)
        if (data.sourceFile) {
            try {
                var srcGuideFile = new File(data.sourceFile);
                if (srcGuideFile.exists) {
                    var guideIo = new ImportOptions(srcGuideFile);
                    var guideFootage = app.project.importFile(guideIo);
                    try {
                        if (folder) guideFootage.parentFolder = folder;
                        guideFootage.name = "Original - reference";
                    } catch (gfe) {}
                    var guideLyr = rigComp.layers.add(guideFootage);
                    guideLyr.name = "Original - reference";
                    var gw = guideFootage.width || rigW;
                    var gh = guideFootage.height || rigH;
                    var gScale = Math.min(rigW / gw, rigH / gh) * 100.0;
                    try {
                        guideLyr.transform.position.setValue([rigW * 0.5, rigH * 0.5]);
                        guideLyr.transform.scale.setValue([gScale, gScale]);
                        guideLyr.enabled = false;
                        guideLyr.locked = true;
                    } catch (gte) {}
                }
            } catch (guideErr) {}
        }

        // Import layers in Z-order (inherits AE Preferences -> Labels -> Still [Lavender])
        for (var i = 0; i < data.layers.length; i++) {
            var info = data.layers[i];
            if (!info || !info.file) continue;
            var pngFile = new File(info.file);
            if (!pngFile.exists) continue;

            var io = new ImportOptions(pngFile);
            var footage = app.project.importFile(io);
            try {
                if (footage && footage.mainSource && typeof AlphaMode !== "undefined") {
                    footage.mainSource.alphaMode = AlphaMode.STRAIGHT;
                }
            } catch (amErr2) {}
            try {
                if (folder) footage.parentFolder = folder;
                footage.name = info.name || info.id;
            } catch (fe3) {}

            var lyr = rigComp.layers.add(footage);
            lyr.name = info.name || info.id;

            // Support both cropped bounding-box PNGs (ComfyUI See-through) and full-canvas PNGs
            var hasBox = (info.left !== undefined && info.top !== undefined);
            var fw = footage.width || rigW;
            var fh = footage.height || rigH;

            var fracX = 0.5;
            var fracY = 0.5;
            if (info.anchor && info.anchor.length === 2) {
                fracX = Number(info.anchor[0]);
                fracY = Number(info.anchor[1]);
            }

            if (hasBox) {
                var boxLeft = Number(info.left) || 0;
                var boxTop  = Number(info.top)  || 0;
                var ax = fw * fracX;
                var ay = fh * fracY;
                try {
                    lyr.transform.anchorPoint.setValue([ax, ay]);
                    lyr.transform.position.setValue([boxLeft + ax, boxTop + ay]);
                } catch (aeBox) {}
            } else {
                var axFull = rigW * fracX;
                var ayFull = rigH * fracY;
                try {
                    lyr.transform.anchorPoint.setValue([axFull, ayFull]);
                    lyr.transform.position.setValue([axFull, ayFull]);
                } catch (ae) {}
            }

            layerById[info.id] = lyr;
            importedCount++;
        }

        // Auto-apply Alpha Track Matte for Iris -> Eyewhite (keeps sclera visible while clipping moving pupils!)
        if (data.applyEyeMattes !== false) {
            var mattePairs = [
                ["irides-l", "eyewhite-l"],
                ["irides-r", "eyewhite-r"],
                ["irides",   "eyewhite"]
            ];
            for (var mp = 0; mp < mattePairs.length; mp++) {
                var irisLyr = layerById[mattePairs[mp][0]];
                var scleraLyr = layerById[mattePairs[mp][1]];
                if (irisLyr && scleraLyr && typeof irisLyr.setTrackMatte === "function" && typeof TrackMatteType !== "undefined") {
                    try {
                        irisLyr.setTrackMatte(scleraLyr, TrackMatteType.ALPHA);
                        scleraLyr.enabled = true; // Keep white sclera visible beneath the matted iris!
                    } catch (tmErr) {}
                }
            }
        }

        // Wire parent-child hierarchy after all layers exist
        for (var p = 0; p < data.layers.length; p++) {
            var childInfo = data.layers[p];
            if (!childInfo || !childInfo.parent) continue;
            var childLyr = layerById[childInfo.id];
            var parLyr = layerById[childInfo.parent];
            if (childLyr && parLyr && childLyr !== parLyr) {
                try { childLyr.parent = parLyr; } catch (pe) {}
            }
        }

        // Optional Live 2.5D Idle null rig (supports both See-through tags and legacy IDs)
        if (data.addIdleRig && importedCount > 0) {
            try {
                var ctrl = rigComp.layers.addNull();
                ctrl.name = "Live2.5D Controls";

                function _addRigSlider(lbl, val) {
                    var fx = ctrl.property("ADBE Effect Parade").addProperty("ADBE Slider Control");
                    fx.name = lbl;
                    fx.property("ADBE Slider Control-0001").setValue(val);
                }
                _addRigSlider("Breath Amount", 1.2);
                _addRigSlider("Breath Speed", 0.28);
                _addRigSlider("Head Sway", 1.1);
                _addRigSlider("Hair Sway", 2.2);

                var breathIds = ["topwear", "body"];
                for (var bi = 0; bi < breathIds.length; bi++) {
                    var bLyr = layerById[breathIds[bi]];
                    if (bLyr) {
                        bLyr.transform.scale.expression =
                            'var c = thisComp.layer("Live2.5D Controls");\n' +
                            'var b = Math.sin(time * c.effect("Breath Speed")("Slider") * Math.PI * 2) * c.effect("Breath Amount")("Slider");\n' +
                            '[value[0] + b * 0.4, value[1] + b];';
                    }
                }

                var headIds = ["head", "face", "head_face"];
                for (var hdi = 0; hdi < headIds.length; hdi++) {
                    var hLyr = layerById[headIds[hdi]];
                    if (hLyr) {
                        hLyr.transform.rotation.expression =
                            'var c = thisComp.layer("Live2.5D Controls");\n' +
                            'Math.sin(time * c.effect("Breath Speed")("Slider") * Math.PI * 2 - 0.8) * c.effect("Head Sway")("Slider");';
                        break;
                    }
                }

                var hairExprs = [
                    { id: "hairb",       ph: "0.4", mul: "0.7" },
                    { id: "back hair",   ph: "0.4", mul: "0.7" },
                    { id: "back_hair",   ph: "0.4", mul: "0.7" },
                    { id: "hairf",       ph: "0.9", mul: "0.65" },
                    { id: "front hair",  ph: "0.9", mul: "0.65" },
                    { id: "front_bangs", ph: "0.9", mul: "0.65" },
                    { id: "hair",        ph: "0.7", mul: "0.7" },
                    { id: "sidelock_L",  ph: "1.2", mul: "1.1" },
                    { id: "sidelock_R",  ph: "1.8", mul: "1.1" }
                ];
                for (var hi = 0; hi < hairExprs.length; hi++) {
                    var he = hairExprs[hi];
                    if (layerById[he.id]) {
                        layerById[he.id].transform.rotation.expression =
                            'var c = thisComp.layer("Live2.5D Controls");\n' +
                            'Math.sin(time * c.effect("Breath Speed")("Slider") * Math.PI * 2 + ' + he.ph + ') * (c.effect("Hair Sway")("Slider") * ' + he.mul + ');';
                    }
                }
            } catch (idleErr) {}
        }

        // Add the new Rig Pre-Comp into active comp and open it so user can jump straight to Puppet Tool
        if (parentComp) {
            try {
                // Capture source layer reference BEFORE adding rigLayer (which shifts indices by +1)
                var srcLyr = null;
                if (data.targetLayerIndex && data.targetLayerIndex >= 1 && data.targetLayerIndex <= parentComp.numLayers) {
                    srcLyr = parentComp.layer(data.targetLayerIndex);
                }
                var rigLayer = parentComp.layers.add(rigComp);
                rigLayer.name = compName;
                if (srcLyr && srcLyr !== rigLayer) {
                    rigLayer.startTime = srcLyr.startTime;
                    rigLayer.inPoint = srcLyr.inPoint;
                    rigLayer.outPoint = srcLyr.outPoint;
                    try { rigLayer.transform.position.setValue(srcLyr.transform.position.value); } catch (e) {}
                    try { rigLayer.transform.scale.setValue(srcLyr.transform.scale.value); } catch (e) {}
                    try { rigLayer.moveBefore(srcLyr); } catch (e) {}
                }
            } catch (pcErr) {}
        }

        try { rigComp.openInViewer(); } catch (ovErr) {}

        app.endUndoGroup();
        return JSON.stringify({ ok: true, count: importedCount, compName: compName });
    } catch (e) {
        try { app.endUndoGroup(); } catch (ex) {}
        return _err("Layer Rig import failed: " + e.toString());
    }
}

// ── Import Snip / Clipboard Image directly to Active Comp Timeline ────
function kaycee_importSnipImage(imagePath, layerLabel) {
    try {
        var comp = kaycee_getComp();
        if (!comp) return _err("Buka atau pilih Composition di After Effects terlebih dahulu.");

        var imgFile = new File(imagePath);
        if (!imgFile.exists) return _err("File snip tidak ditemukan di disk: " + imagePath);

        app.beginUndoGroup("Kaycee Snip / Paste Image");

        var importOpts = new ImportOptions(imgFile);
        var footage = app.project.importFile(importOpts);
        if (!footage) {
            app.endUndoGroup();
            return _err("After Effects gagal meng-import file snip.");
        }

        // Preserve straight alpha cleanly on PNG captures
        try {
            if (footage.mainSource && footage.mainSource.hasAlpha) {
                footage.mainSource.alphaMode = AlphaMode.STRAIGHT;
            }
        } catch (amErr) {}

        // Organize into a neat "Kaycee Snips" folder in Project Panel
        var snipFolder = null;
        for (var i = 1; i <= app.project.numItems; i++) {
            var it = app.project.item(i);
            if (it instanceof FolderItem && it.name === "Kaycee Snips") {
                snipFolder = it;
                break;
            }
        }
        if (!snipFolder) {
            snipFolder = app.project.items.addFolder("Kaycee Snips");
        }
        try { footage.parentFolder = snipFolder; } catch (pfErr) {}

        var topSelected = (comp.selectedLayers && comp.selectedLayers.length > 0) ? comp.selectedLayers[0] : null;
        var newLayer = comp.layers.add(footage);
        if (layerLabel && String(layerLabel).length > 0) {
            newLayer.name = String(layerLabel);
        }

        // Place starting at current playhead time so it lands right where the user is editing
        newLayer.startTime = comp.time;
        newLayer.inPoint = comp.time;

        if (topSelected && topSelected !== newLayer) {
            try { newLayer.moveBefore(topSelected); } catch (mvErr) {}
        }

        // Scale down neatly ONLY if snip is larger than the comp; keep 100% if smaller
        try {
            var sw = footage.width || 0;
            var sh = footage.height || 0;
            if (sw > 0 && sh > 0 && (sw > comp.width || sh > comp.height)) {
                var fitScale = Math.min(comp.width / sw, comp.height / sh) * 100;
                newLayer.transform.scale.setValue([fitScale, fitScale]);
            }
            newLayer.transform.position.setValue([comp.width / 2, comp.height / 2]);
        } catch (trErr) {}

        // Select the newly pasted layer cleanly
        try {
            for (var li = 1; li <= comp.numLayers; li++) {
                comp.layer(li).selected = false;
            }
            newLayer.selected = true;
        } catch (selErr) {}

        app.endUndoGroup();
        return JSON.stringify({
            ok: true,
            name: newLayer.name,
            width: footage.width || 0,
            height: footage.height || 0
        });
    } catch (e) {
        try { app.endUndoGroup(); } catch (ex) {}
        return _err("Import Snip failed: " + e.toString());
    }
}

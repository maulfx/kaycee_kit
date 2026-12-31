"""
Kaycee Kit — clean_bubble.py
AI Speech Bubble & Text Remover for Manhwa / Manga / Anime Panels:
  - Uses Gemini Image Editing API (gemini-2.5-flash-image) via existing config.local.json key
    (supports both Vertex Express AQ. and AI Studio AIza... endpoints with auto-fallback).
  - Style A (clean panel preservation): erases speech bubbles, tails, and dialogue text while
    reconstructing covered clothes, hands, skin, lineart, and keeping original black panel borders
    straight and clean (no unwanted outpainting into margins).
  - Pixel-Safe Mask Blending:
      * If user drew AE Brush/Mask strokes (--mask), blends ONLY the brushed/masked area onto
        the crisp original image.
      * Otherwise (Auto mode), automatically isolates the speech bubble / text change regions
        (and refines boundaries) so 100% of untouched artwork keeps exact original source pixels.
  - Sub-pixel Phase-Correlation alignment removes any 1-3px shift returned by image generation.
"""

import argparse
import base64
import io
import json
import os
import sys
import urllib.error
import urllib.request
import numpy as np
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = None


def _progress(pct: int, msg: str):
    print(f"[PROGRESS:{pct}] {msg}", flush=True)


def _encode_png_or_jpeg_b64(img: Image.Image, max_side: int = 1536):
    """Resize down only if huge to keep API fast, returning (b64_str, mime_type)."""
    w, h = img.size
    work = img.convert("RGB")
    if max(w, h) > max_side:
        scale = float(max_side) / float(max(w, h))
        nw = max(64, int(round(w * scale)))
        nh = max(64, int(round(h * scale)))
        work = work.resize((nw, nh), Image.Resampling.LANCZOS)
    buf = io.BytesIO()
    work.save(buf, format="PNG", compress_level=1)
    return base64.b64encode(buf.getvalue()).decode("ascii"), "image/png"


def _build_ae_mask_from_json(mask_json_path: str, width: int, height: int):
    """Reuse fill_mask.py's exact AE Brush & Mask rasterizer if a mask JSON is provided."""
    if not mask_json_path or not os.path.isfile(mask_json_path):
        return None
    try:
        script_dir = os.path.dirname(os.path.abspath(__file__))
        if script_dir not in sys.path:
            sys.path.insert(0, script_dir)
        import fill_mask
        with open(mask_json_path, "r", encoding="utf-8") as f:
            payload = json.load(f)
        masks = payload.get("masks") if isinstance(payload, dict) else payload
        if not masks:
            return None
        res = fill_mask.rasterize_ae_masks(masks, width, height)
        m = res[0] if isinstance(res, tuple) else res
        if m is not None and np.any(m > 0):
            return (m > 0).astype(np.uint8) * 255
    except Exception:
        pass
    return None


def _make_marked_guide_image(orig_rgb: np.ndarray, mask_u8: np.ndarray) -> Image.Image:
    """Create a clear translucent red highlight overlay so Gemini knows the exact target area."""
    vis = orig_rgb.astype(np.float32).copy()
    m = mask_u8 > 0
    vis[m] = vis[m] * 0.45 + np.array([255.0, 40.0, 60.0], dtype=np.float32) * 0.55
    return Image.fromarray(np.clip(np.round(vis), 0, 255).astype(np.uint8), mode="RGB")


def _extract_image_from_gemini_response(data: dict):
    """Extract inline image bytes from a Gemini generateContent JSON response."""
    candidates = data.get("candidates") or []
    for cand in candidates:
        content = cand.get("content") or {}
        parts = content.get("parts") or []
        for part in parts:
            inline = part.get("inlineData") or part.get("inline_data")
            if isinstance(inline, dict) and inline.get("data"):
                raw = base64.b64decode(inline["data"])
                with Image.open(io.BytesIO(raw)) as im:
                    return im.convert("RGB").copy()
    return None


def call_gemini_clean_bubble(api_key: str, orig_pil: Image.Image, guide_pil=None):
    """
    Call Gemini Image Editing (gemini-2.5-flash-image) to erase speech bubbles/text and reconstruct
    covered artwork cleanly while preserving exact framing and black panel borders.
    """
    api_key = (api_key or "").strip()
    if not api_key:
        return None, "API key Gemini kosong."

    orig_b64, orig_mime = _encode_png_or_jpeg_b64(orig_pil, max_side=1536)

    if guide_pil is not None:
        guide_b64, guide_mime = _encode_png_or_jpeg_b64(guide_pil, max_side=1536)
        prompt = (
            "You are a professional manga/manhwa redrawer and cleaner.\n"
            "IMAGE 1 is the original panel. IMAGE 2 highlights in red the EXACT speech bubble / text / region to erase.\n"
            "Return ONE clean edited version of IMAGE 1 with ONLY the red-highlighted speech bubble, its black border, "
            "its tail, and its text completely removed.\n"
            "Rules:\n"
            "1. Seamlessly reconstruct the hidden clothing, blazer folds, hands, skin, hair, and background artwork "
            "matching the exact anime/manhwa lineart thickness, shading, and colors of IMAGE 1.\n"
            "2. Keep the exact framing, composition, aspect ratio, and solid black/white panel margins of IMAGE 1 intact. "
            "Where the speech bubble crosses a black panel border, restore the crisp straight panel edge and pure solid black margin "
            "(do NOT outpaint or extend artwork into existing black margins).\n"
            "3. Leave every pixel outside the highlighted region completely unchanged."
        )
        parts = [
            {"text": prompt},
            {"inlineData": {"mimeType": orig_mime, "data": orig_b64}},
            {"inlineData": {"mimeType": guide_mime, "data": guide_b64}},
        ]
    else:
        prompt = (
            "You are a professional manga/manhwa redrawer and cleaner.\n"
            "Remove ALL speech bubbles, dialogue balloons, bubble outlines, bubble tails, text boxes, and dialogue text/subtitles "
            "from this manhwa/manga/anime panel.\n"
            "Rules:\n"
            "1. Seamlessly redraw and reconstruct the hidden clothing, blazer/dress folds, hands, skin, hair, and background artwork "
            "behind every removed speech bubble, matching the exact anime/manhwa lineart, colors, lighting, and texture of the original.\n"
            "2. Preserve the EXACT original framing, aspect ratio, and any solid black or white panel borders/margins. "
            "Where a speech bubble overlaps both the artwork and a black panel border, restore the clean straight panel edge and pure solid black border "
            "(do NOT extend or outpaint artwork into existing solid black panel margins).\n"
            "3. Keep every person, face, hand, hair, and detail outside the speech bubbles 100% identical to the original image."
        )
        parts = [
            {"text": prompt},
            {"inlineData": {"mimeType": orig_mime, "data": orig_b64}},
        ]

    body_bytes = json.dumps({
        "contents": [{"role": "user", "parts": parts}],
        "generationConfig": {
            "temperature": 0.2,
            "responseModalities": ["TEXT", "IMAGE"],
        },
    }).encode("utf-8")

    # Try live Gemini 3 (Nano Banana 2 / Pro) image-editing models first, then 2.5 fallbacks
    models_to_try = [
        "gemini-3.1-flash-image",
        "gemini-3.1-flash-image-preview",
        "gemini-3-flash-image",
        "gemini-3-pro-image",
        "gemini-2.5-flash-image",
        "gemini-2.5-flash-image-preview",
    ]
    endpoints = []
    for mdl in models_to_try:
        v_ep = f"https://aiplatform.googleapis.com/v1/publishers/google/models/{mdl}:generateContent?key={api_key}"
        s_ep = f"https://generativelanguage.googleapis.com/v1beta/models/{mdl}:generateContent?key={api_key}"
        if api_key.startswith("AQ."):
            endpoints.extend([(mdl, v_ep), (mdl, s_ep)])
        else:
            endpoints.extend([(mdl, s_ep), (mdl, v_ep)])

    errors = []
    for mdl, ep in endpoints:
        try:
            req = urllib.request.Request(
                ep,
                data=body_bytes,
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=65) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            img = _extract_image_from_gemini_response(data)
            if img is not None:
                return img, f"ok ({mdl})"
            errors.append(f"{mdl}: no image in response")
        except urllib.error.HTTPError as he:
            try:
                err_body = he.read().decode("utf-8", errors="ignore")[:220]
            except Exception:
                err_body = ""
            errors.append(f"{mdl} HTTP {he.code}: {err_body}")
            continue
        except Exception as ex:
            errors.append(f"{mdl}: {ex}")
            continue

    return None, " | ".join(errors[:4]) or "Gemini image edit failed"


def _align_edited_to_orig(orig_rgb: np.ndarray, edited_rgb: np.ndarray, mask_u8: np.ndarray = None) -> np.ndarray:
    """Correct tiny sub-pixel / 1-4px translation shifts using phase correlation on untouched pixels."""
    try:
        import cv2
        h, w = orig_rgb.shape[:2]
        o_gray = cv2.cvtColor(orig_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)
        e_gray = cv2.cvtColor(edited_rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)

        if mask_u8 is not None and np.any(mask_u8 > 0):
            keep = (mask_u8 == 0).astype(np.float32)
            o_gray = o_gray * keep
            e_gray = e_gray * keep

        # Hanning window avoids border artifacts
        win = cv2.createHanningWindow((w, h), cv2.CV_32F)
        (dx, dy), response = cv2.phaseCorrelate(e_gray * win, o_gray * win)
        if response > 0.15 and (abs(dx) > 0.25 or abs(dy) > 0.25) and abs(dx) <= 10.0 and abs(dy) <= 10.0:
            M = np.float32([[1, 0, dx], [0, 1, dy]])
            return cv2.warpAffine(
                edited_rgb, M, (w, h),
                flags=cv2.INTER_LANCZOS4,
                borderMode=cv2.BORDER_REPLICATE,
            )
    except Exception:
        pass
    return edited_rgb


def _auto_detect_changed_bubble_mask(orig_rgb: np.ndarray, edited_rgb: np.ndarray) -> np.ndarray:
    """
    Isolate ONLY the speech bubbles, outlines, tails, and text that Gemini erased so 100% of
    untouched artwork retains crisp original source pixels!
    """
    h, w = orig_rgb.shape[:2]
    abs_diff = np.abs(orig_rgb.astype(np.float32) - edited_rgb.astype(np.float32))
    mean_diff = np.mean(abs_diff, axis=2)
    max_diff = np.max(abs_diff, axis=2)

    # Strong differences correspond to erased speech bubbles, black bubble outlines, tails & text
    raw = ((mean_diff > 15.0) | (max_diff > 24.0)).astype(np.uint8) * 255

    try:
        import cv2
        # Close small gaps inside bubble text/outline, then remove tiny compression speckles
        k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13))
        closed = cv2.morphologyEx(raw, cv2.MORPH_CLOSE, k_close)
        k_open = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
        cleaned = cv2.morphologyEx(closed, cv2.MORPH_OPEN, k_open)

        min_area = max(120, int(round(h * w * 0.0005)))
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(cleaned, connectivity=8)
        kept = np.zeros((h, w), dtype=np.uint8)
        for lbl in range(1, num_labels):
            area = int(stats[lbl, cv2.CC_STAT_AREA])
            if area >= min_area:
                kept[labels == lbl] = 255

        if np.any(kept):
            k_dil = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13))
            return cv2.dilate(kept, k_dil, iterations=1)
    except Exception:
        pass

    return raw


def _color_match_seam(orig_rgb: np.ndarray, edited_rgb: np.ndarray, mask_u8: np.ndarray) -> np.ndarray:
    """Gently match local brightness/tint around the bubble ring so the blend seam is invisible."""
    try:
        import cv2
        k_ring = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (19, 19))
        dil = cv2.dilate(mask_u8, k_ring, iterations=1)
        ring = (dil > 0) & (mask_u8 == 0)
        if int(np.count_nonzero(ring)) < 80:
            return edited_rgb
        o_ring = orig_rgb[ring].astype(np.float32)
        e_ring = edited_rgb[ring].astype(np.float32)
        bias = np.median(o_ring - e_ring, axis=0)
        # Only apply subtle bias correction (<= 14 RGB) to avoid color distortion
        bias = np.clip(bias, -14.0, 14.0)
        out = edited_rgb.astype(np.float32) + bias[None, None, :]
        return np.clip(np.round(out), 0, 255).astype(np.uint8)
    except Exception:
        return edited_rgb


def _blend_with_feather(orig_rgb: np.ndarray, edited_rgb: np.ndarray, mask_u8: np.ndarray, feather_px: int = 7) -> np.ndarray:
    """Feather-blend edited_rgb into orig_rgb strictly inside mask_u8."""
    try:
        import cv2
        k = feather_px * 2 + 1
        alpha = cv2.GaussianBlur(mask_u8.astype(np.float32) / 255.0, (k, k), feather_px * 0.45)
        alpha = np.clip(alpha, 0.0, 1.0)
    except Exception:
        alpha = (mask_u8.astype(np.float32) / 255.0)
    blended = orig_rgb.astype(np.float32) * (1.0 - alpha[:, :, None]) + edited_rgb.astype(np.float32) * alpha[:, :, None]
    return np.clip(np.round(blended), 0, 255).astype(np.uint8)


def _local_inpaint_fallback(orig_rgb: np.ndarray, mask_u8: np.ndarray) -> np.ndarray:
    """
    Clean local fallback when Gemini Image Edit is unavailable:
    Fills bubble interior + black text holes, dilates past the black bubble outline (preventing
    dark radial cone smears!), and runs multi-scale pyramid inpainting.
    """
    import cv2
    h, w = orig_rgb.shape[:2]
    outline_pad = max(9, min(18, int(round(min(h, w) * 0.016))))

    if mask_u8 is None or not np.any(mask_u8 > 0):
        hsv = cv2.cvtColor(orig_rgb, cv2.COLOR_RGB2HSV)
        gray = cv2.cvtColor(orig_rgb, cv2.COLOR_RGB2GRAY)
        # Speech bubbles are bright & low-saturation (white/off-white)
        bright = ((gray > 225) & (hsv[:, :, 1] < 38)).astype(np.uint8) * 255
        k_close = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (15, 15))
        closed = cv2.morphologyEx(bright, cv2.MORPH_CLOSE, k_close)

        # Fill interior holes (black dialogue text inside white speech bubble) & filter tiny highlights
        min_bubble_area = max(450, int(round(h * w * 0.0025)))
        contours, _ = cv2.findContours(closed, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
        filled = np.zeros((h, w), dtype=np.uint8)
        for cnt in contours:
            if cv2.contourArea(cnt) >= min_bubble_area:
                cv2.drawContours(filled, [cnt], -1, 255, thickness=cv2.FILLED)
        mask_u8 = filled

    if not np.any(mask_u8 > 0):
        return orig_rgb

    # Dilate generously past the black bubble border & tail so border pixels are NOT pulled inward!
    k_dil = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (outline_pad * 2 + 1, outline_pad * 2 + 1))
    full_mask = cv2.dilate(mask_u8, k_dil, iterations=1)

    bgr = cv2.cvtColor(orig_rgb, cv2.COLOR_RGB2BGR)
    # Multi-scale coarse-to-fine inpainting avoids radial cone artifacts on large bubbles
    if max(h, w) >= 512:
        sw, sh = max(64, w // 2), max(64, h // 2)
        small_bgr = cv2.resize(bgr, (sw, sh), interpolation=cv2.INTER_AREA)
        small_m = (cv2.resize(full_mask, (sw, sh), interpolation=cv2.INTER_NEAREST) > 0).astype(np.uint8) * 255
        coarse = cv2.inpaint(small_bgr, small_m, 9, cv2.INPAINT_TELEA)
        coarse_up = cv2.resize(coarse, (w, h), interpolation=cv2.INTER_LINEAR)
        # Seed interior with coarse smooth fill, then refine border with fine NS+Telea
        seeded = bgr.copy()
        seeded[full_mask > 0] = coarse_up[full_mask > 0]
        k_erode = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (7, 7))
        border_band = cv2.subtract(full_mask, cv2.erode(full_mask, k_erode, iterations=1))
        r1 = cv2.inpaint(seeded, border_band, 5, cv2.INPAINT_TELEA)
        r2 = cv2.inpaint(seeded, border_band, 5, cv2.INPAINT_NS)
        mix = cv2.addWeighted(r1, 0.55, r2, 0.45, 0)
        return cv2.cvtColor(mix, cv2.COLOR_BGR2RGB)

    r1 = cv2.inpaint(bgr, full_mask, 9, cv2.INPAINT_TELEA)
    r2 = cv2.inpaint(bgr, full_mask, 9, cv2.INPAINT_NS)
    mix = cv2.addWeighted(r1, 0.55, r2, 0.45, 0)
    return cv2.cvtColor(mix, cv2.COLOR_BGR2RGB)


def main():
    parser = argparse.ArgumentParser(description="Clean manhwa/anime speech bubbles using Gemini Image Edit")
    parser.add_argument("-i", "--input", required=True, help="Source image path")
    parser.add_argument("-o", "--output", required=True, help="Output PNG path")
    parser.add_argument("-m", "--mask", default="", help="Optional AE Brush/Mask JSON path")
    parser.add_argument("--api-key", default="", help="Gemini API key")
    args = parser.parse_args()

    if not os.path.isfile(args.input):
        print(json.dumps({"ok": False, "error": f"Input image not found: {args.input}"}))
        sys.exit(1)

    _progress(12, "Loading panel image...")
    with Image.open(args.input) as raw:
        img = ImageOps.exif_transpose(raw)
        has_alpha = (img.mode == "RGBA")
        orig_rgba = np.asarray(img.convert("RGBA"), dtype=np.uint8)
        orig_rgb = orig_rgba[:, :, :3]
        orig_a = orig_rgba[:, :, 3]
        orig_pil = Image.fromarray(orig_rgb, mode="RGB")

    h, w = orig_rgb.shape[:2]

    # Check if user painted Brush/Mask in AE for targeted bubble cleaning
    ae_mask = _build_ae_mask_from_json(args.mask, w, h)
    guide_pil = None
    if ae_mask is not None:
        try:
            import cv2
            k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (13, 13))
            ae_mask = cv2.dilate(ae_mask, k, iterations=1)
        except Exception:
            pass
        guide_pil = _make_marked_guide_image(orig_rgb, ae_mask)

    _progress(35, "Gemini AI redrawing speech bubble...")
    edited_pil, status = call_gemini_clean_bubble(args.api_key, orig_pil, guide_pil=guide_pil)

    used_fallback = False
    if edited_pil is not None:
        _progress(75, "Aligning & blending into original pixels...")
        if edited_pil.size != (w, h):
            edited_pil = edited_pil.resize((w, h), Image.Resampling.LANCZOS)
        edited_rgb = np.asarray(edited_pil, dtype=np.uint8)

        # Align tiny 1-3px shift on untouched background
        edited_rgb = _align_edited_to_orig(orig_rgb, edited_rgb, mask_u8=ae_mask)

        # Determine pixel-safe blend mask
        if ae_mask is not None:
            blend_mask = ae_mask
        else:
            blend_mask = _auto_detect_changed_bubble_mask(orig_rgb, edited_rgb)

        if np.any(blend_mask > 0):
            edited_rgb = _color_match_seam(orig_rgb, edited_rgb, blend_mask)
            final_rgb = _blend_with_feather(orig_rgb, edited_rgb, blend_mask, feather_px=6)
        else:
            # If diff mask was empty, trust Gemini's full clean image
            final_rgb = edited_rgb
    else:
        _progress(75, "Gemini offline, running local fallback...")
        used_fallback = True
        final_rgb = _local_inpaint_fallback(orig_rgb, ae_mask)

    _progress(92, "Saving cleaned PNG...")
    out_dir = os.path.dirname(os.path.abspath(args.output))
    os.makedirs(out_dir, exist_ok=True)
    if has_alpha:
        out_arr = np.dstack((final_rgb, orig_a))
        Image.fromarray(out_arr, mode="RGBA").save(args.output, format="PNG", compress_level=1)
    else:
        Image.fromarray(final_rgb, mode="RGB").save(args.output, format="PNG", compress_level=1)

    try:
        log_path = os.path.join(out_dir, "last_clean_bubble.log")
        with open(log_path, "w", encoding="utf-8") as lf:
            json.dump({
                "engine": "local_fallback" if used_fallback else "gemini",
                "status": status,
                "targeted": ae_mask is not None,
                "output": args.output,
            }, lf, indent=2)
    except Exception:
        pass

    _progress(100, "Done!")
    print(json.dumps({
        "ok": True,
        "file": args.output,
        "engine": "local_fallback" if used_fallback else "gemini",
        "status": status,
        "targeted": ae_mask is not None,
    }))


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}))
        sys.exit(1)

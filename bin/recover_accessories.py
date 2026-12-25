"""
Kaycee Kit — recover_accessories.py
Lazer-Parts-Grade Post-Processing, Dual-Layer Retry, Gemini Vision QC & SAM 2.1 Large Pipeline:
  Modes:
    - audit:       Fast Pass-1 anatomy & coverage check (missing ear, large gaps, Gemini retry_parts)
                   to decide whether a ComfyUI Seed-2 selective retry is worthwhile. Caches Pass-1 QC
                   so no duplicate API call is needed when no retry is triggered.
    - merge-retry: Compares Pass-1 vs Pass-2 (Seed 2) layer-by-layer and selectively adopts ONLY
                   missing anatomy (e.g. missing ear, headwear, wings) or mathematically better core
                   parts (never overwriting already-good Pass-1 layers).
    - process:     Runs up to 2 iterative Gemini Vision Review + SAM 2.1 Large (BBox + Pos/Neg Point
                   Prompts) extraction passes with a Numerical Acceptance Gate (rejects any cutout
                   that does not reduce composite error vs Original), Full Skin & Hair Color Protection,
                   and Rest-Pose Source Fitting.
"""

import argparse
import base64
import io
import json
import os
import re
import shutil
import sys
import urllib.error
import urllib.request
import numpy as np
from PIL import Image, ImageOps

Image.MAX_IMAGE_PIXELS = None


def center_square_pad_resize_rgba(rgba_np: np.ndarray, target_size: int) -> np.ndarray:
    """Exact mirror of ComfyUI-See-through's utils.cv.center_square_pad_resize."""
    h, w = rgba_np.shape[:2]
    if h != w:
        sz = max(h, w)
        px1 = (sz - w) // 2
        py1 = (sz - h) // 2
        padded = np.zeros((sz, sz, 4), dtype=np.uint8)
        padded[py1:py1 + h, px1:px1 + w] = rgba_np
        rgba_np = padded
        h, w = sz, sz

    if h == target_size and w == target_size:
        return rgba_np

    try:
        import cv2
        interp = cv2.INTER_AREA if (target_size * target_size < h * w) else cv2.INTER_LINEAR
        return cv2.resize(rgba_np, (target_size, target_size), interpolation=interp)
    except Exception:
        pil_img = Image.fromarray(rgba_np, mode="RGBA")
        return np.asarray(pil_img.resize((target_size, target_size), Image.Resampling.LANCZOS), dtype=np.uint8)


def has_existing_cutout_alpha(img: Image.Image) -> bool:
    """Return True if the input image already has a real transparent background."""
    if img.mode != "RGBA":
        return False
    alpha = np.asarray(img.getchannel("A"), dtype=np.uint8)
    total = alpha.size
    if total == 0:
        return False
    transparent_ratio = float(np.count_nonzero(alpha < 20)) / total
    opaque_ratio = float(np.count_nonzero(alpha > 200)) / total
    return transparent_ratio >= 0.03 and opaque_ratio >= 0.03


def extract_foreground_rgba(img: Image.Image, script_dir: str) -> Image.Image:
    """Use existing alpha if already cut out; otherwise run high-accuracy BiRefNet cutout."""
    if has_existing_cutout_alpha(img):
        return img.convert("RGBA")

    if script_dir not in sys.path:
        sys.path.insert(0, script_dir)

    try:
        import gpu_env
        gpu_env.register_runtime_paths(script_dir)
        providers, _ = gpu_env.get_ort_providers()
        cpu_threads = gpu_env.recommended_cpu_threads()
    except Exception:
        providers = ["CPUExecutionProvider"]
        cpu_threads = 4

    import onnxruntime as ort
    import rembg

    opts = ort.SessionOptions()
    opts.inter_op_num_threads = cpu_threads
    opts.intra_op_num_threads = cpu_threads

    session = None
    for model_key in ("birefnet-general", "isnet-general-use", "u2net"):
        try:
            session = rembg.new_session(model_key, sess_opts=opts, providers=providers)
            break
        except Exception:
            if providers != ["CPUExecutionProvider"]:
                try:
                    session = rembg.new_session(model_key, sess_opts=opts, providers=["CPUExecutionProvider"])
                    break
                except Exception:
                    continue

    if session is None:
        raise RuntimeError("Could not initialize rembg session for accessory recovery.")

    rgb_img = img.convert("RGB")
    raw_mask = rembg.remove(rgb_img, session=session, only_mask=True, post_process_mask=False)

    try:
        import remove_bg
        return remove_bg.refine_and_decontaminate(rgb_img, raw_mask)
    except Exception:
        out = rgb_img.convert("RGBA")
        if raw_mask.size != out.size:
            raw_mask = raw_mask.resize(out.size, Image.Resampling.LANCZOS)
        out.putalpha(raw_mask.convert("L"))
        return out


def load_or_extract_aligned_fg(source_path: str, out_dir: str, canvas_w: int, canvas_h: int, script_dir: str) -> np.ndarray:
    """Cache aligned foreground PNG inside job out_dir so audit/merge/process skip repeat BiRefNet runs."""
    os.makedirs(out_dir, exist_ok=True)
    cache_path = os.path.join(out_dir, "_fg_aligned_cache.png")
    if os.path.isfile(cache_path):
        try:
            with Image.open(cache_path) as ci:
                arr = np.asarray(ci.convert("RGBA"), dtype=np.uint8)
            if arr.shape[0] == canvas_h and arr.shape[1] == canvas_w:
                return arr
        except Exception:
            pass

    with Image.open(source_path) as raw_img:
        src_img = ImageOps.exif_transpose(raw_img)
        fg_pil = extract_foreground_rgba(src_img, script_dir)

    fg_aligned = center_square_pad_resize_rgba(
        np.asarray(fg_pil.convert("RGBA"), dtype=np.uint8),
        max(canvas_w, canvas_h),
    )
    if fg_aligned.shape[0] != canvas_h or fg_aligned.shape[1] != canvas_w:
        fg_aligned = fg_aligned[:canvas_h, :canvas_w]

    try:
        Image.fromarray(fg_aligned, mode="RGBA").save(cache_path, format="PNG", compress_level=1)
    except Exception:
        pass
    return fg_aligned


def dilate_binary(mask_u8: np.ndarray, radius: int) -> np.ndarray:
    if radius <= 0:
        return mask_u8
    k = radius * 2 + 1
    try:
        import cv2
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
        return cv2.dilate(mask_u8, kernel, iterations=1)
    except Exception:
        from PIL import ImageFilter
        pil_m = Image.fromarray(mask_u8, mode="L").filter(ImageFilter.MaxFilter(size=k))
        return np.asarray(pil_m, dtype=np.uint8)


def filter_small_components(mask_u8: np.ndarray, min_area: int) -> np.ndarray:
    """Remove tiny dust specks while preserving thin anime hair strands, ribbons, and small accessories."""
    try:
        import cv2
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(mask_u8, connectivity=8)
        kept = np.zeros_like(mask_u8)
        for lbl in range(1, num_labels):
            area = int(stats[lbl, cv2.CC_STAT_AREA])
            bw = int(stats[lbl, cv2.CC_STAT_WIDTH])
            bh = int(stats[lbl, cv2.CC_STAT_HEIGHT])
            if area < min_area:
                continue
            if min(bw, bh) <= 2 and area < min_area * 2.0:
                continue
            kept[labels == lbl] = 255
        return kept
    except Exception:
        try:
            from scipy.ndimage import label as nd_label
            labeled, num = nd_label(mask_u8 > 0)
            kept = np.zeros_like(mask_u8)
            for lbl in range(1, num + 1):
                comp = (labeled == lbl)
                if int(np.count_nonzero(comp)) >= min_area:
                    kept[comp] = 255
            return kept
        except Exception:
            return mask_u8


def build_composite_and_coverage(layers, canvas_w: int, canvas_h: int):
    """Composite all layers back-to-front and compute their union alpha coverage."""
    comp_rgb = np.zeros((canvas_h, canvas_w, 3), dtype=np.float32)
    comp_a = np.zeros((canvas_h, canvas_w), dtype=np.float32)
    covered = np.zeros((canvas_h, canvas_w), dtype=np.float32)

    for lyr in layers:
        fpath = lyr.get("file")
        if not fpath or not os.path.isfile(fpath):
            continue
        try:
            with Image.open(fpath) as li:
                arr = np.asarray(li.convert("RGBA"), dtype=np.float32)
            lh, lw = arr.shape[:2]
            x1 = int(lyr.get("left", 0))
            y1 = int(lyr.get("top", 0))
            x2 = min(canvas_w, x1 + lw)
            y2 = min(canvas_h, y1 + lh)
            sx1 = max(0, -x1)
            sy1 = max(0, -y1)
            dx1 = max(0, x1)
            dy1 = max(0, y1)
            cw = x2 - dx1
            ch = y2 - dy1
            if cw <= 0 or ch <= 0:
                continue

            patch_rgb = arr[sy1:sy1 + ch, sx1:sx1 + cw, :3]
            patch_a = arr[sy1:sy1 + ch, sx1:sx1 + cw, 3] / 255.0
            covered[dy1:dy1 + ch, dx1:dx1 + cw] = np.maximum(covered[dy1:dy1 + ch, dx1:dx1 + cw], patch_a)

            dst_rgb = comp_rgb[dy1:dy1 + ch, dx1:dx1 + cw]
            dst_a = comp_a[dy1:dy1 + ch, dx1:dx1 + cw]
            out_a = patch_a + dst_a * (1.0 - patch_a)
            safe_a = np.maximum(out_a, 1e-6)
            out_rgb = (patch_rgb * patch_a[:, :, None] + dst_rgb * (dst_a * (1.0 - patch_a))[:, :, None]) / safe_a[:, :, None]
            comp_rgb[dy1:dy1 + ch, dx1:dx1 + cw] = np.where(out_a[:, :, None] > 1e-5, out_rgb, 0.0)
            comp_a[dy1:dy1 + ch, dx1:dx1 + cw] = out_a
        except Exception:
            continue

    comp_rgba = np.dstack((
        np.clip(np.round(comp_rgb), 0, 255).astype(np.uint8),
        np.clip(np.round(comp_a * 255.0), 0, 255).astype(np.uint8),
    ))
    return comp_rgba, covered


def _robust_rgb_stats(pixels: np.ndarray):
    """Compute trimmed RGB mean/std (10th..90th luminance percentile) so lineart/ribbons/sparkles don't skew stats."""
    if pixels.shape[0] < 24:
        return pixels.mean(axis=0), np.maximum(pixels.std(axis=0), 6.0)
    lum = 0.299 * pixels[:, 0] + 0.587 * pixels[:, 1] + 0.114 * pixels[:, 2]
    lo, hi = np.percentile(lum, [10.0, 90.0])
    mid = pixels[(lum >= lo) & (lum <= hi)]
    if mid.shape[0] < 16:
        mid = pixels
    return mid.mean(axis=0), np.maximum(mid.std(axis=0), 6.0)


def _transfer_color_stats(
    src_rgb: np.ndarray,
    src_mask: np.ndarray,
    ref_rgb: np.ndarray,
    mode: str = "hair",
    region_weight: np.ndarray = None,
) -> np.ndarray:
    """
    Match trimmed RGB distribution of src_rgb (inside src_mask) to ref_rgb pixels.
    - mode="hair": fixes washed-out / pale gray diffusion hair across the entire layer.
    - mode="skin": protects skin tones (face/neck/ears/handwear) against tint/brightness drift
      while preserving crisp dark anime lineart.
    """
    if not np.any(src_mask) or ref_rgb.shape[0] < 24:
        return src_rgb

    src_pix = src_rgb[src_mask]
    s_mean, s_std = _robust_rgb_stats(src_pix)
    r_mean, r_std = _robust_rgb_stats(ref_rgb)

    min_drift = 14.0 if mode == "skin" else 22.0
    if float(np.linalg.norm(s_mean - r_mean)) < min_drift:
        return src_rgb

    if mode == "skin":
        ratio = np.clip(r_std / s_std, 0.72, 1.32)
        adjusted = (src_rgb - s_mean[None, None, :]) * ratio[None, None, :] + r_mean[None, None, :]
        adjusted = np.clip(adjusted, 0.0, 255.0)
        src_lum = 0.299 * src_rgb[:, :, 0] + 0.587 * src_rgb[:, :, 1] + 0.114 * src_rgb[:, :, 2]
        w = np.clip((src_lum - 48.0) / 55.0, 0.0, 1.0)
        if region_weight is not None:
            w = w * region_weight
        return src_rgb * (1.0 - w[:, :, None]) + adjusted * w[:, :, None]

    ratio = np.clip(r_std / s_std, 0.45, 1.80)
    adjusted = (src_rgb - s_mean[None, None, :]) * ratio[None, None, :] + r_mean[None, None, :]
    adjusted = np.clip(adjusted, 0.0, 255.0)
    if region_weight is not None:
        return src_rgb * (1.0 - region_weight[:, :, None]) + adjusted * region_weight[:, :, None]
    return adjusted


def apply_rest_pose_source_fitting(all_layers, fg_aligned: np.ndarray, canvas_w: int, canvas_h: int):
    """
    Topmost-visible source appearance fitting + Full Skin & Hair Color Protection:
      - Walks all_layers from FRONT (top) to BACK (bottom), tracking accumulated occlusion above.
      - Because recovered Accessories (Front) are already placed above Front Hair, visible surface
        fitting never stamps a recovered sleep mask/eyepatch/ribbon onto Front Hair underneath.
      - Protects BOTH hair layers (front hair, back hair) AND skin layers (face, head, ears, neck,
        handwear) so hidden/redrawn areas never suffer pale-gray hair or mismatched skin tint.
    """
    orig_rgb = fg_aligned[:, :, :3].astype(np.float32)
    orig_a = fg_aligned[:, :, 3].astype(np.float32) / 255.0
    above_a = np.zeros((canvas_h, canvas_w), dtype=np.float32)
    front_hair_ref_pixels = None
    face_skin_ref_pixels = None

    for lyr in reversed(all_layers):
        fpath = lyr.get("file")
        if not fpath or not os.path.isfile(fpath):
            continue
        tag = str(lyr.get("id") or "").lower()
        is_recovered = tag.startswith("accessories_")
        is_eye_part = (
            tag.startswith("eyewhite") or tag.startswith("irides") or
            tag.startswith("eyelash") or tag.startswith("eyebrow") or
            tag in ("eyes", "eyel", "eyer", "browl", "browr")
        )
        is_front_hair = tag in ("front hair", "hairf")
        is_back_hair = tag in ("back hair", "hairb")
        is_face = tag in ("face", "head")
        is_ears_or_neck = tag.startswith("ears") or tag == "ear" or tag == "neck"
        is_handwear = tag.startswith("handwear") or tag in ("arm", "arms", "hand", "hands")

        try:
            with Image.open(fpath) as li:
                arr = np.asarray(li.convert("RGBA"), dtype=np.float32)
            lh, lw = arr.shape[:2]
            x1 = int(lyr.get("left", 0))
            y1 = int(lyr.get("top", 0))
            x2 = min(canvas_w, x1 + lw)
            y2 = min(canvas_h, y1 + lh)
            sx1 = max(0, -x1)
            sy1 = max(0, -y1)
            dx1 = max(0, x1)
            dy1 = max(0, y1)
            cw = x2 - dx1
            ch = y2 - dy1
            if cw <= 0 or ch <= 0:
                continue

            patch_rgb = arr[sy1:sy1 + ch, sx1:sx1 + cw, :3]
            patch_a = arr[sy1:sy1 + ch, sx1:sx1 + cw, 3] / 255.0
            vis = np.clip(1.0 - above_a[dy1:dy1 + ch, dx1:dx1 + cw], 0.0, 1.0)
            o_rgb = orig_rgb[dy1:dy1 + ch, dx1:dx1 + cw]
            o_a = orig_a[dy1:dy1 + ch, dx1:dx1 + cw]

            if not is_eye_part and not is_recovered:
                if is_back_hair:
                    vis_bh = (vis > 0.72) & (patch_a > 0.35) & (o_a > 0.75)
                    ref_pix = o_rgb[vis_bh] if int(np.count_nonzero(vis_bh)) >= 120 else front_hair_ref_pixels
                    if ref_pix is not None and ref_pix.shape[0] >= 24:
                        arr[:, :, :3] = _transfer_color_stats(
                            arr[:, :, :3], arr[:, :, 3] > 35.0, ref_pix, mode="hair"
                        )
                        patch_rgb = arr[sy1:sy1 + ch, sx1:sx1 + cw, :3]

                elif is_front_hair:
                    vis_fh = (vis > 0.72) & (patch_a > 0.55) & (o_a > 0.78)
                    if int(np.count_nonzero(vis_fh)) >= 120:
                        front_hair_ref_pixels = o_rgb[vis_fh]
                        occ_fh = (vis < 0.45) & (patch_a > 0.40)
                        if int(np.count_nonzero(occ_fh)) >= 80:
                            occ_w = np.clip((0.55 - vis) / 0.35, 0.0, 1.0)
                            arr[sy1:sy1 + ch, sx1:sx1 + cw, :3] = _transfer_color_stats(
                                patch_rgb, occ_fh, front_hair_ref_pixels, mode="hair", region_weight=occ_w
                            )
                            patch_rgb = arr[sy1:sy1 + ch, sx1:sx1 + cw, :3]

                elif is_face:
                    o_lum = 0.299 * o_rgb[:, :, 0] + 0.587 * o_rgb[:, :, 1] + 0.114 * o_rgb[:, :, 2]
                    vis_face = (vis > 0.75) & (patch_a > 0.65) & (o_a > 0.80) & (o_lum > 75.0)
                    if int(np.count_nonzero(vis_face)) >= 120:
                        face_skin_ref_pixels = o_rgb[vis_face]
                        occ_face = (vis < 0.45) & (patch_a > 0.45)
                        if int(np.count_nonzero(occ_face)) >= 80:
                            occ_w = np.clip((0.55 - vis) / 0.35, 0.0, 1.0)
                            arr[sy1:sy1 + ch, sx1:sx1 + cw, :3] = _transfer_color_stats(
                                patch_rgb, occ_face, face_skin_ref_pixels, mode="skin", region_weight=occ_w
                            )
                            patch_rgb = arr[sy1:sy1 + ch, sx1:sx1 + cw, :3]

                elif is_ears_or_neck:
                    o_lum = 0.299 * o_rgb[:, :, 0] + 0.587 * o_rgb[:, :, 1] + 0.114 * o_rgb[:, :, 2]
                    vis_skin = (vis > 0.72) & (patch_a > 0.45) & (o_a > 0.78) & (o_lum > 70.0)
                    ref_pix = o_rgb[vis_skin] if int(np.count_nonzero(vis_skin)) >= 80 else face_skin_ref_pixels
                    if ref_pix is not None and ref_pix.shape[0] >= 24:
                        arr[:, :, :3] = _transfer_color_stats(
                            arr[:, :, :3], arr[:, :, 3] > 40.0, ref_pix, mode="skin"
                        )
                        patch_rgb = arr[sy1:sy1 + ch, sx1:sx1 + cw, :3]

                elif is_handwear:
                    vis_hw = (vis > 0.75) & (patch_a > 0.55) & (o_a > 0.80)
                    if int(np.count_nonzero(vis_hw)) >= 120:
                        hw_ref = o_rgb[vis_hw]
                        occ_hw = (vis < 0.50) & (patch_a > 0.40)
                        if int(np.count_nonzero(occ_hw)) >= 60:
                            occ_w = np.clip((0.60 - vis) / 0.35, 0.0, 1.0)
                            arr[sy1:sy1 + ch, sx1:sx1 + cw, :3] = _transfer_color_stats(
                                patch_rgb, occ_hw, hw_ref, mode="skin", region_weight=occ_w
                            )
                            patch_rgb = arr[sy1:sy1 + ch, sx1:sx1 + cw, :3]

                vis_gate = np.clip((vis - 0.65) / 0.30, 0.0, 1.0)
                own_gate = np.clip((patch_a - 0.25) / 0.45, 0.0, 1.0)
                orig_gate = np.clip((o_a - 0.40) / 0.45, 0.0, 1.0)
                fit_w = vis_gate * own_gate * orig_gate * 0.92

                new_rgb = patch_rgb * (1.0 - fit_w[:, :, None]) + o_rgb * fit_w[:, :, None]

                faded_boost = (vis > 0.85) & (o_a > 0.88) & (patch_a > 0.22) & (patch_a < 0.92)
                new_a = np.where(faded_boost, np.maximum(patch_a, np.minimum(o_a, patch_a + 0.55)), patch_a)

                arr[sy1:sy1 + ch, sx1:sx1 + cw, :3] = new_rgb
                arr[sy1:sy1 + ch, sx1:sx1 + cw, 3] = new_a * 255.0

                rgb_u8 = np.clip(np.round(arr[:, :, :3]), 0, 255).astype(np.uint8)
                a_u8 = np.clip(np.round(arr[:, :, 3]), 0, 255).astype(np.uint8)
                rgb_u8[a_u8 == 0] = 0
                Image.fromarray(np.dstack((rgb_u8, a_u8)), mode="RGBA").save(fpath, format="PNG", compress_level=1)
                patch_a = new_a

            above_a[dy1:dy1 + ch, dx1:dx1 + cw] = np.clip(
                above_a[dy1:dy1 + ch, dx1:dx1 + cw] + patch_a * (1.0 - above_a[dy1:dy1 + ch, dx1:dx1 + cw]),
                0.0,
                1.0,
            )
        except Exception:
            continue


def _flatten_rgba_on_white(rgba_np: np.ndarray, size: int) -> Image.Image:
    a = rgba_np[:, :, 3:4].astype(np.float32) / 255.0
    rgb = rgba_np[:, :, :3].astype(np.float32) * a + 245.0 * (1.0 - a)
    return Image.fromarray(np.clip(np.round(rgb), 0, 255).astype(np.uint8), mode="RGB").resize(
        (size, size), Image.Resampling.LANCZOS
    )


def render_comparison_pair(orig_rgba: np.ndarray, comp_rgba: np.ndarray, panel_size: int = 512) -> Image.Image:
    """Create a crisp side-by-side Original (LEFT) vs Composite (RIGHT) image on soft white."""
    left_img = _flatten_rgba_on_white(orig_rgba, panel_size)
    right_img = _flatten_rgba_on_white(comp_rgba, panel_size)
    sheet = Image.new("RGB", (panel_size * 2, panel_size), (245, 245, 245))
    sheet.paste(left_img, (0, 0))
    sheet.paste(right_img, (panel_size, 0))
    return sheet


def compute_mismatch_maps(fg_aligned: np.ndarray, comp_rgba: np.ndarray, covered: np.ndarray):
    """Compute alpha-missing, RGB diff, max-channel diff, mean_diff, and lineart edge-diff maps."""
    fg_rgb = fg_aligned[:, :, :3].astype(np.float32)
    fg_alpha = fg_aligned[:, :, 3].astype(np.float32) / 255.0
    comp_rgb = comp_rgba[:, :, :3].astype(np.float32)

    covered_bin = (covered > 0.35).astype(np.uint8) * 255
    covered_guard = dilate_binary(covered_bin, radius=2)

    raw_alpha_missing = ((fg_alpha > 0.32) & (covered_guard == 0)).astype(np.uint8) * 255

    abs_diff = np.abs(fg_rgb - comp_rgb)
    mean_diff = np.mean(abs_diff, axis=2)
    max_diff = np.max(abs_diff, axis=2)

    edge_diff = np.zeros_like(mean_diff)
    try:
        import cv2
        fg_gray = (0.299 * fg_rgb[:, :, 0] + 0.587 * fg_rgb[:, :, 1] + 0.114 * fg_rgb[:, :, 2]).astype(np.float32)
        cp_gray = (0.299 * comp_rgb[:, :, 0] + 0.587 * comp_rgb[:, :, 1] + 0.114 * comp_rgb[:, :, 2]).astype(np.float32)
        fg_gx = cv2.Sobel(fg_gray, cv2.CV_32F, 1, 0, ksize=3)
        fg_gy = cv2.Sobel(fg_gray, cv2.CV_32F, 0, 1, ksize=3)
        cp_gx = cv2.Sobel(cp_gray, cv2.CV_32F, 1, 0, ksize=3)
        cp_gy = cv2.Sobel(cp_gray, cv2.CV_32F, 0, 1, ksize=3)
        fg_mag = np.sqrt(fg_gx * fg_gx + fg_gy * fg_gy) / 4.0
        cp_mag = np.sqrt(cp_gx * cp_gx + cp_gy * cp_gy) / 4.0
        edge_diff = np.maximum(0.0, fg_mag - cp_mag)
    except Exception:
        pass

    color_or_edge_mismatch = (
        (fg_alpha > 0.34) & (
            (covered_guard == 0) |
            (mean_diff > 34.0) |
            (max_diff > 54.0) |
            ((edge_diff > 48.0) & (mean_diff > 16.0))
        )
    ).astype(np.uint8) * 255

    return raw_alpha_missing, color_or_edge_mismatch, mean_diff


def build_qc_composite_precolored(layers, fg_aligned: np.ndarray, canvas_w: int, canvas_h: int):
    """
    Build a composite for Gemini Vision QC where grossly color-drifted Back Hair is color-normalized
    IN MEMORY ONLY so it doesn't pollute the Diff Heatmap with false mismatch alerts.
    """
    orig_rgb = fg_aligned[:, :, :3].astype(np.float32)
    orig_a = fg_aligned[:, :, 3].astype(np.float32) / 255.0

    comp_rgb = np.zeros((canvas_h, canvas_w, 3), dtype=np.float32)
    comp_a = np.zeros((canvas_h, canvas_w), dtype=np.float32)
    covered = np.zeros((canvas_h, canvas_w), dtype=np.float32)

    for lyr in layers:
        fpath = lyr.get("file")
        if not fpath or not os.path.isfile(fpath):
            continue
        tag = str(lyr.get("id") or "").lower()
        try:
            with Image.open(fpath) as li:
                arr = np.asarray(li.convert("RGBA"), dtype=np.float32)
            lh, lw = arr.shape[:2]
            x1 = int(lyr.get("left", 0))
            y1 = int(lyr.get("top", 0))
            x2 = min(canvas_w, x1 + lw)
            y2 = min(canvas_h, y1 + lh)
            sx1 = max(0, -x1)
            sy1 = max(0, -y1)
            dx1 = max(0, x1)
            dy1 = max(0, y1)
            cw = x2 - dx1
            ch = y2 - dy1
            if cw <= 0 or ch <= 0:
                continue

            if tag in ("back hair", "hairb"):
                o_sub_rgb = orig_rgb[dy1:dy1 + ch, dx1:dx1 + cw]
                o_sub_a = orig_a[dy1:dy1 + ch, dx1:dx1 + cw]
                p_a = arr[sy1:sy1 + ch, sx1:sx1 + cw, 3] / 255.0
                ov = (p_a > 0.45) & (o_sub_a > 0.78)
                if int(np.count_nonzero(ov)) >= 200:
                    arr[:, :, :3] = _transfer_color_stats(
                        arr[:, :, :3], arr[:, :, 3] > 35.0, o_sub_rgb[ov], mode="hair"
                    )

            patch_rgb = arr[sy1:sy1 + ch, sx1:sx1 + cw, :3]
            patch_a = arr[sy1:sy1 + ch, sx1:sx1 + cw, 3] / 255.0
            covered[dy1:dy1 + ch, dx1:dx1 + cw] = np.maximum(covered[dy1:dy1 + ch, dx1:dx1 + cw], patch_a)

            dst_rgb = comp_rgb[dy1:dy1 + ch, dx1:dx1 + cw]
            dst_a = comp_a[dy1:dy1 + ch, dx1:dx1 + cw]
            out_a = patch_a + dst_a * (1.0 - patch_a)
            safe_a = np.maximum(out_a, 1e-6)
            out_rgb = (patch_rgb * patch_a[:, :, None] + dst_rgb * (dst_a * (1.0 - patch_a))[:, :, None]) / safe_a[:, :, None]
            comp_rgb[dy1:dy1 + ch, dx1:dx1 + cw] = np.where(out_a[:, :, None] > 1e-5, out_rgb, 0.0)
            comp_a[dy1:dy1 + ch, dx1:dx1 + cw] = out_a
        except Exception:
            continue

    comp_rgba = np.dstack((
        np.clip(np.round(comp_rgb), 0, 255).astype(np.uint8),
        np.clip(np.round(comp_a * 255.0), 0, 255).astype(np.uint8),
    ))
    return comp_rgba, covered


def render_qc_images(orig_rgba: np.ndarray, comp_rgba: np.ndarray, alpha_miss: np.ndarray, color_miss: np.ndarray):
    """
    Create two crystal-clear images for Gemini Vision QC:
      - Image 1 (768x768): High-res Original character cutout.
      - Image 2 (1024x512): Composite (LEFT) + Spotlight Diff Map (RIGHT) where RED = uncovered missing
        pixels and YELLOW = overwritten/color-mismatched regions.
    """
    orig_hi = _flatten_rgba_on_white(orig_rgba, 768)
    comp_512 = _flatten_rgba_on_white(comp_rgba, 512)

    a = orig_rgba[:, :, 3:4].astype(np.float32) / 255.0
    base = orig_rgba[:, :, :3].astype(np.float32) * a + 245.0 * (1.0 - a)
    diff_vis = base * 0.42 + 245.0 * 0.58

    red_mask = alpha_miss > 0
    yel_mask = (color_miss > 0) & (~red_mask)
    diff_vis[yel_mask] = diff_vis[yel_mask] * 0.25 + np.array([255.0, 210.0, 25.0], dtype=np.float32) * 0.75
    diff_vis[red_mask] = diff_vis[red_mask] * 0.15 + np.array([255.0, 35.0, 90.0], dtype=np.float32) * 0.85

    diff_512 = Image.fromarray(np.clip(np.round(diff_vis), 0, 255).astype(np.uint8), mode="RGB").resize(
        (512, 512), Image.Resampling.LANCZOS
    )
    pair = Image.new("RGB", (1024, 512), (245, 245, 245))
    pair.paste(comp_512, (0, 0))
    pair.paste(diff_512, (512, 0))
    return orig_hi, pair


def extract_json_object(text: str):
    """Robustly pull the first JSON object out of a Vision LLM response."""
    if not text:
        return None
    cleaned = text.strip()
    m = re.search(r"```(?:json)?\s*(\{.*?\})\s*```", cleaned, flags=re.DOTALL)
    if m:
        cleaned = m.group(1)
    else:
        start = cleaned.find("{")
        end = cleaned.rfind("}")
        if start != -1 and end > start:
            cleaned = cleaned[start:end + 1]
    try:
        return json.loads(cleaned)
    except Exception:
        return None


def _encode_jpeg_b64(img: Image.Image, quality: int = 88) -> str:
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def call_vision_qc_api(
    provider: str,
    api_key: str,
    model: str,
    api_url: str,
    orig_img: Image.Image,
    comp_diff_img: Image.Image,
    layer_ids,
    pass_num: int = 1,
):
    """Call Gemini (Vertex Express AQ. or AI Studio AIza... with auto-fallback) for Review & Retry Diagnosis."""
    provider = (provider or "").strip().lower()
    api_key = (api_key or "").strip()
    if not provider or provider == "off" or not api_key:
        return None, "disabled"

    b64_orig = _encode_jpeg_b64(orig_img, quality=90)
    b64_pair = _encode_jpeg_b64(comp_diff_img, quality=88)

    pass_note = (
        "This is PASS 1 (initial inspection). Also populate retry_parts ONLY if a core anatomical layer "
        "(such as ears-l, ears-r, headwear, wings, topwear, front hair, back hair, handwear-l, handwear-r) "
        "is severely corrupted, badly deformed, or completely missing and deserves a See-through re-roll.\n"
        if pass_num == 1
        else
        "This is PASS 2 (post-repair verification). Previous repairs have ALREADY been applied to the Composite on Image 2! "
        "ONLY report objects/accessories that are STILL clearly missing, partially cut off, or still stacked in the wrong Z-order. "
        "Leave retry_parts empty []. If the Composite now matches Original well, return empty arrays [].\n"
    )

    prompt = (
        "You are a precision Live2D anime layer-rigging quality inspector (Lazer Parts standard).\n"
        f"{pass_note}"
        "You are given TWO images:\n"
        "- IMAGE 1 (single square): High-resolution ORIGINAL anime character cutout.\n"
        "- IMAGE 2 (two panels side by side):\n"
        "    * LEFT panel of Image 2: CURRENT COMPOSITE stacked from separated layers.\n"
        "    * RIGHT panel of Image 2: DIFF SPOTLIGHT MAP highlighting differences (RED = completely missing/uncovered from Composite, YELLOW = overwritten or visually altered vs Original).\n"
        f"Available layer IDs (from back to front): {json.dumps(layer_ids)}\n\n"
        "Return ONLY valid JSON with this exact schema:\n"
        "{\n"
        '  "missing_boxes": [\n'
        '    {"label": "Sleep Mask", "box_2d": [ymin, xmin, ymax, xmax], "placement": "front", "parent": "face"}\n'
        "  ],\n"
        '  "z_order_fixes": [\n'
        '    {"above": "layer_id_that_should_be_in_front", "below": "layer_id_that_should_be_behind"}\n'
        "  ],\n"
        '  "retry_parts": []\n'
        "}\n"
        "Strict rules:\n"
        "1. box_2d MUST be normalized 0..1000 relative to IMAGE 1 (0=top/left, 1000=bottom/right), TIGHTLY framing ONE distinct object per entry (avoid grabbing extra surrounding hair).\n"
        "2. Check EVERY RED and YELLOW spotlight area against IMAGE 1! Include a separate missing_boxes entry for EACH missing or overwritten:\n"
        "   - Headwear: sleep mask, eyepatch, headband, hat, crown, halo, horns, animal ears, hair bow, hair clip, hairpin, flower/rose ornament.\n"
        "   - Jewelry & ornaments: earrings, necklace, pendant, star/heart charm, brooch, bracelet, hair ribbons/ties.\n"
        "   - Back/attached accessories: wings (split Left/Right if separate), tail, cape, coat, scarf, trailing ribbons.\n"
        "   - Free objects & props: floating pets/mascots/stickers/chibis, plushies, weapons, forks/cups/food, flowers.\n"
        "3. DO NOT include boxes for pure skin/hair shading or minor color shifts where no accessory/object is missing.\n"
        '4. Set placement to "back" if the object belongs BEHIND head/body/hair (e.g. wings, tail, cape, halo behind head, back hair extensions), otherwise "front".\n'
        '5. Set parent to the best matching layer ID from the available list (e.g. "face" for sleep mask/eyepatch/headwear/earring/hair clip, "topwear" for necklace/brooch/coat/wings/cape, "front hair" for hair ornament/ribbon, or "" for independent floating objects).\n'
        "6. Only include z_order_fixes if a layer ID is clearly in the wrong front/back order on LEFT of Image 2 compared to Image 1. Never put eyewhite above irides.\n"
        "7. Return up to 8 highest-priority distinct missing objects. If nothing is missing or misordered, return empty arrays []."
    )

    try:
        if provider == "gemini":
            mdl = (model or "gemini-2.5-flash").strip()
            vertex_ep = f"https://aiplatform.googleapis.com/v1/publishers/google/models/{mdl}:generateContent?key={api_key}"
            studio_ep = f"https://generativelanguage.googleapis.com/v1beta/models/{mdl}:generateContent?key={api_key}"
            endpoints = [vertex_ep, studio_ep] if api_key.startswith("AQ.") else [studio_ep, vertex_ep]
            body_bytes = json.dumps({
                "contents": [{
                    "role": "user",
                    "parts": [
                        {"text": prompt},
                        {"inlineData": {"mimeType": "image/jpeg", "data": b64_orig}},
                        {"inlineData": {"mimeType": "image/jpeg", "data": b64_pair}},
                    ],
                }],
                "generationConfig": {
                    "temperature": 0.1,
                    "responseMimeType": "application/json",
                },
            }).encode("utf-8")

            last_err = ""
            for ep in endpoints:
                try:
                    req = urllib.request.Request(
                        ep,
                        data=body_bytes,
                        headers={"Content-Type": "application/json"},
                        method="POST",
                    )
                    with urllib.request.urlopen(req, timeout=34) as resp:
                        data = json.loads(resp.read().decode("utf-8"))
                    text = data["candidates"][0]["content"]["parts"][0]["text"]
                    parsed = extract_json_object(text)
                    return parsed, "ok"
                except urllib.error.HTTPError as he:
                    try:
                        err_body = he.read().decode("utf-8", errors="ignore")[:300]
                    except Exception:
                        err_body = ""
                    last_err = f"HTTP {he.code}: {err_body}"
                    continue
                except Exception as ex:
                    last_err = str(ex)
                    continue
            return None, last_err or "Gemini request failed"

        else:
            if provider == "groq":
                endpoint = "https://api.groq.com/openai/v1/chat/completions"
                mdl = (model or "meta-llama/llama-4-scout-17b-16e-instruct").strip()
            elif provider == "openrouter":
                endpoint = "https://openrouter.ai/api/v1/chat/completions"
                mdl = (model or "openrouter/free").strip()
            else:
                endpoint = (api_url or "https://api.openai.com/v1/chat/completions").strip()
                mdl = (model or "gpt-4.1-mini").strip()

            body = {
                "model": mdl,
                "temperature": 0.1,
                "messages": [{
                    "role": "user",
                    "content": [
                        {"type": "text", "text": prompt},
                        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64_orig}"}},
                        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64_pair}"}},
                    ],
                }],
            }
            headers = {
                "Content-Type": "application/json",
                "Authorization": f"Bearer {api_key}",
            }
            req = urllib.request.Request(
                endpoint,
                data=json.dumps(body).encode("utf-8"),
                headers=headers,
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=34) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            text = data["choices"][0]["message"]["content"]
            parsed = extract_json_object(text)
            return parsed, "ok"
    except urllib.error.HTTPError as he:
        try:
            err_body = he.read().decode("utf-8", errors="ignore")[:300]
        except Exception:
            err_body = ""
        return None, f"HTTP {he.code}: {err_body}"
    except Exception as e:
        return None, str(e)


def _slugify_label(label: str, fallback: str) -> str:
    s = re.sub(r"[^a-zA-Z0-9]+", "_", str(label or "").strip().lower()).strip("_")
    return s[:28] if s else fallback


def _format_clean_label(label: str, placement: str) -> str:
    clean = re.sub(r"[_-]+", " ", str(label or "").strip())
    clean = re.sub(r"\s+", " ", clean).strip()
    if not clean:
        return "Accessories (Back)" if placement == "back" else "Accessories (Front)"
    return " ".join(w[:1].upper() + w[1:] for w in clean.split(" "))[:34]


def _box_iou_and_contain(a, b):
    ay1, ax1, ay2, ax2 = a
    by1, bx1, by2, bx2 = b
    iy1 = max(ay1, by1)
    ix1 = max(ax1, bx1)
    iy2 = min(ay2, by2)
    ix2 = min(ax2, bx2)
    iw = max(0, ix2 - ix1)
    ih = max(0, iy2 - iy1)
    inter = iw * ih
    if inter <= 0:
        return 0.0, 0.0
    area_a = max(1, (ax2 - ax1) * (ay2 - ay1))
    area_b = max(1, (bx2 - bx1) * (by2 - by1))
    iou = float(inter) / float(area_a + area_b - inter)
    contain = float(inter) / float(min(area_a, area_b))
    return iou, contain


def _dedupe_boxes(items, canvas_w: int, canvas_h: int):
    """Parse, clamp, and merge heavily overlapping boxes of the same placement."""
    parsed = []
    for item in items:
        if not isinstance(item, dict):
            continue
        b = item.get("box_2d")
        if not isinstance(b, list) or len(b) != 4:
            continue
        try:
            ry1 = max(0, int(round((float(b[0]) / 1000.0) * canvas_h)) - 4)
            rx1 = max(0, int(round((float(b[1]) / 1000.0) * canvas_w)) - 4)
            ry2 = min(canvas_h, int(round((float(b[2]) / 1000.0) * canvas_h)) + 4)
            rx2 = min(canvas_w, int(round((float(b[3]) / 1000.0) * canvas_w)) + 4)
            y1 = max(0, ry1 - 8)
            x1 = max(0, rx1 - 8)
            y2 = min(canvas_h, ry2 + 8)
            x2 = min(canvas_w, rx2 + 8)
            if rx2 - rx1 < 8 or ry2 - ry1 < 8:
                continue
            placement = "back" if str(item.get("placement") or "front").strip().lower() == "back" else "front"
            label = str(item.get("label") or "").strip()
            parent = str(item.get("parent") or "").strip()
            parsed.append({
                "raw_box": [ry1, rx1, ry2, rx2],
                "box": [y1, x1, y2, x2],
                "placement": placement,
                "label": label,
                "parent": parent,
            })
        except Exception:
            continue

    merged = []
    for cur in parsed:
        did_merge = False
        for prev in merged:
            if prev["placement"] != cur["placement"]:
                continue
            iou, contain = _box_iou_and_contain(prev["box"], cur["box"])
            if iou > 0.42 or contain > 0.72:
                prev["raw_box"] = [
                    min(prev["raw_box"][0], cur["raw_box"][0]),
                    min(prev["raw_box"][1], cur["raw_box"][1]),
                    max(prev["raw_box"][2], cur["raw_box"][2]),
                    max(prev["raw_box"][3], cur["raw_box"][3]),
                ]
                prev["box"] = [
                    min(prev["box"][0], cur["box"][0]),
                    min(prev["box"][1], cur["box"][1]),
                    max(prev["box"][2], cur["box"][2]),
                    max(prev["box"][3], cur["box"][3]),
                ]
                if not prev["label"] and cur["label"]:
                    prev["label"] = cur["label"]
                did_merge = True
                break
        if not did_merge:
            merged.append(cur)
    return merged[:8]


def _resolve_sam2_large_weights():
    """Return user-writable cache path for SAM 2.1 Large (sam2.1_l.pt, ~450 MB)."""
    cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "kaycee_models")
    os.makedirs(cache_dir, exist_ok=True)
    large_candidates = [
        os.path.join(cache_dir, "sam2.1_l.pt"),
        r"D:\Comfy-Desktop\ComfyUI-Shared\models\sam2\sam2.1_l.pt",
        r"D:\Comfy-Desktop\ComfyUI-Installs\ComfyUI\ComfyUI\models\sam2\sam2.1_l.pt",
    ]
    for p in large_candidates:
        if os.path.isfile(p) and os.path.getsize(p) > 200 * 1024 * 1024:
            return p, cache_dir, "sam2.1_l"
    return os.path.join(cache_dir, "sam2.1_l.pt"), cache_dir, "sam2.1_l"


def load_sam2_session():
    """Load SAM 2.1 Large once per process; falls back cleanly if ultralytics is missing."""
    try:
        cache_root = os.path.join(os.path.expanduser("~"), ".cache", "kaycee_models")
        yolo_cfg = os.path.join(cache_root, "ultralytics")
        os.makedirs(yolo_cfg, exist_ok=True)
        os.environ["YOLO_CONFIG_DIR"] = yolo_cfg

        import torch
        from ultralytics import SAM, settings
        from ultralytics.utils.downloads import attempt_download_asset
    except Exception:
        return None, None, "not_installed"

    try:
        weights_path, cache_dir, model_tag = _resolve_sam2_large_weights()
        try:
            settings.update({"weights_dir": cache_dir})
        except Exception:
            pass

        if not os.path.isfile(weights_path):
            try:
                downloaded = attempt_download_asset("sam2.1_l.pt", dir=cache_dir)
                if downloaded and os.path.isfile(str(downloaded)):
                    weights_path = str(downloaded)
            except Exception:
                return None, None, "download_failed"

        model = SAM(weights_path)
        dev = "cuda:0" if torch.cuda.is_available() else "cpu"
        return model, dev, f"ok ({model_tag}, {'cuda' if 'cuda' in dev else 'cpu'})"
    except Exception as e:
        return None, None, f"err:{str(e)[:100]}"


def _pick_spaced_peaks(binary_u8: np.ndarray, max_pts: int = 3, min_dist: int = 18):
    """Pick interior distance-transform peak (x, y) coordinates spaced apart inside a binary mask."""
    if not np.any(binary_u8):
        return []
    pts = []
    try:
        import cv2
        dist = cv2.distanceTransform((binary_u8 > 0).astype(np.uint8), cv2.DIST_L2, 5)
        work = dist.copy()
        for _ in range(max_pts):
            _, max_val, _, max_loc = cv2.minMaxLoc(work)
            if max_val < 1.5:
                break
            px, py = int(max_loc[0]), int(max_loc[1])
            pts.append((px, py))
            cv2.circle(work, (px, py), min_dist, 0.0, -1)
    except Exception:
        ys, xs = np.where(binary_u8 > 0)
        if ys.size > 0:
            pts.append((int(np.median(xs)), int(np.median(ys))))
    return pts


def _make_midgray_pil(fg_aligned: np.ndarray) -> Image.Image:
    """Mid-tone studio gray gives sharp boundary contrast for BOTH white wings/masks and dark hair."""
    a = fg_aligned[:, :, 3:4].astype(np.float32) / 255.0
    bg_gray = np.array([128.0, 132.0, 140.0], dtype=np.float32)[None, None, :]
    comp = fg_aligned[:, :, :3].astype(np.float32) * a + bg_gray * (1.0 - a)
    return Image.fromarray(np.clip(np.round(comp), 0, 255).astype(np.uint8), mode="RGB")


def _run_sam_predict_safe(sam_model, dev: str, pil_mid: Image.Image, bbox_xyxy, pts=None, lbls=None):
    """Run Ultralytics SAM 2.1 prediction trying CUDA first, auto-falling back to CPU on OOM."""
    devices = [dev, "cpu"] if dev != "cpu" else ["cpu"]
    for d in devices:
        try:
            kwargs = {"source": pil_mid, "bboxes": [bbox_xyxy], "device": d, "verbose": False}
            if pts and lbls and len(pts) == len(lbls):
                kwargs["points"] = [pts]
                kwargs["labels"] = [lbls]
            res = sam_model.predict(**kwargs)
            if res and res[0].masks is not None and res[0].masks.data is not None and res[0].masks.data.shape[0] > 0:
                return res[0].masks.data[0].detach().cpu().numpy() > 0.5, d
            return None, d
        except Exception:
            if d != "cpu":
                try:
                    import torch
                    torch.cuda.empty_cache()
                except Exception:
                    pass
            continue
    return None, "cpu"


def sam2_segment_guided(
    sam_model,
    dev: str,
    pil_mid: Image.Image,
    fg_alpha: np.ndarray,
    covered: np.ndarray,
    raw_alpha_missing: np.ndarray,
    raw_color_mismatch: np.ndarray,
    mean_diff: np.ndarray,
    item: dict,
    claimed_mask: np.ndarray,
    canvas_w: int,
    canvas_h: int,
    min_area: int,
):
    """
    Precision SAM 2.1 Large segmentation using BOTH Gemini's tight bounding box AND automatic
    positive (missing/overwritten pixels) + negative (already-accurate hair/skin pixels) points!
    """
    ry1, rx1, ry2, rx2 = item["raw_box"]
    by1, bx1, by2, bx2 = item["box"]
    placement = item["placement"]
    label_low = str(item.get("label") or "").lower()
    is_hair_label = "hair" in label_low and not any(
        k in label_low for k in ("ribbon", "bow", "clip", "pin", "band", "wrap", "ornament", "tie", "rose", "flower")
    )
    is_woven_ribbon = any(k in label_low for k in ("ribbon", "wrap", "lace", "string", "braid", "sparkle"))

    box_gate = np.zeros((canvas_h, canvas_w), dtype=np.uint8)
    box_gate[by1:by2, bx1:bx2] = 255
    raw_box_area = max(1, (rx2 - rx1) * (ry2 - ry1))

    # Build local ROI masks for positive & negative point picking
    roi_pos_src = raw_color_mismatch[ry1:ry2, rx1:rx2] if placement == "front" else raw_alpha_missing[ry1:ry2, rx1:rx2]
    if int(np.count_nonzero(roi_pos_src)) < 25:
        roi_pos_src = raw_color_mismatch[ry1:ry2, rx1:rx2]
    roi_pos_clean = np.where(claimed_mask[ry1:ry2, rx1:rx2] == 0, roi_pos_src, 0).astype(np.uint8)

    pos_local = _pick_spaced_peaks(roi_pos_clean, max_pts=3, min_dist=16)
    pos_pts = [[rx1 + px, ry1 + py] for (px, py) in pos_local]

    # Negative points: pixels inside padded box that See-through ALREADY rendered cleanly (surrounding hair/skin!)
    roi_good = (
        (fg_alpha[by1:by2, bx1:bx2] > 0.35) &
        (covered[by1:by2, bx1:bx2] > 0.72) &
        (mean_diff[by1:by2, bx1:bx2] < 18.0) &
        (raw_color_mismatch[by1:by2, bx1:bx2] == 0)
    ).astype(np.uint8) * 255
    neg_local = _pick_spaced_peaks(roi_good, max_pts=3, min_dist=20)
    neg_pts = []
    for (nx, ny) in neg_local:
        gx, gy = bx1 + nx, by1 + ny
        # Never put a negative point closer than 12px to a positive point
        if all((gx - px) ** 2 + (gy - py) ** 2 >= 144 for (px, py) in pos_pts):
            neg_pts.append([gx, gy])

    bbox_xyxy = [rx1, ry1, rx2, ry2]
    candidates = []

    # Candidate 1: BBox + Positive & Negative Point Prompts (surgical hair exclusion!)
    if pos_pts:
        pts = pos_pts + neg_pts
        lbls = [1] * len(pos_pts) + [0] * len(neg_pts)
        m1, dev = _run_sam_predict_safe(sam_model, dev, pil_mid, bbox_xyxy, pts=pts, lbls=lbls)
        if m1 is not None:
            candidates.append(m1)

    # Candidate 2: Pure BBox prompt (clean backup if point prompt over-pruned a multi-tone accessory)
    m2, dev = _run_sam_predict_safe(sam_model, dev, pil_mid, bbox_xyxy, pts=None, lbls=None)
    if m2 is not None:
        candidates.append(m2)

    best_mask = None
    best_score = -1.0

    for raw_m in candidates:
        m = (raw_m.astype(np.uint8)) * 255
        if m.shape[0] != canvas_h or m.shape[1] != canvas_w:
            try:
                import cv2
                m = cv2.resize(m, (canvas_w, canvas_h), interpolation=cv2.INTER_NEAREST)
            except Exception:
                m = np.asarray(
                    Image.fromarray(m, mode="L").resize((canvas_w, canvas_h), Image.Resampling.NEAREST),
                    dtype=np.uint8,
                )

        sm = np.where((m > 0) & (fg_alpha > 0.28) & (claimed_mask == 0) & (box_gate > 0), 255, 0).astype(np.uint8)

        if placement == "back" and not is_hair_label:
            already_good = (covered > 0.62) & (raw_color_mismatch == 0)
            sm = np.where(~already_good, sm, 0).astype(np.uint8)

        sm_area = int(np.count_nonzero(sm))
        if sm_area < min_area or sm_area > int(raw_box_area * 1.65):
            continue

        mismatch_in_sm = int(np.count_nonzero((sm > 0) & (raw_color_mismatch > 0)))
        mismatch_ratio = float(mismatch_in_sm) / float(max(1, sm_area))

        if is_woven_ribbon and mismatch_ratio < 0.42:
            sm = np.where((sm > 0) & (raw_color_mismatch > 0), 255, 0).astype(np.uint8)
            sm_area = int(np.count_nonzero(sm))
            if sm_area < min_area:
                continue
            mismatch_in_sm = sm_area
            mismatch_ratio = 1.0

        if mismatch_ratio < 0.14 and placement == "front":
            continue

        # Score balances recall of true mismatch pixels + precision (avoiding hair/good-pixel spill)
        good_spill = int(np.count_nonzero((sm > 0) & (covered > 0.72) & (mean_diff < 18.0)))
        precision = 1.0 - (float(good_spill) / float(max(1, sm_area)))
        score = float(mismatch_in_sm) * (0.35 + 0.65 * precision)
        if score > best_score:
            best_score = score
            best_mask = sm

    if best_mask is not None:
        best_mask = filter_small_components(best_mask, min_area=max(32, min_area // 2))
        if not np.any(best_mask):
            best_mask = None
    return best_mask, dev


def _extract_floating_islands_in_box(fg_alpha: np.ndarray, box, max_island_area: int) -> np.ndarray:
    """Capture complete small disconnected floating objects (stickers, pets, sparkles) touching Gemini's box."""
    h, w = fg_alpha.shape[:2]
    out = np.zeros((h, w), dtype=np.uint8)
    y1, x1, y2, x2 = box
    try:
        import cv2
        fg_bin = (fg_alpha > 0.35).astype(np.uint8) * 255
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(fg_bin, connectivity=8)
        roi = labels[y1:y2, x1:x2]
        cand_ids = np.unique(roi)
        for lbl in cand_ids:
            if lbl == 0:
                continue
            area = int(stats[lbl, cv2.CC_STAT_AREA])
            if area < 36 or area > max_island_area:
                continue
            cx = int(stats[lbl, cv2.CC_STAT_LEFT])
            cy = int(stats[lbl, cv2.CC_STAT_TOP])
            cw = int(stats[lbl, cv2.CC_STAT_WIDTH])
            ch = int(stats[lbl, cv2.CC_STAT_HEIGHT])
            if cx >= max(0, x1 - 18) and cy >= max(0, y1 - 18) and (cx + cw) <= min(w, x2 + 18) and (cy + ch) <= min(h, y2 + 18):
                out[labels == lbl] = 255
    except Exception:
        pass
    return out


def _split_safety_clusters(mask_u8: np.ndarray, min_area: int, merge_dist: int = 22, max_parts: int = 3):
    """Split disconnected leftover back regions into separate layers so hair & wings never merge."""
    if not np.any(mask_u8):
        return []
    try:
        import cv2
        k = merge_dist * 2 + 1
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
        grouped = cv2.dilate(mask_u8, kernel, iterations=1)
        num_labels, labels, stats, _ = cv2.connectedComponentsWithStats(grouped, connectivity=8)
        parts = []
        for lbl in range(1, num_labels):
            part_mask = np.where((labels == lbl) & (mask_u8 > 0), 255, 0).astype(np.uint8)
            area = int(np.count_nonzero(part_mask))
            if area >= min_area:
                parts.append((area, part_mask))
        parts.sort(key=lambda x: x[0], reverse=True)
        return [p[1] for p in parts[:max_parts]]
    except Exception:
        return [mask_u8]


def _composite_region_error(orig_rgba: np.ndarray, comp_rgba: np.ndarray, bbox=None) -> float:
    """Measure weighted RGB + Alpha error between Original and Composite (lower = better match)."""
    if bbox is not None:
        y1, x1, y2, x2 = bbox
        o = orig_rgba[y1:y2, x1:x2].astype(np.float32)
        c = comp_rgba[y1:y2, x1:x2].astype(np.float32)
    else:
        o = orig_rgba.astype(np.float32)
        c = comp_rgba.astype(np.float32)
    if o.size == 0:
        return 0.0
    oa = o[:, :, 3] / 255.0
    ca = c[:, :, 3] / 255.0
    # Premultiplied RGB diff + heavy penalty for uncovered foreground alpha
    o_pre = o[:, :, :3] * oa[:, :, None]
    c_pre = c[:, :, :3] * ca[:, :, None]
    rgb_err = np.mean(np.abs(o_pre - c_pre), axis=2)
    alpha_err = np.abs(oa - ca) * 180.0
    return float(np.mean(rgb_err + alpha_err))


def verify_candidate_improves_composite(
    fg_aligned: np.ndarray,
    cur_comp_rgba: np.ndarray,
    candidate_info: dict,
    placement: str,
    min_gain: float = 0.04,
) -> bool:
    """
    Lazer-Parts Numerical Acceptance Gate:
    Verifies that adding candidate_info genuinely reduces composite error vs Original in its bbox.
    Rejects false-positive cutouts that would make the composite worse!
    """
    fpath = candidate_info.get("file")
    if not fpath or not os.path.isfile(fpath):
        return False
    x1 = int(candidate_info["left"])
    y1 = int(candidate_info["top"])
    x2 = int(candidate_info["right"])
    y2 = int(candidate_info["bottom"])
    if x2 <= x1 or y2 <= y1:
        return False

    try:
        with Image.open(fpath) as ci:
            patch = np.asarray(ci.convert("RGBA"), dtype=np.float32)
        ch, cw = y2 - y1, x2 - x1
        patch = patch[:ch, :cw]
        p_rgb = patch[:, :, :3]
        p_a = patch[:, :, 3] / 255.0

        dst = cur_comp_rgba[y1:y2, x1:x2].astype(np.float32)
        d_rgb = dst[:, :, :3]
        d_a = dst[:, :, 3] / 255.0

        if placement == "back":
            # Candidate goes UNDER existing composite
            out_a = d_a + p_a * (1.0 - d_a)
            safe_a = np.maximum(out_a, 1e-6)
            out_rgb = (d_rgb * d_a[:, :, None] + p_rgb * (p_a * (1.0 - d_a))[:, :, None]) / safe_a[:, :, None]
        else:
            # Candidate goes OVER existing composite
            out_a = p_a + d_a * (1.0 - p_a)
            safe_a = np.maximum(out_a, 1e-6)
            out_rgb = (p_rgb * p_a[:, :, None] + d_rgb * (d_a * (1.0 - p_a))[:, :, None]) / safe_a[:, :, None]

        after_patch = np.dstack((
            np.clip(np.round(out_rgb), 0, 255).astype(np.uint8),
            np.clip(np.round(out_a * 255.0), 0, 255).astype(np.uint8),
        ))
        orig_patch = fg_aligned[y1:y2, x1:x2]
        err_before = _composite_region_error(orig_patch, cur_comp_rgba[y1:y2, x1:x2])
        err_after = _composite_region_error(orig_patch, after_patch)
        return err_after < err_before * (1.0 - min_gain)
    except Exception:
        return True


def save_cropped_mask_layer(fg_rgb, fg_alpha, covered, kept_blobs, canvas_w, canvas_h, out_path, min_area, allow_over_covered=False, is_sam_mask=False):
    if not np.any(kept_blobs):
        return None

    # SAM 2.1 Large masks are already razor-sharp — only use subtle 1px anti-aliasing feather, not heavy dilation!
    if is_sam_mask:
        expanded = dilate_binary(kept_blobs, radius=1)
        try:
            import cv2
            soft_region = cv2.GaussianBlur(expanded.astype(np.float32) / 255.0, (3, 3), 0.7)
        except Exception:
            soft_region = expanded.astype(np.float32) / 255.0
    else:
        expanded = dilate_binary(kept_blobs, radius=3)
        try:
            import cv2
            soft_region = cv2.GaussianBlur(expanded.astype(np.float32) / 255.0, (5, 5), 1.1)
        except Exception:
            soft_region = expanded.astype(np.float32) / 255.0

    if allow_over_covered:
        rec_alpha = np.clip(fg_alpha * soft_region, 0.0, 1.0)
    else:
        seam_allow = np.clip(1.0 - np.maximum(0.0, covered - 0.25) * 1.15, 0.0, 1.0)
        rec_alpha = np.clip(fg_alpha * soft_region * np.maximum(seam_allow, (kept_blobs > 0).astype(np.float32)), 0.0, 1.0)

    rec_alpha_u8 = np.clip(np.round(rec_alpha * 255.0), 0, 255).astype(np.uint8)

    ys, xs = np.where(rec_alpha_u8 > 8)
    if ys.size < max(36, min_area // 2):
        return None

    x1 = max(0, int(xs.min()) - 2)
    y1 = max(0, int(ys.min()) - 2)
    x2 = min(canvas_w, int(xs.max()) + 3)
    y2 = min(canvas_h, int(ys.max()) + 3)

    crop_rgb = np.clip(np.round(fg_rgb[y1:y2, x1:x2]), 0, 255).astype(np.uint8)
    crop_a = rec_alpha_u8[y1:y2, x1:x2]
    crop_rgb[crop_a == 0] = 0

    Image.fromarray(np.dstack((crop_rgb, crop_a)), mode="RGBA").save(out_path, format="PNG", compress_level=1)
    return {
        "file": out_path,
        "left": x1,
        "top": y1,
        "right": x2,
        "bottom": y2,
        "pixels": int(ys.size),
    }


def _apply_z_fixes_in_memory(layers_list, z_order_fixes):
    """Apply Gemini Z-order fixes via depthMedian shift (preserving anatomical eye order)."""
    if not z_order_fixes:
        return False
    changed = False
    for fx in z_order_fixes:
        above_id = fx.get("above")
        below_id = fx.get("below")
        if not above_id or not below_id:
            continue
        # Never invert eyewhite above irides
        if above_id.startswith("eyewhite") and below_id.startswith("irides"):
            continue
        lyr_a = next((l for l in layers_list if l.get("id") == above_id), None)
        lyr_b = next((l for l in layers_list if l.get("id") == below_id), None)
        if lyr_a and lyr_b and lyr_a is not lyr_b:
            da = float(lyr_a.get("depthMedian", 0.5))
            db = float(lyr_b.get("depthMedian", 0.5))
            if da >= db:
                lyr_a["depthMedian"] = db - 0.005
                changed = True
    if changed:
        layers_list.sort(key=lambda l: float(l.get("depthMedian", 0.5)), reverse=True)
    return changed


def run_audit_mode(args, script_dir):
    """
    Mode 1 (Lazer Parts 0.1.40 Retry Audit):
    Checks for missing ear on near-frontal face, high uncovered foreground gap (>4.2%), or
    Gemini-flagged broken core anatomy (`retry_parts`). Caches Pass-1 Gemini QC to avoid duplicate calls.
    """
    with open(args.manifest, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    canvas_w = int(manifest.get("width") or 1024)
    canvas_h = int(manifest.get("height") or 1024)
    layers = manifest.get("layers") or []
    if not layers:
        print(json.dumps({"ok": True, "shouldRetry": False, "retryReasons": [], "retryParts": []}))
        return

    fg_aligned = load_or_extract_aligned_fg(args.source, args.out, canvas_w, canvas_h, script_dir)
    fg_alpha = fg_aligned[:, :, 3].astype(np.float32) / 255.0
    total_fg = max(1, int(np.count_nonzero(fg_alpha > 0.32)))

    qc_comp_rgba, covered = build_qc_composite_precolored(layers, fg_aligned, canvas_w, canvas_h)
    raw_alpha_missing, raw_color_mismatch, _ = compute_mismatch_maps(fg_aligned, qc_comp_rgba, covered)
    missing_ratio = float(np.count_nonzero(raw_alpha_missing > 0)) / float(total_fg)

    layer_ids = [str(l.get("id") or "") for l in layers if l.get("id")]
    id_set = set(layer_ids)

    retry_reasons = []
    retry_parts = []

    # 1. Deterministic Lazer Parts 0.1.40 Missing-Ear check on near-frontal faces
    has_face = "face" in id_set
    has_both_eyes = (
        ("eyelash-l" in id_set and "eyelash-r" in id_set) or
        ("eyewhite-l" in id_set and "eyewhite-r" in id_set) or
        ("eyebrow-l" in id_set and "eyebrow-r" in id_set)
    )
    if has_face and has_both_eyes:
        if ("ears-l" in id_set) ^ ("ears-r" in id_set):
            missing_ear = "ears-r" if "ears-l" in id_set else "ears-l"
            retry_reasons.append(f"missing_ear:{missing_ear}")
            retry_parts.append(missing_ear)
        elif "earwear" in id_set and "ears-l" not in id_set and "ears-r" not in id_set:
            retry_reasons.append("missing_both_ears_with_earwear")
            retry_parts.extend(["ears-l", "ears-r"])

    # 2. High uncovered foreground coverage gap check (> 4.2% missing)
    if missing_ratio > 0.042:
        retry_reasons.append(f"high_uncovered_gap:{missing_ratio * 100:.1f}%")
        for core_tag in ("back hair", "front hair", "headwear", "topwear", "wings", "objects"):
            if core_tag not in retry_parts:
                retry_parts.append(core_tag)

    # 3. Call Gemini Pass-1 QC right now & cache it so Mode 3 reuses it if no ComfyUI retry occurs!
    orig_hi_img, comp_diff_img = render_qc_images(fg_aligned, qc_comp_rgba, raw_alpha_missing, raw_color_mismatch)
    qc_result, qc_status = call_vision_qc_api(
        args.api_provider, args.api_key, args.api_model, args.api_url,
        orig_hi_img, comp_diff_img, layer_ids, pass_num=1
    )

    cache_file = os.path.join(args.out, "qc_pass1_cache.json")
    try:
        with open(cache_file, "w", encoding="utf-8") as cf:
            json.dump({"qc_result": qc_result, "qc_status": qc_status}, cf)
    except Exception:
        pass

    if isinstance(qc_result, dict) and isinstance(qc_result.get("retry_parts"), list):
        for rp in qc_result["retry_parts"]:
            rp_clean = str(rp or "").strip().lower()
            if rp_clean and rp_clean not in retry_parts:
                retry_parts.append(rp_clean)
        if qc_result["retry_parts"]:
            retry_reasons.append("gemini_flagged:" + ",".join(str(x) for x in qc_result["retry_parts"][:4]))

    should_retry = len(retry_reasons) > 0
    print(json.dumps({
        "ok": True,
        "shouldRetry": should_retry,
        "retryReasons": retry_reasons,
        "retryParts": retry_parts,
        "missingRatio": round(missing_ratio, 4),
        "qcStatus": qc_status,
    }))


def run_merge_retry_mode(args, script_dir):
    """
    Mode 2 (Lazer Parts Selective Adoption):
    Merges Pass-1 and Pass-2 (Seed 2) manifests by adopting ONLY missing anatomy (e.g. missing ear,
    headwear, wings) or mathematically better core parts while preserving every good Pass-1 layer!
    """
    if not args.retry_manifest or not os.path.isfile(args.retry_manifest):
        print(json.dumps({"ok": False, "error": "Missing retry manifest"}))
        return

    with open(args.manifest, "r", encoding="utf-8") as f:
        m1 = json.load(f)
    with open(args.retry_manifest, "r", encoding="utf-8") as f:
        m2 = json.load(f)

    canvas_w = int(m1.get("width") or 1024)
    canvas_h = int(m1.get("height") or 1024)
    layers1 = list(m1.get("layers") or [])
    layers2 = list(m2.get("layers") or [])

    fg_aligned = load_or_extract_aligned_fg(args.source, args.out, canvas_w, canvas_h, script_dir)
    fg_alpha = fg_aligned[:, :, 3].astype(np.float32) / 255.0

    retry_parts_set = set(
        p.strip().lower() for p in str(args.retry_parts or "").split(",") if p.strip()
    )
    retry_parts_set.update(["back hair", "headwear", "ears-l", "ears-r", "wings", "tail", "topwear"])

    id_map1 = {str(l.get("id") or "").lower(): idx for idx, l in enumerate(layers1)}
    adopted_parts = []
    swapped_parts = []

    comp1_rgba, _ = build_qc_composite_precolored(layers1, fg_aligned, canvas_w, canvas_h)

    for l2 in layers2:
        lid = str(l2.get("id") or "").lower()
        fpath2 = l2.get("file")
        if not lid or not fpath2 or not os.path.isfile(fpath2):
            continue

        # Validate l2 has real non-hallucinated pixels inside foreground
        try:
            with Image.open(fpath2) as im2:
                a2 = np.asarray(im2.convert("RGBA"), dtype=np.uint8)[:, :, 3]
            x1, y1 = int(l2.get("left", 0)), int(l2.get("top", 0))
            h2, w2 = a2.shape[:2]
            x2, y2 = min(canvas_w, x1 + w2), min(canvas_h, y1 + h2)
            if x2 <= x1 or y2 <= y1:
                continue
            sub_a2 = a2[:y2 - y1, :x2 - x1] > 20
            pix_count = int(np.count_nonzero(sub_a2))
            if pix_count < 90:
                continue
            fg_overlap = float(np.count_nonzero(sub_a2 & (fg_alpha[y1:y2, x1:x2] > 0.25))) / float(pix_count)
            if fg_overlap < 0.25:
                continue
        except Exception:
            continue

        # Case A: Part completely MISSING in Pass 1 (e.g. missing ear, headwear, wings, earwear)
        if lid not in id_map1:
            trial_layers = list(layers1) + [l2]
            trial_layers.sort(key=lambda l: float(l.get("depthMedian", 0.5)), reverse=True)
            trial_comp, _ = build_qc_composite_precolored(trial_layers, fg_aligned, canvas_w, canvas_h)
            bbox = (max(0, y1 - 8), max(0, x1 - 8), min(canvas_h, y2 + 8), min(canvas_w, x2 + 8))
            e_before = _composite_region_error(fg_aligned, comp1_rgba, bbox)
            e_after = _composite_region_error(fg_aligned, trial_comp, bbox)

            is_missing_ear = lid in ("ears-l", "ears-r")
            if e_after < e_before * 0.98 or (is_missing_ear and e_after <= e_before * 1.03):
                # Copy PNG into Pass-1 out_dir so Pass-2 temp folder isn't relied upon later
                dst_path = os.path.join(args.out, "retry_" + os.path.basename(fpath2))
                try:
                    shutil.copy2(fpath2, dst_path)
                    l2_copy = dict(l2)
                    l2_copy["file"] = dst_path
                except Exception:
                    l2_copy = dict(l2)
                layers1.append(l2_copy)
                layers1.sort(key=lambda l: float(l.get("depthMedian", 0.5)), reverse=True)
                id_map1 = {str(l.get("id") or "").lower(): i for i, l in enumerate(layers1)}
                comp1_rgba = trial_comp
                adopted_parts.append(lid)

        # Case B: Flagged core part exists in both — swap ONLY if Pass 2 mathematically beats Pass 1!
        elif lid in retry_parts_set:
            idx1 = id_map1[lid]
            l1 = layers1[idx1]
            ux1 = max(0, min(int(l1.get("left", 0)), x1) - 8)
            uy1 = max(0, min(int(l1.get("top", 0)), y1) - 8)
            ux2 = min(canvas_w, max(int(l1.get("right", x2)), x2) + 8)
            uy2 = min(canvas_h, max(int(l1.get("bottom", y2)), y2) + 8)
            bbox = (uy1, ux1, uy2, ux2)

            trial_layers = list(layers1)
            trial_layers[idx1] = l2
            trial_comp, _ = build_qc_composite_precolored(trial_layers, fg_aligned, canvas_w, canvas_h)

            e_before = _composite_region_error(fg_aligned, comp1_rgba, bbox)
            e_after = _composite_region_error(fg_aligned, trial_comp, bbox)

            if e_after < e_before * 0.96:
                dst_path = os.path.join(args.out, "retry_" + os.path.basename(fpath2))
                try:
                    shutil.copy2(fpath2, dst_path)
                    l2_copy = dict(l2)
                    l2_copy["file"] = dst_path
                except Exception:
                    l2_copy = dict(l2)
                layers1[idx1] = l2_copy
                comp1_rgba = trial_comp
                swapped_parts.append(lid)

    if adopted_parts or swapped_parts:
        m1["layers"] = layers1
        with open(args.manifest, "w", encoding="utf-8") as f:
            json.dump(m1, f, indent=2)
        # Invalidate Pass-1 QC cache because merged layers improved!
        cache_file = os.path.join(args.out, "qc_pass1_cache.json")
        if os.path.isfile(cache_file):
            try:
                os.remove(cache_file)
            except Exception:
                pass

    print(json.dumps({
        "ok": True,
        "adoptedParts": adopted_parts,
        "swappedParts": swapped_parts,
        "changed": bool(adopted_parts or swapped_parts),
    }))


def run_process_mode(args, script_dir):
    """
    Mode 3 (SAM 2.1 Large + Iterative Multi-Pass Gemini Visual Review + Numerical Verification):
    Runs up to 2 iterative review & repair passes (re-rendering the actual composite after Pass 1),
    using SAM 2.1 Large with BBox + Pos/Neg Point Prompts and a Numerical Acceptance Gate.
    """
    with open(args.manifest, "r", encoding="utf-8") as f:
        manifest = json.load(f)

    canvas_w = int(manifest.get("width") or 1024)
    canvas_h = int(manifest.get("height") or 1024)
    layers = list(manifest.get("layers") or [])
    if not layers:
        print(json.dumps({"ok": True, "found": False, "recoveredLayers": [], "zOrderFixes": []}))
        return

    fg_aligned = load_or_extract_aligned_fg(args.source, args.out, canvas_w, canvas_h, script_dir)
    fg_rgb = fg_aligned[:, :, :3].astype(np.float32)
    fg_alpha = fg_aligned[:, :, 3].astype(np.float32) / 255.0
    total_fg = max(1, int(np.count_nonzero(fg_alpha > 0.32)))

    want_recover = str(args.recover).strip() != "0"
    want_retry_loop = str(args.retry).strip() != "0"
    max_review_passes = 2 if (want_retry_loop and args.api_provider != "off" and args.api_key) else 1

    min_area = max(42, int(round((canvas_w * canvas_h) * 0.00005)))
    max_island_area = int(canvas_w * canvas_h * 0.12)
    layer_ids = [str(l.get("id") or "") for l in layers if l.get("id")]
    valid_layer_set = set(layer_ids)

    recovered_layers = []
    detected_labels = []
    all_z_fixes = []
    rejected_count = 0
    claimed_mask = np.zeros((canvas_h, canvas_w), dtype=np.uint8)

    sam_model = None
    sam_dev = "cpu"
    sam_status = "skipped"
    sam_loaded_attempted = False
    pil_mid = None

    last_qc_status = "disabled"
    last_comp_diff_img = None
    review_passes_run = 0
    obj_serial = 0

    for pass_num in range(1, max_review_passes + 1):
        back_recs = [r for r in recovered_layers if r.get("placement") == "back"]
        front_recs = [r for r in recovered_layers if r.get("placement") != "back"]
        cur_stack = back_recs + list(layers) + front_recs

        qc_comp_rgba, covered = build_qc_composite_precolored(cur_stack, fg_aligned, canvas_w, canvas_h)
        raw_alpha_missing, raw_color_mismatch, mean_diff = compute_mismatch_maps(fg_aligned, qc_comp_rgba, covered)

        # On Pass 2, skip early if residual mismatch is already super clean!
        if pass_num > 1:
            resid_ratio = float(np.count_nonzero(raw_color_mismatch > 0)) / float(total_fg)
            if resid_ratio < 0.006:
                break

        orig_hi_img, comp_diff_img = render_qc_images(fg_aligned, qc_comp_rgba, raw_alpha_missing, raw_color_mismatch)
        last_comp_diff_img = comp_diff_img

        # Reuse cached Pass-1 Gemini QC from audit mode if available (saves an API call!)
        qc_result = None
        qc_status = "disabled"
        cache_file = os.path.join(args.out, "qc_pass1_cache.json")
        if pass_num == 1 and os.path.isfile(cache_file):
            try:
                with open(cache_file, "r", encoding="utf-8") as cf:
                    cached = json.load(cf)
                qc_result = cached.get("qc_result")
                qc_status = cached.get("qc_status") or "ok"
                os.remove(cache_file)
            except Exception:
                qc_result = None

        if qc_result is None and args.api_provider != "off" and args.api_key:
            qc_result, qc_status = call_vision_qc_api(
                args.api_provider, args.api_key, args.api_model, args.api_url,
                orig_hi_img, comp_diff_img, layer_ids, pass_num=pass_num
            )

        last_qc_status = qc_status
        if qc_status == "ok":
            review_passes_run += 1

        pass_z_fixes = []
        if isinstance(qc_result, dict) and isinstance(qc_result.get("z_order_fixes"), list):
            for fix in qc_result["z_order_fixes"]:
                if not isinstance(fix, dict):
                    continue
                above_id = str(fix.get("above") or "")
                below_id = str(fix.get("below") or "")
                if above_id in valid_layer_set and below_id in valid_layer_set and above_id != below_id:
                    entry = {"above": above_id, "below": below_id}
                    if entry not in all_z_fixes:
                        all_z_fixes.append(entry)
                        pass_z_fixes.append(entry)

        if pass_z_fixes:
            _apply_z_fixes_in_memory(layers, pass_z_fixes)

        added_this_pass = 0
        if want_recover:
            alpha_missing_blobs = filter_small_components(raw_alpha_missing, min_area=min_area)

            if isinstance(qc_result, dict) and isinstance(qc_result.get("missing_boxes"), list):
                clean_boxes = _dedupe_boxes(qc_result["missing_boxes"], canvas_w, canvas_h)

                if clean_boxes and not sam_loaded_attempted:
                    sam_loaded_attempted = True
                    sam_model, sam_dev, sam_status = load_sam2_session()
                    if sam_model is not None:
                        pil_mid = _make_midgray_pil(fg_aligned)

                for item in clean_boxes:
                    by1, bx1, by2, bx2 = item["box"]
                    placement = item["placement"]
                    display_name = _format_clean_label(item["label"], placement)
                    label_low = display_name.lower()
                    slug = _slugify_label(item["label"], f"obj_{obj_serial + 1}")
                    parent_hint = item["parent"] if item["parent"] in valid_layer_set else ""
                    is_woven_ribbon = any(k in label_low for k in ("ribbon", "wrap", "lace", "string", "braid", "sparkle"))

                    box_gate = np.zeros((canvas_h, canvas_w), dtype=np.uint8)
                    box_gate[by1:by2, bx1:bx2] = 255

                    used_sam = False
                    blobs = None
                    allow_over = (placement == "front")

                    # 1. Precision SAM 2.1 Large with BBox + Pos/Neg Point Prompts
                    if sam_model is not None and pil_mid is not None:
                        sam_m, sam_dev = sam2_segment_guided(
                            sam_model, sam_dev, pil_mid, fg_alpha, covered,
                            raw_alpha_missing, raw_color_mismatch, mean_diff,
                            item, claimed_mask, canvas_w, canvas_h, min_area
                        )
                        if sam_m is not None:
                            blobs = sam_m
                            used_sam = True
                            allow_over = (placement == "front")

                    # 2. Fallback: Diff + Sobel + Floating-Island cutter
                    if not used_sam:
                        floating_mask = _extract_floating_islands_in_box(fg_alpha, item["box"], max_island_area)
                        if placement == "front":
                            source_map = np.maximum(raw_color_mismatch, floating_mask)
                            allow_over = True
                        else:
                            source_map = np.maximum(alpha_missing_blobs, floating_mask)
                            if int(np.count_nonzero((box_gate > 0) & (source_map > 0))) < min_area:
                                source_map = np.maximum(raw_color_mismatch, floating_mask)
                            allow_over = False

                        cand = np.where((box_gate > 0) & (claimed_mask == 0), source_map, 0).astype(np.uint8)
                        blobs = filter_small_components(cand, min_area=min_area)

                        if np.any(blobs) and not is_woven_ribbon:
                            try:
                                import cv2
                                close_k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9))
                                closed = cv2.morphologyEx(blobs, cv2.MORPH_CLOSE, close_k)
                                blobs = np.where((closed > 0) & (box_gate > 0) & (fg_alpha > 0.30) & (claimed_mask == 0), 255, 0).astype(np.uint8)
                            except Exception:
                                pass

                    if blobs is None or not np.any(blobs):
                        continue

                    obj_serial += 1
                    out_fname = f"acc_{obj_serial:02d}_{slug}.png"
                    out_path = os.path.join(args.out, out_fname)
                    info = save_cropped_mask_layer(
                        fg_rgb, fg_alpha, covered, blobs, canvas_w, canvas_h,
                        out_path, min_area,
                        allow_over_covered=allow_over,
                        is_sam_mask=used_sam,
                    )
                    if not info:
                        continue

                    # Numerical Verification Gate (reject cutout if it worsens match vs Original!)
                    if not verify_candidate_improves_composite(fg_aligned, qc_comp_rgba, info, placement, min_gain=0.04):
                        rejected_count += 1
                        try:
                            os.remove(out_path)
                        except Exception:
                            pass
                        continue

                    info["id"] = f"accessories_{obj_serial:02d}_{slug}"
                    info["name"] = display_name if pass_num == 1 else f"{display_name} (R2)"
                    info["placement"] = placement
                    info["parent"] = parent_hint
                    recovered_layers.append(info)
                    detected_labels.append(f"{info['name']} ({placement}{', SAM2L' if used_sam else ''})")
                    claimed_mask = np.maximum(claimed_mask, blobs)
                    added_this_pass += 1

            elif pass_num == 1:
                # Local-only BiRefNet fallback when Gemini QC is disabled or unavailable
                local_info = save_cropped_mask_layer(
                    fg_rgb, fg_alpha, covered, alpha_missing_blobs, canvas_w, canvas_h,
                    os.path.join(args.out, "accessories_extra.png"), min_area,
                    allow_over_covered=False,
                    is_sam_mask=False,
                )
                if local_info:
                    local_info["id"] = "accessories_extra"
                    local_info["name"] = "Accessories (Extra)"
                    local_info["placement"] = "front"
                    local_info["parent"] = ""
                    recovered_layers.append(local_info)
                    added_this_pass += 1

        # After Pass 1, apply Full Hair & Skin Color Protection + Rest-Pose Source Fitting BEFORE Pass 2
        # so Pass 2 visually inspects the TRUE color-corrected & fitted composite!
        back_recs = [r for r in recovered_layers if r.get("placement") == "back"]
        front_recs = [r for r in recovered_layers if r.get("placement") != "back"]
        apply_rest_pose_source_fitting(back_recs + list(layers) + front_recs, fg_aligned, canvas_w, canvas_h)

        # If Pass 1 found nothing to fix and no Z-order swaps, stop early!
        if added_this_pass == 0 and not pass_z_fixes:
            break

    # Release SAM 2.1 Large GPU memory cleanly
    if sam_model is not None:
        del sam_model
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass

    # Final split safety net for any large unclaimed uncovered chunks (> 0.12% canvas)
    if want_recover and args.api_provider != "off" and args.api_key:
        back_recs = [r for r in recovered_layers if r.get("placement") == "back"]
        front_recs = [r for r in recovered_layers if r.get("placement") != "back"]
        cur_comp_rgba, cur_covered = build_composite_and_coverage(back_recs + list(layers) + front_recs, canvas_w, canvas_h)
        rem_alpha_missing, _, _ = compute_mismatch_maps(fg_aligned, cur_comp_rgba, cur_covered)

        safety_min = max(260, int(canvas_w * canvas_h * 0.0012))
        unclaimed_raw = np.where(claimed_mask == 0, rem_alpha_missing, 0).astype(np.uint8)
        unclaimed_clusters = _split_safety_clusters(unclaimed_raw, min_area=safety_min, merge_dist=22, max_parts=3)
        for ci, cluster_mask in enumerate(unclaimed_clusters):
            suffix = "" if ci == 0 else f" {ci + 1}"
            fname = "accessories_back.png" if ci == 0 else f"accessories_back_{ci + 1}.png"
            out_path = os.path.join(args.out, fname)
            extra_info = save_cropped_mask_layer(
                fg_rgb, fg_alpha, cur_covered, cluster_mask, canvas_w, canvas_h,
                out_path, min_area,
                allow_over_covered=False,
                is_sam_mask=False,
            )
            if extra_info and verify_candidate_improves_composite(fg_aligned, cur_comp_rgba, extra_info, "back", min_gain=0.04):
                extra_info["id"] = "accessories_back" if ci == 0 else f"accessories_back_{ci + 1}"
                extra_info["name"] = f"Accessories (Back{suffix})"
                extra_info["placement"] = "back"
                extra_info["parent"] = ""
                recovered_layers.append(extra_info)
                detected_labels.append(f"Accessories (Back{suffix})")
            elif extra_info:
                try:
                    os.remove(out_path)
                except Exception:
                    pass

    # Save final summary_compare.png + qc_spotlight.png
    back_recs = [r for r in recovered_layers if r.get("placement") == "back"]
    front_recs = [r for r in recovered_layers if r.get("placement") != "back"]
    full_stack = back_recs + list(layers) + front_recs
    try:
        final_comp_rgba, _ = build_composite_and_coverage(full_stack, canvas_w, canvas_h)
        final_compare_img = render_comparison_pair(fg_aligned, final_comp_rgba, panel_size=512)
        final_compare_img.save(os.path.join(args.out, "summary_compare.png"), format="PNG", compress_level=1)
        if last_comp_diff_img is not None:
            last_comp_diff_img.save(os.path.join(args.out, "qc_spotlight.png"), format="PNG", compress_level=1)
    except Exception:
        pass

    # Clean up temporary fg cache PNG
    try:
        fg_cache = os.path.join(args.out, "_fg_aligned_cache.png")
        if os.path.isfile(fg_cache):
            os.remove(fg_cache)
    except Exception:
        pass

    print(json.dumps({
        "ok": True,
        "found": len(recovered_layers) > 0,
        "recoveredLayers": recovered_layers,
        "detectedLabels": detected_labels,
        "zOrderFixes": all_z_fixes,
        "qcStatus": last_qc_status,
        "samStatus": sam_status,
        "reviewPasses": review_passes_run,
        "rejectedCount": rejected_count,
        "file": recovered_layers[0]["file"] if recovered_layers else "",
        "left": recovered_layers[0]["left"] if recovered_layers else 0,
        "top": recovered_layers[0]["top"] if recovered_layers else 0,
        "right": recovered_layers[0]["right"] if recovered_layers else 0,
        "bottom": recovered_layers[0]["bottom"] if recovered_layers else 0,
    }))


def main():
    parser = argparse.ArgumentParser(description="Lazer-Parts-grade Gemini QC, SAM 2.1 Large & Dual Retry post-processor")
    parser.add_argument("--mode", default="process", choices=["audit", "merge-retry", "process"], help="Pipeline stage")
    parser.add_argument("--source", required=True, help="Original source image path")
    parser.add_argument("--manifest", required=True, help="Path to Pass-1 manifest.json")
    parser.add_argument("--retry-manifest", default="", help="Path to Pass-2 manifest.json (for merge-retry)")
    parser.add_argument("--retry-parts", default="", help="Comma-separated flagged parts (for merge-retry)")
    parser.add_argument("--out", required=True, help="Output directory")
    parser.add_argument("--recover", default="1", help="1 to recover accessories, 0 to skip")
    parser.add_argument("--retry", default="1", help="1 to enable 2-pass iterative Gemini+SAM review loop")
    parser.add_argument("--api-provider", default="off", help="Vision QC provider")
    parser.add_argument("--api-key", default="", help="API key for Vision QC")
    parser.add_argument("--api-model", default="", help="Model ID for Vision QC")
    parser.add_argument("--api-url", default="", help="Custom OpenAI-compatible URL")
    args = parser.parse_args()

    script_dir = os.path.dirname(os.path.abspath(__file__))

    if not os.path.isfile(args.source) or not os.path.isfile(args.manifest):
        print(json.dumps({"ok": False, "found": False, "error": "Missing source or manifest"}))
        sys.exit(0)

    if args.mode == "audit":
        run_audit_mode(args, script_dir)
    elif args.mode == "merge-retry":
        run_merge_retry_mode(args, script_dir)
    else:
        run_process_mode(args, script_dir)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print(json.dumps({"ok": False, "found": False, "recoveredLayers": [], "zOrderFixes": [], "error": str(e)}))
        sys.exit(0)

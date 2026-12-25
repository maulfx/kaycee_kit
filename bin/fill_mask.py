"""
Kaycee Kit — fill_mask.py
Fills/inpaints user-drawn After Effects Mask region(s) on an image layer using
alpha-aware multi-scale pyramid inpainting (Telea + Navier-Stokes blend),
restoring opaque pixels inside the masked area while keeping outside pixels 100% intact.
"""

import argparse
import json
import math
import os
import sys
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageOps

Image.MAX_IMAGE_PIXELS = None


def _eval_cubic_bezier(p0, p1, p2, p3, steps=24):
    pts = []
    for i in range(steps + 1):
        t = i / float(steps)
        u = 1.0 - t
        uu = u * u
        tt = t * t
        uuu = uu * u
        ttt = tt * t
        x = uuu * p0[0] + 3.0 * uu * t * p1[0] + 3.0 * u * tt * p2[0] + ttt * p3[0]
        y = uuu * p0[1] + 3.0 * uu * t * p1[1] + 3.0 * u * tt * p2[1] + ttt * p3[1]
        pts.append((x, y))
    return pts


def _sample_mask_path(mask_obj):
    verts = mask_obj.get("vertices") or []
    in_t = mask_obj.get("inTangents") or []
    out_t = mask_obj.get("outTangents") or []
    closed = bool(mask_obj.get("closed", True))
    n = len(verts)
    if n == 0:
        return []
    if n == 1:
        return [(float(verts[0][0]), float(verts[0][1]))]

    sampled = []
    seg_count = n if closed else (n - 1)
    for i in range(seg_count):
        j = (i + 1) % n
        v0 = verts[i]
        v1 = verts[j]
        ot = out_t[i] if i < len(out_t) else [0.0, 0.0]
        it = in_t[j] if j < len(in_t) else [0.0, 0.0]

        is_straight = (
            abs(ot[0]) < 1e-4 and abs(ot[1]) < 1e-4 and
            abs(it[0]) < 1e-4 and abs(it[1]) < 1e-4
        )
        if is_straight:
            if not sampled:
                sampled.append((float(v0[0]), float(v0[1])))
            sampled.append((float(v1[0]), float(v1[1])))
        else:
            p0 = (float(v0[0]), float(v0[1]))
            p1 = (float(v0[0]) + float(ot[0]), float(v0[1]) + float(ot[1]))
            p2 = (float(v1[0]) + float(it[0]), float(v1[1]) + float(it[1]))
            p3 = (float(v1[0]), float(v1[1]))
            seg_pts = _eval_cubic_bezier(p0, p1, p2, p3, steps=24)
            if sampled:
                sampled.extend(seg_pts[1:])
            else:
                sampled.extend(seg_pts)
    return sampled


def _morph_mask(mask_u8, expansion):
    exp = int(round(float(expansion or 0)))
    if exp == 0:
        return mask_u8
    radius = min(120, abs(exp))
    k = radius * 2 + 1
    try:
        import cv2
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
        if exp > 0:
            return cv2.dilate(mask_u8, kernel, iterations=1)
        return cv2.erode(mask_u8, kernel, iterations=1)
    except Exception:
        pil_m = Image.fromarray(mask_u8, mode="L")
        if exp > 0:
            pil_m = pil_m.filter(ImageFilter.MaxFilter(size=k))
        else:
            pil_m = pil_m.filter(ImageFilter.MinFilter(size=k))
        return np.asarray(pil_m, dtype=np.uint8)


def rasterize_ae_masks(masks_list, width, height):
    """Rasterize After Effects Brush strokes (single dab or path) and Mask paths (closed or open)."""
    combined = np.zeros((height, width), dtype=np.uint8)
    max_feather = 0.0

    for m in masks_list:
        pts = _sample_mask_path(m)
        if len(pts) < 1:
            continue

        kind = str(m.get("kind") or "mask").lower()
        closed = bool(m.get("closed", True)) and (kind != "brush")
        expansion = float(m.get("expansion") or 0.0)
        feather = max(0.0, float(m.get("feather") or 0.0))
        if feather > max_feather:
            max_feather = feather

        default_stroke = max(14, int(round(max(width, height) * 0.015)))
        stroke_w = max(2, int(round(float(m.get("diameter") or default_stroke))))
        radius = max(1, int(round(stroke_w * 0.5)))

        layer_m = np.zeros((height, width), dtype=np.uint8)
        try:
            import cv2
            poly = np.round(np.array(pts, dtype=np.float32)).astype(np.int32)
            if len(poly) == 1:
                cx, cy = int(poly[0][0]), int(poly[0][1])
                cv2.circle(layer_m, (cx, cy), radius, 255, -1, lineType=cv2.LINE_AA)
                layer_m = (layer_m > 32).astype(np.uint8) * 255
            elif closed and len(poly) >= 3:
                cv2.fillPoly(layer_m, [poly], 255)
            else:
                cv2.polylines(layer_m, [poly], isClosed=False, color=255, thickness=stroke_w, lineType=cv2.LINE_AA)
                # Round start & end caps matching AE's round brush tip
                cv2.circle(layer_m, (int(poly[0][0]), int(poly[0][1])), radius, 255, -1, lineType=cv2.LINE_AA)
                cv2.circle(layer_m, (int(poly[-1][0]), int(poly[-1][1])), radius, 255, -1, lineType=cv2.LINE_AA)
                layer_m = (layer_m > 32).astype(np.uint8) * 255
        except Exception:
            pil_m = Image.new("L", (width, height), 0)
            draw = ImageDraw.Draw(pil_m)
            if len(pts) == 1:
                cx, cy = pts[0]
                draw.ellipse((cx - radius, cy - radius, cx + radius, cy + radius), fill=255)
            elif closed and len(pts) >= 3:
                draw.polygon(pts, fill=255)
            else:
                draw.line(pts, fill=255, width=stroke_w, joint="curve")
                for end_pt in (pts[0], pts[-1]):
                    draw.ellipse((end_pt[0] - radius, end_pt[1] - radius, end_pt[0] + radius, end_pt[1] + radius), fill=255)
            layer_m = np.asarray(pil_m, dtype=np.uint8)

        if abs(expansion) >= 0.5:
            layer_m = _morph_mask(layer_m, expansion)

        if bool(m.get("inverted", False)):
            layer_m = 255 - layer_m

        combined = np.maximum(combined, layer_m)

    return combined, max_feather


def _prefill_transparent_pixels(rgb_u8, alpha_u8, fill_mask_u8):
    """
    Prevent black (0,0,0) transparent pixels outside/near the mask from leaking dark borders
    into OpenCV inpainting by bleeding nearby opaque RGB into transparent regions first.
    """
    invalid = (alpha_u8 < 96) | (fill_mask_u8 > 0)
    if not np.any(invalid) or np.all(invalid):
        return rgb_u8
    try:
        import cv2
        inv_u8 = invalid.astype(np.uint8) * 255
        # Quick coarse bleed for transparent regions so surrounding canvas has clean colors
        h, w = rgb_u8.shape[:2]
        long_side = max(h, w)
        if long_side > 768:
            sc = 768.0 / float(long_side)
            sw, sh = max(32, int(round(w * sc))), max(32, int(round(h * sc)))
            small_rgb = cv2.resize(rgb_u8, (sw, sh), interpolation=cv2.INTER_AREA)
            small_inv = (cv2.resize(inv_u8, (sw, sh), interpolation=cv2.INTER_NEAREST) > 0).astype(np.uint8) * 255
            bgr = cv2.cvtColor(small_rgb, cv2.COLOR_RGB2BGR)
            inpainted = cv2.inpaint(bgr, small_inv, 5, cv2.INPAINT_TELEA)
            up_rgb = cv2.cvtColor(cv2.resize(inpainted, (w, h), interpolation=cv2.INTER_LINEAR), cv2.COLOR_BGR2RGB)
        else:
            bgr = cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2BGR)
            inpainted = cv2.inpaint(bgr, inv_u8, 5, cv2.INPAINT_TELEA)
            up_rgb = cv2.cvtColor(inpainted, cv2.COLOR_BGR2RGB)
        out = rgb_u8.copy()
        out[invalid] = up_rgb[invalid]
        return out
    except Exception:
        pass
    return rgb_u8


def multiscale_inpaint(rgb_u8, alpha_u8, fill_mask_u8, feather_px=1.5):
    """
    Multi-scale Telea + Navier-Stokes inpainting:
      - Preserves crisp local detail near the mask boundary (fine pass)
      - Produces smooth, artifact-free gradients across wide empty holes (coarse pass)
      - Restores opaque alpha=255 inside the filled mask, untouched outside.
    """
    h, w = rgb_u8.shape[:2]
    clean_rgb = _prefill_transparent_pixels(rgb_u8, alpha_u8, fill_mask_u8)

    # Slightly expand inpaint computation mask by 2px so edge anti-aliasing around holes is clean
    comp_mask = _morph_mask(fill_mask_u8, 2)

    try:
        import cv2
        bgr = cv2.cvtColor(clean_rgb, cv2.COLOR_RGB2BGR)

        # Measure hole radius to decide if coarse pass helps
        dist = cv2.distanceTransform((comp_mask > 0).astype(np.uint8), cv2.DIST_L2, 5)
        max_r = float(dist.max()) if dist.size > 0 else 0.0

        # Fine pass at native (or capped 2048px) resolution
        long_side = max(h, w)
        if long_side > 2048:
            fsc = 2048.0 / float(long_side)
            fw, fh = max(64, int(round(w * fsc))), max(64, int(round(h * fsc)))
            bgr_f = cv2.resize(bgr, (fw, fh), interpolation=cv2.INTER_AREA)
            msk_f = (cv2.resize(comp_mask, (fw, fh), interpolation=cv2.INTER_NEAREST) > 0).astype(np.uint8) * 255
            fine_t = cv2.inpaint(bgr_f, msk_f, 5, cv2.INPAINT_TELEA)
            fine_n = cv2.inpaint(bgr_f, msk_f, 5, cv2.INPAINT_NS)
            fine_bgr = cv2.resize(
                np.clip(fine_t.astype(np.float32) * 0.6 + fine_n.astype(np.float32) * 0.4, 0, 255).astype(np.uint8),
                (w, h),
                interpolation=cv2.INTER_LINEAR,
            )
        else:
            fine_t = cv2.inpaint(bgr, comp_mask, 5, cv2.INPAINT_TELEA)
            fine_n = cv2.inpaint(bgr, comp_mask, 5, cv2.INPAINT_NS)
            fine_bgr = np.clip(fine_t.astype(np.float32) * 0.6 + fine_n.astype(np.float32) * 0.4, 0, 255).astype(np.uint8)

        filled_rgb = cv2.cvtColor(fine_bgr, cv2.COLOR_BGR2RGB).astype(np.float32)

        # Coarse pyramid pass for medium/large holes (radius > 16px)
        if max_r > 16.0 and long_side > 420:
            target_coarse = max(256, min(512, int(round(long_side * 16.0 / max_r))))
            csc = target_coarse / float(long_side)
            cw, ch = max(64, int(round(w * csc))), max(64, int(round(h * csc)))
            bgr_c = cv2.resize(bgr, (cw, ch), interpolation=cv2.INTER_AREA)
            msk_c = (cv2.resize(comp_mask, (cw, ch), interpolation=cv2.INTER_NEAREST) > 0).astype(np.uint8) * 255
            c_t = cv2.inpaint(bgr_c, msk_c, 6, cv2.INPAINT_TELEA)
            c_n = cv2.inpaint(bgr_c, msk_c, 6, cv2.INPAINT_NS)
            c_blend = np.clip(c_t.astype(np.float32) * 0.55 + c_n.astype(np.float32) * 0.45, 0, 255).astype(np.uint8)
            coarse_rgb = cv2.cvtColor(
                cv2.resize(c_blend, (w, h), interpolation=cv2.INTER_CUBIC),
                cv2.COLOR_BGR2RGB,
            ).astype(np.float32)

            # Blend fine near boundary -> coarse deep inside large empty area
            inner_w = np.clip((dist - 6.0) / max(12.0, min(32.0, max_r * 0.45)), 0.0, 0.78)
            filled_rgb = filled_rgb * (1.0 - inner_w[:, :, None]) + coarse_rgb * inner_w[:, :, None]

        # Smooth feather mask at boundary
        eff_feather = max(1.0, min(25.0, float(feather_px)))
        k_f = max(3, int(round(eff_feather * 4.0)) | 1)
        blend_m = cv2.GaussianBlur(fill_mask_u8.astype(np.float32) / 255.0, (k_f, k_f), eff_feather)
        # Ensure interior of drawn mask gets full 100% fill
        blend_m = np.maximum(blend_m, (fill_mask_u8 > 200).astype(np.float32))
    except Exception:
        # Pure PIL fallback if cv2 missing
        pil_rgb = Image.fromarray(clean_rgb, mode="RGB")
        blurred = np.asarray(pil_rgb.filter(ImageFilter.GaussianBlur(radius=12)), dtype=np.float32)
        filled_rgb = blurred
        blend_m = (fill_mask_u8.astype(np.float32) / 255.0)

    orig_rgb_f = rgb_u8.astype(np.float32)
    orig_a_f = alpha_u8.astype(np.float32) / 255.0

    # Composite filled RGB & restore opaque alpha inside masked area
    out_rgb = orig_rgb_f * (1.0 - blend_m[:, :, None]) + filled_rgb * blend_m[:, :, None]
    out_a = np.maximum(orig_a_f, blend_m)

    out_rgb_u8 = np.clip(np.round(out_rgb), 0, 255).astype(np.uint8)
    out_a_u8 = np.clip(np.round(out_a * 255.0), 0, 255).astype(np.uint8)
    out_rgb_u8[out_a_u8 == 0] = 0

    return Image.fromarray(np.dstack((out_rgb_u8, out_a_u8)), mode="RGBA")


def main():
    parser = argparse.ArgumentParser(description="Kaycee AE Mask Area Filler")
    parser.add_argument("-i", "--input", required=True, help="Input image path")
    parser.add_argument("-m", "--masks", required=True, help="JSON file with AE mask paths")
    parser.add_argument("-o", "--output", required=True, help="Output PNG path")
    args = parser.parse_args()

    if not os.path.isfile(args.input):
        sys.stderr.write(f"Input file not found: {args.input}\n")
        sys.exit(1)
    if not os.path.isfile(args.masks):
        sys.stderr.write(f"Masks JSON file not found: {args.masks}\n")
        sys.exit(1)

    os.makedirs(os.path.dirname(os.path.abspath(args.output)), exist_ok=True)

    print("[PROGRESS:20] Reading AE mask path(s)...", flush=True)
    with open(args.masks, "r", encoding="utf-8") as f:
        mask_payload = json.load(f)

    masks_list = mask_payload.get("masks") if isinstance(mask_payload, dict) else mask_payload
    if not masks_list:
        sys.stderr.write("No valid AE masks provided.\n")
        sys.exit(1)

    with Image.open(args.input) as raw_img:
        img = ImageOps.exif_transpose(raw_img).convert("RGBA")
        w, h = img.size
        arr = np.asarray(img, dtype=np.uint8)
        rgb_u8 = arr[:, :, :3]
        alpha_u8 = arr[:, :, 3]

    print("[PROGRESS:40] Rasterizing mask region...", flush=True)
    fill_mask_u8, max_feather = rasterize_ae_masks(masks_list, w, h)
    if not np.any(fill_mask_u8 > 0):
        sys.stderr.write("Mask area is empty (0 pixels inside image bounds).\n")
        sys.exit(1)

    print("[PROGRESS:65] Filling masked ROI only...", flush=True)
    # Crop strictly to a local ROI around the drawn mask(s) + context margin
    # so the rest of the image is NEVER processed or altered.
    ys, xs = np.where(fill_mask_u8 > 0)
    mx1, my1, mx2, my2 = int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1
    mw = mx2 - mx1
    mh = my2 - my1
    pad = max(64, min(220, int(round(max(mw, mh) * 0.65))))
    rx1 = max(0, mx1 - pad)
    ry1 = max(0, my1 - pad)
    rx2 = min(w, mx2 + pad)
    ry2 = min(h, my2 + pad)

    roi_result = multiscale_inpaint(
        rgb_u8[ry1:ry2, rx1:rx2],
        alpha_u8[ry1:ry2, rx1:rx2],
        fill_mask_u8[ry1:ry2, rx1:rx2],
        feather_px=max(1.5, max_feather * 0.5),
    )

    out_arr = arr.copy()
    out_arr[ry1:ry2, rx1:rx2] = np.asarray(roi_result, dtype=np.uint8)
    result = Image.fromarray(out_arr, mode="RGBA")

    print("[PROGRESS:90] Saving filled PNG...", flush=True)
    result.save(args.output, format="PNG", compress_level=1)
    print("[PROGRESS:100] Masked area filled successfully!", flush=True)
    print(f"[SUCCESS] {args.output}", flush=True)


if __name__ == "__main__":
    main()

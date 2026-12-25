import sys
import os
import argparse
import numpy as np

# Completely disable Pillow's decompression bomb limit for high-res images
from PIL import Image, ImageOps, ImageFilter
Image.MAX_IMAGE_PIXELS = None


def get_model_key(requested_model: str) -> str:
    """Map user-selected model option to rembg model session key."""
    m = (requested_model or "").lower().strip()
    if m in ("isnet", "hair", "detail"):
        return "isnet-general-use"
    return "birefnet-general"


def _blur_float(arr: np.ndarray, sigma: float) -> np.ndarray:
    """Fast Gaussian blur on 2D or 3D float32 array with cv2 -> scipy -> PIL fallback."""
    if sigma <= 0.1:
        return arr
    try:
        import cv2
        ksize = max(3, int(round(sigma * 4.0)) | 1)
        return cv2.GaussianBlur(arr, (ksize, ksize), sigmaX=sigma, sigmaY=sigma, borderType=cv2.BORDER_REPLICATE)
    except Exception:
        pass
    try:
        from scipy.ndimage import gaussian_filter
        if arr.ndim == 3:
            return gaussian_filter(arr, sigma=(sigma, sigma, 0.0), mode="nearest")
        return gaussian_filter(arr, sigma=sigma, mode="nearest")
    except Exception:
        pass
    # Pure PIL fallback (always available)
    if arr.ndim == 2:
        u8 = np.clip(arr * 255.0, 0, 255).astype(np.uint8)
        out = Image.fromarray(u8, mode="L").filter(ImageFilter.GaussianBlur(radius=sigma))
        return np.asarray(out, dtype=np.float32) / 255.0
    chans = []
    for c in range(arr.shape[2]):
        u8 = np.clip(arr[:, :, c], 0, 255).astype(np.uint8)
        out = Image.fromarray(u8, mode="L").filter(ImageFilter.GaussianBlur(radius=sigma))
        chans.append(np.asarray(out, dtype=np.float32))
    return np.stack(chans, axis=2)


def _erode_alpha_soft(alpha: np.ndarray, ksize: int) -> np.ndarray:
    """Light morphological erosion for trimming upscaled outer fringe on very large images."""
    if ksize < 3:
        return alpha
    try:
        import cv2
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (ksize, ksize))
        return cv2.erode(alpha, kernel, iterations=1)
    except Exception:
        u8 = np.clip(alpha * 255.0, 0, 255).astype(np.uint8)
        out = Image.fromarray(u8, mode="L").filter(ImageFilter.MinFilter(size=ksize))
        return np.asarray(out, dtype=np.float32) / 255.0


def refine_and_decontaminate(img: Image.Image, raw_mask: Image.Image, invert: bool = False) -> Image.Image:
    """
    Eliminate white/colored background fringes (halos) on outlines—especially on high-res images
    where 1024px model masks get upscaled to 1600px–8000px+:
      1. Resolution-adaptive matte levels tightening (trims upscaled low-alpha white skirt).
      2. Optional BG Cutout invert mode (keeps background, makes character transparent).
      3. Multi-scale edge color decontamination (bleeds clean kept-side RGB outward into
         semi-transparent edge pixels without eating thin hair or dark lineart).
      4. Clean zero-RGB premultiply hygiene on fully transparent pixels.
    """
    rgb_img = img.convert("RGB")
    orig_w, orig_h = rgb_img.size
    if raw_mask.size != (orig_w, orig_h):
        raw_mask = raw_mask.resize((orig_w, orig_h), Image.Resampling.LANCZOS)
    if raw_mask.mode != "L":
        raw_mask = raw_mask.convert("L")

    rgb = np.asarray(rgb_img, dtype=np.float32)          # H x W x 3 (0..255)
    alpha = np.asarray(raw_mask, dtype=np.float32) / 255.0  # H x W (0..1)

    long_side = max(orig_w, orig_h)
    scale_ratio = max(1.0, long_side / 1024.0)

    # 1. Resolution-adaptive matte refinement (removes upscaled outer haze without killing fine hair)
    low_clip = min(0.14, 0.04 + 0.035 * (scale_ratio - 1.0))
    high_clip = max(0.91, 0.96 - 0.015 * (scale_ratio - 1.0))
    alpha = np.clip((alpha - low_clip) / max(1e-4, high_clip - low_clip), 0.0, 1.0)

    # If BG Cutout (invert) mode: flip alpha so background is kept and character becomes transparent
    if invert:
        alpha = 1.0 - alpha

    # On large images (> 1400px), gently tighten only the semi-transparent outer skirt
    if long_side > 1400:
        erode_k = 3 if long_side <= 2800 else 5
        eroded = _erode_alpha_soft(alpha, erode_k)
        # Only pull back pixels that are already in the soft fringe zone (< 0.88),
        # leaving solid interiors and crisp thin lineart intact.
        fringe_weight = np.clip((0.88 - alpha) / 0.88, 0.0, 1.0) * min(0.45, 0.22 + 0.08 * (scale_ratio - 1.0))
        alpha = alpha * (1.0 - fringe_weight) + eroded * fringe_weight
        alpha = np.clip((alpha - 0.02) / 0.98, 0.0, 1.0)

    # 2. Multi-scale foreground color decontamination (replaces white bg spill on edge pixels)
    # Use high-confidence foreground pixels (alpha >= 0.88) as clean color seeds so crisp
    # 1px anime outlines bleed their own dark/colored ink outward instead of background white.
    work_scale = 1.0
    if long_side > 2400:
        work_scale = 2048.0 / float(long_side)
        work_w = max(64, int(round(orig_w * work_scale)))
        work_h = max(64, int(round(orig_h * work_scale)))
        rgb_work = np.asarray(rgb_img.resize((work_w, work_h), Image.Resampling.BILINEAR), dtype=np.float32)
        alpha_u8_tmp = np.clip(alpha * 255.0, 0, 255).astype(np.uint8)
        alpha_work = np.asarray(
            Image.fromarray(alpha_u8_tmp, mode="L").resize((work_w, work_h), Image.Resampling.BILINEAR),
            dtype=np.float32,
        ) / 255.0
    else:
        rgb_work = rgb
        alpha_work = alpha

    seed_w = np.where(alpha_work >= 0.86, np.power(alpha_work, 6.0), 0.0).astype(np.float32)
    cur_rgb = rgb_work.copy()
    cur_w = seed_w.copy()

    base_sigmas = [1.2, 3.0, 7.0]
    sigma_mul = min(2.0, max(1.0, (long_side * work_scale) / 1024.0))
    for s in base_sigmas:
        sig = s * sigma_mul
        weighted_rgb = cur_rgb * cur_w[:, :, None]
        blur_rgb = _blur_float(weighted_rgb, sig)
        blur_w = _blur_float(cur_w, sig)
        valid = blur_w > 1e-4
        extrap = np.where(valid[:, :, None], blur_rgb / np.maximum(blur_w[:, :, None], 1e-6), cur_rgb)
        # Keep original clean foreground untouched; fill low-confidence edge/outer pixels
        need_fill = np.clip(1.0 - cur_w, 0.0, 1.0)
        cur_rgb = cur_rgb * (1.0 - need_fill[:, :, None]) + extrap * need_fill[:, :, None]
        cur_w = np.maximum(cur_w, np.where(valid, np.minimum(1.0, blur_w * 2.5), 0.0))

    if work_scale < 1.0:
        decontam_u8 = np.clip(cur_rgb, 0, 255).astype(np.uint8)
        decontam_rgb = np.asarray(
            Image.fromarray(decontam_u8, mode="RGB").resize((orig_w, orig_h), Image.Resampling.BILINEAR),
            dtype=np.float32,
        )
    else:
        decontam_rgb = cur_rgb

    # Blend decontaminated color smoothly across the entire semi-transparent edge band (alpha < 0.95).
    # Solid interior (alpha >= 0.95) keeps 100% original pixels for zero sharpness loss.
    edge_blend = np.clip((0.95 - alpha) / 0.30, 0.0, 1.0)
    final_rgb = rgb * (1.0 - edge_blend[:, :, None]) + decontam_rgb * edge_blend[:, :, None]

    # 3. Clean alpha & zero out RGB in fully transparent regions (prevents white bleed in AE scaling)
    alpha_u8 = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)
    rgb_u8 = np.clip(np.round(final_rgb), 0, 255).astype(np.uint8)
    rgb_u8[alpha_u8 == 0] = 0

    rgba = np.dstack((rgb_u8, alpha_u8))
    return Image.fromarray(rgba, mode="RGBA")


def safe_remove_background(img: Image.Image, session, max_inference_dim: int = 4096, invert: bool = False) -> Image.Image:
    """
    Safely process images of any size (even 8K, 12K, 100MP+) without OOM or memory crashes.
    Computes clean raw neural mask, then applies adaptive anti-halo matte & color decontamination.
    """
    import rembg

    if img.mode not in ("RGB", "RGBA"):
        img = img.convert("RGBA" if "A" in img.mode else "RGB")

    orig_w, orig_h = img.size
    long_side = max(orig_w, orig_h)

    if long_side > max_inference_dim:
        scale = max_inference_dim / float(long_side)
        proc_w = int(round(orig_w * scale))
        proc_h = int(round(orig_h * scale))
        print(f"[PROGRESS:45] Smart-scaling high-res ({orig_w}x{orig_h} -> {proc_w}x{proc_h}) for safe inference...", flush=True)
        proc_img = img.resize((proc_w, proc_h), Image.Resampling.LANCZOS)
        raw_mask = rembg.remove(proc_img, session=session, only_mask=True, post_process_mask=False)
    else:
        print("[PROGRESS:50] Generating precision alpha mask...", flush=True)
        raw_mask = rembg.remove(img, session=session, only_mask=True, post_process_mask=False)

    print("[PROGRESS:78] Cleaning outline & removing edge halo...", flush=True)
    return refine_and_decontaminate(img, raw_mask, invert=invert)


def main():
    parser = argparse.ArgumentParser(description="Kaycee Image Background Remover")
    parser.add_argument("-i", "--input", required=True, help="Input image file path")
    parser.add_argument("-o", "--output", required=True, help="Output PNG file path")
    parser.add_argument("-m", "--model", default="birefnet", help="AI Model choice (birefnet, isnet, fast)")
    parser.add_argument("--invert", action="store_true", help="Keep background instead of character (BG Cutout)")

    args = parser.parse_args()

    input_path = os.path.abspath(args.input)
    output_path = os.path.abspath(args.output)

    if not os.path.isfile(input_path):
        sys.stderr.write(f"Input file not found: {input_path}\n")
        sys.exit(1)

    out_dir = os.path.dirname(output_path)
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    print("[PROGRESS:15] Initializing AI Engine...", flush=True)

    model_name = get_model_key(args.model)
    script_dir = os.path.dirname(os.path.abspath(__file__))

    try:
        if script_dir not in sys.path:
            sys.path.insert(0, script_dir)
        import gpu_env
        gpu_env.register_runtime_paths(script_dir)
        providers, compute_label = gpu_env.get_ort_providers()
        cpu_threads = gpu_env.recommended_cpu_threads()
    except Exception:
        providers, compute_label = ["CPUExecutionProvider"], "CPU"
        cpu_threads = 4

    try:
        import onnxruntime as ort
        import rembg
    except Exception as e:
        sys.stderr.write(f"Failed to load AI libraries: {e}\n")
        sys.exit(1)

    def make_session(target_name, target_providers):
        opts = ort.SessionOptions()
        opts.inter_op_num_threads = cpu_threads
        opts.intra_op_num_threads = cpu_threads
        return rembg.new_session(target_name, sess_opts=opts, providers=target_providers)

    def init_with_fallback(primary_name, target_providers):
        try:
            return make_session(primary_name, target_providers), primary_name
        except Exception as e:
            print(f"[WARN] Failed to load {primary_name} on {target_providers[0]}: {e}. Trying fallback...", flush=True)
            fallbacks = ["isnet-general-use", "birefnet-general-lite", "u2net"]
            for fb in fallbacks:
                if fb == primary_name:
                    continue
                try:
                    sess = make_session(fb, target_providers)
                    print(f"[INFO] Using fallback model: {fb}", flush=True)
                    return sess, fb
                except Exception:
                    continue
        return None, primary_name

    print(f"[PROGRESS:30] Loading AI Model ({model_name}) on {compute_label}...", flush=True)

    session, model_name = init_with_fallback(model_name, providers)
    if session is None and providers != ["CPUExecutionProvider"]:
        print("[WARN] GPU model initialization failed. Falling back to CPU...", flush=True)
        providers = ["CPUExecutionProvider"]
        compute_label = "CPU"
        session, model_name = init_with_fallback(model_name, providers)

    if session is None:
        sys.stderr.write("Failed to initialize any AI background removal model.\n")
        sys.exit(1)

    try:
        with Image.open(input_path) as raw_img:
            # Handle EXIF orientation properly
            img = ImageOps.exif_transpose(raw_img)

            # Perform safe, high-resolution background removal (auto CPU retry if GPU VRAM exhausted)
            try:
                cutout = safe_remove_background(img, session=session, invert=args.invert)
            except Exception as gpu_err:
                if providers == ["CPUExecutionProvider"]:
                    raise
                print(f"[WARN] GPU inference failed ({gpu_err}). Retrying cleanly on CPU...", flush=True)
                cpu_session = make_session(model_name, ["CPUExecutionProvider"])
                cutout = safe_remove_background(img, session=cpu_session, invert=args.invert)

            print("[PROGRESS:90] Saving transparent PNG...", flush=True)
            cutout.save(output_path, format="PNG", compress_level=1)

        print(f"[PROGRESS:100] Background removed successfully! ({compute_label})", flush=True)
        print(f"[SUCCESS] {output_path}", flush=True)
        sys.exit(0)
    except Exception as e:
        sys.stderr.write(f"Background removal error: {e}\n")
        sys.exit(1)


if __name__ == "__main__":
    main()

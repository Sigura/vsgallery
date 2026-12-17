/**
 * Content-aware fill by multi-scale PatchMatch (Barnes et al., SIGGRAPH 2009) with patch voting
 * (expectation maximization): masked pixels are rebuilt from patches of the unmasked surroundings,
 * coarse to fine.
 */

export interface InpaintOptions {
  /** Patches are (2r+1)². */
  patchRadius?: number;
  seed?: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const MAX_DIST = 65535;
const CHANNELS = 4;
const MAX_PIXEL_SSD = CHANNELS * 255 * 255;

/** Vote weight by normalised patch distance: 0.5 − 0.5·tanh(k·(d − 0.1)), with weight(0) = 0.999. */
const SIMILARITY = (() => {
  const k = Math.atanh(0.998) / 0.1;
  const t = new Float64Array(MAX_DIST + 1);
  for (let i = 0; i <= MAX_DIST; i++) t[i] = 0.5 - 0.5 * Math.tanh(k * (i / MAX_DIST - 0.1));
  return t;
})();

interface Level {
  w: number;
  h: number;
  img: Float32Array;
  mask: Uint8Array;
  /** Summed-area table of `mask`, (w+1)×(h+1). */
  sat: Int32Array;
}

function makeLevel(w: number, h: number, img: Float32Array, mask: Uint8Array): Level {
  const sat = new Int32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += mask[y * w + x];
      sat[(y + 1) * (w + 1) + x + 1] = sat[y * (w + 1) + x + 1] + row;
    }
  }
  return { w, h, img, mask, sat };
}

/** Masked pixels within the square of radius `r` around (x, y), clipped to the level. */
function maskedNear(l: Level, x: number, y: number, r: number): number {
  const x0 = Math.max(0, x - r);
  const y0 = Math.max(0, y - r);
  const x1 = Math.min(l.w, x + r + 1);
  const y1 = Math.min(l.h, y + r + 1);
  const W = l.w + 1;
  return l.sat[y1 * W + x1] - l.sat[y0 * W + x1] - l.sat[y1 * W + x0] + l.sat[y0 * W + x0];
}

function maskedCount(l: Level): number {
  return l.sat[l.sat.length - 1];
}

const KERNEL = [1, 3, 3, 1];

/**
 * Halves the level with a 4×4 binomial filter over the unmasked pixels; a coarse pixel is masked
 * when most of its filter weight falls on masked pixels.
 */
function downsample(l: Level): Level {
  const w = Math.ceil(l.w / 2);
  const h = Math.ceil(l.h / 2);
  const img = new Float32Array(w * h * CHANNELS);
  const mask = new Uint8Array(w * h);
  const known = [0, 0, 0, 0];
  const all = [0, 0, 0, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      known.fill(0);
      all.fill(0);
      let wKnown = 0;
      let wAll = 0;
      for (let ky = 0; ky < 4; ky++) {
        const fy = 2 * y - 1 + ky;
        if (fy < 0 || fy >= l.h) continue;
        for (let kx = 0; kx < 4; kx++) {
          const fx = 2 * x - 1 + kx;
          if (fx < 0 || fx >= l.w) continue;
          const k = KERNEL[ky] * KERNEL[kx];
          const i = fy * l.w + fx;
          for (let c = 0; c < CHANNELS; c++) all[c] += k * l.img[i * CHANNELS + c];
          wAll += k;
          if (l.mask[i]) continue;
          for (let c = 0; c < CHANNELS; c++) known[c] += k * l.img[i * CHANNELS + c];
          wKnown += k;
        }
      }
      const o = y * w + x;
      mask[o] = 2 * wKnown < wAll ? 1 : 0;
      for (let c = 0; c < CHANNELS; c++) img[o * CHANNELS + c] = wKnown ? known[c] / wKnown : all[c] / wAll;
    }
  }
  return makeLevel(w, h, img, mask);
}

/** Nearest-neighbour field: for each target pixel, the centre of its best source patch and the distance. */
interface Nnf {
  w: number;
  h: number;
  sx: Int32Array;
  sy: Int32Array;
  d: Int32Array;
}

function newNnf(w: number, h: number): Nnf {
  return { w, h, sx: new Int32Array(w * h), sy: new Int32Array(w * h), d: new Int32Array(w * h) };
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Matcher {
  private readonly total: number;

  constructor(
    private readonly R: number,
    private readonly rand: () => number,
  ) {
    this.total = (2 * R + 1) ** 2 * MAX_PIXEL_SSD;
  }

  /**
   * SSD between the target patch at (tx, ty) and the source patch at (sx, sy), scaled to
   * [0, MAX_DIST]; masked or out-of-bounds pixels count as the maximum difference. Stops early
   * (returning MAX_DIST) once the result cannot be below `cutoff`.
   */
  distance(target: Float32Array, src: Level, tx: number, ty: number, sx: number, sy: number, cutoff: number): number {
    const { w, h, img, mask } = src;
    const R = this.R;
    const limit = ((cutoff + 1) * this.total) / MAX_DIST;
    let s = 0;
    for (let dy = -R; dy <= R; dy++) {
      const yt = ty + dy;
      const ys = sy + dy;
      for (let dx = -R; dx <= R; dx++) {
        const xt = tx + dx;
        const xs = sx + dx;
        if (xt < 0 || yt < 0 || xt >= w || yt >= h || xs < 0 || ys < 0 || xs >= w || ys >= h || mask[ys * w + xs]) {
          s += MAX_PIXEL_SSD;
          continue;
        }
        const a = (yt * w + xt) * CHANNELS;
        const b = (ys * w + xs) * CHANNELS;
        const d0 = target[a] - img[b];
        const d1 = target[a + 1] - img[b + 1];
        const d2 = target[a + 2] - img[b + 2];
        const d3 = target[a + 3] - img[b + 3];
        s += d0 * d0 + d1 * d1 + d2 * d2 + d3 * d3;
      }
      if (s >= limit) return MAX_DIST;
    }
    return Math.floor((MAX_DIST * s) / this.total);
  }

  randomize(f: Nnf): void {
    for (let i = 0; i < f.w * f.h; i++) {
      f.sx[i] = Math.floor(this.rand() * f.w);
      f.sy[i] = Math.floor(this.rand() * f.h);
    }
  }

  /** Initial guess from the coarser field: the same relative match, doubled. */
  upscale(c: Nnf, w: number, h: number): Nnf {
    const f = newNnf(w, h);
    for (let y = 0; y < h; y++) {
      const cy = Math.min(c.h - 1, y >> 1);
      for (let x = 0; x < w; x++) {
        const ci = cy * c.w + Math.min(c.w - 1, x >> 1);
        const i = y * w + x;
        f.sx[i] = Math.min(w - 1, 2 * c.sx[ci] + (x & 1));
        f.sy[i] = Math.min(h - 1, 2 * c.sy[ci] + (y & 1));
      }
    }
    return f;
  }

  /** PatchMatch: alternating scanline propagation plus random search, `passes` times. */
  minimize(f: Nnf, target: Float32Array, src: Level, passes: number): void {
    const { w, h } = src;
    const R = this.R;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (maskedNear(src, x, y, R) === 0) {
          f.sx[i] = x;
          f.sy[i] = y;
          f.d[i] = 0;
        } else {
          f.d[i] = this.distance(target, src, x, y, f.sx[i], f.sy[i], MAX_DIST);
        }
      }
    }
    for (let pass = 0; pass < passes; pass++) {
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (f.d[y * w + x] > 0) this.improve(f, target, src, x, y, 1);
      for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) if (f.d[y * w + x] > 0) this.improve(f, target, src, x, y, -1);
    }
  }

  private improve(f: Nnf, target: Float32Array, src: Level, x: number, y: number, dir: number): void {
    const { w, h } = src;
    const i = y * w + x;
    const tryAt = (sx: number, sy: number) => {
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) return;
      const d = this.distance(target, src, x, y, sx, sy, f.d[i]);
      if (d < f.d[i]) {
        f.sx[i] = sx;
        f.sy[i] = sy;
        f.d[i] = d;
      }
    };
    // Propagation: the already visited neighbour's match, shifted by the same step.
    const px = x - dir;
    if (px >= 0 && px < w) tryAt(f.sx[i - dir] + dir, f.sy[i - dir]);
    const py = y - dir;
    if (py >= 0 && py < h) tryAt(f.sx[i - dir * w], f.sy[i - dir * w] + dir);
    for (let r = Math.max(w, h); r >= 1; r >>= 1) {
      const sx = Math.max(0, Math.min(w - 1, f.sx[i] + Math.floor(this.rand() * (2 * r + 1)) - r));
      const sy = Math.max(0, Math.min(h - 1, f.sy[i] + Math.floor(this.rand() * (2 * r + 1)) - r));
      tryAt(sx, sy);
    }
  }

  /**
   * Expectation step: every pixel becomes the similarity-weighted average of the source pixels that
   * the overlapping patches put on it. With `fine`, the votes come from the next finer source
   * (coordinates ×2) and fill `out` at that size.
   */
  vote(f: Nnf, src: Level, out: Float32Array, fine?: Level): void {
    const { w, h } = src;
    const R = this.R;
    const from = fine ?? src;
    const scale = fine ? 2 : 1;
    const acc = new Float64Array(from.w * from.h * CHANNELS);
    const wsum = new Float64Array(from.w * from.h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (maskedNear(src, x, y, 2 * R) === 0) {
          // Every overlapping patch is pinned to itself: the vote is the source pixel.
          for (let uy = 0; uy < scale; uy++) {
            for (let ux = 0; ux < scale; ux++) {
              const fx = scale * x + ux;
              const fy = scale * y + uy;
              if (fx >= from.w || fy >= from.h || from.mask[fy * from.w + fx]) continue;
              const o = fy * from.w + fx;
              for (let c = 0; c < CHANNELS; c++) acc[o * CHANNELS + c] = from.img[o * CHANNELS + c];
              wsum[o] = 1;
            }
          }
          continue;
        }
        for (let dy = -R; dy <= R; dy++) {
          const qy = y + dy;
          if (qy < 0 || qy >= h) continue;
          for (let dx = -R; dx <= R; dx++) {
            const qx = x + dx;
            if (qx < 0 || qx >= w) continue;
            const q = qy * w + qx;
            const sx = f.sx[q] - dx;
            const sy = f.sy[q] - dy;
            if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
            const wt = SIMILARITY[f.d[q]];
            for (let uy = 0; uy < scale; uy++) {
              for (let ux = 0; ux < scale; ux++) {
                const tx = scale * x + ux;
                const ty = scale * y + uy;
                const fx = scale * sx + ux;
                const fy = scale * sy + uy;
                if (tx >= from.w || ty >= from.h || fx >= from.w || fy >= from.h) continue;
                const s = fy * from.w + fx;
                if (from.mask[s]) continue;
                const o = ty * from.w + tx;
                for (let c = 0; c < CHANNELS; c++) acc[o * CHANNELS + c] += wt * from.img[s * CHANNELS + c];
                wsum[o] += wt;
              }
            }
          }
        }
      }
    }
    for (let o = 0; o < from.w * from.h; o++) {
      if (!wsum[o]) continue;
      for (let c = 0; c < CHANNELS; c++) out[o * CHANNELS + c] = acc[o * CHANNELS + c] / wsum[o];
    }
  }
}

/** Pixels whose patch holds no masked pixel are taken from the source as they are. */
function copyFar(target: Float32Array, src: Level, R: number): void {
  for (let y = 0; y < src.h; y++) {
    for (let x = 0; x < src.w; x++) {
      if (maskedNear(src, x, y, R)) continue;
      const i = (y * src.w + x) * CHANNELS;
      for (let c = 0; c < CHANNELS; c++) target[i + c] = src.img[i + c];
    }
  }
}

function upscaleImage(img: Float32Array, cw: number, ch: number, w: number, h: number): Float32Array {
  const out = new Float32Array(w * h * CHANNELS);
  for (let y = 0; y < h; y++) {
    const cy = Math.min(ch - 1, y >> 1);
    for (let x = 0; x < w; x++) {
      const ci = (cy * cw + Math.min(cw - 1, x >> 1)) * CHANNELS;
      for (let c = 0; c < CHANNELS; c++) out[(y * w + x) * CHANNELS + c] = img[ci + c];
    }
  }
  return out;
}

/**
 * Returns a copy of `rgba` (w×h) with the pixels where `mask` is non-zero synthesised from the
 * rest of the image. Pixels farther than the patch radius from the mask are returned unchanged;
 * those closer may be blended to hide the seam.
 */
export function inpaint(rgba: Uint8ClampedArray | Uint8Array, w: number, h: number, mask: Uint8Array, opts: InpaintOptions = {}): Uint8ClampedArray {
  const R = opts.patchRadius ?? 4;
  const out = new Uint8ClampedArray(rgba);
  const bin = new Uint8Array(w * h);
  for (let i = 0; i < bin.length; i++) bin[i] = mask[i] ? 1 : 0;
  const base = makeLevel(w, h, Float32Array.from(rgba), bin);
  const masked = maskedCount(base);
  if (!masked) return out;
  if (masked === w * h) throw new Error('Nothing to fill from: the whole area is masked');

  const pyramid = [base];
  for (let l = base; l.w > R && l.h > R && maskedCount(l) > 0; ) {
    l = downsample(l);
    pyramid.push(l);
  }
  if (pyramid.length < 2) throw new Error('The area is too small for this patch radius');

  const m = new Matcher(R, mulberry32(opts.seed ?? 1));
  const top = pyramid.length - 1;
  let target: Float32Array = Float32Array.from(pyramid[top].img);
  let nnf = newNnf(pyramid[top].w, pyramid[top].h);
  m.randomize(nnf);
  for (let level = top; level > 0; level--) {
    const src = pyramid[level];
    if (level < top) nnf = m.upscale(nnf, src.w, src.h);
    const emIters = Math.min(2 * level, 4);
    const passes = Math.min(5, 1 + level);
    for (let em = 1; em <= emIters; em++) {
      copyFar(target, src, R);
      m.minimize(nnf, target, src, passes);
      if (em === emIters) {
        // The last vote of a level reads the finer source instead of upscaling a blurrier target.
        const fine = pyramid[level - 1];
        const next = upscaleImage(target, src.w, src.h, fine.w, fine.h);
        m.vote(nnf, src, next, fine);
        target = next;
      } else {
        m.vote(nnf, src, target);
      }
    }
  }
  copyFar(target, base, R);
  for (let i = 0; i < out.length; i++) out[i] = Math.round(target[i]);
  return out;
}

/**
 * The working region for a mask with bounding box `box`: padded on each side by
 * (1 + accuracy/25) times the box size, clipped to w×h. It is also the only source of patches.
 */
export function patchRect(box: Rect, accuracy: number, w: number, h: number): Rect {
  const k = 1 + Math.floor(accuracy / 25);
  const x0 = Math.max(0, box.x - k * box.w);
  const y0 = Math.max(0, box.y - k * box.h);
  const x1 = Math.min(w, box.x + box.w + k * box.w);
  const y1 = Math.min(h, box.y + box.h + k * box.h);
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

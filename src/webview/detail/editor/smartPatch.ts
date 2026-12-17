import { patchRect } from '../../../shared/inpaint';
import { intersectRect } from '../../../shared/layerMath';
import type { MaskRect } from '../../../shared/mask';
import type { EditDocument } from './document';
import type { PatchRequest, PatchResponse } from './patchWorker';

/** Pixels in document coordinates: the painted patch mask, or the selection. */
export interface PatchRegion {
  readonly bounds: MaskRect | undefined;
  has(x: number, y: number): boolean;
}

export interface PatchOptions {
  /** 0–100: larger values search a larger area around the mask. */
  accuracy: number;
  patchRadius: number;
}

/** Content-aware fill of a region of the active layer, computed in a worker. */
export class SmartPatcher {
  private worker: Worker | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, (r: PatchResponse) => void>();
  busy = false;

  constructor(private readonly workerUrl: string) {}

  /**
   * Rebuilds the pixels of `mask` from their surroundings; with `clip`, only pixels inside it are
   * written. Resolves with an error message, or undefined once the fill is applied (one undo step).
   */
  async fill(doc: EditDocument, mask: PatchRegion, opts: PatchOptions, clip?: PatchRegion, label = 'Smart Patch'): Promise<string | undefined> {
    const b = mask.bounds;
    if (!b) return 'Paint over the area to patch first';
    if (this.busy) return 'A fill is already running';
    doc.rasterizeAll();
    const layer = doc.active;
    const inter = intersectRect(b, { x: layer.x, y: layer.y, w: layer.w, h: layer.h });
    if (!inter) return 'The area is outside the active layer';
    // Region.has() indexes a document-sized mask, so points outside the document must not reach it.
    const inside = (r: PatchRegion, x: number, y: number) => x >= 0 && y >= 0 && x < doc.width && y < doc.height && r.has(x, y);
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (let y = inter.y; y < inter.y + inter.h; y++) {
      for (let x = inter.x; x < inter.x + inter.w; x++) {
        if (!inside(mask, x, y)) continue;
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x + 1);
        y1 = Math.max(y1, y + 1);
      }
    }
    if (x1 < 0) return 'The area is outside the active layer';
    const surface = doc.surface(layer);
    const area = patchRect({ x: x0 - layer.x, y: y0 - layer.y, w: x1 - x0, h: y1 - y0 }, opts.accuracy, surface.width, surface.height);
    const img = surface.ctx.getImageData(area.x, area.y, area.w, area.h);
    const original = clip ? img.data.slice() : undefined;
    const bits = new Uint8Array(area.w * area.h);
    for (let y = 0; y < area.h; y++) {
      for (let x = 0; x < area.w; x++) bits[y * area.w + x] = inside(mask, area.x + x + layer.x, area.y + y + layer.y) ? 1 : 0;
    }
    const mark = doc.historyMark();
    this.busy = true;
    let res: PatchResponse;
    try {
      res = await this.call({ id: this.nextId++, rgba: img.data, w: area.w, h: area.h, mask: bits, patchRadius: opts.patchRadius });
    } finally {
      this.busy = false;
    }
    if (!res.ok) return res.error;
    if (doc.historyMark() !== mark || doc.active !== layer) return 'The image changed while filling; the fill was not applied';
    const out = new Uint8ClampedArray(res.rgba);
    if (clip && original) {
      for (let y = 0; y < area.h; y++) {
        for (let x = 0; x < area.w; x++) {
          if (inside(clip, area.x + x + layer.x, area.y + y + layer.y)) continue;
          const i = (y * area.w + x) * 4;
          out.set(original.subarray(i, i + 4), i);
        }
      }
    }
    const before = surface.snapshot(area);
    surface.ctx.putImageData(new ImageData(out, area.w, area.h), area.x, area.y);
    surface.commitRegion(label, area, before);
    return undefined;
  }

  private async ensureWorker(): Promise<Worker> {
    if (this.worker) return this.worker;
    // Webview resources are cross-origin for Worker(), so the worker is started from a blob: URL.
    const res = await fetch(this.workerUrl);
    if (!res.ok) throw new Error(`Cannot load the patch worker: HTTP ${res.status}`);
    const w = new Worker(URL.createObjectURL(new Blob([await res.text()], { type: 'text/javascript' })));
    w.onmessage = (ev: MessageEvent<PatchResponse>) => {
      const resolve = this.pending.get(ev.data.id);
      this.pending.delete(ev.data.id);
      resolve?.(ev.data);
    };
    w.onerror = (ev) => {
      ev.preventDefault();
      w.terminate();
      this.worker = undefined;
      for (const [id, resolve] of this.pending) resolve({ id, ok: false, error: `Patch worker crashed: ${ev.message}` });
      this.pending.clear();
    };
    this.worker = w;
    return w;
  }

  private async call(req: PatchRequest): Promise<PatchResponse> {
    const w = await this.ensureWorker();
    return new Promise((resolve) => {
      this.pending.set(req.id, resolve);
      w.postMessage(req, [req.rgba.buffer, req.mask.buffer]);
    });
  }
}

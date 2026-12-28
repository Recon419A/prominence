/** Full-resolution squares of the grid, loaded as the camera gets close. */
import { decodeGreyPng, fetchBytes, toByte } from "./data.js";

const MAX_CELLS = 9_000_000;

export class Regions {
  constructor(tree, base, { keep, onLoad }) {
    this.tree = tree;
    this.base = base;
    this.keep = keep;
    this.onLoad = onLoad;
    this.available = new Set(tree.regions);
    this.loaded = new Map();
    this.pending = new Set();
    this.failed = new Map();
    this.size = tree.regionDeg * tree.cellsPerDegree;
    this.columns = 360 / tree.regionDeg;
  }

  get(key) {
    const region = this.loaded.get(key);
    if (region) region.used = performance.now();
    return region;
  }

  request(key) {
    if (!this.available.has(key) || this.loaded.has(key) || this.pending.has(key)) return;
    if (this.pending.size >= 4 || (this.failed.get(key) ?? 0) > 2) return;
    this.pending.add(key);
    fetchBytes(`${this.base}/regions/${key}.png`)
      .then(decodeGreyPng)
      .then((image) => {
        const now = performance.now();
        this.loaded.set(key, { key, ...image, born: now, used: now });
        this.evict();
      })
      .catch((error) => {
        this.failed.set(key, (this.failed.get(key) ?? 0) + 1);
        console.warn(error);
      })
      .finally(() => {
        this.pending.delete(key);
        this.onLoad(key);
      });
  }

  evict() {
    while (this.loaded.size > this.keep) {
      let oldest = null;
      for (const r of this.loaded.values()) if (!oldest || r.used < oldest.used) oldest = r;
      oldest.dispose?.();
      this.loaded.delete(oldest.key);
    }
  }

  /** Cell of the global grid that holds a place. */
  cellOf(lat, lon) {
    const { west, north, cellsPerDegree } = this.tree;
    return [Math.floor((lon - west) * cellsPerDegree), Math.floor((north - lat) * cellsPerDegree)];
  }

  /**
   * Flood the grid outwards from a place, staying above the sea. Returns the
   * cells as runs, or null if the start is under water or not loaded. Regions
   * the landmass reaches but that are not loaded are requested; the caller
   * tries again when they arrive.
   */
  island(lat, lon, level) {
    const n = this.size;
    const width = n + 2;
    const sea = Math.floor(toByte(level, this.tree.maxDensity) + 1e-4) + (level > 1 ? 0 : 1);
    const seen = new Map();
    const open = (cx, cy) => {
      const key = `${cy}-${cx}`;
      if (seen.has(key)) return seen.get(key);
      const region = this.get(key);
      if (!region) this.request(key);
      const entry = region ? { data: region.data, mark: new Uint8Array(n * n), cx, cy } : null;
      seen.set(key, entry);
      return entry;
    };
    const total = this.columns * n;
    let [x, y] = this.cellOf(lat, lon);
    let stack = new Int32Array(1 << 16);
    let top = 0;
    let cells = 0;
    let [x0, y0, x1, y1] = [Infinity, Infinity, -1, -1];
    const visit = (x, y) => {
      if (x < 0 || y < 0 || x >= total || y >= total / 2) return;
      const cx = (x / n) | 0;
      const cy = (y / n) | 0;
      const entry = open(cx, cy);
      if (!entry) return;
      const lx = x - cx * n;
      const ly = y - cy * n;
      const at = ly * n + lx;
      if (entry.mark[at] || entry.data[(ly + 1) * width + lx + 1] < sea) return;
      entry.mark[at] = 1;
      if (top + 2 > stack.length) {
        const bigger = new Int32Array(stack.length * 2);
        bigger.set(stack);
        stack = bigger;
      }
      stack[top++] = x;
      stack[top++] = y;
    };
    visit(x, y);
    if (!top) return null;
    while (top && cells < MAX_CELLS) {
      y = stack[--top];
      x = stack[--top];
      cells++;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) if (dx || dy) visit(x + dx, y + dy);
      }
    }
    return { box: [x0, y0, x1 + 1, y1 + 1], cells, parts: [...seen.values()].filter(Boolean) };
  }
}

/**
 * Draw islands into one two-channel image: the first in red, the rest in green.
 * `box` is in cells of the global grid.
 */
export function paintMask(islands, size, maxSide) {
  const box = [Infinity, Infinity, -1, -1];
  for (const { box: b } of islands) {
    box[0] = Math.min(box[0], b[0] - 2);
    box[1] = Math.min(box[1], b[1] - 2);
    box[2] = Math.max(box[2], b[2] + 2);
    box[3] = Math.max(box[3], b[3] + 2);
  }
  const stride = Math.max(1, Math.ceil(Math.max(box[2] - box[0], box[3] - box[1]) / maxSide));
  const width = Math.ceil((box[2] - box[0]) / stride);
  const height = Math.ceil((box[3] - box[1]) / stride);
  const data = new Uint8Array(width * height * 2);
  islands.forEach((island, i) => {
    const channel = i ? 1 : 0;
    for (const { mark, cx, cy } of island.parts) {
      const ox = cx * size;
      const oy = cy * size;
      const ax = Math.max(island.box[0], ox);
      const bx = Math.min(island.box[2], ox + size);
      const ay = Math.max(island.box[1], oy);
      const by = Math.min(island.box[3], oy + size);
      for (let y = ay; y < by; y++) {
        const row = Math.floor((y - box[1]) / stride) * width;
        for (let x = ax; x < bx; x++) {
          if (mark[(y - oy) * size + x - ox]) {
            data[(row + Math.floor((x - box[0]) / stride)) * 2 + channel] = 255;
          }
        }
      }
    }
  });
  return { data, width, height, box: [box[0], box[1], box[0] + width * stride, box[1] + height * stride] };
}

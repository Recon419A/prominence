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

  /** Load every region that touches a box of cells. False if some would not come. */
  async ensure([x0, y0, x1, y1]) {
    const keys = [];
    for (let cy = Math.floor(y0 / this.size); cy <= Math.floor(y1 / this.size); cy++) {
      for (let cx = Math.floor(x0 / this.size); cx <= Math.floor(x1 / this.size); cx++) {
        if (this.available.has(`${cy}-${cx}`)) keys.push(`${cy}-${cx}`);
      }
    }
    const until = performance.now() + 20_000;
    for (;;) {
      const missing = keys.filter((k) => !this.get(k));
      if (!missing.length) return true;
      if (performance.now() > until) return false;
      missing.forEach((k) => this.request(k));
      await new Promise((r) => setTimeout(r, 60));
    }
  }

  /**
   * The shortest walk between two places that never drops below a density, as
   * [lat, lon, byte] per cell. Null if it would have to leave the area around
   * them, or if the grid there did not load.
   */
  async route(from, to, level) {
    const n = this.size;
    const [a, b] = [this.cellOf(...from), this.cellOf(...to)];
    const margin = 90 + Math.round(Math.hypot(a[0] - b[0], a[1] - b[1]) * 0.7);
    const x0 = Math.min(a[0], b[0]) - margin;
    const y0 = Math.min(a[1], b[1]) - margin;
    const width = Math.max(a[0], b[0]) + margin - x0;
    const height = Math.max(a[1], b[1]) + margin - y0;
    if (!(await this.ensure([x0, y0, x0 + width, y0 + height]))) return null;
    const floor = Math.floor(toByte(level, this.tree.maxDensity) + 1e-4);
    const ground = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const [gx, gy] = [x + x0, y + y0];
        const [cx, cy] = [Math.floor(gx / n), Math.floor(gy / n)];
        const region = this.loaded.get(`${cy}-${cx}`);
        if (region) ground[y * width + x] = region.data[(gy - cy * n + 1) * (n + 2) + gx - cx * n + 1];
      }
    }
    const start = (a[1] - y0) * width + a[0] - x0;
    const goal = (b[1] - y0) * width + b[0] - x0;
    const back = new Int32Array(width * height).fill(-1);
    back[start] = start;
    let edge = [start];
    // Straight steps before diagonal ones keep the walk from zigzagging.
    const steps = [1, -1, width, -width, width + 1, width - 1, -width + 1, -width - 1];
    while (edge.length && back[goal] < 0) {
      const next = [];
      for (const at of edge) {
        const x = at % width;
        if (x === 0 || x === width - 1) continue;
        for (const step of steps) {
          const to = at + step;
          if (to < 0 || to >= back.length || back[to] >= 0 || ground[to] < floor) continue;
          back[to] = at;
          next.push(to);
        }
      }
      edge = next;
    }
    if (back[goal] < 0) return null;
    const { west, north, cellsPerDegree } = this.tree;
    const out = [];
    for (let at = goal; ; at = back[at]) {
      const [x, y] = [at % width, Math.floor(at / width)];
      out.push([north - (y + y0 + 0.5) / cellsPerDegree, west + (x + x0 + 0.5) / cellsPerDegree, ground[at]]);
      if (at === start) return out.reverse();
    }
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

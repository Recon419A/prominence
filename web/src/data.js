/** Loading and decoding the pipeline's output, and queries on the divide tree. */

/**
 * Decode an 8-bit greyscale PNG to its raw bytes. The pixels are data, so this
 * avoids a canvas, which may colour-manage or (in some browsers) add noise.
 */
export async function decodeGreyPng(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  let width = 0;
  let height = 0;
  const idat = [];
  for (let at = 8; at < bytes.length; ) {
    const length = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      if (bytes[at + 16] !== 8 || bytes[at + 17] !== 0) {
        throw new Error("expected an 8-bit greyscale PNG");
      }
    } else if (type === "IDAT") {
      idat.push(bytes.subarray(at + 8, at + 8 + length));
    }
    at += length + 12;
  }
  const stream = new Blob(idat).stream().pipeThrough(new DecompressionStream("deflate"));
  const raw = new Uint8Array(await new Response(stream).arrayBuffer());
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (width + 1)];
    const src = y * (width + 1) + 1;
    const dst = y * width;
    for (let x = 0; x < width; x++) {
      const left = x ? out[dst + x - 1] : 0;
      const up = y ? out[dst + x - width] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const corner = x && y ? out[dst + x - width - 1] : 0;
        const a = Math.abs(up - corner);
        const b = Math.abs(left - corner);
        const c = Math.abs(left + up - 2 * corner);
        predicted = a <= b && a <= c ? left : b <= c ? up : corner;
      }
      out[dst + x] = raw[src + x] + predicted;
    }
  }
  return { width, height, data: out };
}

/** Fetch with progress. `onProgress` gets the bytes received so far. */
export async function fetchBytes(url, onProgress) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${response.status} fetching ${url}`);
  if (!onProgress || !response.body) return response.arrayBuffer();
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    onProgress(received);
  }
  return new Blob(chunks).arrayBuffer();
}

/** Accents off, lower case, words joined by hyphens. */
export function slug(name) {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export class DivideTree {
  constructor(file) {
    Object.assign(this, file);
    this.count = file.lat.length;
    this.slugs = file.name.map(slug);
    this.logLevels = file.levels.map(Math.log);
  }

  /** The summit of the island that peak `p` stands on with the sea at `level`. */
  summit(p, level) {
    while (this.parent[p] >= 0 && this.colHeight[p] > level) p = this.parent[p];
    return p;
  }

  prominence(p) {
    return this.height[p] - this.colHeight[p];
  }

  /** How far `p` stands above the higher of its key col and the sea. */
  clearance(p, level) {
    return this.height[p] - Math.max(this.colHeight[p], level);
  }

  /** Is `p` the summit of its own island with the sea at `level`? */
  isIsland(p, level) {
    return this.height[p] > level && (this.parent[p] < 0 || this.colHeight[p] <= level);
  }

  countIslands(level, minClearance) {
    let n = 0;
    for (let p = 0; p < this.count; p++) {
      if (this.isIsland(p, level) && this.height[p] - level >= minClearance) n++;
    }
    return n;
  }

  /**
   * The highest sea level at which all of `peaks` still share one landmass, and
   * the pass that goes under when it is exceeded.
   */
  joinLevel(peaks) {
    let level = Infinity;
    let pass = -1;
    const lineage = (p) => {
      const out = [p];
      while (this.parent[p] >= 0) out.push((p = this.parent[p]));
      return out;
    };
    const first = lineage(peaks[0]);
    for (const q of peaks.slice(1)) {
      const other = lineage(q);
      const meet = other.find((p) => first.includes(p));
      if (meet === undefined) return { level: this.floor, pass: -1 };
      for (const line of [first, other]) {
        for (const p of line.slice(0, line.indexOf(meet))) {
          if (this.colHeight[p] < level) {
            level = this.colHeight[p];
            pass = p;
          }
        }
      }
    }
    return { level, pass };
  }

  /** People on the island whose summit is `p`, with the sea at `level`. */
  people(p, level) {
    const [start, values] = this.people_[p] ?? [];
    if (!values) return 0;
    const x = Math.log(Math.max(level, 1));
    let k = this.logLevels.findIndex((l) => l >= x);
    if (k < 0) return 0;
    const at = (i) => values[i - start] ?? 0;
    const hi = at(k);
    const lo = k > 0 ? at(k - 1) : hi;
    // Next to the ends of a peak's own range only one neighbour is meaningful.
    if (!lo) return hi;
    if (!hi) return lo;
    const t = k > 0 ? (x - this.logLevels[k - 1]) / (this.logLevels[k] - this.logLevels[k - 1]) : 1;
    return Math.exp(Math.log(lo) + (Math.log(hi) - Math.log(lo)) * t);
  }

  label(p) {
    if (!this.name[p]) return "Unnamed peak";
    return this.contained[p] ? this.name[p] : `near ${this.name[p]}`;
  }

  /** The most prominent peak with this name, optionally near a place. */
  find(name, near) {
    const wanted = slug(name);
    let best = -1;
    for (let p = 0; p < this.count; p++) {
      if (this.slugs[p] !== wanted) continue;
      if (near && Math.hypot(this.lat[p] - near[0], this.lon[p] - near[1]) > 1.5) continue;
      if (best < 0 || this.prominence(p) > this.prominence(best)) best = p;
    }
    return best;
  }

  search(query, limit = 6) {
    const q = slug(query);
    if (!q) return [];
    const hits = [];
    for (let p = 0; p < this.count; p++) {
      if (this.slugs[p].includes(q)) hits.push(p);
    }
    const rank = (p) => this.prominence(p) * (this.slugs[p].startsWith(q) ? 4 : 1);
    return hits.sort((a, b) => rank(b) - rank(a)).slice(0, limit);
  }
}

export async function loadAtlas(base, onProgress) {
  const file = await (await fetch(`${base}/peaks.json`)).json();
  const { people, ...columns } = file;
  const tree = new DivideTree({ ...columns, people_: people });
  const world = await decodeGreyPng(await fetchBytes(`${base}/world.png`, onProgress));
  return { tree, world, base };
}

/** Byte value of a density, and back. Mirrors `encode` in the pipeline. */
export function toByte(density, maxDensity) {
  if (density < 1) return 1;
  return 2 + (253 * Math.log(density)) / Math.log(maxDensity);
}

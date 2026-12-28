import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateSync } from "node:zlib";

import { decodeGreyPng, DivideTree, slug, toByte } from "../src/data.js";
import { paintMask, Regions } from "../src/regions.js";

/** A greyscale PNG that uses every row filter in turn. CRCs are not checked. */
function png(width, height, pixels) {
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    const filter = y % 5;
    raw[y * (width + 1)] = filter;
    for (let x = 0; x < width; x++) {
      const at = (dx, dy) => (x + dx < 0 || y + dy < 0 ? 0 : pixels[(y + dy) * width + x + dx]);
      const [a, b, c] = [at(-1, 0), at(0, -1), at(-1, -1)];
      const p = a + b - c;
      const near = [a, b, c].reduce((m, v) => (Math.abs(p - v) < Math.abs(p - m) ? v : m));
      raw[y * (width + 1) + 1 + x] = pixels[y * width + x] - [0, a, b, (a + b) >> 1, near][filter];
    }
  }
  const chunk = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(body.length);
    head.write(type, 4, "latin1");
    return Buffer.concat([head, body, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  const body = Buffer.concat([Buffer.alloc(8), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
  return body.buffer.slice(body.byteOffset, body.byteOffset + body.length);
}

test("PNG rows decode under every filter", async () => {
  const pixels = Uint8Array.from({ length: 17 * 23 }, (_, i) => (i * 7919 + (i >> 3)) % 256);
  const out = await decodeGreyPng(png(17, 23, pixels));
  assert.deepEqual([out.width, out.height], [17, 23]);
  assert.deepEqual(out.data, pixels);
});

// 9 -5- 7 -3- 6, and a separate island of height 4.
const tree = new DivideTree({
  floor: 1,
  levels: [1, 2, 4, 8],
  lat: [0, 0, 0, 0],
  lon: [0, 1, 2, 3],
  height: [9, 7, 6, 4],
  colHeight: [1, 5, 3, 1],
  parent: [-1, 0, 0, -1],
  name: ["São Paulo", "B", "C", "D"],
  contained: [1, 1, 1, 0],
  people_: [[0, [100, 90, 40, 5]], [3, [0]], [2, [20]], [0, [8, 6]]],
});

test("places join at the lowest pass between them", () => {
  assert.equal(tree.joinLevel([0, 1]).level, 5);
  assert.equal(tree.joinLevel([1, 2]).level, 3);
  assert.equal(tree.joinLevel([0, 1, 2]).pass, 2);
  assert.deepEqual(tree.joinLevel([0, 3]), { level: 1, pass: -1 });
});

test("a summit owns its island only above its key col", () => {
  assert.equal(tree.summit(2, 2.9), 0);
  assert.equal(tree.summit(2, 3), 2);
  assert.equal(tree.countIslands(2, 0), 2);
  assert.equal(tree.countIslands(5, 0), 3);
});

test("people are exact at the stored levels", () => {
  assert.equal(Math.round(tree.people(0, 4)), 40);
  assert.equal(tree.people(2, 4), 20);
});

test("names lose accents in links", () => assert.equal(slug("São Paulo"), "sao-paulo"));

test("a flood stops at the sea and crosses region borders", () => {
  const n = 4;
  const maxDensity = 250_000;
  const grid = new Uint8Array(24 * n * 12 * n).fill(1);
  const width = 24 * n;
  const v = Math.ceil(toByte(100, maxDensity));
  for (let x = 2; x < 7; x++) grid[5 * width + x] = v; // crosses x = 4
  grid[5 * width + 8] = v; // one cell of water away
  const regions = new Regions(
    { regions: [], regionDeg: 15, cellsPerDegree: n / 15, west: -180, north: 90, maxDensity },
    "",
    { keep: 99, onLoad() {} },
  );
  for (let cy = 0; cy < 12; cy++) {
    for (let cx = 0; cx < 24; cx++) {
      const data = new Uint8Array((n + 2) ** 2);
      for (let y = 0; y < n; y++) {
        for (let x = 0; x < n; x++) data[(y + 1) * (n + 2) + x + 1] = grid[(cy * n + y) * width + cx * n + x];
      }
      regions.loaded.set(`${cy}-${cx}`, { data, used: 0 });
    }
  }
  const place = [90 - (5.5 * 15) / n, -180 + (2.5 * 15) / n];
  const island = regions.island(...place, 50);
  assert.equal(island.cells, 5);
  assert.deepEqual(island.box, [2, 5, 7, 6]);
  assert.equal(regions.island(...place, 1000), null);
  const mask = paintMask([island], n, 64);
  assert.equal(mask.data.filter((b) => b === 255).length, 5);
});

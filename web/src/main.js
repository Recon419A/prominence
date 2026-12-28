import { loadAtlas } from "./data.js";
import { Regions, paintMask } from "./regions.js";
import { STORIES } from "./stories.js";
import { Terrain, frame, look } from "./terrain.js";

const RAD = Math.PI / 180;
const DATA = document.documentElement.dataset.atlas ?? "data";
const SEA_MAX = 30_000;
const URBAN_CLUSTER = 300;
const URBAN_CENTRE = 1500;
/** From far out, cities are ranked by the people living above this density. */
const DENSE = 5000;
const HOME = { lon: 60, lat: 24, distance: 2.5, pitch: 0, bearing: 0 };

const $ = (id) => document.getElementById(id);
const whole = new Intl.NumberFormat("en");
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const small = () => innerWidth <= 700;

/** Two significant figures: the grid does not support more. */
function rough(n) {
  if (n >= 1e6) return `${n >= 1e7 ? Math.round(n / 1e6) : (n / 1e6).toFixed(1)} million`;
  const unit = 10 ** Math.max(0, Math.floor(Math.log10(Math.max(n, 1))) - 1);
  return whole.format(Math.round(n / unit) * unit);
}
/** A density, to three figures at most. */
function density(n) {
  const unit = n >= 1000 ? 10 : 1;
  return whole.format(Math.round(n / unit) * unit);
}
function list(words) {
  return words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}

const state = {
  sea: 1,
  picked: [],
  story: null,
  join: null,
  pulse: 0,
  spinning: !calm.matches,
};
const camera = { lon: HOME.lon * RAD, lat: HOME.lat * RAD, distance: HOME.distance, pitch: 0, bearing: 0 };
let shift = [0, 0];
let flight = null;
let tide = null;
let dirty = true;
let atlas, tree, regions, terrain, view;

const wake = () => (dirty = true);

// --- Camera ---------------------------------------------------------------

function aim() {
  const wide = innerWidth > 1000;
  const near = camera.distance < 1.2;
  return wide ? [near ? 0.16 : 0.24, 0] : [0, near ? -0.18 : -0.2];
}

function steady() {
  camera.lat = Math.max(-1.48, Math.min(1.48, camera.lat));
  camera.distance = Math.max(0.006, Math.min(small() ? 4.2 : 3.2, camera.distance));
  // Tilting far out would only show space.
  const most = 1.22 * Math.min(1, Math.max(0, (1.7 - camera.distance) / 1.2));
  camera.pitch = Math.max(0, Math.min(most, camera.pitch));
}

function flyTo(to, ms = 3200) {
  state.spinning = false;
  const from = { ...camera };
  const turn = Math.atan2(Math.sin(to.lon - from.lon), Math.cos(to.lon - from.lon));
  const a = frame(from.lon, from.lat).up;
  const b = frame(to.lon, to.lat).up;
  const arc = Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
  // Rise far enough to see both ends, then come down.
  const lift = Math.max(0, Math.log(Math.max(arc * 1.3, 1e-4) / Math.max(from.distance, to.distance)));
  if (calm.matches) ms = 1;
  return new Promise((done) => {
    flight = {
      start: performance.now(),
      ms,
      done,
      step(t) {
        const s = t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
        camera.lon = from.lon + turn * s;
        camera.lat = from.lat + (to.lat - from.lat) * s;
        camera.distance = Math.exp(
          Math.log(from.distance) * (1 - s) + Math.log(to.distance) * s + lift * Math.sin(Math.PI * s),
        );
        camera.pitch = from.pitch + (to.pitch - from.pitch) * s ** 2;
        camera.bearing = from.bearing + (to.bearing - from.bearing) * s;
      },
    };
    wake();
  });
}

/** A camera that takes in all of these peaks at a slant. */
function framing(peaks) {
  const ups = peaks.map((p) => frame(tree.lon[p] * RAD, tree.lat[p] * RAD).up);
  const sum = [0, 1, 2].map((i) => ups.reduce((s, u) => s + u[i], 0));
  const lon = Math.atan2(sum[1], sum[0]);
  const lat = Math.atan2(sum[2], Math.hypot(sum[0], sum[1]));
  const middle = frame(lon, lat);
  let [ew, ns] = [0, 0];
  for (const u of ups) {
    ew = Math.max(ew, Math.abs(u[0] * middle.east[0] + u[1] * middle.east[1]));
    ns = Math.max(ns, Math.abs(u[0] * middle.north[0] + u[1] * middle.north[1] + u[2] * middle.north[2]));
  }
  const reach = Math.max(Math.hypot(ew, ns), 0.004);
  return {
    lon,
    lat,
    distance: Math.max(reach * (small() ? 4.6 : 3.7), 0.03),
    pitch: 0.86,
    bearing: ew > ns * 1.2 ? 0.25 : -0.45,
  };
}

// --- Sea ------------------------------------------------------------------

function setSea(level) {
  state.sea = Math.max(1, Math.min(SEA_MAX, level));
  $("sea").setAttribute("aria-valuenow", Math.round(state.sea));
  $("sea").setAttribute("aria-valuetext", `${density(state.sea)} people per square kilometre`);
  tellAll();
  flood();
  wake();
}

/** Raise or lower the sea over time, evenly on the gauge. */
function runTide(to, ms) {
  if (calm.matches) ms = 1;
  const from = Math.log(state.sea);
  return new Promise((done) => {
    tide = { start: performance.now(), ms, from, to: Math.log(to), done };
    wake();
  });
}

const gaugeAt = (level) => Math.log(level) / Math.log(SEA_MAX);

let flooding = 0;
let floodWanted = false;
/** Find the landmass under each picked city and light it up. */
function flood() {
  if (!terrain) return;
  if (!state.picked.length || state.sea < 3) {
    terrain.maskGoal = 0;
    return;
  }
  if (flooding) {
    floodWanted = true;
    return;
  }
  const started = performance.now();
  const roots = [];
  const islands = [];
  let complete = true;
  for (const p of state.picked) {
    if (tree.height[p] <= state.sea) continue;
    const root = tree.summit(p, state.sea);
    if (roots.includes(root)) continue;
    const island = regions.island(tree.lat[p], tree.lon[p], state.sea);
    if (!island) complete = false;
    else {
      // The first colour belongs to the first city, wherever it is in the list.
      if (!roots.length && p !== state.picked[0]) islands.push({ box: island.box, parts: [] });
      islands.push(island);
    }
    roots.push(root);
  }
  if (islands.length) {
    terrain.setMask(paintMask(islands, regions.size, small() ? 1024 : 2048));
    terrain.maskGoal = 1;
  } else if (complete) terrain.maskGoal = 0;
  wake();
  // Leave the main thread at least as much time as this took.
  flooding = setTimeout(() => {
    flooding = 0;
    if (floodWanted) {
      floodWanted = false;
      flood();
    }
  }, Math.max(40, (performance.now() - started) * 1.5));
}

// --- Words ----------------------------------------------------------------

/** Picked cities, grouped by the island they are on. */
function groups(level) {
  const out = new Map();
  for (const p of state.picked) {
    const under = tree.height[p] <= level;
    const root = under ? `under-${p}` : tree.summit(p, level);
    if (!out.has(root)) out.set(root, { root, under, peaks: [] });
    out.get(root).peaks.push(p);
  }
  return [...out.values()];
}

function verdict() {
  const names = state.picked.map((p) => tree.label(p));
  const { level } = state.join;
  if (level <= tree.floor) {
    return `<b>No.</b> There is open water or empty land between them at any sea level.`;
  }
  const at = groups(URBAN_CENTRE).filter((g) => !g.under).length;
  const split = `<b>${density(level)} people per km²</b>`;
  if (level >= URBAN_CENTRE) {
    return `<b>Yes.</b> You can walk from ${names.length > 2 ? "any of them to any other" : "one to the other"} without the density falling below ${split}. The line for an urban centre is 1,500.`;
  }
  const count = at > 1 ? `At 1,500, the line for an urban centre, ${names.length > 2 ? `these are ${at} separate cities` : "they are two"}.` : "";
  if (level >= URBAN_CLUSTER) return `<b>Almost.</b> They hold together until the sea reaches ${split}. ${count}`;
  return `<b>No.</b> They come apart when the sea reaches ${split}. ${count}`;
}

function single(p) {
  const parent = tree.parent[p];
  const height = `Its densest point has ${density(tree.height[p])} people per km².`;
  if (parent < 0) return `<b>The summit of its landmass.</b> ${height} Pick a second city to compare.`;
  return `${height} It is its own city above <b>${density(tree.colHeight[p])} per km²</b>. Below that it is a shoulder of ${tree.label(tree.summit(parent, tree.colHeight[p]))}. Pick a second city to compare.`;
}

function tellPicked() {
  if (!state.picked.length) {
    $("question").textContent = "Where does one city end and the next begin?";
    $("answer").textContent =
      "Read population as terrain: one person per square kilometre is one metre of altitude. Raise the sea, and the cities become islands.";
  } else if (state.picked.length === 1) {
    $("question").textContent = tree.label(state.picked[0]);
    $("answer").innerHTML = "";
    $("answer").append(...safe(single(state.picked[0])));
  } else {
    const names = state.picked.map((p) => tree.label(p));
    $("question").textContent = state.story?.question ?? `Are ${list(names)} one city?`;
    $("answer").innerHTML = "";
    $("answer").append(...safe(verdict()));
  }
  for (const b of $("stories").children) {
    const on = b.dataset.id === state.story?.id;
    b.setAttribute("aria-pressed", String(on));
    if (on) b.scrollIntoView({ block: "nearest", inline: "center", behavior: calm.matches ? "auto" : "smooth" });
  }
  ticks();
}

/** Text with <b> as the only markup; place names stay text. */
function safe(html) {
  return html.split(/<b>(.*?)<\/b>/).map((part, i) => {
    if (i % 2 === 0) return part;
    const b = document.createElement("b");
    b.textContent = part;
    return b;
  });
}

function ticks() {
  const marks = [
    [URBAN_CENTRE, "Urban centre", ""],
    [URBAN_CLUSTER, "Urban cluster", ""],
  ];
  if (state.join && state.join.level > 1.5) marks.push([state.join.level, "They split", "split"]);
  marks.sort((a, b) => a[0] - b[0]);
  // The answer always shows; a standard line gives way when it would collide.
  const split = marks.find((m) => m[2]);
  $("ticks").replaceChildren(
    ...marks
      .filter((m) => m === split || !split || Math.abs(gaugeAt(m[0]) - gaugeAt(split[0])) > 0.055)
      .map(([level, text, kind]) => {
        const s = document.createElement("span");
        s.textContent = text;
        s.className = kind;
        s.style.bottom = `${gaugeAt(level) * 100}%`;
        return s;
      }),
  );
}

function tellAll() {
  const { sea } = state;
  $("level").innerHTML = "";
  $("level").append(sea < 1.5 ? "0" : density(sea), Object.assign(document.createElement("small"), { textContent: "people/km²" }));
  const at = `${gaugeAt(sea) * 100}%`;
  $("fill").style.height = at;
  $("thumb").style.bottom = at;
  const n = tree.countIslands(sea, tree.minProminence);
  $("count").replaceChildren(
    Object.assign(document.createElement("b"), { textContent: whole.format(n) }),
    n === 1 ? "island on Earth" : "islands on Earth",
  );
  const rows = state.picked.length
    ? groups(sea).map((g, i) => {
        const li = document.createElement("li");
        const first = !g.under && g.peaks.includes(state.picked[0]);
        li.className = g.under ? "under" : first ? "one" : "two";
        const name = document.createElement("b");
        name.textContent = list(g.peaks.map((p) => tree.label(p)));
        const people = document.createElement("span");
        people.textContent = g.under ? "under water" : rough(tree.people(g.root, sea));
        li.append(document.createElement("i"), name, people);
        return li;
      })
    : [];
  $("islands").replaceChildren(...rows);
}

// --- Picking --------------------------------------------------------------

let journey = 0;

async function pick(peaks, story = null) {
  const mine = ++journey;
  tide = null;
  state.picked = peaks;
  state.story = story;
  state.join = peaks.length > 1 ? tree.joinLevel(peaks) : null;
  state.spinning = false;
  terrain.maskGoal = 0;
  terrain.maskOn = 0;
  const name = story?.id ?? peaks.map((p) => tree.slugs[p]).join("--");
  try {
    history.replaceState(null, "", name ? `#${name}` : "#home");
  } catch {
    // Some frames forbid it; the map works the same.
  }
  tellPicked();
  if (peaks.length < 2) {
    if (peaks.length) {
      setSea(Math.max(state.sea, 1));
      const to = framing(peaks);
      flyTo({ ...to, distance: 0.09 }, 2600);
    }
    tellAll();
    return;
  }
  const { level } = state.join;
  const split = Math.max(level, 2);
  setSea(1);
  await flyTo(framing(peaks));
  if (mine !== journey) return;
  // Show them joined, hold, then let the pass go under.
  await runTide(Math.max(split * 0.86, 1), 2600);
  if (mine !== journey) return;
  await new Promise((r) => setTimeout(r, calm.matches ? 0 : 900));
  if (mine !== journey) return;
  await runTide(Math.min(split * 1.16, SEA_MAX), 1800);
  if (mine !== journey) return;
  state.pulse = calm.matches ? 0 : 1;
  wake();
}

function goHome() {
  pick([]);
  setSea(1);
  flyTo({ lon: camera.lon, lat: HOME.lat * RAD, distance: homeDistance(), pitch: 0, bearing: 0 }).then(() => {
    if (!state.picked.length) state.spinning = !calm.matches;
  });
}
const homeDistance = () => (innerWidth < innerHeight ? 3.3 : HOME.distance);

function fromHash() {
  const name = decodeURIComponent(location.hash.slice(1));
  const story = STORIES.find((s) => s.id === name);
  if (story) return openStory(story);
  const peaks = name.split("--").map((s) => (s ? tree.find(s) : -1)).filter((p) => p >= 0);
  if (peaks.length) pick([...new Set(peaks)]);
}

function openStory(story) {
  const peaks = story.places.map(([name, lat, lon]) => tree.find(name, [lat, lon])).filter((p) => p >= 0);
  pick([...new Set(peaks)], story);
}

function choose(p) {
  // One city, then a second to compare, then start again.
  if (state.picked.length === 1 && state.picked[0] !== p) pick([state.picked[0], p]);
  else pick([p]);
}

// --- Labels ---------------------------------------------------------------

const labels = new Map();
let shown = [];

function placeLabels() {
  const { innerWidth: w, innerHeight: h } = window;
  const close = camera.distance < 0.6;
  const boxes = [];
  const next = [];
  const limit = small() ? 14 : 34;
  const title = $("question").getBoundingClientRect();
  const roaming = document.body.classList.contains("roaming");
  const answer = $("islands").children.length ? $("islands") : $("answer");
  if (!roaming) boxes.push([0, 0, Math.max(title.right, $("answer").getBoundingClientRect().right) + 10, answer.getBoundingClientRect().bottom + 8]);
  boxes.push([w - (small() ? 150 : 170), h * 0.18, w, h * 0.84], [0, h - (small() ? 110 : 76), w, h]);
  const order = shownOrder();
  for (const p of order) {
    if (next.length >= limit) break;
    const chosen = state.picked.includes(p);
    if (!chosen && !tree.contained[p]) continue;
    // The coarse world grid flattens summits, so from orbit names sit lower.
    const drawn = tree.height[p] * (camera.distance > 1.2 ? 0.15 : 1);
    const top = terrain.surface(Math.max(drawn, state.sea), camera);
    const at = terrain.project(tree.lon[p], tree.lat[p], top, view);
    if (!at) continue;
    const [x, y] = [at[0] * w, at[1] * h];
    if (x < 0 || y < 0 || x > w || y > h) continue;
    const text = tree.label(p);
    const big = chosen || (close && next.length < 3);
    const half = (text.length * (big ? 8.6 : 6.8)) / 2 + 6;
    const box = [x - half, y - (big ? 44 : 38), x + half, y - 8];
    if (boxes.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1])) continue;
    boxes.push(box);
    next.push({ p, x, y, text, big, chosen });
  }
  const live = new Set(next.map((l) => l.p));
  for (const [p, el] of labels) {
    if (!live.has(p)) {
      el.remove();
      labels.delete(p);
    }
  }
  const lead = state.picked.length && tree.height[state.picked[0]] > state.sea ? tree.summit(state.picked[0], state.sea) : -1;
  for (const { p, x, y, text, big, chosen } of next) {
    let el = labels.get(p);
    if (!el) {
      el = document.createElement("span");
      el.textContent = text;
      $("labels").append(el);
      labels.set(p, el);
    }
    const up = tree.height[p] > state.sea;
    const same = chosen && up && tree.summit(p, state.sea) === lead;
    el.className = `${big ? "big " : ""}${chosen && up ? (same ? "one" : "two") : ""}`;
    el.style.transform = `translate(${x.toFixed(1)}px, ${(y - 15).toFixed(1)}px) translate(-50%, -100%)`;
  }
  shown = next;
}

let orderKey = "";
let orderCache = [];
/**
 * Peaks worth a label, best first. Close up, that is how far each stands clear of
 * its pass or the sea. From far out it is how many people live on it, because the
 * tallest spikes are often a whole district that the census put in a few cells.
 */
function shownOrder() {
  const far = camera.distance >= 0.6;
  const key = `${Math.round(Math.log(state.sea) * 20)}|${state.picked}|${far}`;
  if (key !== orderKey) {
    orderKey = key;
    const score = new Map();
    for (let p = 0; p < tree.count; p++) {
      const s = tree.clearance(p, state.sea);
      if (s <= 0) continue;
      const dense = Math.max(DENSE, state.sea, tree.colHeight[p] * 1.02);
      score.set(p, far ? tree.people(p, dense) + s * 1e-6 : s);
    }
    orderCache = [...score.keys()].filter((p) => !state.picked.includes(p)).sort((a, b) => score.get(b) - score.get(a));
    orderCache.unshift(...state.picked);
  }
  return orderCache;
}

// --- Input ----------------------------------------------------------------

function bindMap() {
  const canvas = $("map");
  const pointers = new Map();
  let moved = 0;
  let gesture = null;
  const stop = () => {
    state.spinning = false;
    if (flight) {
      flight.done();
      flight = null;
    }
  };
  const pan = (dx, dy) => {
    const unit = (camera.distance * 2 * Math.tan(view.fov / 2)) / innerHeight;
    const reach = Math.min(unit, 0.004);
    const [c, s] = [Math.cos(camera.bearing), Math.sin(camera.bearing)];
    const [x, y] = [-dx * reach, (dy * reach) / Math.max(Math.cos(camera.pitch), 0.45)];
    camera.lon += (x * c + y * s) / Math.max(Math.cos(camera.lat), 0.15);
    camera.lat += y * c - x * s;
  };
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    if (pointers.size === 1) moved = 0;
    gesture = null;
    stop();
  });
  canvas.addEventListener("pointermove", (e) => {
    const was = pointers.get(e.pointerId);
    if (!was) return;
    const [dx, dy] = [e.clientX - was[0], e.clientY - was[1]];
    pointers.set(e.pointerId, [e.clientX, e.clientY]);
    moved += Math.abs(dx) + Math.abs(dy);
    if (pointers.size === 1) {
      if (e.buttons & 2 || e.ctrlKey || e.shiftKey) {
        camera.bearing += dx * 0.006;
        camera.pitch -= dy * 0.006;
      } else pan(dx, dy);
    } else if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const now = { span: Math.hypot(a[0] - b[0], a[1] - b[1]), turn: Math.atan2(b[1] - a[1], b[0] - a[0]), y: (a[1] + b[1]) / 2 };
      if (gesture) {
        camera.distance *= gesture.span / Math.max(now.span, 1);
        const turn = now.turn - gesture.turn;
        camera.bearing -= Math.atan2(Math.sin(turn), Math.cos(turn));
        camera.pitch -= (now.y - gesture.y) * 0.005;
      }
      gesture = now;
    }
    steady();
    wake();
  });
  const end = (e) => {
    if (!pointers.delete(e.pointerId)) return;
    gesture = null;
    if (e.type === "pointerup" && moved < 8 && !pointers.size) tap(e.clientX, e.clientY);
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    stop();
    camera.distance *= Math.exp(Math.max(-120, Math.min(120, e.deltaY)) * 0.0022);
    steady();
    wake();
  }, { passive: false });
}

function tap(x, y) {
  let best = null;
  for (const l of shown) {
    // The label counts as well as the summit under it.
    const half = l.text.length * 4 + 8;
    const dx = Math.max(0, Math.abs(l.x - x) - half);
    const dy = y < l.y ? Math.max(0, l.y - 40 - y) : y - l.y;
    const d = Math.hypot(dx, dy);
    if (d < 26 && (!best || d < best.d)) best = { d, p: l.p };
  }
  if (best) choose(best.p);
}

function bindGauge() {
  const sea = $("sea");
  sea.setAttribute("aria-valuemin", 1);
  sea.setAttribute("aria-valuemax", SEA_MAX);
  const grab = (e) => {
    const box = sea.getBoundingClientRect();
    const t = Math.max(0, Math.min(1, 1 - (e.clientY - box.top) / box.height));
    journey++;
    tide = null;
    setSea(SEA_MAX ** t);
  };
  sea.addEventListener("pointerdown", (e) => {
    sea.setPointerCapture(e.pointerId);
    grab(e);
  });
  sea.addEventListener("pointermove", (e) => sea.hasPointerCapture(e.pointerId) && grab(e));
  sea.addEventListener("keydown", (e) => {
    const by = { ArrowUp: 0.01, ArrowRight: 0.01, ArrowDown: -0.01, ArrowLeft: -0.01, PageUp: 0.08, PageDown: -0.08, Home: -1, End: 1 }[e.key];
    if (!by) return;
    e.preventDefault();
    journey++;
    tide = null;
    setSea(state.sea * SEA_MAX ** by);
  });
}

function bindSearch() {
  const input = $("city");
  const hits = $("hits");
  const close = () => (hits.hidden = true);
  const take = (p) => {
    input.value = "";
    close();
    input.blur();
    choose(p);
  };
  input.addEventListener("input", () => {
    const found = tree.search(input.value);
    hits.hidden = !input.value.trim();
    hits.replaceChildren(
      ...(found.length
        ? found.map((p) => {
            const li = document.createElement("li");
            const b = Object.assign(document.createElement("button"), { type: "button" });
            b.append(tree.label(p), " ", Object.assign(document.createElement("small"), { textContent: tree.country[p] }));
            b.addEventListener("click", () => take(p));
            li.append(b);
            return li;
          })
        : [Object.assign(document.createElement("li"), { textContent: "No summit by that name" })]),
    );
  });
  input.addEventListener("keydown", (e) => e.key === "Escape" && close());
  input.addEventListener("focus", () => (input.placeholder = state.picked.length === 1 ? "Compare with" : "Find a city"));
  $("search").addEventListener("submit", (e) => {
    e.preventDefault();
    const [first] = tree.search(input.value, 1);
    if (first !== undefined) take(first);
  });
  addEventListener("pointerdown", (e) => !$("search").contains(e.target) && close());
}

// --- Loop -----------------------------------------------------------------

let last = performance.now();
function tick(now) {
  requestAnimationFrame(tick);
  const dt = Math.min(now - last, 60);
  last = now;
  if (flight) {
    const f = flight;
    const t = Math.min(1, (now - f.start) / f.ms);
    f.step(Math.max(t, 0));
    if (t >= 1) {
      if (flight === f) flight = null;
      f.done();
    }
    dirty = true;
  } else if (state.spinning) {
    camera.lon -= dt * 0.00005;
    dirty = true;
  }
  if (tide) {
    const w = tide;
    const t = Math.max(0, Math.min(1, (now - w.start) / w.ms));
    const s = t * t * (3 - 2 * t);
    setSea(Math.exp(w.from + (w.to - w.from) * s));
    if (t >= 1) {
      if (tide === w) tide = null;
      w.done();
    }
  }
  if (state.pulse > 0) {
    state.pulse = Math.max(0, state.pulse - dt / 1400);
    dirty = true;
  }
  const goal = terrain.maskGoal ?? 0;
  if (terrain.maskOn !== goal) {
    const step = dt / 350;
    terrain.maskOn = goal > terrain.maskOn ? Math.min(goal, terrain.maskOn + step) : Math.max(goal, terrain.maskOn - step);
    dirty = true;
  }
  if (dirty) render();
}

function render() {
  dirty = false;
  const ratio = Math.min(devicePixelRatio || 1, small() ? 1.75 : 1.5);
  terrain.resize(Math.round(innerWidth * ratio), Math.round(innerHeight * ratio));
  const want = aim();
  shift = shift.map((s, i) => s + (want[i] - s) * 0.06);
  if (Math.hypot(want[0] - shift[0], want[1] - shift[1]) > 0.002) dirty = true;
  steady();
  // Out of the way once someone is exploring on their own.
  document.body.classList.toggle("roaming", !state.picked.length && camera.distance < 0.8);
  view = look(camera, innerWidth / innerHeight, shift);
  if (terrain.draw(camera, view, { sea: state.sea, pulse: state.pulse })) dirty = true;
  placeLabels();
}

async function start() {
  document.body.classList.add("loading");
  atlas = await loadAtlas(DATA, (bytes) => {
    $("status").textContent = `Loading the planet, ${(bytes / 1e6).toFixed(1)} MB`;
  });
  tree = atlas.tree;
  regions = new Regions(tree, DATA, {
    keep: small() ? 10 : 24,
    onLoad() {
      wake();
      flood();
    },
  });
  terrain = new Terrain($("map"), atlas, regions);
  camera.distance = homeDistance();
  shift = aim();
  $("stories").append(
    ...STORIES.map((story) => {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: story.chip });
      b.dataset.id = story.id;
      b.addEventListener("click", () => openStory(story));
      return b;
    }),
  );
  bindMap();
  bindGauge();
  bindSearch();
  $("home").addEventListener("click", goHome);
  $("about-open").addEventListener("click", () => $("about").showModal());
  addEventListener("resize", wake);
  addEventListener("hashchange", fromHash);
  $("map").addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    $("status").textContent = "The graphics card dropped the map. Reload to bring it back.";
  });
  tellPicked();
  setSea(1);
  render();
  $("status").textContent = "";
  document.body.classList.remove("loading");
  requestAnimationFrame(tick);
  if (location.hash.length > 1) fromHash();
}

start().catch((error) => {
  console.error(error);
  $("status").textContent = `The map could not start: ${error.message}`;
});

export { state, camera };
if (new URLSearchParams(location.search).has("debug")) {
  Object.assign(window, { prominence: { state, camera, pick, setSea, render, get tree() { return tree; }, get terrain() { return terrain; }, get regions() { return regions; } } });
}

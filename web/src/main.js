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
  look: "blueprint",
  brief: false,
  callout: null,
  route: null,
};
const camera = { lon: HOME.lon * RAD, lat: HOME.lat * RAD, distance: HOME.distance, pitch: 0, bearing: 0 };
let shift = [0, 0];
let flight = null;
let tide = null;
let clip = null;
let typing = null;
let dirty = true;
let atlas, tree, regions, terrain, view;

const wake = () => (dirty = true);

// --- Camera ---------------------------------------------------------------

function aim() {
  if (state.brief) return [0, 0.08];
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
  tellStamp();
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
  endBrief();
  state.route = null;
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
  if (name === "briefing") return brief();
  if (name === "night" || name === "blueprint") return setLook(name);
  const story = STORIES.find((s) => s.id === name);
  if (story) return openStory(story);
  const peaks = name.split("--").map((s) => (s ? tree.find(s) : -1)).filter((p) => p >= 0);
  if (peaks.length) pick([...new Set(peaks)]);
}

function storyPeaks(story) {
  return [...new Set(story.places.map(([name, lat, lon]) => tree.find(name, [lat, lon])).filter((p) => p >= 0))];
}

function openStory(story) {
  pick(storyPeaks(story), story);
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
  const limit = state.brief ? 0 : small() ? 14 : 34;
  const title = $("question").getBoundingClientRect();
  const roaming = document.body.classList.contains("roaming");
  const answer = $("islands").children.length ? $("islands") : $("answer");
  if (!roaming) boxes.push([0, 0, Math.max(title.right, $("answer").getBoundingClientRect().right) + 10, answer.getBoundingClientRect().bottom + 8]);
  boxes.push([w - (small() ? 150 : 170), h * 0.18, w, h * 0.84], [0, h - (small() ? 110 : 76), w, h]);
  boxes.push(...panels);
  const order = shownOrder();
  for (const p of order) {
    if (next.length >= limit) break;
    const chosen = state.picked.includes(p);
    if (!chosen && !tree.contained[p]) continue;
    if (!terrain.project(tree.lon[p], tree.lat[p], 1, view)?.every((v) => v > -0.2 && v < 1.4)) continue;
    const top = terrain.surface(Math.max(terrain.drawnDensity(tree.lat[p], tree.lon[p]), state.sea), camera);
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

// --- Blueprint look -------------------------------------------------------

const EARTH_KM = 6371;

function setLook(name) {
  state.look = name === "night" ? "night" : "blueprint";
  const on = state.look === "blueprint";
  document.body.classList.toggle("blueprint", on);
  terrain.blueprint = on;
  for (const b of $("looks").children) b.setAttribute("aria-pressed", String(b.dataset.look === state.look));
  wake();
}

/** Only a look someone chose is remembered, so the default can change. */
function chooseLook(name) {
  setLook(name);
  try {
    localStorage.setItem("prominence-chosen-look", state.look);
  } catch {
    // Without storage the choice lasts for this visit.
  }
}

function savedLook() {
  try {
    return localStorage.getItem("prominence-chosen-look");
  } catch {
    return null;
  }
}

/** Degrees to two places: the source cell is a little under a hundredth. */
function where(lat, lon) {
  return `${Math.abs(lat).toFixed(2)}°${lat < 0 ? "S" : "N"} ${Math.abs(lon).toFixed(2)}°${lon < 0 ? "W" : "E"}`;
}

/** The place in question: the pass where they split, else the picked summit. */
function focus() {
  const pass = state.join?.pass ?? -1;
  if (pass >= 0 && state.join.level > tree.floor) {
    return { lat: tree.colLat[pass], lon: tree.colLon[pass], density: state.join.level, pass: true };
  }
  const [p] = state.picked;
  return p === undefined ? null : { lat: tree.lat[p], lon: tree.lon[p], density: tree.height[p], pass: false };
}

/** What the verdict comes to, by the same two lines the gauge marks. */
function tellStamp() {
  const stamp = $("stamp");
  const level = state.join?.level;
  stamp.hidden = level === undefined;
  $("enhance").hidden = !focus();
  $("brief").hidden = state.picked.length === 1 || (level !== undefined && level <= tree.floor);
  if (level === undefined) return;
  stamp.textContent = `One city: ${level >= URBAN_CENTRE ? "match" : level >= URBAN_CLUSTER ? "partial match" : "no match"}`;
  stamp.className = level < URBAN_CLUSTER ? "no" : "";
  // Start the blink again for each new question.
  stamp.replaceWith(stamp.cloneNode(true));
}

const marks = new Map();
let panels = [];
/** Reticles on the picked summits and the pass, with what the tree says of each. */
function placeHud() {
  const hud = $("hud");
  const want = [];
  panels = [];
  if (state.brief) {
    if (state.callout) want.push(state.callout);
  } else if (state.look === "blueprint") {
    for (const p of state.picked) {
      const under = tree.height[p] <= state.sea;
      want.push({
        key: `p${p}`,
        lat: tree.lat[p],
        lon: tree.lon[p],
        text: ["", `${where(tree.lat[p], tree.lon[p])}\nPeak ${density(tree.height[p])}/km²${under ? "\nUnder water" : ""}`],
      });
    }
    const f = focus();
    if (f?.pass) {
      want.push({
        key: `c${state.join.pass}`,
        lat: f.lat,
        lon: f.lon,
        kind: "pass",
        text: ["Split point", `${where(f.lat, f.lon)}\n${density(f.density)} people/km²`],
      });
    }
  }
  // The split comes first: where two panels would overlap, the later one goes.
  want.reverse();
  const [w, h] = [innerWidth, innerHeight];
  const live = new Set();
  for (const m of want) {
    const at = terrain.project(m.lon, m.lat, terrain.surface(Math.max(terrain.drawnDensity(m.lat, m.lon), state.sea), camera), view);
    if (!at || at[0] < 0 || at[1] < 0 || at[0] > 1 || at[1] > 1) continue;
    live.add(m.key);
    let el = marks.get(m.key);
    if (!el) {
      el = document.createElement("div");
      const text = document.createElement("p");
      if (m.text[0]) text.append(Object.assign(document.createElement("b"), { textContent: m.text[0] }));
      text.append(document.createElement("span"));
      el.append(document.createElement("i"), text);
      hud.append(el);
      marks.set(m.key, el);
    }
    el.querySelector("span").textContent = m.text[1];
    const left = at[0] > (small() ? 0.5 : 0.68);
    const wide = Math.max(...m.text.join("\n").split("\n").map((line) => line.length)) * 7.2 + 22;
    const tall = m.text.join("\n").trim().split("\n").length * 20 + 12;
    const x = at[0] * w + (left ? -34 - wide : 34);
    const y = at[1] * h - 14;
    const box = [x, y, x + wide, y + tall];
    const clash = panels.some((b) => b[0] < box[2] && b[2] > box[0] && b[1] < box[3] && b[3] > box[1]);
    if (!clash && (m.kind || !small())) panels.push(box);
    el.className = `mark ${m.kind ?? ""} ${left ? "left" : ""} ${clash ? "bare" : ""}`;
    el.style.transform = `translate(${(at[0] * w).toFixed(1)}px, ${(at[1] * h).toFixed(1)}px)`;
  }
  for (const [key, el] of marks) {
    if (live.has(key)) continue;
    el.remove();
    marks.delete(key);
  }
  drawRoute();
  if (state.look === "blueprint") {
    const lon = Math.atan2(Math.sin(camera.lon), Math.cos(camera.lon)) / RAD;
    $("view").textContent = `${where(camera.lat / RAD, lon)}\nRange ${whole.format(Math.round(camera.distance * EARTH_KM))} km`;
  }
}

/** Closer to the place in question each time, as on television. */
function enhance() {
  const f = focus();
  if (!f) return;
  journey++;
  tide = null;
  flyTo({ lon: f.lon * RAD, lat: f.lat * RAD, distance: Math.max(camera.distance * 0.45, 0.012), pitch: Math.max(camera.pitch, 0.9), bearing: camera.bearing }, 900);
}

/** The walk so far, projected onto the terrain. */
function drawRoute() {
  const { route } = state;
  const svg = $("route");
  svg.style.display = route ? "" : "none";
  if (!route) return;
  const parts = [];
  let down = false;
  let tip = null;
  const end = Math.min(route.points.length - 1, Math.floor(route.shown));
  for (let i = 0; i <= end; i++) {
    const [lat, lon, high] = route.points[i];
    const at = terrain.project(lon, lat, terrain.surface(Math.max(high, state.sea), camera), view);
    tip = at && [at[0] * innerWidth, at[1] * innerHeight];
    if (tip) parts.push(`${down ? "L" : "M"}${tip[0].toFixed(1)} ${tip[1].toFixed(1)}`);
    down = !!tip;
  }
  for (const path of svg.querySelectorAll("path")) path.setAttribute("d", parts.join(""));
  const dot = svg.querySelector("circle");
  dot.style.display = tip && end < route.points.length - 1 ? "" : "none";
  if (tip) dot.setAttribute("transform", `translate(${tip[0].toFixed(1)} ${tip[1].toFixed(1)})`);
}

// --- Briefing -------------------------------------------------------------

/** Run a step on every frame for a while. */
function play(ms, step) {
  if (calm.matches) ms = 1;
  return new Promise((done) => {
    clip = { start: performance.now(), ms, step, done };
    wake();
  });
}

function say(text) {
  $("spoken").textContent = text;
  typing = { text, start: performance.now() };
  if (calm.matches) $("caption").textContent = text;
}

const COMPASS = ["north", "north-east", "east", "south-east", "south", "south-west", "west", "north-west"];
/** Heading from one place to another, clockwise from north, in radians. */
function heading([lat1, lon1], [lat2, lon2]) {
  return Math.atan2((lon2 - lon1) * Math.cos(((lat1 + lat2) / 2) * RAD), lat2 - lat1);
}
const compass = (a, b) => COMPASS[(Math.round(heading(a, b) / (Math.PI / 4)) + 8) % 8];
const spot = (p) => [tree.lat[p], tree.lon[p]];

/** Visit each city once, nearest next, with the weakest link as late as it will go. */
function itinerary(peaks) {
  const gap = (a, b) => Math.hypot(tree.lat[a] - tree.lat[b], (tree.lon[a] - tree.lon[b]) * Math.cos(tree.lat[a] * RAD));
  const tours = peaks.map((first) => {
    const left = peaks.filter((p) => p !== first);
    const tour = [first];
    let length = 0;
    while (left.length) {
      left.sort((a, b) => gap(tour.at(-1), a) - gap(tour.at(-1), b));
      length += gap(tour.at(-1), left[0]);
      tour.push(left.shift());
    }
    const levels = tour.slice(1).map((p, i) => tree.joinLevel([tour[i], p]).level);
    const weakest = levels.indexOf(Math.min(...levels));
    return { tour, weakest, length };
  });
  const shortest = Math.min(...tours.map((t) => t.length));
  return tours.filter((t) => t.length < shortest * 1.05).sort((a, b) => b.weakest - a.weakest)[0];
}

/** Take the corners off a walk along grid cells. */
function smooth(points, reach) {
  return points.map((_, i) => {
    const k = Math.min(reach, i, points.length - 1 - i);
    const near = points.slice(i - k, i + k + 1);
    return [0, 1, 2].map((c) => near.reduce((s, p) => s + p[c], 0) / near.length);
  });
}

function endBrief() {
  if (!state.brief) return;
  state.brief = false;
  state.callout = null;
  clip = null;
  typing = null;
  $("caption").textContent = "";
  document.body.classList.remove("briefing", "tide");
  if (state.route) state.route.shown = Infinity;
  wake();
}

/** Leave the briefing at its last frame. */
function skipBrief() {
  if (!state.brief) return;
  journey++;
  flight = null;
  tide = null;
  endBrief();
  setSea(Math.max(state.join.level, 2) * 1.16);
  flyTo(framing(state.picked), 900);
}

async function brief() {
  if (state.picked.length < 2) {
    const story = STORIES[0];
    state.story = story;
    state.picked = storyPeaks(story);
  }
  const mine = ++journey;
  const gone = () => mine !== journey;
  const hold = (ms) => new Promise((r) => setTimeout(r, calm.matches ? Math.max(ms, 3200) : ms));
  setLook("blueprint");
  tide = null;
  state.spinning = false;
  state.join = tree.joinLevel(state.picked);
  state.route = null;
  state.callout = null;
  terrain.maskGoal = 0;
  tellPicked();
  setSea(1);
  state.brief = true;
  document.body.classList.remove("tide");
  document.body.classList.add("briefing");
  say("Finding the way through");

  const { tour, weakest } = itinerary(state.picked);
  const legs = [];
  const all = [];
  for (let i = 1; i < tour.length; i++) {
    const { level, pass } = tree.joinLevel([tour[i - 1], tour[i]]);
    const via = [tree.colLat[pass], tree.colLon[pass]];
    const [there, on] = [await regions.route(spot(tour[i - 1]), via, level), await regions.route(via, spot(tour[i]), level)];
    if (gone()) return;
    if (!there || !on) {
      // Without the walk there is nothing to brief: show the usual answer.
      return pick(state.picked, state.story);
    }
    const start = Math.max(all.length - 1, 0);
    all.push(...(all.length ? there.slice(1) : there));
    const middle = all.length - 1;
    all.push(...on.slice(1));
    legs.push({ from: tour[i - 1], to: tour[i], level, start, middle, end: all.length - 1 });
  }
  const top = (byte) => Math.exp((Math.max(byte - 2, 0) / 253) * Math.log(tree.maxDensity));
  const points = smooth(all, 5).map(([lat, lon, byte]) => [lat, lon, top(byte)]);
  // The camera follows a much calmer line than the one it draws.
  const calmLine = smooth(all, Math.max(8, Math.round(all.length / 16)));
  state.route = { points, shown: 0 };
  const span = all.length / tree.cellsPerDegree * RAD;
  const close = Math.max(0.016, Math.min(0.11, span * 0.36));
  const reach = Math.max(6, Math.round(all.length / 12));
  const view = (i) => {
    const k = Math.max(0, Math.min(calmLine.length - 1, i));
    const [lo, hi] = [Math.floor(k), Math.min(calmLine.length - 1, Math.floor(k) + 1)];
    const mix = (c) => calmLine[lo][c] + (calmLine[hi][c] - calmLine[lo][c]) * (k - lo);
    const back = calmLine[Math.max(0, Math.floor(k) - reach)];
    const ahead = calmLine[Math.min(calmLine.length - 1, Math.floor(k) + reach)];
    return { lat: mix(0) * RAD, lon: mix(1) * RAD, bearing: heading(back, ahead) * 0.75 };
  };
  const callout = (p) => ({
    key: `b${p}`,
    lat: tree.lat[p],
    lon: tree.lon[p],
    kind: "stop",
    text: [tree.label(p), `${where(...spot(p))}\nPeak ${density(tree.height[p])}/km²`],
  });
  const travel = (from, to, zoom = 1) => {
    const was = { distance: camera.distance, bearing: camera.bearing };
    const ms = Math.max(2400, Math.min(6500, ((to - from) / all.length) * 15000));
    return play(ms, (t) => {
      const s = t * t * (3 - 2 * t);
      const i = from + (to - from) * s;
      const v = view(i);
      state.route.shown = i;
      camera.lat = v.lat;
      camera.lon = v.lon;
      const turn = Math.atan2(Math.sin(v.bearing - camera.bearing), Math.cos(v.bearing - camera.bearing));
      camera.bearing += turn * (calm.matches ? 1 : 0.05);
      camera.distance = was.distance * (zoom * close / was.distance) ** s;
    });
  };

  await flyTo({ ...view(0), distance: close, pitch: 1.08 }, 3600);
  if (gone()) return;
  state.callout = callout(tour[0]);
  say(`You start in ${tree.label(tour[0])}. At its densest, ${density(tree.height[tour[0]])} people per km².`);
  wake();
  await hold(3200);
  if (gone()) return;
  for (const [i, leg] of legs.entries()) {
    state.callout = null;
    const way = compass(spot(leg.from), spot(leg.to));
    if (i !== weakest) {
      say(`Make your way ${way} to ${tree.label(leg.to)}. The thinnest stretch still holds ${density(leg.level)} per km².`);
      await travel(leg.start, leg.end);
      if (gone()) return;
      state.callout = callout(leg.to);
      wake();
      await hold(1500);
      if (gone()) return;
      continue;
    }
    say(`Keep moving ${way}, toward ${tree.label(leg.to)}. Now it thins out.`);
    await travel(leg.start, leg.middle, 0.8);
    if (gone()) return;
    const f = focus();
    state.callout = { key: "weak", lat: f.lat, lon: f.lon, kind: "pass", text: ["Weak point", `${where(f.lat, f.lon)}\n${density(f.density)} people/km²`] };
    say(`This is the weak point. Every way through to ${tree.label(leg.to)} drops to ${density(f.density)} per km² or lower. This one drops the least.`);
    await flyTo({ lat: f.lat * RAD, lon: f.lon * RAD, bearing: camera.bearing, distance: close * 0.42, pitch: 1.0 }, 2200);
    if (gone()) return;
    await hold(4200);
    if (gone()) return;
    state.callout = null;
    await travel(leg.middle, leg.end);
    if (gone()) return;
    say(`Past it, you are in ${tree.label(leg.to)}.`);
    state.callout = callout(leg.to);
    wake();
    await hold(1300);
    if (gone()) return;
  }
  // Out again, to see the whole of it go.
  state.callout = null;
  const { level } = state.join;
  const beyond = tour.slice(weakest + 1).map((p) => tree.label(p));
  say(`Raise the sea past ${density(level)}, and ${list(beyond)} ${beyond.length > 1 ? "are" : "is"} cut off.`);
  document.body.classList.add("tide");
  await flyTo(framing(state.picked), 2600);
  if (gone()) return;
  await runTide(level * 0.94, 2200);
  if (gone()) return;
  await hold(500);
  if (gone()) return;
  await runTide(level * 1.16, 1500);
  if (gone()) return;
  state.pulse = calm.matches ? 0 : 1;
  await hold(1500);
  if (gone()) return;
  endBrief();
  tellPicked();
}

// --- Input ----------------------------------------------------------------

function bindMap() {
  const canvas = $("map");
  const pointers = new Map();
  let moved = 0;
  let gesture = null;
  const stop = () => {
    state.spinning = false;
    // Touching the map takes over from the briefing where it stands.
    if (state.brief) {
      journey++;
      tide = null;
      flight = null;
      endBrief();
      return;
    }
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
  if (clip) {
    const c = clip;
    const t = Math.max(0, Math.min(1, (now - c.start) / c.ms));
    c.step(t);
    if (t >= 1) {
      if (clip === c) clip = null;
      c.done();
    }
    dirty = true;
  }
  if (typing && !calm.matches) {
    const n = Math.floor((now - typing.start) / 22);
    $("caption").textContent = typing.text.slice(0, n);
    if (n >= typing.text.length) typing = null;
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
  placeHud();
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
  $("hud").append(Object.assign(document.createElement("p"), { id: "view" }));
  for (const b of $("looks").children) b.addEventListener("click", () => chooseLook(b.dataset.look));
  $("hud").insertAdjacentHTML("afterbegin", '<svg id="route"><path class="halo"/><path class="line"/><path class="core"/><circle r="6"/></svg>');
  $("enhance").addEventListener("click", enhance);
  $("brief").addEventListener("click", brief);
  $("skip").addEventListener("click", skipBrief);
  addEventListener("keydown", (e) => e.key === "Escape" && skipBrief());
  setLook(savedLook());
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
  Object.assign(window, { prominence: { state, camera, pick, brief, skipBrief, setSea, setLook, render, get tree() { return tree; }, get terrain() { return terrain; }, get regions() { return regions; } } });
}

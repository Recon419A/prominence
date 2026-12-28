/**
 * WebGL2 globe whose relief is population density.
 *
 * The sphere is cut into patches of longitude and latitude that subdivide near
 * the camera. Vertices are placed relative to the eye with the patch's own
 * trigonometry done in double precision, so nothing jitters at street zoom.
 */
import { toByte } from "./data.js";

const RAD = Math.PI / 180;
const GRID = 48;
const MAX_DEPTH = 4;

const COMMON = `#version 300 es
precision highp float;
precision highp sampler2D;
uniform sampler2D uWorld, uRegion;
uniform vec4 uWorldUv, uRegionUv;
uniform float uFade, uLogMax, uRelief, uSea;
vec2 at(vec4 m, vec2 p) { return m.xy + p * m.zw; }
float byteLod(vec2 p, float world, float region) {
  float v = textureLod(uWorld, at(uWorldUv, p), world).r;
  if (uFade > 0.0) v = mix(v, textureLod(uRegion, at(uRegionUv, p), region).r, uFade);
  return v * 255.0;
}
// Height is the square root of density: linear buries every pass between two
// cities, logarithmic flattens the cities themselves.
float rise(float v) { return exp(0.5 * uLogMax * max(v - 2.0, 0.0) / 253.0) - 1.0; }
`;

const VERTEX = `${COMMON}
layout(location = 0) in vec3 aGrid;
uniform mat4 uView;
uniform vec4 uPatch;   // centre lon, lat; half width, half height (radians)
uniform vec4 uTrig;    // sin, cos of centre lat; sin, cos of centre lon
uniform vec3 uCentre;  // patch centre minus eye
uniform vec2 uLod;
uniform float uSkirt;
out vec2 vPos;
out vec3 vEye, vUp;
out float vCosLat;
float sn(float x) { float y = x * x; return x * (1.0 - y / 6.0 * (1.0 - y / 20.0 * (1.0 - y / 42.0))); }
float cm(float x) { float y = x * x; return -y / 2.0 * (1.0 - y / 12.0 * (1.0 - y / 30.0)); }
void main() {
  vPos = aGrid.xy;
  float a = (aGrid.x * 2.0 - 1.0) * uPatch.z;
  float b = (1.0 - aGrid.y * 2.0) * uPatch.w;
  float dc = uTrig.y * cm(b) - uTrig.x * sn(b);
  float ds = uTrig.x * cm(b) + uTrig.y * sn(b);
  float c = uTrig.y + dc;
  vec2 east = vec2(-uTrig.z, uTrig.w), out_ = vec2(uTrig.w, uTrig.z);
  vec2 xy = east * c * sn(a) + out_ * (dc + c * cm(a));
  vec3 d = vec3(xy, ds);
  vUp = vec3(uTrig.w * uTrig.y, uTrig.z * uTrig.y, uTrig.x) + d;
  vCosLat = c;
  float h = rise(max(byteLod(vPos, uLod.x, uLod.y), uSea)) * uRelief;
  vEye = uCentre + d + vUp * (h - aGrid.z * uSkirt);
  gl_Position = uView * vec4(vEye, 1.0);
}`;

const FRAGMENT = `${COMMON}
in vec2 vPos;
in vec3 vEye, vUp;
in float vCosLat;
uniform vec2 uSpan;      // patch size in radians, lon and lat
uniform vec2 uCell;      // one source cell as a fraction of the patch
uniform sampler2D uMask;
uniform vec4 uMaskUv;
uniform float uMaskOn, uFar, uPulse;
uniform float uBlueprint;
uniform vec4 uWire;      // wire coordinates: patch corner, wires per patch, strength of the finest
out vec4 colour;
const vec3 RED = vec3(1.0, 0.13, 0.07);
const vec3 ICE = vec3(0.42, 0.74, 1.0);
float value(vec2 p) {
  float v = texture(uWorld, at(uWorldUv, p)).r;
  if (uFade > 0.0) v = mix(v, texture(uRegion, at(uRegionUv, p)).r, uFade);
  return v * 255.0;
}
vec3 ramp(float t) {
  vec3 c = mix(vec3(0.032, 0.036, 0.043), vec3(0.10, 0.108, 0.12), smoothstep(0.0, 0.35, t));
  c = mix(c, vec3(0.36, 0.37, 0.39), smoothstep(0.3, 0.62, t));
  c = mix(c, vec3(0.86, 0.84, 0.80), smoothstep(0.58, 0.8, t));
  return mix(c, vec3(1.0, 0.97, 0.9), smoothstep(0.78, 0.95, t));
}
// Coverage of the wires at whole numbers of g, gone before they turn to moire.
float wires(vec2 g) {
  vec2 w = max(fwidth(g), vec2(1e-5));
  vec2 l = (1.0 - smoothstep(0.35, 1.35, abs(fract(g + 0.5) - 0.5) / w)) * (1.0 - smoothstep(0.16, 0.5, w));
  return max(l.x, l.y);
}
// A wire frame on glass. Alpha lets the azure backdrop through.
vec4 blueprint(float t, float v, float water, float below, float coast, float shore, float sun, float graze, vec2 m) {
  vec2 g = uWire.xy + vPos * uWire.z;
  float wire = max(wires(g * 0.5), wires(g) * uWire.w * 0.8);
  // One diagonal across each cell makes the squares read as a mesh.
  float mesh = wires(vec2(g.x + g.y) * 0.5) * (1.0 - water);
  float high = smoothstep(0.42, 0.86, t);
  vec3 fill = mix(vec3(0.012, 0.085, 0.215), vec3(0.055, 0.33, 0.66), smoothstep(0.2, 0.8, t)) * (0.45 + 0.9 * sun);
  vec3 ink = mix(vec3(0.12, 0.42, 0.76), vec3(0.80, 0.96, 1.0), high);
  vec3 redFill = mix(vec3(0.20, 0.012, 0.045), vec3(0.72, 0.035, 0.05), smoothstep(0.3, 0.8, t)) * (0.5 + 0.9 * sun);
  vec3 redInk = mix(vec3(0.95, 0.09, 0.09), vec3(1.0, 0.80, 0.74), high);
  vec3 iceFill = mix(vec3(0.06, 0.24, 0.40), vec3(0.42, 0.74, 0.92), smoothstep(0.3, 0.8, t)) * (0.5 + 0.9 * sun);
  vec3 iceInk = mix(vec3(0.60, 0.88, 1.0), vec3(1.0), high);
  fill = mix(mix(fill, redFill, m.r), iceFill, m.g);
  ink = mix(mix(ink, redInk, m.r), iceInk, m.g);
  float picked = max(m.r, m.g);
  float line = max(wire, mesh * 0.38) * mix(0.42, 1.0, max(high, picked * 0.7));
  fill += vec3(0.30, 0.72, 1.0) * pow(t, 2.6) * 1.7 * uFar;
  float solid = mix(0.93, 0.22, water);
  vec3 c = mix(fill, ink * (1.0 + uPulse * picked), line);
  c = mix(c, vec3(0.13, 0.40, 0.70), water * wire * 0.55);
  // Drowned ground keeps only its wires.
  vec3 sunk = mix(vec3(0.010, 0.075, 0.19), vec3(0.09, 0.33, 0.62), max(wire, mesh * 0.3) * 0.55);
  c = mix(c, sunk, below * (1.0 - water));
  solid = mix(solid, 0.62, below * (1.0 - water));
  c += coast * vec3(0.30, 0.62, 0.90) * (1.0 - below * 0.6);
  vec3 rim = mix(mix(vec3(0.45, 0.80, 1.0), vec3(1.0, 0.16, 0.12), m.r), vec3(1.0), m.g);
  c = mix(c, rim * (1.0 + uPulse), shore * mix(mix(0.75, 0.3, uMaskOn), 1.0, picked));
  float haze = pow(graze, 6.0);
  c = mix(c, vec3(0.10, 0.45, 0.80), haze * 0.7 * (1.0 - uFar));
  c += vec3(0.25, 0.62, 0.95) * pow(graze, 5.0) * uFar;
  solid = max(max(solid, max(coast, shore)), haze * uFar);
  return vec4(c * solid, solid);
}
void main() {
  vec2 px = max(fwidth(vPos), vec2(1e-7));
  vec2 e = max(uCell, px * 1.2);
  float v = value(vPos);
  float l = max(value(vPos - vec2(e.x, 0.0)), uSea), r = max(value(vPos + vec2(e.x, 0.0)), uSea);
  float u = max(value(vPos - vec2(0.0, e.y)), uSea), d = max(value(vPos + vec2(0.0, e.y)), uSea);
  vec2 slope = uRelief * vec2(rise(r) - rise(l), rise(u) - rise(d)) /
    (2.0 * e * uSpan * vec2(max(vCosLat, 0.05), 1.0));
  vec3 n = normalize(vec3(-slope, 1.0));
  float sun = max(dot(n, normalize(vec3(-0.72, 0.55, 0.42))), 0.0);
  float fill = max(dot(n, normalize(vec3(0.6, -0.4, 0.7))), 0.0);
  float t = clamp((v - 2.0) / 253.0, 0.0, 1.0);

  float width = max(fwidth(v), 1e-4);
  float water = 1.0 - smoothstep(0.35, 0.65, v);
  float seaOn = step(1.5, uSea);
  float below = seaOn * (1.0 - smoothstep(-0.5, 0.5, (v - uSea) / width));

  vec2 m = vec2(0.0);
  if (uMaskOn > 0.0) {
    vec2 q = at(uMaskUv, vPos);
    if (all(greaterThan(q, vec2(0.0))) && all(lessThan(q, vec2(1.0)))) {
      m = smoothstep(0.02, 0.35, texture(uMask, q).rg) * uMaskOn;
    }
  }

  vec3 base = ramp(t);
  vec3 land = base * (0.34 + 1.05 * sun + 0.28 * fill);
  land += vec3(1.0, 0.9, 0.74) * pow(t, 6.0) * 0.42;
  // From orbit the relief is too fine to shade, so the cities glow instead.
  land = mix(land, base * 1.25 + vec3(1.0, 0.80, 0.54) * pow(t, 2.5) * 3.0, uFar * 0.85);
  // A few contour lines, one for each half decade of density.
  float steps = (v - 2.0) / 253.0 * uLogMax / 1.1513;
  float line = 1.0 - smoothstep(0.0, 1.3, abs(fract(steps + 0.5) - 0.5) / max(fwidth(steps), 1e-5));
  land += line * step(0.8, steps) * 0.07 * (1.0 - smoothstep(0.2, 0.7, fwidth(steps)));

  float lit = 0.3 + 1.35 * sun + 0.22 * fill;
  vec3 one = mix(vec3(0.30, 0.012, 0.010), vec3(0.86, 0.055, 0.025), smoothstep(0.3, 0.68, t));
  one = mix(one, vec3(1.0, 0.42, 0.24), smoothstep(0.62, 0.78, t));
  one = mix(one, vec3(1.0, 0.93, 0.84), smoothstep(0.75, 0.92, t)) * lit;
  vec3 two = mix(vec3(0.02, 0.07, 0.17), vec3(0.10, 0.33, 0.66), smoothstep(0.3, 0.68, t));
  two = mix(two, vec3(0.42, 0.72, 1.0), smoothstep(0.62, 0.78, t));
  two = mix(two, vec3(0.94, 0.98, 1.0), smoothstep(0.75, 0.92, t)) * lit;
  land = mix(land, one, m.r * 0.94);
  land = mix(land, two, m.g * 0.94);
  land *= 1.0 + uPulse * max(m.r, m.g) * 0.7;

  vec3 ocean = mix(vec3(0.012, 0.014, 0.019), vec3(0.020, 0.026, 0.038), uFar);
  vec3 c = mix(land, ocean, water);
  float coast = (1.0 - smoothstep(0.0, 1.4, abs(v - 0.5) / width)) * step(v, 1.4);
  c += coast * vec3(0.10, 0.11, 0.125) * (1.0 - below * 0.5);

  // Drowned ground stays visible through dark glass, lit by the shore.
  float depth = max(uSea - v, 0.0);
  vec3 glass = mix(base * 0.30, ocean, water) + vec3(0.20, 0.022, 0.014) * exp(-depth / 16.0) * (1.0 - water);
  c = mix(c, glass, below);
  float shore = seaOn * (1.0 - smoothstep(0.4, 1.7, abs(v - uSea) / width));
  float graze = 1.0 - clamp(-dot(normalize(vEye), normalize(vUp)), 0.0, 1.0);
  if (uBlueprint > 0.5) {
    colour = blueprint(t, v, water, below, coast, shore * (1.0 - smoothstep(30.0, 90.0, width)), sun, graze, m);
    return;
  }
  vec3 shoreColour = mix(RED, ICE, m.g);
  c = mix(c, shoreColour * (1.0 + uPulse), shore * mix(1.0 - 0.72 * uMaskOn, 1.0, max(m.r, m.g)) * (1.0 - smoothstep(30.0, 90.0, width)));

  // Air: the ground fades towards the horizon.
  c = mix(c, vec3(0.05, 0.056, 0.07), pow(graze, 7.0) * 0.85 * (1.0 - uFar));
  c += vec3(0.20, 0.26, 0.36) * pow(graze, 5.0) * uFar;
  colour = vec4(c, 1.0);
}`;

const FULL = `#version 300 es
precision highp float;
out vec2 vUv;
void main() { vUv = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0; gl_Position = vec4(vUv * 2.0 - 1.0, 0.0, 1.0); }`;
const BLUR = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D uImage; uniform vec2 uStep; uniform float uCut; out vec4 colour;
void main() {
  vec3 s = vec3(0.0); float w = 0.0;
  for (int i = -6; i <= 6; i++) {
    float g = exp(-float(i * i) / 14.0);
    s += g * max(texture(uImage, vUv + float(i) * uStep).rgb - uCut, 0.0); w += g;
  }
  colour = vec4(s / w / (1.0 - uCut), 1.0);
}`;
const FINISH = `#version 300 es
precision highp float;
in vec2 vUv; uniform sampler2D uImage, uGlow, uWide; uniform float uSeed, uBlueprint, uAspect; out vec4 colour;
void main() {
  vec4 image = texture(uImage, vUv);
  if (uBlueprint > 0.5) {
    vec2 q = (vUv - vec2(0.58, 0.52)) * vec2(uAspect, 1.0);
    vec3 paper = mix(vec3(0.050, 0.41, 0.76), vec3(0.008, 0.075, 0.215), smoothstep(0.0, 1.05, length(q)));
    vec2 cell = abs(fract(gl_FragCoord.xy / 36.0) - 0.5) * 36.0;
    paper += vec3(0.05, 0.10, 0.13) * step(17.5, max(cell.x, cell.y)) * 0.55;
    vec3 b = image.rgb + paper * (1.0 - image.a) + texture(uGlow, vUv).rgb * 0.5 + texture(uWide, vUv).rgb * 0.45;
    b *= 1.0 - 0.45 * smoothstep(0.4, 0.95, distance(vUv, vec2(0.5)));
    float noise = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
    colour = vec4(b + noise / 110.0, 1.0);
    return;
  }
  vec3 c = image.rgb + texture(uGlow, vUv).rgb * 0.55 + texture(uWide, vUv).rgb * 0.75;
  c *= 1.0 - 0.35 * smoothstep(0.35, 0.95, distance(vUv, vec2(0.5)));
  float grain = fract(sin(dot(gl_FragCoord.xy + uSeed, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  colour = vec4(c + grain / 90.0, 1.0);
}`;

function program(gl, vertex, fragment) {
  const p = gl.createProgram();
  for (const [type, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]]) {
    const s = gl.createShader(type);
    gl.shaderSource(s, source);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
    gl.attachShader(p, s);
  }
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  const at = {};
  for (let i = 0; i < gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i++) {
    const { name } = gl.getActiveUniform(p, i);
    at[name] = gl.getUniformLocation(p, name);
  }
  return { p, at };
}

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

/** Unit vectors at a place: up, east and north. */
export function frame(lon, lat) {
  const [sl, cl, sp, cp] = [Math.sin(lon), Math.cos(lon), Math.sin(lat), Math.cos(lat)];
  return { up: [cp * cl, cp * sl, sp], east: [-sl, cl, 0], north: [-sp * cl, -sp * sl, cp] };
}

/**
 * Eye position and matrix for a camera that looks at a place on the globe.
 * `shift` moves the target off the middle of the screen, in clip units.
 */
export function look({ lon, lat, distance, pitch, bearing }, aspect, shift) {
  const { up, east, north } = frame(lon, lat);
  const [cb, sb, cp, sp] = [Math.cos(bearing), Math.sin(bearing), Math.cos(pitch), Math.sin(pitch)];
  const ahead = north.map((n, i) => n * cb + east[i] * sb);
  const right = east.map((e, i) => e * cb - north[i] * sb);
  const back = up.map((u, i) => u * cp - ahead[i] * sp);
  const top = up.map((u, i) => u * sp + ahead[i] * cp);
  const eye = up.map((u, i) => u + back[i] * distance);
  const fov = aspect < 1 ? 0.95 : 0.7;
  const f = 1 / Math.tan(fov / 2);
  const radius = Math.hypot(...eye);
  const near = distance * 0.03;
  const far = Math.sqrt(Math.max(radius * radius - 1, 0)) + 0.5;
  const [a, b] = [(far + near) / (near - far), (2 * far * near) / (near - far)];
  // Rows of the matrix, eye at the origin.
  const rows = [
    right.map((r, i) => (r * f) / aspect - back[i] * shift[0]),
    top.map((t, i) => t * f - back[i] * shift[1]),
    back.map((k) => k * a),
    back.map((k) => -k),
  ];
  const m = new Float32Array(16);
  rows.forEach((row, i) => row.forEach((v, j) => (m[j * 4 + i] = v)));
  m[14] = b;
  return { eye, radius, rows, m, fov };
}

export class Terrain {
  constructor(canvas, atlas, regions) {
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: false, powerPreference: "high-performance" });
    if (!gl) throw new Error("This browser has no WebGL 2, which the map needs.");
    this.gl = gl;
    this.canvas = canvas;
    this.tree = atlas.tree;
    this.tree.world = atlas.world;
    this.regions = regions;
    this.ground = program(gl, VERTEX, FRAGMENT);
    this.blur = program(gl, FULL, BLUR);
    this.finish = program(gl, FULL, FINISH);
    this.logMax = Math.log(atlas.tree.maxDensity);
    this.world = this.byteTexture(this.fit(atlas.world), gl.R8, gl.RED, true);
    this.mask = null;
    this.maskOn = 0;
    this.blueprint = false;
    this.empty = gl.createVertexArray();
    this.makeGrid();
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
  }

  /** Halve an image until this GPU can hold it, keeping the taller cell. */
  fit(image) {
    const limit = this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE);
    while (image.width > limit) {
      const [w, h] = [image.width >> 1, image.height >> 1];
      const data = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          const i = 2 * y * image.width + 2 * x;
          const d = image.data;
          data[y * w + x] = Math.max(d[i], d[i + 1], d[i + image.width], d[i + image.width + 1]);
        }
      }
      image = { width: w, height: h, data };
    }
    return image;
  }

  byteTexture({ width, height, data }, internal, format, wrap) {
    const gl = this.gl;
    const texture = gl.createTexture();
    gl.activeTexture(gl.TEXTURE7);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, internal, width, height, 0, format, gl.UNSIGNED_BYTE, data);
    gl.generateMipmap(gl.TEXTURE_2D);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap ? gl.REPEAT : gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  makeGrid() {
    const gl = this.gl;
    const n = GRID + 3;
    const points = [];
    for (let j = -1; j <= GRID + 1; j++) {
      for (let i = -1; i <= GRID + 1; i++) {
        const skirt = i < 0 || j < 0 || i > GRID || j > GRID ? 1 : 0;
        points.push(Math.min(Math.max(i, 0), GRID) / GRID, Math.min(Math.max(j, 0), GRID) / GRID, skirt);
      }
    }
    const index = [];
    for (let j = 0; j < n - 1; j++) {
      for (let i = 0; i < n - 1; i++) {
        const a = j * n + i;
        index.push(a, a + n, a + 1, a + 1, a + n, a + n + 1);
      }
    }
    this.indices = index.length;
    this.grid = gl.createVertexArray();
    gl.bindVertexArray(this.grid);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(points), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(index), gl.STATIC_DRAW);
    gl.bindVertexArray(null);
  }

  resize(width, height) {
    const gl = this.gl;
    if (this.width === width && this.height === height) return;
    this.canvas.width = this.width = width;
    this.canvas.height = this.height = height;
    for (const t of this.targets ?? []) {
      gl.deleteFramebuffer(t.fb);
      gl.deleteTexture(t.texture);
    }
    if (this.scene) {
      gl.deleteFramebuffer(this.scene.fb);
      this.scene.buffers.forEach((b) => gl.deleteRenderbuffer(b));
    }
    const target = (w, h) => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, w, h);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      return { fb, texture, w, h };
    };
    gl.activeTexture(gl.TEXTURE7);
    const part = (k) => [Math.max(1, Math.round(width / k)), Math.max(1, Math.round(height / k))];
    this.targets = [target(width, height), target(...part(4)), target(...part(4)), target(...part(16)), target(...part(16))];
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    const samples = Math.min(4, gl.getParameter(gl.MAX_SAMPLES));
    const buffers = [[gl.RGBA8, gl.COLOR_ATTACHMENT0], [gl.DEPTH_COMPONENT24, gl.DEPTH_ATTACHMENT]].map(([format, slot]) => {
      const b = gl.createRenderbuffer();
      gl.bindRenderbuffer(gl.RENDERBUFFER, b);
      gl.renderbufferStorageMultisample(gl.RENDERBUFFER, samples, format, width, height);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, slot, gl.RENDERBUFFER, b);
      return b;
    });
    this.scene = { fb, buffers };
  }

  setMask(mask) {
    const gl = this.gl;
    if (this.mask) gl.deleteTexture(this.mask.texture);
    this.mask = mask && { box: mask.box, texture: this.byteTexture(mask, gl.RG8, gl.RG, false) };
  }

  /** Metres-to-sphere scale of the relief: taller when seen from further away. */
  relief(distance) {
    return 0.00031 * Math.pow(Math.min(distance, 1.6), 0.8);
  }

  /** Radius at which the surface sits above a density. */
  surface(density, camera) {
    const v = toByte(Math.max(density, 1), this.tree.maxDensity);
    return 1 + (Math.exp((0.5 * this.logMax * Math.max(v - 2, 0)) / 253) - 1) * this.relief(camera.distance);
  }

  /** Screen position (0..1) of a place, or null when it is behind the globe. */
  project(lon, lat, radius, view) {
    const { up } = frame(lon * RAD, lat * RAD);
    // Above the horizon plane, with some slack for the height of the summit.
    // From orbit, names at the very edge would float in space.
    const edge = view.radius > 2 ? 1.6 : 1 - (radius - 1) * 1.2;
    if (dot(up, view.eye) < edge) return null;
    const p = up.map((u, i) => u * radius - view.eye[i]);
    const w = dot(view.rows[3], p);
    if (w <= 0) return null;
    return [0.5 + dot(view.rows[0], p) / w / 2, 0.5 - dot(view.rows[1], p) / w / 2];
  }

  /**
   * Density at which the last frame drew the ground here. Distant patches
   * average many cells, so a sharp summit is drawn lower than it really is.
   */
  drawnDensity(lat, lon) {
    const { tree, regions } = this;
    const q = this.last?.find((q) => {
      const x = (lon + 180) / q.deg - q.cx;
      const y = (90 - lat) / q.deg - q.cy;
      return x >= 0 && x < 1 && y >= 0 && y < 1;
    });
    if (!q) return 1;
    const step = (q.deg / GRID) * tree.cellsPerDegree;
    const [x, y] = regions.cellOf(lat, lon);
    const [cx, cy] = [Math.floor(x / regions.size), Math.floor(y / regions.size)];
    const region = q.depth > 0 && regions.loaded.get(`${cy}-${cx}`);
    let [image, px, py, wide] = [tree.world, Math.floor(x / tree.worldFactor), Math.floor(y / tree.worldFactor), step / tree.worldFactor];
    if (region?.texture) [image, px, py, wide] = [region, x - cx * regions.size + 1, y - cy * regions.size + 1, step];
    const reach = Math.min(12, Math.round(wide * 0.6));
    let sum = 0;
    let n = 0;
    for (let j = Math.max(0, py - reach); j <= Math.min(image.height - 1, py + reach); j++) {
      for (let i = Math.max(0, px - reach); i <= Math.min(image.width - 1, px + reach); i++) {
        sum += image.data[j * image.width + i];
        n++;
      }
    }
    return Math.exp((Math.max(sum / Math.max(n, 1) - 2, 0) / 253) * this.logMax);
  }

  patches(view, camera) {
    const { eye, radius, rows } = view;
    const out = [];
    const planes = [0, 1].flatMap((i) => [1, -1].map((s) => {
      const p = rows[3].map((w, j) => w + s * rows[i][j]);
      const l = Math.hypot(...p);
      return p.map((v) => v / l);
    }));
    const tall = 400 * this.relief(camera.distance);
    const horizon = Math.acos(Math.min(1, 1 / radius)) + Math.acos(1 / (1 + tall));
    const walk = (cx, cy, depth) => {
      const deg = this.tree.regionDeg / 2 ** depth;
      const lon = (-180 + (cx + 0.5) * deg) * RAD;
      const lat = (90 - (cy + 0.5) * deg) * RAD;
      const half = (deg / 2) * RAD;
      const { up } = frame(lon, lat);
      const reach = Math.hypot(half, half * Math.min(1, Math.cos(Math.max(Math.abs(lat) - half, 0)))) * 1.02;
      if (Math.acos(Math.max(-1, Math.min(1, dot(up, eye) / radius))) - reach > horizon) return;
      const centre = up.map((u, i) => u - eye[i]);
      if (planes.some((p) => dot(p, centre) < -(reach + tall))) return;
      const away = Math.max(Math.hypot(...centre) - reach, camera.distance * 0.3);
      if (depth < MAX_DEPTH && (half * 2) / away > 0.42) {
        for (let i = 0; i < 4; i++) walk(cx * 2 + (i & 1), cy * 2 + (i >> 1), depth + 1);
      } else {
        out.push({ cx, cy, depth, deg, lon, lat, half, centre, away });
      }
    };
    const n = 360 / this.tree.regionDeg;
    for (let y = 0; y < n / 2; y++) for (let x = 0; x < n; x++) walk(x, y, 0);
    return out.sort((a, b) => a.away - b.away);
  }

  draw(camera, view, { sea, pulse }) {
    const gl = this.gl;
    const { tree } = this;
    const { at, p } = this.ground;
    const relief = this.relief(camera.distance);
    let busy = false;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.scene.fb);
    gl.viewport(0, 0, this.width, this.height);
    if (this.blueprint) gl.clearColor(0, 0, 0, 0);
    else gl.clearColor(0.008, 0.009, 0.012, 1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.useProgram(p);
    gl.bindVertexArray(this.grid);
    gl.uniform1i(at.uWorld, 0);
    gl.uniform1i(at.uRegion, 1);
    gl.uniform1i(at.uMask, 2);
    gl.uniformMatrix4fv(at.uView, false, view.m);
    gl.uniform1f(at.uLogMax, this.logMax);
    gl.uniform1f(at.uRelief, relief);
    gl.uniform1f(at.uSea, sea > 1.5 ? toByte(sea, tree.maxDensity) : 0);
    gl.uniform1f(at.uPulse, pulse);
    gl.uniform1f(at.uBlueprint, this.blueprint ? 1 : 0);
    // Wires every power of two of a degree; the finest fades in as you come closer.
    const octave = Math.log2(Math.max(camera.distance * 1.1, 1 / 64));
    const gap = 2 ** Math.floor(octave);
    const finest = 1 - (octave - Math.floor(octave));
    gl.uniform1f(at.uFar, Math.min(1, Math.max(0, (camera.distance - 0.5) / 1.1)));
    gl.uniform1f(at.uMaskOn, this.mask ? this.maskOn : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.world);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.world);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.mask?.texture ?? this.world);

    const now = performance.now();
    const cell = 1 / tree.cellsPerDegree;
    const n = this.regions.size;
    const patches = this.patches(view, camera);
    this.drawn = patches.length;
    this.last = patches;
    for (const q of patches) {
      const west = -180 + q.cx * q.deg;
      const north = 90 - q.cy * q.deg;
      const scale = 2 ** q.depth;
      const [rx, ry] = [Math.floor(q.cx / scale), Math.floor(q.cy / scale)];
      const key = `${ry}-${rx}`;
      let fade = 0;
      if (camera.distance < 0.75 && q.depth > 0) {
        const region = this.regions.get(key);
        if (region) {
          if (!region.texture) {
            region.texture = this.byteTexture(region, gl.R8, gl.RED, false);
            region.dispose = () => gl.deleteTexture(region.texture);
            region.born = now;
          }
          fade = Math.min(1, (now - region.born) / 700);
          if (fade < 1) busy = true;
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, region.texture);
        } else this.regions.request(key);
      }
      gl.uniform1f(at.uFade, fade * fade * (3 - 2 * fade));
      gl.uniform4f(at.uWorldUv, (west - tree.west) / 360, (tree.north - north) / 180, q.deg / 360, q.deg / 180);
      // Region texels are cells of the source grid, whose origin is a fraction off.
      const rx0 = (west - tree.west) / cell - rx * n + 1;
      const ry0 = (tree.north - north) / cell - ry * n + 1;
      const span = q.deg / cell;
      gl.uniform4f(at.uRegionUv, rx0 / (n + 2), ry0 / (n + 2), span / (n + 2), span / (n + 2));
      const fine = fade > 0.5 ? cell : cell * tree.worldFactor;
      gl.uniform2f(at.uCell, fine / q.deg, fine / q.deg);
      const step = q.deg / GRID / cell;
      gl.uniform2f(at.uLod, Math.max(0, Math.log2(step / tree.worldFactor)), Math.max(0, Math.log2(step)));
      gl.uniform4f(at.uPatch, q.lon, q.lat, q.half, q.half);
      gl.uniform4f(at.uTrig, Math.sin(q.lat), Math.cos(q.lat), Math.sin(q.lon), Math.cos(q.lon));
      gl.uniform3f(at.uCentre, ...q.centre);
      gl.uniform2f(at.uSpan, q.half * 2, q.half * 2);
      gl.uniform4f(at.uWire, ((west + 180) / gap) % 2, ((90 - north) / gap) % 2, q.deg / gap, finest);
      gl.uniform1f(at.uSkirt, q.half * 0.06 + relief * 6);
      if (this.mask) {
        const [x0, y0, x1, y1] = this.mask.box;
        const gx = (west - tree.west) / cell;
        const gy = (tree.north - north) / cell;
        gl.uniform4f(at.uMaskUv, (gx - x0) / (x1 - x0), (gy - y0) / (y1 - y0), span / (x1 - x0), span / (y1 - y0));
      }
      gl.drawElements(gl.TRIANGLES, this.indices, gl.UNSIGNED_SHORT, 0);
    }
    this.post();
    return busy;
  }

  post() {
    const gl = this.gl;
    const [sharp, a, b, c, d] = this.targets;
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, this.scene.fb);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sharp.fb);
    gl.blitFramebuffer(0, 0, this.width, this.height, 0, 0, this.width, this.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.disable(gl.DEPTH_TEST);
    gl.bindVertexArray(this.empty);
    gl.useProgram(this.blur.p);
    const pass = (from, to, dx, dy, cut) => {
      gl.bindFramebuffer(gl.FRAMEBUFFER, to.fb);
      gl.viewport(0, 0, to.w, to.h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, from.texture);
      gl.uniform1i(this.blur.at.uImage, 0);
      gl.uniform2f(this.blur.at.uStep, dx / to.w, dy / to.h);
      gl.uniform1f(this.blur.at.uCut, cut);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };
    pass(sharp, a, 1, 0, 0.55);
    pass(a, b, 0, 1, 0);
    pass(b, c, 1, 0, 0);
    pass(c, d, 0, 1, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, this.width, this.height);
    gl.useProgram(this.finish.p);
    [[sharp, "uImage"], [b, "uGlow"], [d, "uWide"]].forEach(([t, name], i) => {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, t.texture);
      gl.uniform1i(this.finish.at[name], i);
    });
    gl.uniform1f(this.finish.at.uSeed, 0);
    gl.uniform1f(this.finish.at.uBlueprint, this.blueprint ? 1 : 0);
    gl.uniform1f(this.finish.at.uAspect, this.width / this.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

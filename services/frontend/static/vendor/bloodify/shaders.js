// GLSL ES port of Bloodify 8e0915f visuals/looks and Blood 0.0.23 pkg/shader.
// Copyright 2026 Awesamarth and Anomaly. See LICENSE and Blood-LICENSE.txt.
export const common = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;

uniform vec2 resolution;
uniform float time;
uniform uint seed;
uniform vec3 primary, secondary, shadeColor;
uniform float signals[30];
uniform sampler2D audioData;
uniform float historyOffset;
out vec4 color;

const float PI = 3.14159265;
const float TAU = 6.28318531;
#define select(a,b,c) ((c) ? (b) : (a))

// WGSL supports descending smoothstep edges. GLSL leaves them undefined.
float ease(float a, float b, float v) {
  float t = clamp((v - a) / (b - a), 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}

float past(float x, float seconds) {
  float row = clamp(seconds * 43.06640625 - historyOffset, 0.0, 126.0);
  return textureLod(audioData, vec2(clamp(x, 0.0, 1.0) * 63.0 + 0.5, 10.5 + row) / vec2(64, 138), 0.0).r;
}

float audioSample(int i) {
  return texelFetch(audioData, ivec2(i % 64, i / 64), 0).r;
}

float spectrum(float x) {
  float i = clamp(x, 0.0, 1.0) * 127.0;
  return mix(audioSample(int(i)), audioSample(min(int(i) + 1, 127)), fract(i));
}

float mono(int i) {
  return 0.5 * (audioSample(128 + i * 2) + audioSample(129 + i * 2));
}

float wave(float x) {
  float i = clamp(x, 0.0, 1.0) * 255.0;
  return mix(mono(int(i)), mono(min(int(i) + 1, 255)), fract(i));
}

uvec3 pcg3d(uvec3 v0) {
  uvec3 v = v0 * 1664525u + 1013904223u;
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  v = v ^ (v >> uvec3(16u));
  v.x += v.y * v.z;
  v.y += v.z * v.x;
  v.z += v.x * v.y;
  return v;
}

float u01(uint h) {
  return float(h >> 8u) * (1.0 / 16777216.0);
}

uvec2 cell_u(vec2 p) {
  return uvec2(ivec2(floor(p)) + ivec2(32768));
}

float hash12(vec2 p) {
  uvec3 h = pcg3d(uvec3(cell_u(p), 7919u));
  return u01(h.x);
}

float hash11(float x) {
  uvec3 h = pcg3d(uvec3(uint(int(floor(x)) + 32768), 15485863u, 2u));
  return u01(h.x);
}

vec3 hash33(vec3 p) {
  uvec3 h = pcg3d(uvec3(ivec3(floor(p)) + ivec3(32768)) ^ uvec3(0x9e3779b9u));
  return vec3(u01(h.x), u01(h.y), u01(h.z));
}

float grad2(vec2 i, vec2 f) {
  float a = hash12(i) * TAU;
  return dot(vec2(cos(a), sin(a)), f);
}

float gnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float a = grad2(i, f);
  float b = grad2(i + vec2(1.0, 0.0), f - vec2(1.0, 0.0));
  float c = grad2(i + vec2(0.0, 1.0), f - vec2(0.0, 1.0));
  float d = grad2(i + vec2(1.0, 1.0), f - vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float grad3(vec3 i, vec3 f) {
  vec3 g = hash33(i) * 2.0 - 1.0;
  return dot(normalize(g + vec3(0.0001, 0.0, 0.0)), f);
}

float gnoise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = p - i;
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float n000 = grad3(i, f);
  float n100 = grad3(i + vec3(1.0, 0.0, 0.0), f - vec3(1.0, 0.0, 0.0));
  float n010 = grad3(i + vec3(0.0, 1.0, 0.0), f - vec3(0.0, 1.0, 0.0));
  float n110 = grad3(i + vec3(1.0, 1.0, 0.0), f - vec3(1.0, 1.0, 0.0));
  float n001 = grad3(i + vec3(0.0, 0.0, 1.0), f - vec3(0.0, 0.0, 1.0));
  float n101 = grad3(i + vec3(1.0, 0.0, 1.0), f - vec3(1.0, 0.0, 1.0));
  float n011 = grad3(i + vec3(0.0, 1.0, 1.0), f - vec3(0.0, 1.0, 1.0));
  float n111 = grad3(i + vec3(1.0, 1.0, 1.0), f - vec3(1.0, 1.0, 1.0));
  float x00 = mix(n000, n100, u.x);
  float x10 = mix(n010, n110, u.x);
  float x01 = mix(n001, n101, u.x);
  float x11 = mix(n011, n111, u.x);
  return mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

vec2 rot2(vec2 p, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(c * p.x - s * p.y, s * p.x + c * p.y);
}

vec2 aspect_uv(vec2 px) {
  vec2 r = resolution;
  float m = min(r.x, r.y);
  return vec2(px.x - 0.5 * r.x, 0.5 * r.y - px.y) / m;
}

vec3 srgb_to_linear(vec3 c) {
  vec3 lo = c / 12.92;
  vec3 hi = pow((max(c, vec3(0.0)) + 0.055) / 1.055, vec3(2.4));
  return mix(hi, lo, lessThanEqual(c, vec3(0.04045)));
}

vec3 linear_to_srgb(vec3 c) {
  vec3 x = max(c, vec3(0.0));
  vec3 lo = x * 12.92;
  vec3 hi = 1.055 * pow(x, vec3(1.0 / 2.4)) - 0.055;
  return mix(hi, lo, lessThanEqual(x, vec3(0.0031308)));
}

vec3 linear_to_oklab(vec3 c) {
  float l = 0.4122214708 * c.r + 0.5363325363 * c.g + 0.0514459929 * c.b;
  float m = 0.2119034982 * c.r + 0.6806995451 * c.g + 0.1073969566 * c.b;
  float s = 0.0883024619 * c.r + 0.2817188376 * c.g + 0.6299787005 * c.b;
  float l_ = pow(max(l, 0.0), 1.0 / 3.0);
  float m_ = pow(max(m, 0.0), 1.0 / 3.0);
  float s_ = pow(max(s, 0.0), 1.0 / 3.0);
  return vec3(
    0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
    1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
    0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_);
}

vec3 oklab_to_linear(vec3 c) {
  float l_ = c.x + 0.3963377774 * c.y + 0.2158037573 * c.z;
  float m_ = c.x - 0.1055613458 * c.y - 0.0638541728 * c.z;
  float s_ = c.x - 0.0894841775 * c.y - 1.2914855480 * c.z;
  float l = l_ * l_ * l_;
  float m = m_ * m_ * m_;
  float s = s_ * s_ * s_;
  return vec3(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s);
}

vec3 srgb_to_oklab(vec3 c) {
  return linear_to_oklab(srgb_to_linear(c));
}

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

float grain(vec2 px, float amount) {
  uvec3 h = pcg3d(uvec3(uvec2(floor(px)), uint(seed) + 77u));
  return (u01(h.x) + u01(h.y) - 1.0) * amount;
}

vec4 shade(vec2 uv, vec2 px);
void main() {
  vec2 px = vec2(gl_FragCoord.x, resolution.y - gl_FragCoord.y);
  color = shade(px / resolution, px);
}
`;

export const tunnel = `
#define audio_drop signals[14]
#define audio_kick signals[15]
#define audio_kicks signals[18]
#define audio_part signals[22]
#define audio_flow signals[26]
#define audio_alive signals[27]

const float param_speed = 1.0;
const float param_curve = 1.0;
const float param_bloom = 1.0;
const float param_wall = 0.5;
const float param_soft = 0.5;
const float param_film = 0.6;


const float GAP = 2.6;
const float FLOOR = 0.62;

float since(float signal) { return -0.5 * log(max(signal, 0.000001)); }

// The middle of the tunnel at depth z.
vec2 middle(float z) {
  return param_curve * vec2(1.35 * sin(z * 0.047) + 0.55 * sin(z * 0.113 + 1.0), 0.62 * sin(z * 0.061 + 2.0));
}

// Vivid, and never darker than a lamp may be.
vec3 lamp(vec3 c) {
  vec3 l = srgb_to_linear(c);
  float top = max(max(l.x, l.y), max(l.z, 0.02));
  vec3 v = l / top;
  float low = min(min(v.x, v.y), v.z);
  return max(mix(vec3(low), v, 1.25), vec3(0.012));
}

// Follows a ray to the wall or the floor, in most steps. Answers how far, and 1 for the floor. With sunk over 0 the floor
// is that much lower: a mirrored look starts on it, and would get stuck there.
vec2 reach(vec3 from_, vec3 way, float sunk, int most) {
  float t = 0.02;
  float ground = 0.0;
  for (int i = 0; i < 34; i++) {
    vec3 q = from_ + way * t;
    vec2 c = q.xy - middle(q.z);
    float wall = 1.0 - length(c);
    float low = c.y + FLOOR + sunk;
    float d = min(wall, low);
    ground = select(0.0, 1.0, low < wall);
    if (i >= most || d < 0.0012 * t + 0.0004 || t > 62.0) { break; }
    t += d * 0.96;
  }
  return vec2(t, ground);
}

// A line half wide to each side, as sharp as pixels of the size foot can show it; thinner than one, it is dimmer.
float drawn(float away, float half_, float foot) {
  float f = max(foot, 0.0005);
  float hard = clamp((half_ + 0.5 * f - abs(away)) / f, 0.0, 1.0) * min(2.0 * half_ / f, 1.0);
  float w = max(half_ * 1.15, f * 0.75);
  return mix(hard, exp(-pow(abs(away / w), 2.0)) * half_ * 1.15 / w, param_soft);
}

// The light at a place on the wall. Where no lamp is near it is black.
vec3 wall_light(vec3 q, float eye, float foot, int kind, vec3 a, vec3 b, bool mirrored) {
  vec2 c = q.xy - middle(q.z);
  float ang = atan(c.x, c.y);
  float far = max(q.z - eye, 0.0);
  float z = q.z;
  if (kind == 2) { z += ang / TAU * GAP; }
  float n = floor(z / GAP + 0.5);
  float dz = z - n * GAP;
  // A wave that left here a moment ago is that far ahead now.
  float ago = min(far / 26.0, 2.6);
  float beat = past(0.03, ago);
  float hit = clamp((beat - past(0.03, ago + 0.12)) * 3.6, 0.0, 1.0);
  float on = 0.10 + 0.55 * beat * beat + 1.9 * hit + 0.8 * audio_drop;
  on *= audio_alive * 0.92 + 0.08;
  vec3 ink = select(a, b, int(abs(n)) % 4 == 3);
  float line = 0.0;
  // How far the lamp is, for its shine.
  float off = abs(dz);
  if (kind == 3) {
    // Tubes along the way, in pieces.
    float side = abs(abs(ang) - 0.88);
    line = drawn(side, 0.016, foot * 0.6) * clamp((1.05 - abs(dz)) / max(foot, 0.01) + 0.5, 0.0, 1.0);
    off = length(vec2(side, max(abs(dz) - 1.05, 0.0)));
  } else {
    line = drawn(dz, 0.026, foot);
    if (kind == 1) {
      // Pieces of a ring, somewhere else each time.
      float mid = (hash11(n * 0.371 + 2.0) - 0.5) * 4.2;
      float past_ = max(abs(fract((ang - mid) / TAU + 0.5) - 0.5) * TAU - 0.92, 0.0);
      line *= clamp(1.0 - past_ / max(foot, 0.01), 0.0, 1.0);
      off = length(vec2(dz, past_));
    }
  }
  // Pixels wider than the shine see their share of it.
  float shine = (0.50 * exp(-off * 28.0) + 0.040 * exp(-off * 9.0)) / (1.0 + foot * 9.0);
  shine += param_soft * 0.10 * exp(-off * 7.0) / (1.0 + foot * 6.0);
  // Concrete: rings of it with seams, stains and pores, seen only where a lamp is near. In the wet floor it is too faint.
  float lit = param_wall * (0.075 * exp(-off * 2.6) + 0.006);
  if (lit * on > 0.0015 && !mirrored) {
    float rough = 0.0;
    if (foot < 0.16) { rough = 0.55 * gnoise(vec2(ang * 5.0, q.z * 2.3)); }
    if (foot < 0.09) { rough += 0.55 * gnoise(vec2(ang * 24.0, q.z * 11.0)) * ease(0.09, 0.01, foot); }
    float seam = ease(0.022 + foot, 0.0, abs(abs(dz) - GAP * 0.5)) + 0.6 * ease(0.014 + foot, 0.0, abs(fract(ang / TAU * 8.0 + 0.5 * float(int(abs(n)) % 2)) - 0.5) * TAU / 8.0);
    shine += lit * max(1.0 + 1.5 * rough, 0.0) * (1.0 - 0.75 * min(seam, 1.0));
  }
  vec3 col = (ink * 5.5 + vec3(1.6) * on) * line * on + ink * shine * on * param_bloom;
  // Two thin lines that lead the way.
  float rail = abs(abs(ang) - 1.93);
  col += mix(b, vec3(1.0), 0.25) * (drawn(rail, 0.006, foot * 0.6) + 0.03 * exp(-rail * 40.0) * param_bloom) * (0.35 + 1.4 * past(0.5, ago * 0.8));
  return col * exp(-far * 0.022);
}

vec4 shade(vec2 uv, vec2 px) {
  vec2 p = aspect_uv(px);
  float dot_ = 1.0 / min(resolution.x, resolution.y);
  float kick = since(audio_kick);
  int part = int(audio_part + 0.5);

  // The flight: runs with the loudness, and each kick gives a push.
  float push = audio_kicks - exp(-kick * 5.0);
  float eye_z = (audio_flow * 6.5 + time * 1.6 + push * 0.55) * param_speed;
  vec2 at = middle(eye_z);
  vec2 ahead = middle(eye_z + 5.0) - at;
  vec3 look = normalize(vec3(ahead * 0.85, 5.0));
  float lean = -ahead.x * 0.055 + 0.02 * sin(time * 0.31);
  vec2 q = rot2(p, lean);
  vec3 right = normalize(vec3(look.z, 0.0, -look.x));
  vec3 up = cross(look, right);
  float zoom = 0.80 - 0.05 * exp(-kick * 7.0) * audio_alive - 0.07 * audio_drop;
  vec3 way = normalize(look * zoom + right * q.x + up * q.y);
  vec3 from_ = vec3(at + vec2(0.0, -0.06), eye_z);

  int kind = ((part % 4) + 4) % 4;
  vec3 a = lamp(select(primary, secondary, part % 2 != 0));
  vec3 b = lamp(select(secondary, primary, part % 2 != 0));

  vec2 r = reach(from_, way, 0.0, 34);
  vec3 hit = from_ + way * r.x;
  vec2 c = hit.xy - middle(hit.z);
  // How long a pixel is on the wall there.
  float slope = max(length(way.xy - (middle(hit.z + 0.1) - middle(hit.z)) * 10.0 * way.z), 0.03);
  float foot = r.x * dot_ * 1.25 / slope;
  vec3 col = vec3(0.0);
  if (r.y < 0.5) {
    col = wall_light(hit, eye_z, foot, kind, a, b, false);
  } else {
    // A wet floor: it shows the lamps once more, with slow ripples in it. It rises and falls with the tunnel, and so does
    // what it mirrors.
    float calm = 1.0 / (1.0 + r.x * 0.16);
    vec2 ripple = vec2(sin(hit.z * 4.1 + 2.0 * sin(hit.x * 3.3)) + 0.6 * sin(hit.z * 9.7 - hit.x * 5.0 + 1.0),
      sin(hit.x * 7.0 + 1.5 * sin(hit.z * 2.3)) + 0.5 * sin(hit.z * 6.3 + 2.0)) * vec2(0.0060, 0.0085) * calm;
    float tilt = param_curve * 0.03782 * cos(hit.z * 0.061 + 2.0);
    vec3 flat_ = normalize(vec3(ripple.x, 1.0, ripple.y - tilt));
    vec3 back = reflect(way, flat_);
    vec2 s = reach(hit, back, 1.0, 18);
    vec3 there = hit + back * s.x;
    float shine = pow(1.0 - clamp(back.y, 0.0, 1.0), 3.0);
    float wet = 0.72 + 0.28 * sin(hit.x * 1.3 + 1.7 * sin(hit.z * 0.43));
    // What lies under the floor is not mirrored.
    float over = there.y - middle(there.z).y + FLOOR;
    float clear_ = mix(1.0, ease(-0.02, 0.12, over), ease(0.8, 3.5, s.x));
    col = wall_light(there, eye_z, (r.x + s.x) * dot_ * 1.4 / slope, kind, a, b, true) * mix(0.10, 0.62, shine) * wet * clear_;
  }
  col = vec3(1.0) - exp(-col * 1.35);
  float far = length((uv - 0.5) * vec2(1.0, 0.85));
  col *= 1.0 - 0.35 * ease(0.32, 0.72, far);
  vec3 done = linear_to_srgb(col);
  // The grain of film: in the light, hardly in the dark.
  float g = grain(px, 0.10) * param_film * (0.10 + 0.9 * ease(0.0, 0.35, luma(done))) * (1.0 - 0.6 * ease(0.6, 1.0, luma(done)));
  return vec4(clamp(done + g, vec3(0.0), vec3(1.0)), 1.0);
}
`;

export const melt = `
#define audio_bass signals[0]
#define audio_mid signals[1]
#define audio_bass_slow signals[3]
#define audio_mid_slow signals[4]
#define audio_loudness signals[6]
#define audio_beat signals[8]
#define audio_beats signals[10]
#define audio_drop signals[14]
#define audio_part signals[22]
#define audio_turn signals[23]
#define audio_flow signals[26]
#define audio_alive signals[27]
#define audio_pace signals[29]

uniform sampler2D previous;
uniform bool fastBlur;

vec4 last(vec2 uv) {
  return textureLod(previous, vec2(uv.x, 1.0 - uv.y), 0.0);
}

vec4 glow(vec2 uv, float size) {
  uv.y = 1.0 - uv.y;
  float lod = log2(max(size * min(resolution.x, resolution.y), 1.0));
  if (fastBlur) return textureLod(previous, uv, lod + 0.6);
  vec2 s = exp2(lod) / resolution * 0.53;
  vec2 t = vec2(s.x, -s.y);
  return (textureLod(previous, uv + s, lod) + textureLod(previous, uv - s, lod)
    + textureLod(previous, uv + t, lod) + textureLod(previous, uv - t, lod)) * 0.25;
}
const vec3 param_night = vec3(18.0, 6.0, 58.0) / 255.0;
const vec3 param_hot = vec3(255.0, 45.0, 111.0) / 255.0;
const vec3 param_gold = vec3(255.0, 178.0, 62.0) / 255.0;
const vec3 param_sea = vec3(18.0, 211.0, 196.0) / 255.0;
const vec3 param_violet = vec3(107.0, 43.0, 255.0) / 255.0;
const float param_cover = 0.5;
const float param_speed = 1.0;
const float param_swirl = 1.0;
const float param_folds = 0.5;
const float param_shine = 0.7;


// The opposite of aspect_uv.
vec2 to_uv(vec2 p) {
  vec2 r = resolution;
  return vec2(p.x, -p.y) * min(r.x, r.y) / r + 0.5;
}

// The four bright colours in a ring, mixed as light.
vec3 dye(float x, vec3 a, vec3 b, vec3 c, vec3 d) {
  float k = fract(x) * 4.0;
  float f = ease(0.1, 0.9, fract(k));
  if (k < 1.0) { return mix(a, b, f); }
  if (k < 2.0) { return mix(b, c, f); }
  if (k < 3.0) { return mix(c, d, f); }
  return mix(d, a, f);
}

// A colour of the palette, drawn towards the cover's: by near in full, and it stays as strong as it was. A cover without
// colour (grey, or none at all) draws nothing.
vec3 drawn(vec3 own, vec3 to, float near) {
  vec3 a = srgb_to_oklab(own);
  float k = near * ease(0.02, 0.07, length(to.yz));
  vec2 ab = mix(a.yz, to.yz, k);
  float much = mix(length(a.yz), length(to.yz), k);
  // Of opposite colours grey would be left: half of what is lost comes back.
  float back = mix(length(ab), much, 0.5) / max(length(ab), 0.02);
  return max(oklab_to_linear(vec3(mix(a.x, to.x, k * 0.8), ab * back)), vec3(0.0));
}

// The alpha of a picture is the height of the liquid there; the colours are made from it anew each time, so they never
// turn to mud.
float height(vec2 p) {
  return last(to_uv(p)).a;
}

// Two noises at once, from the same corners: gnoise3 twice costs twice as much.
vec2 corner(vec3 i, vec3 f) {
  vec3 g = hash33(i) * 2.0 - 1.0;
  vec3 n = g / max(length(g), 0.0001);
  return vec2(dot(n, f), dot(n.yzx * vec3(-1.0, 1.0, 1.0), f));
}
vec2 twin(vec3 p) {
  vec3 i = floor(p);
  vec3 f = p - i;
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  vec2 e = vec2(0.0, 1.0);
  vec2 near = mix(mix(corner(i, f), corner(i + e.yxx, f - e.yxx), u.x), mix(corner(i + e.xyx, f - e.xyx), corner(i + e.yyx, f - e.yyx), u.x), u.y);
  vec2 far = mix(mix(corner(i + e.xxy, f - e.xxy), corner(i + e.yxy, f - e.yxy), u.x), mix(corner(i + e.xyy, f - e.xyy), corner(i + e.yyy, f - e.yyy), u.x), u.y);
  return mix(near, far, u.z);
}

vec4 shade(vec2 uv, vec2 px) {
  vec2 p = aspect_uv(px);
  float t = audio_flow;
  float go = audio_pace * param_speed * 0.8;
  float r = length(p);
  float live = 0.2 + 0.8 * audio_loudness * audio_alive;

  // Seconds since the drop, and the wave that runs out from it.
  float since = -1.1 * log(max(audio_drop, 0.0001));
  float front = r - since * 0.9;
  float shock = (exp(-front * front * 700.0) + 0.35 * exp(-max(-front, 0.0) * 7.0) * step(front, 0.0)) * ease(0.03, 0.2, audio_drop);

  // Where the liquid here was a picture ago: nearer the middle, a little turned, pushed about by slow currents.
  vec2 eye = 0.07 * vec2(sin(t * 0.31), cos(t * 0.23));
  vec2 q = p - eye;
  float near = length(q);
  q *= 1.0 - (0.0035 + 0.010 * audio_bass_slow + 0.014 * audio_bass * audio_bass) * live * go - shock * 0.05 * audio_pace;
  q = rot2(q, (0.011 * sin(t * 0.17) + 0.006 * sin(audio_beats * PI * 0.125)) * param_swirl * go * live * (1.4 - near));
  q += eye;
  vec2 s = p * 2.1;
  vec2 push = twin(vec3(s, t * 0.16));
  vec2 fine = twin(vec3(s * 2.7 + push * 2.0, t * 0.3 + 9.0));
  q += (push * 0.0085 + fine * 0.0050 * (0.4 + audio_mid_slow)) * live * go * param_swirl;

  // Near things pull together, far ones push apart: this is what makes folds and drops out of a blur. The wide blur is a
  // smaller copy of the picture, so it costs little.
  float size = 0.008 + 0.0075 * r;
  float h0 = height(q);
  float close = glow(to_uv(q), size).a;
  float wide = glow(to_uv(q), size * 5.0).a;
  float h = mix(h0, close, 0.35 * min(go, 1.5));
  h += (close - wide) * (0.10 + 0.16 * param_folds) * min(go, 1.5);
  h = mix(h, 0.5 + 0.5 * tanh((h - 0.5) * 2.4), 0.05 * go);

  // What the music pours in: a ring bent by the waveform, and arms for the spectrum.
  float a = atan(p.y - eye.y, p.x - eye.x);
  float turn = a / TAU + 0.5;
  float sway = 0.5 - 0.5 * cos(turn * TAU);
  float ring = 0.085 + 0.055 * audio_bass + 0.085 * wave(turn) * sway;
  float line = ease(0.012, 0.0, abs(near - ring) - 0.002);
  float arms = 3.0 + floor(mod(audio_beats / 32.0, 3.0));
  float fan = abs(fract(turn * arms + t * 0.05) * 2.0 - 1.0);
  float petal = ease(0.10, 0.0, abs(near - 0.10 - 0.30 * spectrum(fan * 0.85) * sway)) * ease(0.9, 0.2, fan);
  float odd = float(int(floor(audio_beats)) % 2) * 2.0 - 1.0;
  h += (line * (0.16 + 0.25 * audio_beat) * odd + petal * 0.035 * odd * audio_mid) * audio_alive * audio_pace;
  // Without music it still breathes.
  h += 0.010 * gnoise3(vec3(p * 3.0, time * 0.1)) * audio_pace;
  h += shock * 0.10 * audio_pace;
  h = clamp(h, 0.0, 1.0);

  // The surface: a broad slope makes it round, a fine one gives it edges, and both catch the light.
  float e = 0.004;
  vec2 fine_ = vec2(height(p + vec2(e, 0.0)) - height(p - vec2(e, 0.0)), height(p + vec2(0.0, e)) - height(p - vec2(0.0, e)));
  float w = size * 3.2;
  vec2 broad = vec2(
    glow(to_uv(p + vec2(w, 0.0)), w).a - glow(to_uv(p - vec2(w, 0.0)), w).a,
    glow(to_uv(p + vec2(0.0, w)), w).a - glow(to_uv(p - vec2(0.0, w)), w).a);
  vec3 n = normalize(vec3(-fine_ * 3.0 - broad * 2.1, 1.0));
  vec3 lamp = normalize(vec3(0.6 * sin(t * 0.2), 0.8, 0.6));
  float light = max(dot(n, lamp), 0.0);
  float gloss = pow(max(dot(n, normalize(lamp + vec3(0.0, 0.0, 1.0))), 0.0), 90.0);
  float rim = pow(1.0 - n.z, 1.5);

  // Dark in the valleys, one colour on the hills, the next one where they are steep.
  float place = r * 0.34 - t * 0.03 + 0.12 * push.x + audio_beats / 80.0
    + 0.16 * (audio_part - 1.0 + ease(0.0, 4.0, -1.4 * log(max(audio_turn, 0.0001))));
  // Its own colours, related to the cover: the hot one becomes the cover's, the others go a part of the way.
  vec3 to = srgb_to_oklab(primary);
  // A cover much like the gold is in the palette already: then the hot one stays more its own.
  float like = 1.0 - ease(0.03, 0.12, length(to.yz - srgb_to_oklab(param_gold).yz));
  vec3 hot = drawn(param_hot, to, min(param_cover * mix(1.9, 0.5, like), 1.0));
  float tinted = ease(0.02, 0.07, length(to.yz));
  float dim = 1.0 - 0.7 * param_cover * tinted * (1.0 - like);
  vec3 gold = drawn(param_gold, to, param_cover * 0.8) * dim;
  vec3 sea = drawn(param_sea, to, param_cover * 0.8) * dim;
  vec3 violet = drawn(param_violet, to, param_cover * 0.8) * dim;
  vec3 night = mix(srgb_to_linear(param_night), srgb_to_linear(shadeColor), param_cover * 1.3 * tinted);
  float deep = glow(to_uv(p), w).a;
  float hill = ease(0.30, 0.78, h);
  vec3 c = mix(night * (0.35 + 0.9 * deep), dye(place + 0.13 * deep, hot, gold, sea, violet), hill) * (0.12 + 1.25 * light * light);
  // Thin rings along the shores, like in agate.
  float shore = deep * (1.0 - deep) * 4.0;
  float vein = pow(0.5 + 0.5 * cos((deep + 0.15 * h) * TAU * 7.0 - t * 2.0), 6.0);
  c += dye(place + 0.40 + deep * 0.3, hot, gold, sea, violet) * vein * shore * (0.10 + 0.5 * audio_mid_slow) * 0.8;
  c += dye(place + 0.30, hot, gold, sea, violet) * rim * 1.5 * (0.25 + 0.75 * hill);
  c *= 0.26 + 0.45 * audio_alive * ease(0.0, 0.8, audio_mid_slow + audio_bass_slow) + 0.12 * audio_bass_slow;
  // Deep in the tunnel it is dark, and towards the edges too.
  c *= ease(-0.02, 0.26, near) * (1.0 - 0.6 * ease(0.40, 1.15, r));
  c += dye(place + 0.2, hot, gold, sea, violet) * line * (0.25 + 1.5 * audio_beat) * audio_alive;
  c += mix(vec3(1.0), dye(place + 0.30, hot, gold, sea, violet), 0.3) * gloss * 0.8 * param_shine * (0.25 + 0.75 * audio_alive) * ease(0.05, 0.3, near);
  c += mix(vec3(1.0), dye(place, hot, gold, sea, violet), 0.5) * shock * 0.8;
  c += srgb_to_linear(glow(uv, 0.04).rgb) * 0.12 + srgb_to_linear(glow(uv, 0.2).rgb) * 0.12;
  // A little more colour than light has by itself.
  c = max(mix(vec3(luma(c)), c, 1.22), vec3(0.0));
  c = c * (2.51 * c + 0.03) / (c * (2.43 * c + 0.59) + 0.14);
  return vec4(mix(linear_to_srgb(c), last(to_uv(q)).rgb, pow(0.35, audio_pace)), h);
}
`;

export const minimal = `
#define audio_bass_slow signals[3]
#define audio_beat signals[8]
#define audio_beats signals[10]
#define audio_sure signals[12]
#define audio_build signals[13]
#define audio_drop signals[14]
#define audio_part signals[22]
#define audio_turn signals[23]
#define audio_force signals[24]
#define audio_alive signals[27]
#define audio_clock signals[28]

float round_to(float x);
const float param_lines = 40.0;
const float param_thick = 1.0;
const float param_height = 1.0;


// A hill at x, 0 in the middle and 1 at the end of its line, from the sound of seconds ago: how high it is, and how
// steep. A smooth curve through four neighbouring bands gives both at once, exactly, without corners.
vec2 hill(float x, float open, float fall, float seconds) {
  float far = sqrt(x * x + 0.0009);
  float bent = pow(far, 0.15);
  float band = 1.26 + far * bent * 54.2;
  float low = floor(band);
  float f = band - low;
  float a = past((low - 1.0) / 63.0, seconds); float b = past(low / 63.0, seconds);
  float c = past((low + 1.0) / 63.0, seconds); float d = past((low + 2.0) / 63.0, seconds);
  float g = 1.0 - f;
  float v = (a * g * g * g + b * (3.0 * f * f * f - 6.0 * f * f + 4.0) + c * (3.0 * g * g * g - 6.0 * g * g + 4.0) + d * f * f * f) / 6.0;
  float s = (-a * g * g + b * (3.0 * f * f - 4.0 * f) + c * (4.0 * g - 3.0 * g * g) + d * f * f) * 0.5;
  // Towards the ends it lies down.
  float high = v * v * (3.0 - 2.0 * v);
  return vec2(high * fall, 6.0 * v * (1.0 - v) * s * 62.33 * bent * x / far * fall - high * 2.8 * x * fall / open);
}
// How far p is from the straight piece between the middle and b.
float to_piece(vec2 p, vec2 b) { return length(p - b * clamp(dot(p, b) / dot(b, b), 0.0, 1.0)); }

// An ink that can be read on this paper: if album colours come too near each other, it goes to black or white.
vec3 readable(vec3 ink, vec3 paper) {
  float a = srgb_to_oklab(ink).x;
  float b = srgb_to_oklab(paper).x;
  vec3 end = select(vec3(0.97), vec3(0.06), b > 0.60);
  return mix(end, ink, ease(0.25, 0.42, abs(a - b)));
}

vec4 shade(vec2 uv, vec2 px) {
  vec2 p = aspect_uv(px);
  float short_ = min(resolution.x, resolution.y);
  float dot_ = 1.0 / short_;
  // The pen: thin, but never under a pixel.
  float pen = max(0.00115 * param_thick, 0.62 * dot_);
  float t = time;

  // Seconds since a drop. For a while after it the lines run out to the edges.
  float since = -1.1 * log(max(audio_drop, 0.0001));
  float open = ease(0.0, 0.18, since) * (1.0 - ease(1.7, 3.6, since)) * step(0.02, audio_drop);
  float breath = 0.004 * sin(t * 0.7);
  float round_ = (0.265 + 0.012 * audio_bass_slow + breath) * (1.0 - 0.30 * audio_build * audio_build) + 0.03 * open;
  float wide = 0.5 * resolution.x / short_;

  // The page turns with the song: at each new part the colour of the dot runs over it and stays, and the dot takes the
  // colour that was the paper. Hard changes run fast, soft ones flow, with an edge like water.
  float angle = audio_beats * PI * 0.5;
  float ring = round_ + 0.085;
  vec2 seat = vec2(sin(angle), cos(angle)) * ring;
  float turned = -1.4 * log(max(audio_turn, 0.0001));
  float takes = mix(2.6, 0.55, audio_force * audio_force);
  float part = clamp(turned / takes, 0.0, 1.0);
  vec2 way = p - seat;
  float new_ = 1.0;
  // Only while it runs its edge is looked for.
  if (part < 1.0) {
    float far = length(way) + (0.07 * gnoise(way * 3.2 + t * 0.5) + 0.022 * gnoise(way * 7.0 - t * 0.7)) * (1.0 - audio_force) * ease(0.0, 0.3, part);
    float run = 1.15 * length(resolution) / short_ * part * part * (3.0 - 2.0 * part);
    new_ = ease(run + dot_, run - dot_, far);
  }
  bool odd = int(audio_part + 0.5) % 2 == 1;
  float mine = select(1.0 - new_, new_, odd);
  vec3 paper = mix(shadeColor, secondary, mine);
  vec3 spot_ = select(secondary, shadeColor, odd);

  // The lines, front to back; what lies behind a hill is hidden.
  float ink_ = 0.0;
  // How much of what lies behind still shows: a hill hides it softly along its line, so that no step is seen there.
  float shows = 1.0;
  float n = floor(param_lines);
  float gap = 2.0 * round_ / n;
  float reach = 0.17 * param_height;
  // Every line is one moment of the sound. It keeps its shape and rides up the sphere, and the next one follows it.
  float each = 2.4 / n;
  float on = fract(audio_clock / each);
  float first = max(floor((p.y - reach + round_) / gap - on), 0.0);
  float last_ = min(ceil((p.y + pen * 3.0 + round_) / gap), n - 1.0);
  float soft = dot_ * 0.75;
  float step_ = pen + soft * 1.5;
  // Beside the sphere there is nothing to look for.
  float ends = select(last_, -1.0, open == 0.0 && abs(p.x) > round_ * 1.03);
  for (float i = first; i <= ends; i += 1.0) {
    float up = (i + on) / n;
    float y0 = -round_ + up * 2.0 * round_;
    float half_ = mix(sqrt(max(round_ * round_ - y0 * y0, 0.0)), wide * 1.1, open);
    float x = p.x / max(half_, 0.00001);
    if (abs(x) > 1.02) { continue; }
    // The newest is in front, at the bottom.
    float ago = up * 2.4;
    float tall = reach * (1.0 - 0.45 * up) * min(half_ / round_, 1.0);
    float above = p.y - y0;
    // Even its highest hill would be under here.
    float lies = max(1.0 - x * x, 0.0001);
    float fall = pow(lies, 1.4);
    if (above > tall * fall + pen * 3.0) { continue; }
    vec2 here = hill(x, lies, fall, ago);
    float away = above - tall * here.x;
    float hides = ease(-gap * 0.5 - dot_, -gap * 0.5 + dot_, above) * ease(gap * 0.3, gap * 0.5, tall * here.x);
    // The nearest point of the curve, not the one straight below, so that a steep side is as thick as a flat one: it can
    // only lie in the two short pieces beside this place, and a look at them is only worth it where the curve comes near.
    float steep = tall * here.y / half_;
    float d = abs(away);
    if (d < pen + soft + step_ * (abs(steep) + 2.5)) {
      vec2 q = vec2(0.0, away);
      vec2 left = vec2(-step_, tall * (hill(x - step_ / half_, lies, fall, ago).x - here.x));
      vec2 right_ = vec2(step_, tall * (hill(x + step_ / half_, lies, fall, ago).x - here.x));
      d = min(to_piece(q, left), to_piece(q, right_));
    }
    if (d < pen + soft) {
      float end = ease(1.0 + dot_, 1.0 - 2.0 * dot_ / max(half_, 0.05), abs(x));
      ink_ = max(ink_, ease(pen + soft, pen - soft, d) * end * (1.0 - 0.45 * up) * min(min(up, 1.0 - up) * n, 1.0) * shows);
    }
    // Under this line, and over its foot: it hides what is behind.
    shows *= 1.0 - hides * ease(-soft, soft, select(d, -d, away > 0.0));
    if (shows < 0.01) { break; }
  }

  // One hairline around it with sixteen marks, and the dot, which steps from beat to beat.
  float r = length(p);
  float calm = 1.0 - open;
  if (abs(r - ring) < 0.035) {
    float line = ease(dot_ * 1.1, 0.0, abs(r - ring) - pen * 0.25) * 0.30;
    float turn = atan(p.x, p.y) / TAU * 16.0;
    float mark = abs(fract(turn + 0.5) - 0.5) / 16.0 * TAU * r;
    bool four = int(round_to(turn) + 16.0) % 4 == 0;
    float long_ = select(0.007, 0.014, four);
    float tick = ease(pen + dot_, pen - dot_, mark) * ease(dot_, 0.0, abs(r - ring - long_) - long_) * select(0.4, 0.8, four);
    ink_ = max(ink_, max(line, tick) * calm);
  }

  // Far out, a second hairline: the waveform, very quiet, on both sides of the sphere.
  float beside = ease(ring + 0.05, ring + 0.16, abs(p.x)) * calm;
  if (beside > 0.0 && abs(p.y) < 0.045) {
    float w = wave(clamp(p.x / (wide * 2.0) + 0.5, 0.0, 1.0)) * 0.035 * beside * audio_alive;
    ink_ = max(ink_, ease(pen + dot_, pen - dot_, abs(p.y - w)) * beside * 0.55);
  }

  vec3 col = paper;
  if (ink_ > 0.0) { col = mix(paper, mix(readable(primary, shadeColor), readable(primary, secondary), mine), ink_); }
  // Small and pale until it knows the beat. Round at any size: never smaller than five pixels, its edge as soft as one.
  float knows = ease(0.1, 0.45, audio_sure);
  float size = max(mix(0.0075, 0.0105 + 0.009 * audio_beat * audio_alive, knows), 5.0 * dot_);
  col = mix(col, spot_, clamp((size - length(way)) / dot_ * 0.8 + 0.5, 0.0, 1.0) * mix(0.45, 1.0, knows));
  // Paper is never quite even.
  col += grain(px, 0.012) + 0.010 * gnoise(px / short_ * 3.0);
  return vec4(clamp(col, vec3(0.0), vec3(1.0)), 1.0);
}

float round_to(float x) { return floor(x + 0.5); }
`;

export const blocks = `
#define audio_bass signals[0]
#define audio_beats signals[10]
#define audio_tempo signals[11]
#define audio_kick signals[15]
#define audio_snare signals[16]
#define audio_kicks signals[18]
#define audio_snares signals[19]
#define audio_part signals[22]
#define audio_turn signals[23]
#define audio_alive signals[27]

const vec3 param_paper = vec3(241.0, 234.0, 219.0) / 255.0;
const vec3 param_ink = vec3(20.0, 18.0, 17.0) / 255.0;
const float param_rows = 4.0;


float since(float signal) { return -0.5 * log(max(signal, 0.000001)); }
// A quarter turn: quick, a little too far, and back.
float snap_(float age) { return 1.0 - exp(-age * 13.0) * cos(age * 17.0); }

// Album colours, kept away from the paper, the ink and each other.
vec3 apart(vec3 c, float light) {
  vec3 o = srgb_to_oklab(c);
  float l = clamp(o.x, light - 0.09, light + 0.09);
  return clamp(linear_to_srgb(oklab_to_linear(vec3(l, o.yz * 1.15))), vec3(0.0), vec3(1.0));
}

vec3 colour(int k) {
  int i = ((k % 4) + 4) % 4;
  if (i == 0) { return param_paper; }
  if (i == 1) { return apart(primary, 0.58); }
  if (i == 2) { return param_ink; }
  return apart(secondary, 0.76);
}

// How far q (-0.5..0.5 in its square) is from the shape; under 0 inside.
float shape(vec2 q, int kind, float swell) {
  vec2 c = q + vec2(0.5);
  if (kind == 0) { return length(c) - 1.0; }
  if (kind == 1) { return max(length(q) - 0.5, -q.y); }
  if (kind == 2) { return length(q) - 0.36 * swell; }
  if (kind == 3) { return (q.x + q.y) * 0.7071; }
  if (kind == 4) { return abs(abs(length(c) - 0.5) - 0.25) - 0.125; }
  if (kind == 5) { return max(length(q - vec2(0.0, 0.5)) - 0.5, 0.0) * step(0.0, q.y) + max(length(q + vec2(0.0, 0.0)) - 0.5, 0.0) * step(q.y, 0.0); }
  if (kind == 6) { return abs(fract(q.x * 3.0) - 0.5) / 3.0 - 0.0833; }
  return max(length(c) - 1.0, 0.34 * (2.0 - swell) - length(c));
}

vec4 shade(vec2 uv, vec2 px) {
  vec2 p = aspect_uv(px);
  float turned = -1.4 * log(max(audio_turn, 0.0001));
  float kick = since(audio_kick);
  float snare = since(audio_snare);
  float quiet = audio_beats * 0.5;

  vec2 cell_new = floor(p * param_rows + 100.0);
  // A new part runs over the poster from the middle out.
  float late = length(cell_new - 100.0) * 0.055 + 0.10 * hash12(cell_new);
  bool fresh = turned > late;
  float seed = audio_part + select(-1.0, 0.0, fresh);
  float grow = select(1.0, 1.0 - exp(-(turned - late) * 9.0), fresh && turned < 3.0);

  // Now and then four squares are one large one.
  vec2 quad = floor((p * param_rows + 100.0) * 0.5);
  bool large = hash12(quad + seed * 7.3) < 0.26;
  float rows = select(param_rows, param_rows * 0.5, large);
  vec2 at = p * rows + select(100.0, 50.0, large);
  vec2 cell = floor(at) + select(0.0, 900.0, large);
  float h = hash12(cell + seed * 3.7);
  float h2 = hash12(cell * 1.7 + 41.0 + seed * 1.3);
  float h3 = hash12(cell * 0.7 + 87.0 + seed * 2.1);

  // Turns are counted, so that a square keeps what it did.
  float rate = 0.30 + 0.30 * h2;
  float full = floor(audio_kicks * rate + h);
  float was = floor((audio_kicks - 1.0) * rate + h);
  float slow = floor(quiet * 0.35 + h3);
  float slow_was = floor((floor(quiet) - 1.0) * 0.35 + h3);
  float slow_now = floor(floor(quiet) * 0.35 + h3);
  float beat_age = fract(quiet) * 120.0 / clamp(audio_tempo, 60.0, 200.0);
  float turns = mix(was, full, snap_(kick)) + mix(slow_was, slow_now, snap_(beat_age));
  vec2 q = rot2(fract(at) - 0.5, turns * PI * 0.5 * select(-1.0, 1.0, h3 > 0.5));

  int pick = int(h2 * 9.99);
  int kind = select(select(select(select(select(select(6, 7, pick == 7), 4, pick == 6), 3, pick == 5), 2, pick == 4), 1, pick == 3 || pick == 8), 0, pick < 3);
  float swell = 1.0 + 0.28 * audio_bass * audio_alive;
  float size = max(grow, 0.001);
  float d = shape(q / size, kind, swell) * size;
  float dot_ = rows / min(resolution.x, resolution.y);
  float on = ease(dot_ * 0.75, -dot_ * 0.75, d);

  // A snare gives some squares other colours; they come in from one side.
  float pace = 0.22 + 0.2 * h;
  int c_now = int(floor(audio_snares * pace + h3 * 9.0));
  int c_was = int(floor((audio_snares - 1.0) * pace + h3 * 9.0));
  float across = ease(-dot_, dot_, (1.0 - exp(-snare * 14.0)) * 1.02 - fract(at.x));
  int base = int(h * 11.0);
  int back_now = base + c_now;
  int back_was = base + c_was;
  int step_ = 1 + int(h2 * 17.0) % 3;
  vec3 back = mix(colour(back_was), colour(back_now), across);
  vec3 front = mix(colour(back_was + step_), colour(back_now + step_), across);
  vec3 c = mix(back, front, on);
  c += grain(px, 0.018);
  return vec4(clamp(c, vec3(0.0), vec3(1.0)), 1.0);
}
`;

export const lightShow = `
#define audio_mid_slow signals[4]
#define audio_high_slow signals[5]
#define audio_loudness signals[6]
#define audio_beats signals[10]
#define audio_tempo signals[11]
#define audio_build signals[13]
#define audio_drop signals[14]
#define audio_kick signals[15]
#define audio_snare signals[16]
#define audio_hat signals[17]
#define audio_kicks signals[18]
#define audio_snares signals[19]
#define audio_hats signals[20]
#define audio_drums signals[21]
#define audio_part signals[22]
#define audio_turn signals[23]
#define audio_force signals[24]
#define audio_flow signals[26]
#define audio_alive signals[27]

const float param_beams = 1.0;
const float param_haze = 1.0;
const float param_room = 1.0;
const float param_speed = 1.0;


const float SIDE = 0.125;

// Each colour has a trace of the others, so that the hottest places turn white.
vec3 lamp(int k) {
  if (k == 1) { return vec3(0.003, 0.72, 1.00); }
  if (k == 2) { return vec3(0.012, 1.00, 0.055); }
  if (k == 3) { return vec3(1.00, 0.008, 0.62); }
  if (k == 4) { return vec3(1.00, 0.010, 0.006); }
  if (k == 5) { return vec3(0.022, 0.15, 1.00); }
  if (k == 6) { return vec3(0.45, 1.00, 0.008); }
  if (k == 7) { return vec3(0.75, 0.88, 1.00); }
  return vec3(0.36, 0.022, 1.00);
}

// The colours of a part of the song: three that go together, and which of them this is.
vec3 ink(float part, int which) {

  int trio = int(part + 0.5) % 5;
  int w = (which % 3 + 3) % 3;
  if (trio == 0) { return lamp(select(select(5, 1, w == 1), 0, w == 0)); }
  if (trio == 1) { return lamp(select(select(3, 6, w == 1), 2, w == 0)); }
  if (trio == 2) { return lamp(select(select(0, 3, w == 1), 1, w == 0)); }
  if (trio == 3) { return lamp(select(select(3, 5, w == 1), 4, w == 0)); }
  return lamp(select(select(5, 0, w == 1), 2, w == 0));
}

// n beams from at, gap apart, around the direction mid. Every second one has the other colour.
vec3 fan(vec2 p, vec2 at, float mid, float gap, float n, vec3 a, vec3 b) {
  vec2 q = p - at;
  float r = length(q);
  float dot_ = 1.0 / min(resolution.x, resolution.y);
  float thin = 0.00085 + 0.0014 * r;
  // Never under a pixel; what is wider than it should be is dimmer for it.
  float w = max(thin, 0.62 * dot_);
  float dim = pow(thin / w, 0.85);
  float off = atan(q.y, q.x) - mid;
  float turn = off - TAU * floor(off / TAU + 0.5);
  float hot = 0.25 + exp(-r * 3.2);
  // The two beams nearest to here; the others are too far to be seen.
  float place = turn / max(gap, 0.0001) + 0.5 * (n - 1.0);
  float near = clamp(floor(place), 0.0, max(n - 2.0, 0.0));
  vec3 sum = vec3(0.0);
  for (int i = 0; i < 2; i++) {
    float k = near + float(i);
    float d = turn - (k - 0.5 * (n - 1.0)) * gap;
    if (k > n - 1.0 || abs(d) > 1.5) { continue; }
    float away = abs(r * sin(d)) / w;
    float light = exp(-away * away) + 0.022 * param_haze / (1.0 + away * away * 0.05);
    // White hot in the middle, near the lamp the most.
    float core = light * light;
    sum += mix(a, b, float(int(k) % 2)) * light + vec3(0.42) * core * core * hot;
  }
  // Closed up they lie on each other, and are as bright as all together, nearly.
  float crowd = clamp(w * 2.0 / (max(gap, 0.0001) * max(r, 0.002)), 1.0, max(min(n, 5.0) * 0.6, 1.0));
  return sum * crowd * dim * (1.5 + 2.0 * exp(-r * 5.0));
}

// The glass a beam comes from: white hot, with a little light around.
vec3 point(vec2 p, vec2 at, vec3 c) {
  vec2 q = p - at;
  float r = dot(q, q);
  return (c + 0.10) * exp(-r * 60000.0) * 14.0 + c * (0.00009 / (r + 0.00005) + 0.022 * param_haze * exp(-r * 45.0));
}

float even(float n) { return max(floor(n * param_beams + 0.5), 1.0); }

// Out fast, then ever slower.
float ease(float age, float speed) { return 1.0 - exp(-age * speed); }

// A gesture that began age seconds ago: a shape opens and turns on. kind says which, n counts them, big lights all three lamps.
vec3 gesture(vec2 p, int kind, float age, float n, bool big, float thick, vec3 a, vec3 b) {
  float open = ease(age, 15.0);
  float odd = select(-1.0, 1.0, int(n) % 2 == 0);
  float go = odd * param_speed;
  vec2 m = vec2(-p.x, p.y);
  // Half of it, and the same in the mirror.
  float mid = 0.0;
  float gap = 0.0;
  float many = 7.0;
  float tilt = 0.0;
  float less = 1.0 - 0.5 * thick;
  bool twin = true;
  bool three = big;
  if (kind == 0) {
    // A flat_ line that opens into a star.
    many = even(select(9.0, 7.0, big) * less);
    gap = PI / many * open;
    mid = go * 0.10 * ease(age, 5.0);
    tilt = 0.13;
  } else if (kind == 1) {
    // Three stars, all turning one way.
    many = even(5.0 * less);
    gap = PI / many;
    mid = go * (0.55 * open + 0.35 * age);
    tilt = 0.21;
    three = true;
  } else if (kind == 2) {
    // An X that spreads.
    many = even(4.0 * less);
    gap = 0.030 + 0.075 * open;
    mid = 0.62 + go * 0.10 * open;
    tilt = 0.12;
  } else if (kind == 3) {
    // An hourglass.
    many = even(9.0 * less);
    gap = 0.02 + 0.135 * open;
    mid = PI * 0.5;
    twin = false;
  } else if (kind == 4) {
    // Up: three narrow fans that open.
    many = even(8.0 * less);
    gap = 0.012 + 0.095 * open;
    mid = PI * 0.5;
    tilt = -0.20 * open;
    twin = false;
    three = true;
  } else if (kind == 5) {
    // To one side, then to the other.
    many = even(9.0 * less);
    gap = 0.03 + 0.060 * open;
    mid = select(PI, 0.0, odd > 0.0) + odd * (0.34 - 0.30 * open);
    twin = false;
  } else if (kind == 6) {
    // A fan swept over the ceiling.
    many = even(11.0 * less);
    gap = 0.075;
    mid = PI * 0.5 - go * (0.95 - 1.25 * ease(age, 7.0));
    twin = false;
  } else {
    // Down to the floor, and a line to each side.
    many = even(8.0 * less);
    gap = 0.22 * open;
    mid = -PI * 0.5;
    twin = false;
  }
  vec3 c = vec3(0.0);
  vec2 left = vec2(-SIDE, 0.0);
  vec2 right = vec2(SIDE, 0.0);
  c += fan(p, vec2(0.0), mid, gap, many, a, b);
  if (twin) { c += fan(m, vec2(0.0), mid, gap, many, a, b); }
  if (kind == 3) { c += fan(p, vec2(0.0), -mid, gap, many, b, a); }
  if (kind == 7) {
    c += fan(p, vec2(0.0), 0.0, PI, 1.0, b, b);
    c += fan(p, vec2(0.0), PI, PI, 1.0, b, b);
  }
  c += point(p, vec2(0.0), a);
  if (three) {
    c += fan(p, left, mid + tilt, gap, many, b, a);
    c += fan(p, right, mid - tilt, gap, many, b, a);
    if (twin) {
      c += fan(m, left, mid + tilt, gap, many, b, a);
      c += fan(m, right, mid - tilt, gap, many, b, a);
    }
    c += point(p, left, b) + point(p, right, b);
  }
  return c;
}

// How bright a hit is: full at once, held, and black again in a twentieth of a second.
float hold(float age, float long_) {
  return (1.0 - 0.35 * clamp(age / long_, 0.0, 1.0)) * (1.0 - ease(long_, long_ + 0.05, age));
}

float since(float signal) { return -0.5 * log(max(signal, 0.000001)); }

// Bare concrete, seen only by what the beams throw on it: a wall, its corners, the floor, a table.
float concrete(vec2 p) {
  float wide = 0.5 * resolution.x / min(resolution.x, resolution.y);
  float high = 0.5 * resolution.y / min(resolution.x, resolution.y);
  vec2 wall = vec2(0.60 * wide, 0.62 * high);
  vec2 c = vec2(p.x + 0.05 * wide, p.y - 0.10 * high);
  vec2 q = abs(c) / wall;
  float deep = max(max(q.x, q.y), 1.0);
  vec2 on = c / deep;
  float v = 0.0;
  if (deep <= 1.0) {
    // Boards left their lines in it.
    vec2 plate = vec2(p.x * 3.1 + 0.4, p.y * 3.1 + 0.2);
    float seam = min(abs(fract(plate.x) - 0.5), abs(fract(plate.y) - 0.5));
    v = 0.75 - 0.30 * ease(0.012, 0.0, seam) + 0.16 * gnoise(p * 5.0) + 0.10 * gnoise(p * 23.0);
    v *= 0.55 + 0.45 * ease(1.0, 0.80, max(q.x, q.y));
  } else {
    bool side = q.x > q.y;
    float along = select(on.x / wall.x, on.y / wall.y, side) * 3.0;
    v = select(select(0.30, 0.62, c.y < 0.0), 0.42, side) + 0.12 * gnoise(vec2(along, log(deep) * 7.0) * 2.0);
    v *= 0.55 + 0.45 * ease(1.0, 1.14, deep);
  }
  return v;
}

vec4 shade(vec2 uv, vec2 px) {
  vec2 p = aspect_uv(px);
  vec2 m = vec2(-p.x, p.y);
  float part = audio_part;
  float turned = -1.4 * log(max(audio_turn, 0.0001));
  float t = audio_flow * param_speed;
  float dropped = -1.1 * log(max(audio_drop, 0.0001));
  float kick = since(audio_kick);
  float snare = since(audio_snare);
  float hat = since(audio_hat);
  float beat = 60.0 / clamp(audio_tempo, 70.0, 180.0);
  vec3 c = vec3(0.0);
  // What the walls get of it.
  vec3 lit = vec3(0.0);

  float peak = ease(0.05, 0.12, audio_drop) * ease(0.1, 0.4, audio_loudness);
  // A hit lasts a part of the beat, and what it looks like was settled when it began.
  float long_ = clamp(beat * 0.34, 0.12, 0.26);
  // A lone thump in a quiet song is no drum.
  float firm = 0.4 + 0.6 * max(min(audio_drums, 1.0), ease(0.0, 0.3, audio_drop));
  // The thicker they come, the fewer beams each has, so that a fast song is a dance and not a strobe.
  float thick = clamp(audio_drums - 1.0, 0.0, 1.0);
  if (audio_kicks > 0.0 && kick < long_ + 0.05) {
    float n = audio_kicks;
    float mine = part - select(0.0, 1.0, turned < kick && turned < 1.0);
    // The next hit takes the lamps over.
    float on = hold(kick, long_) * firm * (1.0 - 0.4 * thick) * (1.0 - 0.75 * peak) * select(1.0, 1.0 - ease(0.0, 0.05, snare), snare < kick);
    int kinds = int(n) % 5;
    int kind = select(select(select(0, 2, kinds == 1), 3, kinds == 2), 1, kinds == 3);
    c += gesture(p, kind, kick, n, (audio_force > 0.6 && (thick < 0.5 || dropped - kick < 0.6)) || (kinds == 4 && thick < 0.5), thick, ink(mine, int(n)), ink(mine, int(n) + 1)) * on;
    lit += ink(mine, int(n)) * on;
  }
  if (audio_snares > 0.0 && snare < long_ * 0.9 + 0.05) {
    float n = audio_snares;
    float mine = part - select(0.0, 1.0, turned < snare && turned < 1.0);
    float on = hold(snare, long_ * 0.9) * firm * (1.0 - 0.4 * thick) * (1.0 - 0.75 * peak) * select(1.0, 1.0 - ease(0.0, 0.05, kick), kick < snare);
    int kind = 4 + (int(n) * 3 + int(floor(n / 4.0))) % 4;
    c += gesture(p, kind, snare, n, audio_force > 0.6 && (thick < 0.5 || dropped - snare < 0.6), thick, ink(mine, int(n) + 2), ink(mine, int(n))) * on;
    lit += ink(mine, int(n) + 2) * on;
  }
  // Hats: one beam to each side, a step further each time.
  if (audio_hats > 0.0 && hat < 0.13) {
    float n = audio_hats;
    float mid = -0.9 + 0.36 * float(int(n) % 8);
    vec3 one = ink(part, int(n) / 8 + 1);
    bool split = int(n) / 16 % 3 == 2;
    float on = 0.8 * hold(hat, 0.08);
    c += fan(p, vec2(0.0), mid, 1.0, 1.0, one, one) * on;
    c += fan(m, vec2(0.0), mid, 1.0, 1.0, one, one) * on * select(1.0, 0.0, split);
    c += point(p, vec2(0.0), one) * 0.6 * on;
    lit += one * 0.25 * on;
  }

  // A drop: for three seconds all lamps stay on, turning, and every kick whips them on.
  if (peak > 0.002) {
    float turn = t * 0.30 + 0.30 * (audio_kicks - exp(-kick * 11.0) + dropped * 0.5) * param_speed;
    float many = even(6.0);
    float gap = PI / many;
    vec3 a = ink(part, 0);
    vec3 b = ink(part, 1);
    float on = peak * (0.62 + 0.38 * exp(-kick * 7.0));
    c += fan(p, vec2(0.0), turn, gap, many, a, b) * on;
    c += fan(-p, vec2(0.0), turn, gap, many, a, b) * on;
    c += fan(p, vec2(-SIDE, 0.0), -turn, gap, many, b, a) * on;
    c += fan(-p, vec2(SIDE, 0.0), -turn, gap, many, b, a) * on;
    c += fan(p, vec2(SIDE, 0.0), PI * 0.5 - turn, gap, many, b, a) * on;
    c += fan(-p, vec2(-SIDE, 0.0), PI * 0.5 - turn, gap, many, b, a) * on;
    c += (point(p, vec2(0.0), a) + point(p, vec2(-SIDE, 0.0), b) + point(p, vec2(SIDE, 0.0), b)) * on;
    lit += a * on;
  }

  // No drums for a while: a few beams turn with the tune.
  float calm = (1.0 - peak) * max(1.0 - audio_drums, 0.0) * (1.0 - ease(0.35, 0.6, audio_build));
  float tune = calm * audio_alive * ease(0.02, 0.75, audio_loudness);
  if (tune > 0.002) {
    vec3 a = ink(part, 0);
    vec3 b = ink(part, 1);
    float sway = 0.5 + 0.5 * sin(t * 0.62);
    float low = 3.0;
    float gap = 0.10 + 0.12 * sway;
    // Below they breathe on both sides; above, a fan goes from wall to wall.
    float rest_ = -0.45 - 0.35 * sin(t * 0.21);
    c += fan(p, vec2(0.0), rest_, gap, low, a, a) * tune;
    c += fan(m, vec2(0.0), rest_, gap, low, a, a) * tune;
    float over_ = PI * 0.5 + 0.95 * sin(t * 0.35);
    float up = ease(0.15, 0.7, audio_mid_slow + 0.4 * audio_high_slow);
    c += fan(p, vec2(0.0), over_, 0.06 + 0.10 * (1.0 - sway), 5.0, b, b) * tune * up;
    c += point(p, vec2(0.0), mix(a, b, 0.5)) * tune;
    lit += mix(a, b, 0.4 * up) * 0.7 * tune;
    // When it is loud, the lamps beside join.
    float wide = tune * ease(0.65, 0.95, audio_loudness) * 0.8;
    float turn = t * 0.30;
    c += fan(p, vec2(-SIDE, 0.0), turn, PI / 3.0, 6.0, b, a) * wide;
    c += fan(p, vec2(SIDE, 0.0), PI - turn, PI / 3.0, 6.0, b, a) * wide;
    c += (point(p, vec2(-SIDE, 0.0), b) + point(p, vec2(SIDE, 0.0), b)) * wide;
    lit += b * 0.4 * wide;
  }

  // It builds: more and more beams, stepping faster and faster.
  float rise = ease(0.35, 0.6, audio_build) * audio_alive * ease(0.1, 0.4, audio_loudness);
  if (rise > 0.002) {
    float fast = select(select(1.0, 2.0, audio_build > 0.62), 4.0, audio_build > 0.85);
    float n = floor(audio_beats * fast);
    float into = fract(audio_beats * fast);
    float many = even(1.0 + floor(audio_build * 6.0));
    float mid = -1.2 + 2.4 * hash11(n * 0.37 + 3.0) + select(-0.3, 0.3, int(n) % 2 == 0) * ease(into, 3.0) * param_speed;
    vec3 a = ink(part, int(n));
    float step_ = (0.16 + 0.12 * hash11(n + 0.7)) * ease(into, 9.0);
    vec2 x = select(m, p, int(n) % 2 == 0);
    float on = rise * 0.9;
    c += fan(p, vec2(-SIDE, 0.0), mid, step_, many, a, a) * on;
    c += fan(m, vec2(-SIDE, 0.0), mid, step_, many, a, a) * on;
    c += fan(x, vec2(0.0), PI - mid, step_, many, a, a) * on;
    c += (point(p, vec2(-SIDE, 0.0), a) + point(p, vec2(SIDE, 0.0), a) + point(p, vec2(0.0), a)) * on;
    lit += a * 0.6 * on;
  }

  // Nobody plays anything: two beams, dim and slow.
  float idle = 1.0 - ease(0.02, 0.2, audio_alive);
  if (idle > 0.002) {
    float s = time * 0.10 * param_speed;
    vec3 a = ink(0.0, 0);
    vec3 b = ink(0.0, 1);
    c += fan(p, vec2(0.0), PI * 0.5 + 0.8 * sin(s), 0.5 + 0.2 * sin(s * 1.7), 3.0, a, b) * 0.6 * idle;
    c += point(p, vec2(0.0), a) * 0.6 * idle;
    lit += a * 0.4 * idle;
  }

  // Smoke hangs in the room, thicker here than there.
  if (c.x + c.y + c.z > 0.0005) { c *= 1.0 + param_haze * (0.30 * gnoise(p * 4.0 + vec2(time * 0.05, time * 0.02)) + 0.16 * gnoise(p * 13.0 - vec2(time * 0.08, 0.0))); }

  if (param_room > 0.0 && lit.x + lit.y + lit.z > 0.001) { c += lit * concrete(p) * 0.034 * param_room / (0.45 + 4.5 * dot(p, p)); }
  return vec4(linear_to_srgb(vec3(1.0) - exp(-c * 1.5)), 1.0);
}
`;

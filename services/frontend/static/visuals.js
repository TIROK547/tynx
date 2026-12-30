// Tynx host for Bloodify's analyzer and WebGL 2 presets.
const vendor = name => new URL('./vendor/bloodify/' + name + new URL(import.meta.url).search, import.meta.url);
const RATE = 44100;
const PACKED = 8832; // 128 spectrum bands, 256 stereo points, 128 rows of 64 bands
const SAMPLES = 8192;
const COVER = 96;
const defaults = {
  tunnel: ['#ff2a3c', '#5a7dff', '#080819'],
  melt: ['#808080', '#808080', '#808080'],
  minimal: ['#17171c', '#ff4a26', '#f1ece2'],
  blocks: ['#e8132b', '#f2a71b', '#f1eadb'],
};

export class Ear {
  constructor(wasm) {
    this.wasm = wasm;
    wasm.__wasm_call_ctors?.();
    this.handle = wasm.vis_open();
    this.samples = wasm.blood_alloc(SAMPLES * 2 * 4, 16);
    this.frame = wasm.blood_alloc((PACKED + 31) * 4, 16);
    this.pixels = wasm.blood_alloc(COVER * COVER * 4, 16);
    this.colors = wasm.blood_alloc(28, 16);
    this.offset = 0;
  }

  reset() {
    this.offset = 0;
    this.wasm.vis_forget(this.handle);
  }

  // Pull the newest part of each rolling time-domain buffer. Carry fractional
  // samples across frames so even a 48 kHz device keeps the original tempo.
  hear(left, right, count, rate) {
    const samples = new Float32Array(this.wasm.memory.buffer, this.samples, SAMPLES * 2);
    const step = rate / RATE;
    count = Math.min(count, left.length - 1, Math.floor(SAMPLES * step));
    let i = left.length - count - 1 + this.offset;
    let n = 0;
    for (; i < left.length - 1 && n < samples.length; i += step) {
      const k = Math.floor(i), f = i - k;
      samples[n++] = left[k] + f * (left[k + 1] - left[k]);
      samples[n++] = right[k] + f * (right[k + 1] - right[k]);
    }
    this.offset = Math.max(0, i - (left.length - 1));
    if (n) this.wasm.vis_hear(this.handle, this.samples, n);
  }

  read() {
    this.wasm.vis_frame(this.handle, this.frame, PACKED + 31);
    return new Float32Array(this.wasm.memory.buffer, this.frame, PACKED + 31);
  }

  palette(rgba) {
    new Uint8Array(this.wasm.memory.buffer, this.pixels, rgba.length).set(rgba);
    this.wasm.vis_cover(this.pixels, rgba.length, this.colors, 28);
    const hex = new TextDecoder().decode(new Uint8Array(this.wasm.memory.buffer, this.colors, 28));
    return hex.match(/#[0-9a-f]{6}/g);
  }
}

// A read-only branch of the mixed output. Nothing here is in the playback path.
function listen(source, ear) {
  const ctx = source.context;
  const split = ctx.createChannelSplitter(2);
  const channels = [0, 1].map(index => {
    const node = ctx.createAnalyser();
    node.fftSize = SAMPLES;
    split.connect(node, index);
    return { node, data: new Float32Array(SAMPLES) };
  });
  let last;
  return {
    stop() {
      if (last !== undefined) source.disconnect(split);
      last = undefined;
    },
    sample() {
      const now = Math.round(ctx.currentTime * ctx.sampleRate);
      if (last === undefined) {
        source.connect(split);
      } else if (now > last) {
        for (const { node, data } of channels) node.getFloatTimeDomainData(data);
        ear.hear(channels[0].data, channels[1].data, now - last, ctx.sampleRate);
      }
      last = now;
    },
  };
}

function program(gl, fragment) {
  const handle = gl.createProgram();
  function attach(type, code) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, code);
    gl.compileShader(shader);
    gl.attachShader(handle, shader);
    gl.deleteShader(shader);
  }
  attach(gl.VERTEX_SHADER, `#version 300 es
    void main() {
      gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0);
    }`);
  attach(gl.FRAGMENT_SHADER, fragment);
  gl.linkProgram(handle);
  if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) {
    const log = gl.getAttachedShaders(handle).map(s => gl.getShaderInfoLog(s)).join(' ');
    gl.deleteProgram(handle);
    throw new Error('Visualizer shader failed: ' + log);
  }
  const uniforms = {};
  for (const key of ['resolution', 'time', 'seed', 'signals', 'historyOffset', 'primary', 'secondary', 'shadeColor', 'previous', 'fastBlur']) {
    uniforms[key] = gl.getUniformLocation(handle, key);
  }
  return { handle, uniforms };
}

function texture(gl, unit, filter) {
  const tex = gl.createTexture();
  gl.activeTexture(unit);
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return tex;
}

// Melt carries the liquid height in alpha. Its two surfaces trade places each
// frame and the mip levels supply the different blur radii for the next one.
function surface(gl, width, height, format) {
  const tex = texture(gl, gl.TEXTURE1, gl.LINEAR_MIPMAP_LINEAR);
  const levels = 1 + Math.floor(Math.log2(Math.max(width, height)));
  gl.texStorage2D(gl.TEXTURE_2D, levels, format, width, height);
  const buffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, buffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('Melt framebuffer unavailable');
  return { tex, buffer };
}

function renderer(gl, shaders) {
  const programs = new Map();
  const format = gl.getExtension('EXT_color_buffer_float') ? gl.RGBA16F : gl.RGBA8;
  const data = texture(gl, gl.TEXTURE0, gl.LINEAR);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R16F, 64, 138);
  let surfaces = [], seed = 0, scale = 1, slow = 0, previousMode, fence;
  function clear() {
    if (fence) gl.deleteSync(fence);
    fence = null;
    for (const { tex, buffer } of surfaces) {
      gl.deleteTexture(tex);
      gl.deleteFramebuffer(buffer);
    }
    surfaces = [];
  }
  return {
    clear,
    ready() {
      if (!fence) return true;
      if (gl.clientWaitSync(fence, 0, 0) === gl.TIMEOUT_EXPIRED) return false;
      gl.deleteSync(fence);
      fence = null;
      return true;
    },
    draw(mode, width, height, time, delta, frame, palette) {
      if (!programs.has(mode)) programs.set(mode, program(gl, shaders.common + shaders[mode]));
      if (previousMode !== mode) {
        clear();
        previousMode = mode;
        scale = 1;
        slow = 0;
      }
      if (delta > 42) slow += delta > 90 ? 3 : 1;
      else slow = Math.max(0, slow - 1);
      if (slow >= 9 && scale > 0.35) {
        scale *= 0.7;
        slow = 0;
      }
      const maxEdge = mode === 'minimal' ? 1600 : mode === 'melt' ? 800 : 1100;
      const ratio = scale * Math.min(1, maxEdge / Math.max(width, height));
      const w = Math.max(1, Math.round(width * ratio)), h = Math.max(1, Math.round(height * ratio));
      if (gl.canvas.width !== w || gl.canvas.height !== h) {
        gl.canvas.width = w;
        gl.canvas.height = h;
        gl.viewport(0, 0, w, h);
        clear();
      }

      const { handle, uniforms: u } = programs.get(mode);
      gl.useProgram(handle);
      gl.uniform2f(u.resolution, w, h);
      gl.uniform1f(u.time, time);
      gl.uniform1ui(u.seed, seed++);
      gl.uniform1f(u.historyOffset, frame[PACKED + 30]);
      frame[PACKED + 29] = Math.min(3, delta * 0.06);
      gl.uniform1fv(u.signals, frame, PACKED, 30);
      if (u.primary) {
        const colors = palette || defaults[mode];
        [u.primary, u.secondary, u.shadeColor].forEach((location, i) => {
          const rgb = parseInt(colors[i].slice(1), 16);
          gl.uniform3f(location, (rgb >> 16) / 255, ((rgb >> 8) & 255) / 255, (rgb & 255) / 255);
        });
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, data);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 64, 138, gl.RED, gl.FLOAT, frame);
      if (mode === 'melt') {
        if (!surfaces.length) surfaces = [surface(gl, w, h, format), surface(gl, w, h, format)];
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, surfaces[0].tex);
        gl.uniform1i(u.previous, 1);
        gl.uniform1i(u.fastBlur, scale < 0.7);
        gl.bindFramebuffer(gl.FRAMEBUFFER, surfaces[1].buffer);
      }
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (mode === 'melt') {
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
        gl.blitFramebuffer(0, 0, w, h, 0, 0, w, h, gl.COLOR_BUFFER_BIT, gl.NEAREST);
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        gl.bindTexture(gl.TEXTURE_2D, surfaces[1].tex);
        gl.generateMipmap(gl.TEXTURE_2D);
        surfaces.reverse();
      }
      fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    },
  };
}

export async function createVisuals(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false });
  if (!gl) return null;
  const [shaders, wasm] = await Promise.all([
    import(vendor('shaders.js')),
    fetch(vendor('ear.wasm')).then(r => r.arrayBuffer()).then(bytes => WebAssembly.instantiate(bytes)),
  ]);
  const ear = new Ear(wasm.instance.exports);
  let gpu = renderer(gl, shaders);
  canvas.addEventListener('webglcontextlost', event => event.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => { gpu = renderer(gl, shaders); reset(); });

  let art, palette, track, listener, last = 0, time = 0, dirty = true;
  function cover(url) {
    art = url;
    palette = null;
    if (!url) return;
    const image = new Image();
    image.crossOrigin = 'anonymous';
    image.onload = () => {
      if (url !== art) return;
      const tile = document.createElement('canvas');
      tile.width = tile.height = COVER;
      const brush = tile.getContext('2d');
      brush.drawImage(image, 0, 0, COVER, COVER);
      const [first, second, , dark] = ear.palette(brush.getImageData(0, 0, COVER, COVER).data);
      palette = [first, second, dark];
      dirty = true;
    };
    image.src = url;
  }
  function reset() {
    listener?.stop();
    ear.reset();
    gpu.clear();
    last = 0;
    dirty = true;
  }
  const ambient = new Float32Array(1024);
  let lastMode, lastWidth, lastHeight;
  return {
    reset,
    draw(mode, now, width, height, id, url, playing, source, fallback) {
      if (gl.isContextLost() || !width || !height) return false;
      if (track !== id) {
        reset();
        track = id;
      }
      if (url !== art) cover(url);
      const delta = last ? now - last : 16.67;
      if (!dirty && lastMode === mode && width === lastWidth && height === lastHeight) {
        if (!playing) {
          listener?.stop();
          return true;
        }
        if (delta < 15) return true;
      }
      if (source && playing) {
        listener ??= listen(source, ear);
        listener.sample();
      }
      // Keep analyzing during long draws without queuing stale pictures.
      if (!gpu.ready()) return true;
      lastMode = mode;
      lastWidth = width;
      lastHeight = height;
      last = now;
      dirty = false;
      time += Math.min(delta, 100) / 1000;
      if (!source && playing) {
        for (let i = 0; i < ambient.length; i++) ambient[i] = (fallback[i] - 128) / 128;
        ear.hear(ambient, ambient, Math.round(delta * RATE / 1000), RATE);
      }
      gpu.draw(mode, width, height, time, delta, ear.read(), palette);
      return true;
    },
  };
}

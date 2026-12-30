import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Ear } from "../services/frontend/static/visuals.js";

const module = new WebAssembly.Module(readFileSync(
  new URL("../services/frontend/static/vendor/bloodify/ear.wasm", import.meta.url)
));
const analyzer = () => new Ear(new WebAssembly.Instance(module).exports);

for (const [rate, bpm] of [[44100, 90], [48000, 120]]) {
  test(`tracks ${bpm} BPM at ${rate} Hz across irregular display frames`, () => {
    const ear = analyzer();
    const input = new Float32Array(8192);
    const period = rate * 60 / bpm;
    for (let at = 0, i = 0; at < rate * 16; i++) {
      const count = Math.min([512, 896, 768, 1536][i % 4], rate * 16 - at);
      for (let j = 0; j <= count; j++) {
        const sample = (at + j) % period;
        input[input.length - count - 1 + j] = Math.sin(sample * .06) * Math.exp(-sample / 500);
      }
      ear.hear(input, input, count, rate);
      at += count;
    }
    const frame = ear.read();
    const signals = frame.subarray(8832);
    assert.ok(frame.every(Number.isFinite));
    assert.ok(Math.abs(signals[11] - bpm) < 1, 'tempo');
    assert.ok(Math.abs(signals[28] - 16) < .001, 'audio clock');
    assert.ok(frame.subarray(640, 8832).some(value => value > .1), 'spectrum history');
    ear.reset();
    assert.equal(ear.read()[8832 + 11], 0);
    assert.equal(ear.read()[8832 + 28], 0);
    assert.ok(ear.read().subarray(0, 8832).every(value => value === 0));
  });
}

test("extracts album accents and a separate background shade", () => {
  const ear = analyzer();
  const palette = ear.palette(Uint8Array.of(
    255, 0, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255, 5, 5, 5, 255,
    5, 5, 5, 255,
  ));
  assert.deepEqual(palette.slice(0, 3).sort(), ["#0000ff", "#ff0000", "#ffff00"]);
  assert.equal(palette[3], "#020202");
});

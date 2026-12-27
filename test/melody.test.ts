import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SongId } from "../src/lib/core/songid.ts";
import { mulberry32 } from "../src/lib/core/synth.ts";
import { arrangement, randomMelody, randomSinger, renderHum, sing } from "../src/lib/core/hum.ts";

const wasm = await readFile(new URL("../static/songid.wasm", import.meta.url));

test("extracts the melody of a hummed tune", async () => {
  const s = await SongId.load(wasm);
  const tune = [60, 62, 64, 65, 67, 65, 64, 62].map((midi, i) => ({ midi, start: i * 0.5, dur: 0.45 }));
  const m = s.extractMelody(renderHum(tune));
  assert.ok(m.notes.length >= 6 && m.notes.length <= 10, `${m.notes.length} notes`);
  for (const n of m.notes) assert.ok(tune.some((t) => Math.abs(t.midi - n.midi) < 0.6), `stray note ${n.midi}`);
});

test("a transposed, slower hum finds its song among 20 arrangements", async () => {
  const s = await SongId.load(wasm);
  const melodies = Array.from({ length: 20 }, (_, k) => randomMelody(300 + k, 20));
  s.melodyBuilderReset();
  for (let k = 0; k < melodies.length; k++) {
    s.extractMelody(arrangement(melodies[k], 20, 600 + k, 3));
    s.melodyBuilderAdd();
  }
  s.melodyBuilderAdd(true); // a track with no melody
  assert.equal(s.loadMelodyIndex(s.melodyBuilderFinish()), 21);
  const rand = mulberry32(9);
  const part = melodies[11].filter((n) => n.start >= 4 && n.start + n.dur <= 14);
  s.extractMelody(renderHum(sing(part, { ...randomSinger(rand, "careful"), transpose: -5, tempo: 1.2 }, rand)));
  const res = s.matchMelody();
  assert.equal(res[0].track, 11);
  assert.ok(Math.abs(res[0].transpose + 5) < 1, `transpose ${res[0].transpose}`);
});

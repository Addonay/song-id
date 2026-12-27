import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { SongId, isConfident } from "../web/src/core/songid.ts";
import { synthSong, addNoise, whiteNoise, pinkNoise } from "../web/src/core/synth.ts";

const wasm = await readFile(new URL("../web/public/songid.wasm", import.meta.url));

test("analysis parameters", async () => {
  const s = await SongId.load(wasm);
  assert.equal(s.sampleRate, 11025);
  assert.equal(s.win, 1024);
  assert.equal(s.hop, 512);
  assert.equal(s.bins, 512);
});

test("resampling 44.1 kHz to 11.025 kHz keeps length ratio", async () => {
  const s = await SongId.load(wasm);
  const x = new Float32Array(44100);
  for (let i = 0; i < x.length; i++) x[i] = Math.sin((2 * Math.PI * 440 * i) / 44100);
  const y = s.resample(x, 44100);
  assert.equal(y.length, 11025);
});

test("index round-trip and noisy excerpt recognition", async () => {
  const s = await SongId.load(wasm);
  const tracks = 40;
  const songs = Array.from({ length: tracks }, (_, i) => synthSong(1000 + i, 30));
  s.builderReset();
  for (let i = 0; i < tracks; i++) {
    s.fingerprint(songs[i], 1);
    s.builderAdd(i);
  }
  const bytes = s.builderFinish();
  assert.equal(new TextDecoder().decode(bytes.subarray(0, 4)), "SGID");

  // Reload from bytes into a fresh instance, as the browser does.
  const t = await SongId.load(wasm);
  assert.equal(t.loadIndex(bytes), tracks);

  const sr = t.sampleRate;
  let correct = 0;
  let trials = 0;
  for (let i = 0; i < tracks; i += 2) {
    const start = Math.floor((3 + (i % 17)) * sr) + 137 * i;
    const clip = songs[i].subarray(start, start + 6 * sr);
    const noise = i % 4 === 0 ? whiteNoise(clip.length, i) : pinkNoise(clip.length, i);
    t.fingerprint(addNoise(clip, noise, 0), 4);
    const r = t.match();
    trials++;
    if (r && r.track === i && isConfident(r)) {
      correct++;
      // The offset should point at where the clip came from.
      const expectedFrames = start / t.hop;
      assert.ok(Math.abs(r.offset - expectedFrames) <= 2, `offset ${r.offset} vs ${expectedFrames}`);
    }
  }
  assert.ok(correct >= trials - 1, `${correct}/${trials} recognized at 0 dB SNR`);
});

test("indexed excerpts score far above audio that isn't indexed", async () => {
  // The synthetic songs share one generator (same scales, timbre, tempo
  // range), so unrelated songs collide more than real music does. The
  // acceptance threshold is tuned on real tracks in STUDY.md; here we only
  // check that true matches separate cleanly from the best wrong match.
  const s = await SongId.load(wasm);
  const sr = s.sampleRate;
  s.builderReset();
  const songs = Array.from({ length: 20 }, (_, i) => synthSong(2000 + i, 30));
  songs.forEach((song, i) => {
    s.fingerprint(song, 1);
    s.builderAdd(i);
  });
  s.builderFinish();
  let maxNegative = 0;
  for (let i = 0; i < 20; i++) {
    s.fingerprint(synthSong(9000 + i, 8), 4);
    maxNegative = Math.max(maxNegative, s.match()!.score);
  }
  let minPositive = Infinity;
  for (let i = 0; i < 20; i++) {
    const clip = songs[i].subarray(5 * sr + 77, 13 * sr + 77);
    s.fingerprint(addNoise(clip, pinkNoise(clip.length, i), 0), 4);
    const r = s.match()!;
    assert.equal(r.track, i);
    minPositive = Math.min(minPositive, r.score);
  }
  assert.ok(minPositive > 1.5 * maxNegative, `positives >= ${minPositive}, negatives <= ${maxNegative}`);
});

test("rejects a corrupt index", async () => {
  const s = await SongId.load(wasm);
  assert.throws(() => s.loadIndex(new Uint8Array([1, 2, 3, 4, 5])), /corrupt/);
});

// Deterministic synthetic "songs" for tests and the study's sanity checks:
// random melodies and chords with harmonics, plus a noisy hi-hat.

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function synthSong(seed: number, seconds: number, sampleRate = 11025): Float32Array {
  const rand = mulberry32(seed);
  const n = Math.floor(seconds * sampleRate);
  const out = new Float32Array(n);
  const bpm = 80 + rand() * 80;
  const beat = Math.floor((60 / bpm) * sampleRate);
  const root = 45 + Math.floor(rand() * 12); // MIDI note
  const scale = [0, 2, 4, 5, 7, 9, 11];
  const midiHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);
  const addNote = (start: number, len: number, hz: number, amp: number, decay: number) => {
    for (let i = 0; i < len && start + i < n; i++) {
      const t = i / sampleRate;
      const env = Math.exp(-decay * t) * Math.min(1, i / 40);
      let v = 0;
      for (let h = 1; h <= 4; h++) v += Math.sin(2 * Math.PI * hz * h * t) / (h * h);
      out[start + i] += amp * env * v;
    }
  };
  for (let s = 0, k = 0; s < n; s += beat, k++) {
    // Melody note on every beat, sometimes half beats.
    const deg = scale[Math.floor(rand() * scale.length)] + 12 * Math.floor(rand() * 2);
    addNote(s, beat * 2, midiHz(root + 12 + deg), 0.25, 3);
    if (rand() < 0.4) addNote(s + (beat >> 1), beat, midiHz(root + 12 + scale[Math.floor(rand() * 7)]), 0.18, 5);
    // Chord every 4 beats.
    if (k % 4 === 0) {
      const c = scale[Math.floor(rand() * 7)];
      for (const iv of [0, 4, 7]) addNote(s, beat * 4, midiHz(root + c + iv), 0.08, 1);
    }
    // Hi-hat.
    for (let i = 0; i < 600 && s + i < n; i++) out[s + i] += (rand() * 2 - 1) * 0.05 * Math.exp(-i / 120);
  }
  let peak = 0;
  for (const v of out) peak = Math.max(peak, Math.abs(v));
  if (peak > 0) for (let i = 0; i < n; i++) out[i] *= 0.8 / peak;
  return out;
}

/** Adds noise at a given signal-to-noise ratio in dB. */
export function addNoise(signal: Float32Array, noise: Float32Array, snrDb: number): Float32Array {
  let ps = 0;
  let pn = 0;
  for (let i = 0; i < signal.length; i++) {
    ps += signal[i] * signal[i];
    const v = noise[i % noise.length];
    pn += v * v;
  }
  const gain = pn > 0 ? Math.sqrt(ps / pn / Math.pow(10, snrDb / 10)) : 0;
  const out = new Float32Array(signal.length);
  for (let i = 0; i < signal.length; i++) out[i] = signal[i] + gain * noise[i % noise.length];
  return out;
}

export function whiteNoise(n: number, seed: number): Float32Array {
  const rand = mulberry32(seed);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = rand() * 2 - 1;
  return out;
}

/** Pink noise (Paul Kellet's filter), closer to room and crowd noise. */
export function pinkNoise(n: number, seed: number): Float32Array {
  const rand = mulberry32(seed);
  const out = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = rand() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    out[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362;
    b6 = w * 0.115926;
  }
  return out;
}

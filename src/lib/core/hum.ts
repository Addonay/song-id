// Synthetic material for testing query-by-humming without recordings of
// people humming: full arrangements with a known melody, and a model of a
// person humming a melody (out of key, out of tempo, a bit out of tune).

import { mulberry32 } from "./synth.ts";

export interface MelNote {
  midi: number;
  /** Seconds. */
  start: number;
  dur: number;
}

const hz = (m: number) => 440 * Math.pow(2, (m - 69) / 12);

/** A random diatonic melody with phrase structure and repeats, like a tune. */
export function randomMelody(seed: number, seconds: number): MelNote[] {
  const rand = mulberry32(seed);
  const bpm = 80 + rand() * 60;
  const beat = 60 / bpm;
  const root = 57 + Math.floor(rand() * 10);
  const scale = [0, 2, 4, 5, 7, 9, 11, 12, 14];
  // Two 4-bar phrases, the second a variation of the first, repeated.
  const phrase: { deg: number; beats: number; rest: boolean }[] = [];
  let deg = Math.floor(rand() * 5);
  for (let b = 0; b < 16; ) {
    const beats = [0.5, 1, 1, 1, 1.5, 2][Math.floor(rand() * 6)];
    deg = Math.max(0, Math.min(scale.length - 1, deg + [-2, -1, -1, 0, 1, 1, 2, 3, -3][Math.floor(rand() * 9)]));
    phrase.push({ deg, beats, rest: rand() < 0.1 });
    b += beats;
  }
  const varied = phrase.map((n) => (rand() < 0.3 ? { ...n, deg: Math.max(0, Math.min(scale.length - 1, n.deg + (rand() < 0.5 ? -1 : 1))) } : n));
  const out: MelNote[] = [];
  let t = 0;
  for (let rep = 0; t < seconds; rep++) {
    for (const n of rep % 2 ? varied : phrase) {
      const dur = n.beats * beat;
      if (!n.rest) out.push({ midi: root + scale[n.deg], start: t, dur: dur * 0.92 });
      t += dur;
      if (t >= seconds) break;
    }
  }
  return out;
}

function addTone(out: Float32Array, sr: number, n: MelNote, amp: number, partials: number[], vibrato: number, rand: () => number, attack = 0.02) {
  const s0 = Math.floor(n.start * sr);
  const len = Math.floor(n.dur * sr);
  const f = hz(n.midi);
  const vibRate = 5 + rand() * 1.5;
  const ph0 = rand() * 6.28;
  let phase = 0;
  for (let i = 0; i < len && s0 + i < out.length; i++) {
    const t = i / sr;
    const vib = Math.pow(2, (vibrato * Math.sin(2 * Math.PI * vibRate * t + ph0) * Math.min(1, t / 0.25)) / 12);
    phase += (2 * Math.PI * f * vib) / sr;
    const env = Math.min(1, t / attack) * Math.min(1, (n.dur - t) / 0.04);
    let v = 0;
    for (let h = 0; h < partials.length; h++) v += partials[h] * Math.sin(phase * (h + 1));
    out[s0 + i] += amp * env * v;
  }
}

/**
 * An arrangement around `melody`: a voice-like lead with vibrato, a bass
 * line, sustained chords and drums. `leadDb` sets the lead against the band.
 */
export function arrangement(melody: MelNote[], seconds: number, seed: number, leadDb = 0, sr = 11025): Float32Array {
  const rand = mulberry32(seed);
  const out = new Float32Array(Math.floor(seconds * sr));
  const lead = new Float32Array(out.length);
  const band = new Float32Array(out.length);
  const voice = [1, 0.7, 0.5, 0.45, 0.3, 0.25, 0.15, 0.12, 0.08, 0.05];
  for (const n of melody) addTone(lead, sr, n, 0.3, voice, 0.35, rand, 0.05);
  // Chords every 2 s on degrees of the melody's key, bass on their roots.
  const root = Math.min(...melody.map((n) => n.midi)) - 12;
  const prog = [0, 5, 7, 9, 0, 5, 2, 7];
  for (let k = 0, t = 0; t < seconds; k++, t += 2) {
    const c = root + prog[k % prog.length];
    for (const iv of [0, 4, 7, 12]) addTone(band, sr, { midi: c + iv + 12, start: t, dur: 2 }, 0.06, [1, 0.5, 0.3, 0.2], 0, rand, 0.1);
    for (let b = 0; b < 4; b++) addTone(band, sr, { midi: c - 12 + (b === 2 ? 7 : 0), start: t + b * 0.5, dur: 0.45 }, 0.22, [1, 0.6, 0.3, 0.15], 0, rand, 0.005);
  }
  // Kick on beats, hi-hat on off-beats, snare on 2 and 4.
  for (let t = 0, k = 0; t < seconds; t += 0.25, k++) {
    const s0 = Math.floor(t * sr);
    for (let i = 0; i < 2000 && s0 + i < out.length; i++) {
      const tt = i / sr;
      if (k % 2 === 0) band[s0 + i] += 0.5 * Math.sin(2 * Math.PI * (50 + 80 * Math.exp(-tt * 30)) * tt) * Math.exp(-tt * 12);
      if (k % 4 === 2) band[s0 + i] += 0.25 * (rand() * 2 - 1) * Math.exp(-tt * 20);
      band[s0 + i] += 0.04 * (rand() * 2 - 1) * Math.exp(-tt * 80);
    }
  }
  let pl = 0, pb = 0;
  for (let i = 0; i < out.length; i++) {
    pl += lead[i] * lead[i];
    pb += band[i] * band[i];
  }
  const g = Math.sqrt(pb / Math.max(pl, 1e-9)) * Math.pow(10, leadDb / 20);
  let peak = 0;
  for (let i = 0; i < out.length; i++) {
    out[i] = g * lead[i] + band[i];
    peak = Math.max(peak, Math.abs(out[i]));
  }
  for (let i = 0; i < out.length; i++) out[i] *= 0.8 / peak;
  return out;
}

export interface Singer {
  /** Semitones added to the whole tune. */
  transpose: number;
  /** Hum duration over original duration. */
  tempo: number;
  /** Standard deviation of each note's pitch error, semitones. */
  detune: number;
  /** Chance a note is sung a semitone or two off. */
  wrongNote: number;
  /** Chance a note is skipped. */
  skip: number;
  /** Random spread of note lengths (fraction). */
  timing: number;
}

export function randomSinger(rand: () => number, level: "careful" | "casual" | "rough"): Singer {
  const k = { careful: 0.5, casual: 1, rough: 1.6 }[level];
  return {
    transpose: Math.round((rand() * 2 - 1) * 7),
    tempo: 0.8 + rand() * 0.5,
    detune: 0.15 * k,
    wrongNote: 0.06 * k,
    skip: 0.03 * k,
    timing: 0.12 * k,
  };
}

/** The notes a singer hums for `melody[from..from+count)`. */
export function sing(melody: MelNote[], s: Singer, rand: () => number): MelNote[] {
  const out: MelNote[] = [];
  if (melody.length === 0) return out;
  const t0 = melody[0].start;
  let drift = 0;
  let t = 0;
  for (let i = 0; i < melody.length; i++) {
    const n = melody[i];
    const gapBefore = i === 0 ? 0 : Math.max(0, n.start - (melody[i - 1].start + melody[i - 1].dur));
    t += gapBefore * s.tempo;
    const dur = n.dur * s.tempo * (1 + (rand() * 2 - 1) * s.timing);
    if (rand() >= s.skip) {
      drift += (rand() * 2 - 1) * 0.08; // slow pitch drift
      let midi = n.midi + s.transpose + drift + gauss(rand) * s.detune;
      if (rand() < s.wrongNote) midi += rand() < 0.5 ? -1 - Math.round(rand()) : 1 + Math.round(rand());
      out.push({ midi, start: t, dur });
    }
    t += dur + (n.dur / 0.92 - n.dur) * s.tempo;
  }
  void t0;
  return out;
}

function gauss(rand: () => number): number {
  return Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
}

/** Renders hummed notes: a nasal "mm" tone with glides between notes. */
export function renderHum(notes: MelNote[], sr = 11025, rand = mulberry32(1)): Float32Array {
  const end = notes.length ? notes[notes.length - 1].start + notes[notes.length - 1].dur + 0.3 : 1;
  const out = new Float32Array(Math.floor(end * sr));
  // Humming energy sits in the first few harmonics.
  const partials = [1, 0.6, 0.35, 0.2, 0.12, 0.07, 0.04];
  let phase = 0;
  let prevMidi = notes.length ? notes[0].midi : 60;
  for (const n of notes) {
    const s0 = Math.floor(n.start * sr);
    const len = Math.floor(n.dur * sr);
    const vibRate = 4.5 + rand() * 1.5;
    for (let i = 0; i < len && s0 + i < out.length; i++) {
      const t = i / sr;
      const glide = Math.min(1, t / 0.06);
      const m = prevMidi + (n.midi - prevMidi) * glide + 0.15 * Math.sin(2 * Math.PI * vibRate * t) * Math.min(1, t / 0.3);
      phase += (2 * Math.PI * hz(m)) / sr;
      const env = Math.min(1, t / 0.03) * Math.min(1, (n.dur - t) / 0.05);
      let v = 0;
      for (let h = 0; h < partials.length; h++) v += partials[h] * Math.sin(phase * (h + 1));
      out[s0 + i] += 0.4 * env * v;
    }
    prevMidi = n.midi;
  }
  return out;
}

/** Ground-truth pitch per analysis frame (0 = no melody). */
export function truthTrack(melody: MelNote[], frames: number, frameRate: number, win: number, sr: number): Float32Array {
  const out = new Float32Array(frames);
  for (let t = 0; t < frames; t++) {
    const c = (t * sr) / frameRate / sr + win / 2 / sr;
    const n = melody.find((m) => c >= m.start && c < m.start + m.dur);
    out[t] = n ? n.midi : 0;
  }
  return out;
}

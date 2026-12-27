import { SongId, isConfident, type MatchResult } from "./core/songid.ts";
import { addNoise, pinkNoise } from "./core/synth.ts";
import { loadIndex, type Manifest, type TrackInfo } from "./store.ts";
import { MicCapture } from "./capture.ts";
import { drawHistogram, drawSpectrogram } from "./view.ts";

interface Sample {
  file: string;
  track: number; // index into tracks.json
  start: number; // seconds into the 30 s clip
  title: string;
  artist: string;
  licence: string;
  licenceUrl: string;
}

const base = import.meta.env.BASE_URL;
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const el = {
  indexStatus: $("index-status"),
  indexProgress: $("index-progress"),
  listen: $<HTMLButtonElement>("listen"),
  level: $("level"),
  liveStatus: $("live-status"),
  sample: $<HTMLSelectElement>("sample"),
  snr: $<HTMLInputElement>("snr"),
  snrOut: $<HTMLOutputElement>("snr-out"),
  play: $<HTMLInputElement>("play"),
  runSample: $<HTMLButtonElement>("run-sample"),
  file: $<HTMLInputElement>("file"),
  spec: $<HTMLCanvasElement>("spec"),
  result: $("result"),
  rTitle: $("r-title"),
  rArtist: $("r-artist"),
  rMeta: $("r-meta"),
  rStats: $("r-stats"),
  hist: $<HTMLCanvasElement>("hist"),
  facts: $("index-facts"),
};

const MAX_BIN = 465; // about 5 kHz
const LIVE_WINDOW_S = 12;
const LISTEN_LIMIT_S = 20;

let songid: SongId;
let tracks: TrackInfo[] = [];
let manifest: Manifest | null = null;
let samples: Sample[] = [];

function setStatus(node: HTMLElement, text: string, error = false) {
  node.textContent = text;
  node.classList.toggle("error", error);
}

function fmtTime(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
}

function mb(bytes: number): string {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

/** Fingerprints audio at the analysis rate, matches it, and draws it. */
function analyze(x: Float32Array, windowFrames?: number): MatchResult | null {
  songid.fingerprint(x, 4);
  const r = songid.match();
  const confident = isConfident(r);
  const h = songid.hashes();
  drawSpectrogram(el.spec, songid.spectrogram(), {
    peaks: songid.peaks(),
    hashes: h.data,
    primary: h.primary,
    matched: confident ? songid.matchedHashes() : undefined,
    maxBin: MAX_BIN,
    windowFrames,
  });
  return r;
}

function showResult(r: MatchResult | null, clipSeconds: number) {
  el.result.hidden = false;
  if (!r || !isConfident(r)) {
    el.result.classList.add("nomatch");
    el.rTitle.textContent = "No match";
    el.rArtist.textContent = "";
    el.rMeta.textContent =
      "Nothing in the index lined up. The song may not be indexed, the recording may miss the 30-second clip the index covers, or the room may be too loud.";
    el.rStats.textContent = r && r.track >= 0 ? `Best score ${r.score}, runner-up ${r.secondScore}, from ${r.queryHashes} hashes.` : "";
    drawHistogram(el.hist, r && r.track >= 0 ? songid.trackOffsets(r.track) : new Int32Array(), null, songid.frameSeconds);
    return;
  }
  el.result.classList.remove("nomatch");
  const t = tracks[r.track];
  el.rTitle.textContent = t?.title || `Track ${r.track}`;
  el.rArtist.textContent = t ? `${t.artist}${t.album ? ` · ${t.album}` : ""}` : "";
  el.rMeta.innerHTML = "";
  if (t) {
    el.rMeta.append(`${t.genre ? `${t.genre} · ` : ""}FMA track ${t.id} · `);
    const a = document.createElement("a");
    a.href = t.licenceUrl;
    a.textContent = t.licence;
    a.target = "_blank";
    a.rel = "noopener";
    el.rMeta.append(a);
  }
  const at = Math.max(0, r.offset * songid.frameSeconds);
  el.rStats.textContent =
    `Your ${clipSeconds.toFixed(1)} s of audio starts ${fmtTime(at)} into the indexed clip. ` +
    `${r.score} hashes line up at that offset (runner-up: ${r.secondScore}), out of ${r.queryHashes}.`;
  const second = r.secondTrack >= 0 ? songid.trackOffsets(r.secondTrack) : null;
  const best = songid.trackOffsets(r.track);
  drawHistogram(el.hist, best, second, songid.frameSeconds);
}

// ---- microphone ---------------------------------------------------------

let mic: MicCapture | null = null;
let timer = 0;
let meterRaf = 0;

async function startListening() {
  el.result.hidden = true;
  try {
    mic = await MicCapture.start(LIVE_WINDOW_S + 3);
  } catch (e) {
    setStatus(el.liveStatus, `Couldn't open the microphone: ${(e as Error).message}`, true);
    return;
  }
  el.listen.classList.add("on");
  el.listen.querySelector(".label")!.textContent = "Stop";
  const started = performance.now();
  setStatus(el.liveStatus, "Listening…");
  const meter = () => {
    if (!mic) return;
    el.level.style.width = `${Math.min(100, mic.level() * 400)}%`;
    meterRaf = requestAnimationFrame(meter);
  };
  meter();
  const tick = async () => {
    if (!mic) return;
    const elapsed = (performance.now() - started) / 1000;
    if (mic.seconds >= 2) {
      const raw = mic.snapshot();
      const keep = Math.min(raw.length, Math.floor(LIVE_WINDOW_S * mic.sampleRate));
      const x = songid.resample(raw.subarray(raw.length - keep), mic.sampleRate);
      const windowFrames = Math.floor((LIVE_WINDOW_S * songid.sampleRate) / songid.hop);
      const r = analyze(x, windowFrames);
      const secs = x.length / songid.sampleRate;
      if (r && isConfident(r) && secs >= 3) {
        await stopListening();
        setStatus(el.liveStatus, `Recognised after ${elapsed.toFixed(1)} s of listening.`);
        showResult(r, secs);
        return;
      }
      const guess = r && r.track >= 0 ? `best so far scores ${r.score} (needs a clear lead)` : "no candidates yet";
      setStatus(el.liveStatus, `Listening… ${elapsed.toFixed(0)} s, ${r?.queryHashes ?? 0} hashes, ${guess}.`);
      if (elapsed >= LISTEN_LIMIT_S) {
        await stopListening();
        setStatus(el.liveStatus, `Stopped after ${LISTEN_LIMIT_S} s.`);
        showResult(r, secs);
        return;
      }
    }
    timer = window.setTimeout(tick, 600);
  };
  timer = window.setTimeout(tick, 600);
}

async function stopListening() {
  clearTimeout(timer);
  cancelAnimationFrame(meterRaf);
  el.level.style.width = "0";
  el.listen.classList.remove("on");
  el.listen.querySelector(".label")!.textContent = "Listen";
  const m = mic;
  mic = null;
  if (m) await m.stop();
}

el.listen.addEventListener("click", () => {
  if (mic) {
    void stopListening().then(() => setStatus(el.liveStatus, "Stopped."));
  } else {
    void startListening();
  }
});

// ---- samples and files --------------------------------------------------

async function decodeFile(data: ArrayBuffer): Promise<{ samples: Float32Array; rate: number }> {
  const ctx = new AudioContext();
  try {
    const buf = await ctx.decodeAudioData(data);
    const mono = new Float32Array(buf.length);
    for (let c = 0; c < buf.numberOfChannels; c++) {
      const ch = buf.getChannelData(c);
      for (let i = 0; i < ch.length; i++) mono[i] += ch[i] / buf.numberOfChannels;
    }
    return { samples: mono, rate: buf.sampleRate };
  } finally {
    void ctx.close();
  }
}

function playSamples(x: Float32Array, rate: number) {
  const ctx = new AudioContext();
  const buf = ctx.createBuffer(1, x.length, rate);
  buf.getChannelData(0).set(x);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.onended = () => void ctx.close();
  src.start();
}

el.snr.addEventListener("input", () => {
  const v = Number(el.snr.value);
  el.snrOut.value = v >= 25 ? "no noise" : `${v} dB SNR`;
});

el.runSample.addEventListener("click", async () => {
  const s = samples[Number(el.sample.value)];
  if (!s) return;
  el.runSample.disabled = true;
  try {
    setStatus(el.liveStatus, `Decoding “${s.title}”…`);
    const res = await fetch(`${base}samples/${s.file}`);
    const { samples: raw, rate } = await decodeFile(await res.arrayBuffer());
    let x = songid.resample(raw, rate);
    const snr = Number(el.snr.value);
    if (snr < 25) x = addNoise(x, pinkNoise(x.length, (Math.random() * 1e9) | 0), snr);
    let peak = 0;
    for (const v of x) peak = Math.max(peak, Math.abs(v));
    if (peak > 1) for (let i = 0; i < x.length; i++) x[i] /= peak;
    if (el.play.checked) playSamples(x, songid.sampleRate);
    const t0 = performance.now();
    const r = analyze(x);
    const ms = performance.now() - t0;
    setStatus(
      el.liveStatus,
      `Sample: ${(x.length / songid.sampleRate).toFixed(0)} s of “${s.title}” with ${snr >= 25 ? "no added noise" : `pink noise at ${snr} dB SNR`}. Fingerprinted and searched in ${ms.toFixed(0)} ms.`,
    );
    showResult(r, x.length / songid.sampleRate);
  } catch (e) {
    setStatus(el.liveStatus, `Couldn't run the sample: ${(e as Error).message}`, true);
  } finally {
    el.runSample.disabled = false;
  }
});

el.file.addEventListener("change", async () => {
  const f = el.file.files?.[0];
  if (!f) return;
  try {
    setStatus(el.liveStatus, `Decoding ${f.name}…`);
    const { samples: raw, rate } = await decodeFile(await f.arrayBuffer());
    const x = songid.resample(raw, rate);
    // Scan long files in 12 s windows, 6 s apart, and keep the best.
    const win = 12 * songid.sampleRate;
    const step = 6 * songid.sampleRate;
    let best: { r: MatchResult | null; start: number } = { r: null, start: 0 };
    for (let start = 0; start === 0 || start + win <= x.length; start += step) {
      songid.fingerprint(x.subarray(start, start + win), 4);
      const r = songid.match();
      if (r && (!best.r || r.score > best.r.score)) best = { r, start };
    }
    const clip = x.subarray(best.start, best.start + win);
    const r = analyze(clip);
    setStatus(el.liveStatus, `${f.name}: best window starts at ${fmtTime(best.start / songid.sampleRate)}.`);
    showResult(r, clip.length / songid.sampleRate);
  } catch (e) {
    setStatus(el.liveStatus, `Couldn't read that file: ${(e as Error).message}`, true);
  } finally {
    el.file.value = "";
  }
});

// ---- start up -----------------------------------------------------------

async function init() {
  try {
    songid = await SongId.load(fetch(`${base}songid.wasm`));
  } catch (e) {
    setStatus(el.indexStatus, `This browser couldn't start the WebAssembly engine: ${(e as Error).message}`, true);
    return;
  }
  setStatus(el.indexStatus, "Fetching the track index…");
  try {
    const loaded = await loadIndex(base, (got, total) => {
      el.indexProgress.hidden = false;
      (el.indexProgress.firstElementChild as HTMLElement).style.width = `${(100 * got) / total}%`;
      setStatus(el.indexStatus, `Downloading the track index: ${mb(got)} of ${mb(total)} (once; it is kept in this browser after that)`);
    });
    el.indexProgress.hidden = true;
    const t0 = performance.now();
    songid.loadIndex(loaded.index);
    tracks = loaded.tracks;
    manifest = loaded.manifest;
    const ms = performance.now() - t0;
    setStatus(
      el.indexStatus,
      `Ready: ${manifest.tracks.toLocaleString()} tracks, ${manifest.postings.toLocaleString()} hashes, ${mb(manifest.bytes)}` +
        `${loaded.fromCache ? ", loaded from this browser's storage" : ""} in ${ms.toFixed(0)} ms.`,
    );
    el.facts.textContent =
      `This index: ${manifest.tracks.toLocaleString()} tracks, ${Math.round(manifest.seconds / 3600)} hours of audio, ` +
      `${manifest.hashesPerSecond} hashes per second of audio, ${manifest.keys.toLocaleString()} distinct hash keys.`;
  } catch (e) {
    el.indexProgress.hidden = true;
    setStatus(el.indexStatus, `Couldn't load the track index: ${(e as Error).message}`, true);
    return;
  }
  el.listen.disabled = !navigator.mediaDevices?.getUserMedia;
  if (el.listen.disabled) setStatus(el.liveStatus, "This browser doesn't offer microphone access here. Try a sample or a file below.");
  el.file.disabled = false;
  try {
    samples = (await (await fetch(`${base}samples/samples.json`)).json()) as Sample[];
    el.sample.innerHTML = "";
    samples.forEach((s, i) => {
      const o = document.createElement("option");
      o.value = String(i);
      o.textContent = `${s.title} · ${s.artist}`;
      el.sample.append(o);
    });
    el.runSample.disabled = samples.length === 0;
  } catch {
    el.runSample.disabled = true;
  }
}

void init();

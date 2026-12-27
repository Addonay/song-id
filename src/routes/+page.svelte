<script lang="ts">
  import { onMount } from "svelte";
  import { base } from "$app/paths";
  import Logo from "$lib/components/Logo.svelte";
  import Icon from "$lib/components/Icon.svelte";
  import Wave from "$lib/components/Wave.svelte";
  import Artwork from "$lib/components/Artwork.svelte";
  import Toast from "$lib/components/Toast.svelte";
  import History from "$lib/components/History.svelte";
  import Fingerprint from "$lib/components/Fingerprint.svelte";
  import PitchLine from "$lib/components/PitchLine.svelte";
  import { Engine, type Analysis, type Candidate, type HumAnalysis } from "$lib/engine.ts";
  import { MicCapture } from "$lib/capture.ts";
  import { addNoise, pinkNoise } from "$lib/core/synth.ts";
  import { loadHistory, saveHistory, type HistoryItem } from "$lib/history.ts";
  import type { TrackInfo } from "$lib/store.ts";

  type Screen = "idle" | "listening" | "searching" | "found" | "possible" | "sample" | "humming" | "hummed";
  interface Sample { file: string; track: number; start: number; title: string; artist: string; licence: string }
  interface Found {
    track: TrackInfo;
    score: number;
    second: number;
    queryHashes: number;
    clipStart: number;
    clipSeconds: number;
    ms: number;
  }
  interface FpView {
    spec: ReturnType<NonNullable<Engine["songid"]>["spectrogram"]>;
    peaks: ReturnType<NonNullable<Engine["songid"]>["peaks"]>;
    hashes: Uint32Array;
    primary: number;
    matched: Uint32Array;
    best: Int32Array;
    second: Int32Array | null;
  }

  const LISTEN_WINDOW = 12;
  const LISTEN_LIMIT = 20;
  const HUM_MIN = 4;
  const HUM_LIMIT = 15;
  const engine = new Engine();

  let screen = $state<Screen>("idle");
  let engineReady = $state(false);
  let toast = $state({ text: "", progress: -1, visible: false });
  let tracksReady = $state(0);
  let totalTracks = $state(0);
  let levels = $state<number[]>([]);
  let elapsed = $state(0);
  let found = $state<Found | null>(null);
  let candidates = $state<Candidate[]>([]);
  let fp = $state<FpView | null>(null);
  let showFp = $state(false);
  let searchProgress = $state(0);
  let searchNote = $state("Checking the fingerprints.");
  let historyOpen = $state(false);
  let history = $state<HistoryItem[]>([]);
  let samples = $state<Sample[]>([]);
  let sampleIdx = $state(0);
  let snr = $state(5);
  let error = $state("");
  let humTrack = $state<Float32Array | null>(null);
  let humFrameRate = $state(43);
  let humResult = $state<HumAnalysis | null>(null);
  let humMatchView = $state(false);
  let humTimer = 0;
  let humSample = $state("");

  let mic: MicCapture | null = null;
  let timer = 0;
  let raf = 0;
  let startedAt = 0;
  let toastTimer = 0;

  function mb(n: number) {
    return `${(n / 1e6).toFixed(1)} MB`;
  }
  function fmt(s: number) {
    return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
  }
  function flash(text: string, ms = 2600) {
    toast = { text, progress: -1, visible: true };
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toast = { ...toast, visible: false }), ms);
  }

  onMount(() => {
    history = loadHistory();
    const go = () =>
      engine
        .start(base, (p, m) => {
          tracksReady = p.tracksReady;
          totalTracks = m?.tracks ?? 0;
          if (p.fromCache && p.shardsReady === p.shardCount) {
            flash(`${totalTracks.toLocaleString()} songs ready`, 1800);
          } else if (p.shardsReady < p.shardCount) {
            const frac = p.totalBytes ? p.loadedBytes / p.totalBytes : 0;
            const known = p.tracksReady ? `${p.tracksReady.toLocaleString()} songs ready · ` : "";
            toast = { text: `${known}getting songs ${mb(p.loadedBytes)} of ${mb(p.totalBytes)}`, progress: frac, visible: true };
          } else {
            flash(`All ${totalTracks.toLocaleString()} songs ready, saved for next time`);
          }
        })
        .then(() => (engineReady = true))
        .catch((e: Error) => {
          error = `humm couldn't load: ${e.message}`;
          toast = { text: "Couldn't load the song index", progress: -1, visible: true };
        });
    engine.firstShard.then(() => (engineReady = true));
    // Let the page paint and become interactive first.
    const idle = (window as unknown as { requestIdleCallback?: (f: () => void) => void }).requestIdleCallback;
    if (idle) idle(go);
    else setTimeout(go, 50);
    fetch(`${base}/samples/samples.json`)
      .then((r) => r.json())
      .then((s: Sample[]) => (samples = s))
      .catch(() => {});
    return () => void stopMic();
  });

  // ---- listening ----------------------------------------------------------

  async function startListening() {
    error = "";
    found = null;
    try {
      mic = await MicCapture.start(LISTEN_WINDOW + 3);
    } catch (e) {
      error = `humm couldn't open the microphone (${(e as Error).message}).`;
      return;
    }
    screen = "listening";
    levels = [];
    startedAt = performance.now();
    const meter = () => {
      if (!mic) return;
      levels = [...levels.slice(-40), mic.level()];
      elapsed = (performance.now() - startedAt) / 1000;
      raf = requestAnimationFrame(meter);
    };
    meter();
    const tick = () => {
      if (!mic) return;
      if (mic.seconds >= 3 && engine.songid && engine.shardsReady > 0) {
        const a = analyzeMic();
        if (a.confident) {
          void finish(a, true);
          return;
        }
      }
      if (elapsed >= LISTEN_LIMIT) {
        void stopAndSearch();
        return;
      }
      timer = window.setTimeout(tick, 700);
    };
    timer = window.setTimeout(tick, 1000);
  }

  function analyzeMic(): Analysis {
    const raw = mic!.snapshot();
    const keep = Math.min(raw.length, Math.floor(LISTEN_WINDOW * mic!.sampleRate));
    return engine.analyze(raw.subarray(raw.length - keep), mic!.sampleRate);
  }

  async function stopMic() {
    clearTimeout(timer);
    clearTimeout(humTimer);
    cancelAnimationFrame(raf);
    const m = mic;
    mic = null;
    if (m) await m.stop();
  }

  async function stopAndSearch() {
    if (!mic) return;
    const raw = mic.snapshot();
    const rate = mic.sampleRate;
    await stopMic();
    await search(raw.subarray(Math.max(0, raw.length - LISTEN_WINDOW * rate)), rate);
  }

  async function cancel() {
    await stopMic();
    screen = "idle";
  }

  // ---- searching and results -------------------------------------------------

  async function search(samples: Float32Array, rate: number) {
    screen = "searching";
    searchProgress = 0.15;
    searchNote = "Checking the fingerprints.";
    if (!engine.allLoaded) {
      searchNote = "Fetching the rest of the songs first.";
      const t = setInterval(() => (searchProgress = Math.min(0.9, 0.15 + (0.75 * tracksReady) / Math.max(1, totalTracks))), 150);
      await engine.ready;
      clearInterval(t);
    }
    searchProgress = 0.95;
    await new Promise((r) => requestAnimationFrame(r));
    const a = engine.analyze(samples, rate);
    searchProgress = 1;
    await new Promise((r) => setTimeout(r, 250));
    await finish(a, false);
  }

  async function finish(a: Analysis, live: boolean) {
    if (live) await stopMic();
    const s = engine.songid!;
    const r = a.result;
    const h = s.hashes();
    fp =
      r && r.track >= 0
        ? {
            spec: s.spectrogram(),
            peaks: s.peaks(),
            hashes: h.data,
            primary: h.primary,
            matched: a.confident ? s.matchedHashes() : new Uint32Array(),
            best: s.trackOffsets(r.track),
            second: r.secondTrack >= 0 ? s.trackOffsets(r.secondTrack) : null,
          }
        : null;
    showFp = false;
    if (r && a.confident) {
      const track = engine.tracks[r.track];
      found = {
        track,
        score: r.score,
        second: r.secondScore,
        queryHashes: r.queryHashes,
        clipStart: Math.max(0, r.offset * s.frameSeconds),
        clipSeconds: a.seconds,
        ms: a.ms,
      };
      history = [{ id: track.id, title: track.title, artist: track.artist, at: Date.now() }, ...history.filter((x) => x.id !== track.id)];
      saveHistory(history);
      screen = "found";
    } else {
      candidates = engine.candidates(r);
      screen = "possible";
    }
  }

  // ---- humming --------------------------------------------------------------------

  function ensureMelody(): Promise<void> {
    return engine
      .loadMelody(base, (loaded, total, fromCache) => {
        if (loaded < total) toast = { text: `Getting melodies ${mb(loaded)} of ${mb(total)}`, progress: loaded / total, visible: true };
        else {
          flash(fromCache ? "Melodies ready" : "Melodies ready, saved for next time", 1800);
        }
      })
      .catch((e: Error) => {
        error = `humm couldn't load the melodies: ${e.message}`;
        throw e;
      });
  }

  async function startHumming() {
    error = "";
    humSample = "";
    humResult = null;
    void ensureMelody().catch(() => {});
    try {
      mic = await MicCapture.start(HUM_LIMIT + 2);
    } catch (e) {
      error = `humm couldn't open the microphone (${(e as Error).message}).`;
      return;
    }
    screen = "humming";
    humTrack = null;
    startedAt = performance.now();
    const clock = () => {
      if (!mic) return;
      elapsed = (performance.now() - startedAt) / 1000;
      raf = requestAnimationFrame(clock);
    };
    clock();
    const tick = () => {
      if (!mic) return;
      if (engine.songid && mic.seconds > 0.5) {
        const m = engine.pitch(mic.snapshot(), mic.sampleRate);
        humTrack = m.track;
        humFrameRate = m.frameRate;
      }
      if (elapsed >= HUM_LIMIT) {
        void finishHum();
        return;
      }
      humTimer = window.setTimeout(tick, 400);
    };
    humTimer = window.setTimeout(tick, 600);
  }

  async function finishHum() {
    if (!mic) return;
    const raw = mic.snapshot();
    const rate = mic.sampleRate;
    await stopMic();
    await searchHum(raw, rate);
  }

  async function searchHum(samples: Float32Array, rate: number) {
    screen = "searching";
    searchNote = "Matching the melody.";
    searchProgress = 0.2;
    try {
      await engine.firstShard;
      if (!engine.melodyReady) {
        searchNote = "Getting the melodies first.";
        await ensureMelody();
      }
    } catch {
      screen = "idle";
      return;
    }
    searchProgress = 0.9;
    await new Promise((r) => requestAnimationFrame(r));
    const a = engine.hum(samples, rate);
    searchProgress = 1;
    await new Promise((r) => setTimeout(r, 250));
    humResult = a;
    humMatchView = false;
    if (a.confident && a.guesses[0]) {
      const t = a.guesses[0].info;
      history = [{ id: t.id, title: t.title, artist: t.artist, at: Date.now() }, ...history.filter((x) => x.id !== t.id)];
      saveHistory(history);
    }
    screen = "hummed";
  }

  async function runHummedSample() {
    const smp = samples[sampleIdx];
    if (!smp) return;
    error = "";
    try {
      await engine.firstShard;
      if (!engine.melodyReady) {
        screen = "searching";
        searchNote = "Getting the melodies first.";
        searchProgress = 0.2;
        await ensureMelody();
      }
      humSample = smp.title;
      let x = engine.hummedSample(smp.track);
      if (!x.length) throw new Error("no melody stored for this song");
      if (snr < 25) x = addNoise(x, pinkNoise(x.length, (Math.random() * 1e9) | 0), snr);
      await searchHum(x, engine.songid!.sampleRate);
    } catch (e) {
      error = `Couldn't hum that sample (${(e as Error).message}).`;
      screen = "sample";
    }
  }

  const top = $derived(humResult?.guesses[0]);

  function semitones(t: number): string {
    const n = Math.round(Math.abs(t));
    if (n === 0) return "in the song's key";
    return `${n} semitone${n === 1 ? "" : "s"} ${t > 0 ? "above" : "below"} the song`;
  }

  // ---- samples -------------------------------------------------------------------

  async function runSample() {
    const smp = samples[sampleIdx];
    if (!smp) return;
    error = "";
    try {
      const data = await (await fetch(`${base}/samples/${smp.file}`)).arrayBuffer();
      const ctx = new AudioContext();
      const buf = await ctx.decodeAudioData(data);
      void ctx.close();
      let x = engine.songid!.resample(buf.getChannelData(0), buf.sampleRate);
      if (snr < 25) x = addNoise(x, pinkNoise(x.length, (Math.random() * 1e9) | 0), snr);
      await search(x, engine.songid!.sampleRate);
    } catch (e) {
      error = `Couldn't play that sample (${(e as Error).message}).`;
      screen = "sample";
    }
  }

  function strength(c: Candidate, i: number): string {
    if (i === 0 && candidates.length > 1 && c.score >= 2 * candidates[1].score) return "Close";
    return c.score >= 10 ? "Some overlap" : "Faint";
  }

  const clipBars = $derived.by(() => {
    if (!found) return [];
    const n = 56;
    const clipLen = 30;
    const a = found.clipStart / clipLen;
    const b = Math.min(1, (found.clipStart + found.clipSeconds) / clipLen);
    let seed = found.track.id;
    return Array.from({ length: n }, (_, i) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const h = 0.25 + 0.75 * ((seed % 1000) / 1000) * (0.6 + 0.4 * Math.sin(i / 3));
      return { h, on: i / n >= a && i / n <= b };
    });
  });
</script>

<svelte:head>
  <title>humm · what's that song?</title>
  <meta name="description" content="humm names a song from a few seconds of audio. Fingerprinting and search run in your browser, in Zig compiled to WebAssembly." />
  <link rel="canonical" href="https://humm-addo.vercel.app/" />
  <meta property="og:title" content="humm · what's that song?" />
  <meta property="og:description" content="Song recognition that runs entirely in your browser: peak-pair fingerprints in Zig and WebAssembly, 4,000 Creative Commons songs." />
  <meta property="og:url" content="https://humm-addo.vercel.app/" />
  <meta property="og:type" content="website" />
</svelte:head>

<div class="app">
  <header class="top">
    <Logo />
    <button class="pill" onclick={() => (historyOpen = true)}><Icon name="history" size={15} /> History</button>
  </header>

  <main>
    {#if screen === "idle"}
      <section class="screen">
        <h1>What’s that song?</h1>
        <p class="sub">Play a song near your mic.</p>
        <Wave />
        <button class="cta" onclick={startListening}><Icon name="mic" size={18} /> Start listening</button>
        <div class="alts">
          <button class="link" onclick={startHumming}><Icon name="hum" size={16} /> Hum a tune <small>beta</small></button>
          <button class="link" onclick={() => (screen = "sample")}><Icon name="note" size={16} /> Try a sample</button>
        </div>
      </section>
    {:else if screen === "humming"}
      <section class="screen">
        <h1>Hum the tune…</h1>
        <p class="sub">Hum or sing 10 to 15 seconds of the melody, in any key.</p>
        <div class="pitch"><PitchLine track={humTrack} frameRate={humFrameRate} seconds={HUM_LIMIT} /></div>
        <p class="timer"><i></i>{fmt(elapsed)} of {fmt(HUM_LIMIT)}</p>
        <button class="cta" onclick={finishHum} disabled={elapsed < HUM_MIN}><Icon name="search" size={17} /> Find it</button>
        <button class="link" onclick={cancel}><Icon name="x" size={15} /> Cancel</button>
      </section>
    {:else if screen === "hummed" && humResult}
      <section class="screen found">
        {#if humResult.confident && top}
          <p class="kicker"><Icon name="hum" size={16} /> Sounds like</p>
          {#if humSample}<p class="meta note">You searched with a computer-hummed sample of “{humSample}”.</p>{/if}
          <Artwork seed={top.info.id} size={200} />
          <h2 class="title">{top.info.title || "Untitled"}</h2>
          <p class="artist">{top.info.artist}</p>
          <p class="meta">From {fmt(Math.max(0, top.start))} in the song · you hummed {semitones(top.transpose)} · found in {Math.round(humResult.ms)} ms</p>
          <p class="meta">
            {top.info.genre ? `${top.info.genre} · ` : ""}<a href={top.info.licenceUrl} target="_blank" rel="noopener">{top.info.licence}</a> · Free Music Archive
          </p>
          <button class="link" onclick={() => (humMatchView = !humMatchView)}>{humMatchView ? "Hide" : "See"} how it matched</button>
          {#if humMatchView}
            <div class="pitch">
              <PitchLine contour={humResult.melody.contour} reference={engine.trackContour(top.track)} start={top.start} scale={top.scale} transpose={top.transpose} seconds={humResult.melody.contour.length / 10} />
              <p class="legend"><i class="q"></i> your hum <i class="r"></i> the song's melody, moved to your key and tempo</p>
            </div>
          {/if}
          {#if humResult.guesses.length > 1}
            <p class="others">Other guesses</p>
            <ul class="list small">
              {#each humResult.guesses.slice(1, 4) as g}
                <li><Artwork seed={g.info.id} size={44} /><div><strong>{g.info.title || "Untitled"}</strong><span>{g.info.artist}</span></div><em>from {fmt(Math.max(0, g.start))}</em></li>
              {/each}
            </ul>
          {/if}
        {:else if top}
          <h1>Best guesses</h1>
          <p class="sub">Not a clear match. Humming search is new, so the song may be one of these, or not in humm at all.</p>
          {#if humSample}<p class="meta note">You searched with a computer-hummed sample of “{humSample}”.</p>{/if}
          <ul class="list">
            {#each humResult.guesses as g, i}
              <li>
                <Artwork seed={g.info.id} size={60} />
                <div><strong>{g.info.title || "Untitled"}</strong><span>{g.info.artist}</span></div>
                <em class={{ top: i === 0 }}>from {fmt(Math.max(0, g.start))}</em>
              </li>
            {/each}
          </ul>
        {:else}
          <h1>No tune heard</h1>
          <p class="sub">humm couldn't hear a melody. Try humming louder, closer to the mic, for 10 seconds or more.</p>
        {/if}
        <button class="link" onclick={startHumming}><Icon name="again" size={15} /> Hum again</button>
        <button class="link" onclick={() => (screen = "idle")}>Back to start</button>
      </section>
    {:else if screen === "listening"}
      <section class="screen">
        <h1>Listening…</h1>
        <p class="sub">{engineReady ? "Keep going for a few more seconds." : "Keep it playing. Songs are still loading."}</p>
        <Wave {levels} />
        <p class="timer"><i></i>{fmt(elapsed)}</p>
        <button class="cta" onclick={stopAndSearch}><Icon name="stop" size={16} /> Stop and search</button>
        <button class="link" onclick={cancel}><Icon name="x" size={15} /> Cancel</button>
      </section>
    {:else if screen === "searching"}
      <section class="screen">
        <h1>Searching…</h1>
        <p class="sub">{searchNote}</p>
        <Wave progress={searchProgress} />
        <button class="ghost" onclick={() => (screen = "idle")}>Cancel</button>
      </section>
    {:else if screen === "found" && found}
      <section class="screen found">
        <p class="kicker"><Icon name="bars" size={16} /> Song found</p>
        <Artwork seed={found.track.id} size={232} />
        <h2 class="title">{found.track.title || "Untitled"}</h2>
        <p class="artist">{found.track.artist}</p>
        <div class="where" aria-label="Where your clip falls in the indexed 30 seconds">
          <span>{fmt(found.clipStart)}</span>
          <div class="bars">
            {#each clipBars as b}<i class={{ on: b.on }} style="height: {b.h * 28}px"></i>{/each}
          </div>
          <span>0:30</span>
        </div>
        <p class="meta">
          {found.score} hashes line up at one offset (next best song: {found.second}) · found in {Math.round(found.ms)} ms
        </p>
        <p class="meta">
          {found.track.genre ? `${found.track.genre} · ` : ""}<a href={found.track.licenceUrl} target="_blank" rel="noopener">{found.track.licence}</a> · Free Music Archive
        </p>
        {#if fp}
          <button class="link" onclick={() => (showFp = !showFp)}>{showFp ? "Hide" : "See"} how it matched</button>
          {#if showFp}<Fingerprint {...fp} frameSeconds={engine.songid!.frameSeconds} />{/if}
        {/if}
        <button class="link" onclick={() => (screen = "idle")}><Icon name="again" size={15} /> Find another song</button>
      </section>
    {:else if screen === "possible"}
      <section class="screen">
        {#if candidates.length}
          <h1>Possible matches</h1>
          <p class="sub">Not a clear match. These came closest.</p>
          <ul class="list">
            {#each candidates as c, i}
              <li>
                <Artwork seed={c.track.id} size={60} />
                <div><strong>{c.track.title || "Untitled"}</strong><span>{c.track.artist}</span></div>
                <em class={{ top: i === 0 }}>{strength(c, i)} · {c.score}</em>
              </li>
            {/each}
          </ul>
        {:else}
          <h1>No match</h1>
          <p class="sub">humm didn't hear anything it knows. Try playing it louder or closer.</p>
        {/if}
        <button class="link" onclick={() => (screen = "idle")}><Icon name="again" size={15} /> Try again</button>
      </section>
    {:else if screen === "sample"}
      <section class="screen">
        <h1>Try a sample</h1>
        <p class="sub">No speaker nearby? Pick a clip and add some background noise.</p>
        <div class="samples" role="radiogroup" aria-label="Sample clip">
          {#each samples as s, i}
            <button role="radio" aria-checked={sampleIdx === i} class={{ sel: sampleIdx === i }} onclick={() => (sampleIdx = i)}>
              <Artwork seed={engine.tracks[s.track]?.id ?? s.track} size={40} />
              <span><strong>{s.title}</strong><small>{s.artist}</small></span>
            </button>
          {/each}
        </div>
        <label class="noise">
          <span>Background noise</span>
          <input type="range" min="-10" max="25" step="5" bind:value={snr} />
          <output>{snr >= 25 ? "none" : `${snr} dB SNR`}</output>
        </label>
        <button class="cta" onclick={runSample} disabled={!engineReady || !samples.length}><Icon name="search" size={17} /> Find song</button>
        <div class="alts">
          <button class="link" onclick={runHummedSample} disabled={!engineReady || !samples.length}><Icon name="hum" size={15} /> Hum it instead</button>
          <button class="link" onclick={startListening}><Icon name="mic" size={15} /> Use microphone</button>
        </div>
      </section>
    {/if}
    {#if error}<p class="error" role="alert">{error}</p>{/if}
  </main>

  <footer>
    humm names recordings and, in beta, hummed tunes. 4,000 Creative Commons songs from the Free Music Archive, fingerprinted in Zig and WebAssembly on your device.
    <a href="https://github.com/Addonay/song-id"><Icon name="github" size={13} /> Source and accuracy study</a>
  </footer>
</div>

<History bind:open={historyOpen} items={history} onclear={() => { history = []; saveHistory([]); }} />
<Toast {...toast} />

<style>
  .app { min-height: 100dvh; display: flex; flex-direction: column; }
  .top { display: flex; justify-content: space-between; align-items: center; padding: 20px clamp(18px, 4vw, 48px); }
  .pill { display: inline-flex; align-items: center; gap: 7px; padding: 8px 15px; border: 1px solid var(--line); border-radius: 999px; font-size: 14px; font-weight: 500; }
  .pill:hover { background: var(--soft); }
  main { flex: 1; display: flex; flex-direction: column; justify-content: center; padding: 12px 18px 40px; }
  .screen { display: flex; flex-direction: column; align-items: center; text-align: center; gap: 0; }
  h1 { font-size: clamp(38px, 6.4vw, 60px); line-height: 1.05; letter-spacing: -0.045em; margin: 0; font-weight: 700; }
  .sub { color: var(--muted); font-size: 17px; margin: 14px 0 30px; }
  .cta {
    margin-top: 34px; display: inline-flex; align-items: center; gap: 10px; background: var(--button); color: #fff;
    padding: 16px 28px; border-radius: 999px; font-size: 17px; font-weight: 600; box-shadow: 0 10px 24px -12px rgba(17, 21, 43, 0.6);
    transition: transform 0.12s, box-shadow 0.12s;
  }
  .cta:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 14px 28px -12px rgba(17, 21, 43, 0.6); }
  .ghost { margin-top: 30px; padding: 12px 24px; border: 1px solid var(--line); border-radius: 999px; font-weight: 500; }
  .link { margin-top: 18px; display: inline-flex; align-items: center; gap: 7px; font-size: 15px; font-weight: 500; color: #2b3045; padding: 6px 10px; border-radius: 8px; }
  .link:hover { background: var(--soft); }
  .timer { margin: 14px 0 0; color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; display: inline-flex; align-items: center; gap: 7px; }
  .timer i { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); animation: blink 1s infinite; }
  @keyframes blink { 50% { opacity: 0.3; } }
  .kicker { display: inline-flex; align-items: center; gap: 8px; color: var(--accent); font-weight: 600; margin: 0 0 22px; }
  .title { font-size: clamp(30px, 5vw, 44px); letter-spacing: -0.04em; margin: 26px 0 4px; font-weight: 700; }
  .artist { color: var(--muted); font-size: 18px; margin: 0 0 20px; }
  .where { display: flex; align-items: center; gap: 14px; color: var(--muted); font-size: 14px; font-variant-numeric: tabular-nums; }
  .bars { display: flex; align-items: center; gap: 2px; height: 32px; }
  .bars i { width: 3px; border-radius: 3px; background: #d7defa; }
  .bars i.on { background: var(--accent); }
  .meta { color: var(--muted); font-size: 14px; margin: 10px 0 0; }
  .meta a { color: var(--accent); text-decoration: none; }
  .list { list-style: none; padding: 0; margin: 6px 0 0; width: min(560px, 100%); text-align: left; }
  .list li { display: flex; align-items: center; gap: 16px; padding: 14px 0; border-bottom: 1px solid var(--line); }
  .list li:last-child { border-bottom: 0; }
  .list div { display: flex; flex-direction: column; flex: 1; min-width: 0; }
  .list strong { font-size: 18px; font-weight: 600; letter-spacing: -0.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .list span { color: var(--muted); font-size: 14px; }
  .list em { font-style: normal; color: var(--muted); font-size: 14px; white-space: nowrap; }
  .list em.top { color: var(--accent); font-weight: 600; }
  .samples { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; width: min(720px, 100%); }
  .samples button { display: flex; align-items: center; gap: 12px; padding: 10px; border: 1px solid var(--line); border-radius: 14px; text-align: left; transition: border-color 0.15s, background 0.15s; }
  .samples button:hover { background: var(--soft); }
  .samples button.sel { border-color: var(--accent); background: #f2f4ff; box-shadow: 0 0 0 3px #e2e7ff; }
  .samples span { display: flex; flex-direction: column; min-width: 0; }
  .samples strong { font-weight: 600; font-size: 15px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .samples small { color: var(--muted); font-size: 13px; }
  .noise { margin-top: 26px; display: flex; align-items: center; gap: 14px; color: var(--muted); font-size: 14px; }
  .noise input { accent-color: var(--accent); width: 180px; }
  .noise output { min-width: 84px; color: var(--ink); font-variant-numeric: tabular-nums; text-align: left; }
  .alts { display: flex; flex-wrap: wrap; justify-content: center; gap: 4px 14px; margin-top: 4px; }
  .link small { font-size: 11px; font-weight: 600; color: var(--accent); background: #eef1ff; padding: 2px 6px; border-radius: 999px; letter-spacing: 0.02em; }
  .link:disabled { opacity: 0.5; }
  .pitch { width: min(560px, 100%); margin: 6px 0 4px; }
  .legend { display: flex; align-items: center; justify-content: center; gap: 8px; color: var(--muted); font-size: 13px; margin: 8px 0 0; }
  .legend i { display: inline-block; width: 16px; height: 4px; border-radius: 4px; }
  .legend i.q { background: var(--accent); }
  .legend i.r { background: #c9cede; height: 6px; margin-left: 10px; }
  .note { margin: -12px 0 18px; }
  .others { color: var(--muted); font-size: 14px; font-weight: 600; margin: 26px 0 0; }
  .list.small li { padding: 10px 0; }
  .list.small strong { font-size: 16px; }
  .error { color: #b42318; text-align: center; margin-top: 20px; }
  footer { text-align: center; color: var(--muted); font-size: 13px; padding: 0 18px 26px; line-height: 1.6; }
  footer a { display: inline-flex; align-items: center; gap: 5px; color: var(--ink); margin-left: 6px; vertical-align: baseline; }
  @media (max-width: 560px) { .sub { font-size: 16px; } .cta { padding: 15px 24px; } }
</style>

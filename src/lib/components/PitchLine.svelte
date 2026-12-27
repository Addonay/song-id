<script lang="ts">
  // The pitch of a hum as a line over time, optionally over the matched
  // song's melody (shifted to the hum's key and stretched to its tempo).

  let {
    track = null,
    frameRate = 43,
    contour = null,
    reference = null,
    start = 0,
    scale = 1,
    transpose = 0,
    seconds = 15,
    height = 150,
  }: {
    track?: Float32Array | null;
    frameRate?: number;
    /** Query contour at 10 per second, fifths of a semitone, 255 = none. */
    contour?: Uint8Array | null;
    /** Song contour, same units. */
    reference?: Uint8Array | null;
    start?: number;
    scale?: number;
    transpose?: number;
    seconds?: number;
    height?: number;
  } = $props();

  let canvas: HTMLCanvasElement;

  $effect(() => {
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    canvas.width = w * dpr;
    canvas.height = height * dpr;
    const g = canvas.getContext("2d")!;
    g.scale(dpr, dpr);
    g.clearRect(0, 0, w, height);
    // Gather points as (seconds, semitones).
    const q: [number, number][] = [];
    const r: [number, number][] = [];
    if (track) for (let i = 0; i < track.length; i++) if (track[i] > 0) q.push([i / frameRate, track[i]]);
    if (contour) {
      for (let i = 0; i < contour.length; i++) {
        if (contour[i] !== 255) q.push([(i + 0.5) / 10, contour[i] / 5]);
        if (reference) {
          const p = Math.floor(start * 10 + (i + 0.5) * scale);
          if (p >= 0 && p < reference.length && reference[p] !== 255) r.push([(i + 0.5) / 10, reference[p] / 5 + transpose]);
        }
      }
    }
    const all = [...q, ...r];
    // Faint guide lines.
    g.strokeStyle = "#eef0f6";
    g.lineWidth = 1;
    for (let k = 1; k < 4; k++) {
      g.beginPath();
      g.moveTo(0, (k * height) / 4);
      g.lineTo(w, (k * height) / 4);
      g.stroke();
    }
    if (!all.length) return;
    const span = Math.max(seconds, ...all.map((p) => p[0]));
    const ys = all.map((p) => p[1]).sort((a, b) => a - b);
    const mid = ys[ys.length >> 1];
    const lo = Math.min(ys[0], mid - 6) - 1;
    const hi = Math.max(ys[ys.length - 1], mid + 6) + 1;
    const X = (t: number) => (t / span) * w;
    const Y = (m: number) => height - ((m - lo) / (hi - lo)) * height;
    const line = (pts: [number, number][], color: string, width: number, gap: number) => {
      g.strokeStyle = color;
      g.lineWidth = width;
      g.lineCap = "round";
      g.lineJoin = "round";
      g.beginPath();
      let prev = -1;
      for (const [t, m] of pts) {
        if (prev < 0 || t - prev > gap) g.moveTo(X(t), Y(m));
        else g.lineTo(X(t), Y(m));
        prev = t;
      }
      g.stroke();
    };
    if (r.length) line(r, "#c9cede", 6, 0.15);
    line(q, "#3352ff", 3, track ? 0.08 : 0.15);
  });
</script>

<canvas bind:this={canvas} style="height: {height}px" aria-label="Pitch of your hum over time"></canvas>

<style>
  canvas { width: min(560px, 100%); display: block; }
</style>

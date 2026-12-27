<script lang="ts">
  import type { Peak, Spectrogram } from "$lib/core/songid.ts";
  import { drawHistogram, drawSpectrogram } from "$lib/view.ts";

  let {
    spec,
    peaks,
    hashes,
    primary,
    matched,
    best,
    second,
    frameSeconds,
  }: {
    spec: Spectrogram;
    peaks: Peak[];
    hashes: Uint32Array;
    primary: number;
    matched: Uint32Array;
    best: Int32Array;
    second: Int32Array | null;
    frameSeconds: number;
  } = $props();

  let specCanvas: HTMLCanvasElement;
  let histCanvas: HTMLCanvasElement;
  $effect(() => {
    drawSpectrogram(specCanvas, spec, { peaks, hashes, primary, matched, maxBin: 465 });
    drawHistogram(histCanvas, best, second, frameSeconds);
  });
</script>

<div class="fp">
  <canvas bind:this={specCanvas} class="spec" aria-label="Spectrogram with constellation peaks and the matched peak pairs"></canvas>
  <p>Spectrogram of what humm heard, up to 5 kHz. Dots are peaks; lines are peak pairs whose hashes line up with the song.</p>
  <canvas bind:this={histCanvas} class="hist" aria-label="Votes for each time offset, for the match and the runner-up"></canvas>
  <p>Each matching hash votes for where in the song your clip starts. The match (blue) piles its votes on one offset; the runner-up (grey) scatters.</p>
</div>

<style>
  .fp { width: min(640px, 100%); margin: 0 auto; text-align: left; }
  canvas { display: block; width: 100%; border-radius: 12px; }
  .spec { height: 200px; background: #08080f; }
  .hist { height: 120px; margin-top: 14px; }
  p { color: var(--muted); font-size: 13px; margin: 6px 2px 0; }
</style>

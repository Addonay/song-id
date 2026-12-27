<script lang="ts">
  // The symmetrical bar waveform from the design. `levels` (0..1, newest
  // last) drives it live; without levels it shows a resting shape.
  let {
    levels = [],
    progress = -1,
    count = 69,
    height = 140,
  }: { levels?: number[]; progress?: number; count?: number; height?: number } = $props();

  const resting = $derived(Array.from({ length: count }, (_, i) => {
    const x = (i - (count - 1) / 2) / ((count - 1) / 2); // -1..1
    const env = Math.exp(-3.2 * x * x);
    const wobble = 0.55 + 0.45 * Math.abs(Math.sin(i * 1.7) * Math.cos(i * 0.63));
    return env * wobble;
  }));

  const bars = $derived.by(() => {
    if (!levels.length) return resting;
    return resting.map((base, i) => {
      const x = (i - (count - 1) / 2) / ((count - 1) / 2);
      const env = Math.exp(-3.2 * x * x);
      const lv = levels[Math.max(0, levels.length - 1 - Math.round(Math.abs(x) * 24))] ?? 0;
      return Math.min(1, 0.12 * env + env * Math.min(1, lv * 6) * (0.55 + 0.45 * base / Math.max(env, 1e-3)));
    });
  });

  function color(i: number, h: number): string {
    if (progress >= 0 && i / count > progress) return "#e3e8fb";
    const x = Math.abs((i - (count - 1) / 2) / ((count - 1) / 2));
    if (h < 0.06) return "var(--accent-3)";
    return x < 0.35 ? "var(--accent)" : x < 0.6 ? "#5f79ff" : "var(--accent-2)";
  }
</script>

<div class="wave" style="height: {height}px" aria-hidden="true">
  {#each bars as h, i}
    <span style="height: {Math.max(4, h * height)}px; background: {color(i, h)}"></span>
  {/each}
  {#if progress >= 0}
    <i class="cursor" style="left: {progress * 100}%"></i>
  {/if}
</div>

<style>
  .wave { position: relative; display: flex; align-items: center; justify-content: center; gap: 3px; width: fit-content; max-width: 100%; margin: 0 auto; }
  span { display: block; width: 4px; border-radius: 4px; transition: height 0.12s ease-out, background 0.2s; flex: none; }
  .cursor { position: absolute; top: 2px; bottom: 2px; width: 2px; background: var(--accent); border-radius: 2px; transition: left 0.15s linear; }
  .cursor::before, .cursor::after { content: ""; position: absolute; left: -3px; width: 8px; height: 8px; border-radius: 50%; background: var(--accent); }
  .cursor::before { top: -4px; }
  .cursor::after { bottom: -4px; }
  @media (max-width: 560px) { span { width: 3px; } .wave { gap: 2px; } }
</style>

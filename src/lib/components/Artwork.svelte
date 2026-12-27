<script lang="ts">
  // Generated cover art: the dataset has no album images, so each track gets
  // a small landscape whose colours and shapes come from its id.
  let { seed, size = 230 }: { seed: number; size?: number } = $props();

  function rng(s: number) {
    let a = s >>> 0 || 1;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = Math.imul(a ^ (a >>> 15), a | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // Curated palettes in the spirit of the design's covers: sky top, sky
  // bottom, sun, far hills, near hills.
  const PALETTES = [
    ["#1d3fd6", "#6f8dff", "#ffe4a3", "#2a3fa8", "#1b2a7a"],
    ["#ff7a59", "#ffc08a", "#fff1c9", "#b8475a", "#6e2747"],
    ["#0f5257", "#3c9a8f", "#e9f7c4", "#1f6f67", "#0b3b3e"],
    ["#4a2c82", "#c06bbf", "#ffd6a0", "#6b3a8e", "#3a1f5c"],
    ["#0b1d3a", "#2f4f8f", "#f5f1d0", "#1c3366", "#0a1630"],
    ["#e35d3a", "#f6a44c", "#ffe7a8", "#8f3b2a", "#4d1f1a"],
    ["#2b6fd6", "#8fd3ff", "#ffffff", "#2a5aa8", "#123f80"],
    ["#5c1a3a", "#d9466f", "#ffb8a0", "#7d2448", "#40102a"],
  ];
  const art = $derived.by(() => {
    const r = rng(seed * 2654435761);
    const [skyTop, skyBottom, sun, far, near] = PALETTES[Math.floor(r() * PALETTES.length)];
    const sunX = 28 + r() * 44, sunY = 36 + r() * 16, sunR = 13 + r() * 9;
    const hills = [far, near].map((fill, k) => {
      const y = 60 + k * 10 + r() * 5;
      const pts = [`0,${(y + r() * 8).toFixed(1)}`];
      for (let x = 25; x <= 100; x += 25) pts.push(`${x},${(y + (r() - 0.5) * 12).toFixed(1)}`);
      return { d: `M${pts.join(" L")} L100,100 L0,100 Z`, fill };
    });
    return { sky: [skyTop, skyBottom], sun, sunX, sunY, sunR, hills, id: `g${seed}` };
  });
</script>

<svg class="art" width={size} height={size} viewBox="0 0 100 100" role="img" aria-label="Generated cover art">
  <defs>
    <linearGradient id={art.id} x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color={art.sky[0]} />
      <stop offset="1" stop-color={art.sky[1]} />
    </linearGradient>
  </defs>
  <rect width="100" height="100" fill="url(#{art.id})" />
  <circle cx={art.sunX} cy={art.sunY} r={art.sunR} fill={art.sun} />
  {#each art.hills as h}<path d={h.d} fill={h.fill} />{/each}
</svg>

<style>
  .art { display: block; border-radius: 14%; box-shadow: 0 18px 40px -18px rgba(25, 40, 120, 0.55); flex: none; }
</style>

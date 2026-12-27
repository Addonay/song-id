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
  const art = $derived.by(() => {
    const r = rng(seed * 2654435761);
    const hue = Math.floor(r() * 360);
    const sky = [`hsl(${hue} 70% 42%)`, `hsl(${(hue + 25) % 360} 75% 62%)`];
    const sun = `hsl(${(hue + 180) % 360} 90% 78%)`;
    const sunX = 30 + r() * 40, sunY = 34 + r() * 18, sunR = 14 + r() * 10;
    const hills = Array.from({ length: 2 }, (_, k) => {
      const y = 58 + k * 9 + r() * 6;
      const pts = [`0,${y + r() * 8}`];
      for (let x = 20; x <= 100; x += 20) pts.push(`${x},${y + (r() - 0.5) * 14}`);
      return { d: `M${pts.join(" L")} L100,100 L0,100 Z`, fill: `hsl(${(hue + 210 + k * 12) % 360} ${50 + k * 10}% ${26 + k * 8}%)` };
    });
    return { sky, sun, sunX, sunY, sunR, hills, id: `g${seed}` };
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

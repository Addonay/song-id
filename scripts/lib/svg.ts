// Minimal SVG line chart, readable on GitHub in light and dark themes.

export interface Series {
  name: string;
  values: number[];
}

const COLORS = ["#0f766e", "#d97706", "#7c3aed", "#dc2626"];

export function lineChart(o: { title: string; xLabels: string[]; xTitle: string; yTitle: string; series: Series[] }): string {
  const W = 560, H = 340, L = 58, R = 140, T = 40, B = 56;
  const pw = W - L - R, ph = H - T - B;
  const x = (i: number) => L + (i / (o.xLabels.length - 1)) * pw;
  const y = (v: number) => T + ph - (v / 100) * ph;
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="12">`);
  parts.push(`<rect width="${W}" height="${H}" rx="10" fill="#ffffff"/>`);
  parts.push(`<text x="${L}" y="24" font-size="15" font-weight="600" fill="#111827">${esc(o.title)}</text>`);
  for (const v of [0, 25, 50, 75, 100]) {
    parts.push(`<line x1="${L}" x2="${L + pw}" y1="${y(v)}" y2="${y(v)}" stroke="#e5e7eb"/>`);
    parts.push(`<text x="${L - 8}" y="${y(v) + 4}" text-anchor="end" fill="#6b7280">${v}</text>`);
  }
  o.xLabels.forEach((lab, i) => {
    parts.push(`<text x="${x(i)}" y="${T + ph + 18}" text-anchor="middle" fill="#6b7280">${esc(lab)}</text>`);
  });
  parts.push(`<text x="${L + pw / 2}" y="${H - 14}" text-anchor="middle" fill="#374151">${esc(o.xTitle)}</text>`);
  parts.push(`<text transform="translate(16 ${T + ph / 2}) rotate(-90)" text-anchor="middle" fill="#374151">${esc(o.yTitle)}</text>`);
  o.series.forEach((s, k) => {
    const c = COLORS[k % COLORS.length];
    const pts = s.values.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
    parts.push(`<polyline points="${pts}" fill="none" stroke="${c}" stroke-width="2.5" stroke-linejoin="round"/>`);
    s.values.forEach((v, i) => parts.push(`<circle cx="${x(i).toFixed(1)}" cy="${y(v).toFixed(1)}" r="3.2" fill="${c}"/>`));
    const ly = T + 14 + k * 22;
    parts.push(`<line x1="${L + pw + 18}" x2="${L + pw + 40}" y1="${ly}" y2="${ly}" stroke="${c}" stroke-width="2.5"/>`);
    parts.push(`<text x="${L + pw + 46}" y="${ly + 4}" fill="#111827">${esc(s.name)}</text>`);
  });
  parts.push(`</svg>\n`);
  return parts.join("\n");
}

// Which Free Music Archive licences allow us to fingerprint a track and
// show its title and artist, and how to cite them.

export interface Licence {
  code: string; // e.g. "CC BY-NC-SA 3.0"
  url: string;
}

/**
 * Returns the licence if the track may be indexed, or null.
 *
 * Kept: Creative Commons licences without "No Derivatives", CC0, Public
 * Domain (and the Public Domain Mark), and the Free Art Licence.
 * Dropped: any "No Derivatives" variant (including FMA's "Music Sharing"
 * label for BY-NC-ND), the retired Sampling Plus licences, and tracks with
 * no licence recorded. A fingerprint is arguably not a derivative work at
 * all, but staying clear of ND costs little.
 */
export function classifyLicence(raw: string): Licence | null {
  const s = raw.trim();
  const l = s.toLowerCase();
  if (!s) return null;
  if (l.includes("sampling plus")) return null;
  if (l.includes("music sharing")) return null;
  if (/no ?deriv/.test(l)) return null;
  if (l.startsWith("cc0")) return { code: "CC0 1.0", url: "https://creativecommons.org/publicdomain/zero/1.0/" };
  if (l.startsWith("public domain mark")) return { code: "Public Domain Mark 1.0", url: "https://creativecommons.org/publicdomain/mark/1.0/" };
  if (l === "public domain") return { code: "Public Domain", url: "https://creativecommons.org/publicdomain/mark/1.0/" };
  if (l === "art libre") return { code: "Free Art Licence", url: "https://artlibre.org/licence/lal/en/" };
  if (!l.includes("attribution")) return null;
  const nc = /non-?commercial/.test(l);
  const sa = /share ?alike/.test(l);
  const parts = ["by", nc ? "nc" : "", sa ? "sa" : ""].filter(Boolean);
  const version = s.match(/(\d\.\d)/)?.[1] ?? "4.0";
  const code = `CC ${parts.join("-").toUpperCase()} ${version}`;
  return { code, url: `https://creativecommons.org/licenses/${parts.join("-")}/${version}/` };
}

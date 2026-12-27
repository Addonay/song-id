// Decode any audio file to mono float32 at a given rate with ffmpeg.
import { spawn } from "node:child_process";

export function decodeAudio(path: string, sampleRate: number, opts: { offset?: number; duration?: number } = {}): Promise<Float32Array> {
  return new Promise((resolve, reject) => {
    const args = ["-v", "error", "-nostdin"];
    if (opts.offset) args.push("-ss", String(opts.offset));
    args.push("-i", path);
    if (opts.duration) args.push("-t", String(opts.duration));
    args.push("-ac", "1", "-ar", String(sampleRate), "-f", "f32le", "-");
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    let err = "";
    p.stdout.on("data", (c: Buffer) => chunks.push(c));
    p.stderr.on("data", (c: Buffer) => (err += c.toString()));
    p.on("error", reject);
    p.on("close", (code) => {
      const buf = Buffer.concat(chunks);
      if (code !== 0 && buf.length === 0) return reject(new Error(`ffmpeg failed on ${path}: ${err.trim()}`));
      const out = new Float32Array(buf.length >> 2);
      new Uint8Array(out.buffer).set(buf.subarray(0, out.length * 4));
      resolve(out);
    });
  });
}

/** Runs `fn` over `items` with at most `limit` in flight, keeping order. */
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

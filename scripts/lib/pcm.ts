// Decoded audio cache: data/pcm/<fma id>.f32 (mono float32 at 11,025 Hz).
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decodeAudio } from "./audio.ts";
import { audioPath } from "./fma.ts";

export async function loadPcm(fmaDir: string, id: number, sampleRate: number, cacheDir = "data/pcm"): Promise<Float32Array> {
  const file = join(cacheDir, `${id}.f32`);
  if (existsSync(file)) {
    const b = await readFile(file);
    return new Float32Array(b.buffer, b.byteOffset, b.byteLength >> 2);
  }
  const pcm = await decodeAudio(audioPath(fmaDir, id), sampleRate);
  await mkdir(cacheDir, { recursive: true });
  await writeFile(file, new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
  return pcm;
}

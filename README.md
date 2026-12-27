# humm

humm names a song from a few seconds of audio. Play a song near your laptop or phone and it answers on the page: the spectrogram, the fingerprints and the search all run in your browser, in Zig compiled to WebAssembly. No audio leaves your device.

It is a from-scratch implementation of the spectrogram peak-pair fingerprints in Avery Wang's 2003 Shazam paper, with an index of 4,000 Creative Commons songs from the Free Music Archive, squeezed into 4.4 MB, and a [published accuracy study](STUDY.md). It can also search by a hummed tune, in beta, with a separate melody engine ([HUMMING.md](HUMMING.md)).

**Try it: [humm-addo.vercel.app](https://humm-addo.vercel.app)**

[![CI](https://github.com/Addonay/song-id/actions/workflows/ci.yml/badge.svg)](https://github.com/Addonay/song-id/actions/workflows/ci.yml)

![humm: the home screen, the sample picker, and a song found](docs/humm.gif)

| Find a song | Try a sample | Song found |
| --- | --- | --- |
| ![Home screen](docs/humm-home.png) | ![Sample picker](docs/humm-samples.png) | ![Song found](docs/humm-found.png) |

## Results

Accepted and correct, 5-second clips, 400 tracks per cell:

| | 0 dB | 5 dB | 10 dB | no noise |
| --- | --- | --- | --- | --- |
| White noise | 67.8% | 84.0% | 93.0% | 98.5% |
| Pink noise | 71.0% | 88.8% | 96.2% | 98.5% |
| Phone speaker + pink noise | 89.0% | 92.5% | 97.0% | 98.0% |

With 10-second clips, pink noise at 5 dB is 94.2%. In 31,200 noisy queries humm never named a wrong song: every miss is "no match". On 8,987 clips of songs it has never seen, it named an unrelated song once. Against the earlier 15 MB index, the 4.4 MB one gives up about 5 points at 5 dB and 11 at 0 dB on 5-second clips. The full trade-off is in [STUDY.md](STUDY.md#index-size).

![Accuracy with pink noise, by query length](study/accuracy-pink.svg)

## Small and fast

- **First paint:** the page is prerendered HTML and CSS, with about 50 KB of gzipped JavaScript and CSS, one 35 KB font and a 124 KB WebAssembly module loaded once the page is idle.
- **The index downloads in the background**, in four gzip shards of about 1.1 MB, with a progress toast. Search works as soon as the first shard is in, and everything is kept in IndexedDB, so later visits download nothing.
- **4.4 MB instead of 15 MB.** The index stores only the 6 most prominent peaks per second-wide window, each paired with 2 later peaks: 11 hashes per second of audio. Queries extract 14 peaks per window with fan-out 8. Because the index's peaks are a subset of the query's, a dense query still produces the index's pairs; it just carries extra hashes that miss. The trade-off at each size is in [STUDY.md](STUDY.md#index-size).
- **Matching** takes about 26 ms for 5 seconds of audio, fingerprinting included.

## Humming (beta)

Tap **Hum a tune** and hum or sing 10 to 15 seconds of the melody, in any key and at any tempo. humm extracts the pitch of your hum (live, as a line on the screen), and matches it against the melodies of the songs: a note-interval alignment over all 4,000, then a contour alignment over tempo scales for the best 20. The 0.77 MB melody index downloads only when you first hum.

![A hummed sample found, with the hum drawn over the song's melody](docs/humm-hum.png)

With simulated hums of 10 seconds, the right song comes first 77% of the time (89% for 15 seconds) in about 100 ms. Those hums are built from the melody humm itself extracts from each song, so they don't test whether it hears the melody a person would hum; real hums are the next test. [HUMMING.md](HUMMING.md) has the method, the numbers and their limits.

## How it works

```
microphone ─► AudioWorklet ─► resample to 11,025 Hz ─► STFT ─► constellation ─► peak pairs ─► hash lookup ─► offset histogram ─► match
 (Web Audio)                    (Zig, windowed sinc)   (Zig)       (Zig)          (Zig)       (Zig, 4 shards)      (Zig)
```

1. **Spectrogram.** 1,024-sample Hann windows every 512 samples (93 ms every 46 ms), 512 frequency bins up to 5.5 kHz. The FFT packs n real samples into an n/2-point complex FFT and untangles the result, so a real spectrum costs half a complex one. `zig/src/fft.zig`
2. **Constellation.** A point between 150 Hz and 5.2 kHz is a peak if it is the maximum within ±12 bins and ±5 frames, stands 6 dB above its frame's mean and is no more than 60 dB below the loudest point. The 2-D maximum filter is separable and uses the van Herk/Gil-Werman algorithm, so its cost doesn't grow with the neighbourhood. A density cap then keeps a peak only if few more prominent peaks sit within ±11 frames; unlike fixed one-second blocks, that gives the same answer wherever a recording starts. `zig/src/fingerprint.zig`
3. **Hashes.** Each peak (the anchor) pairs with later peaks 1 to 63 frames ahead and within 96 bins. A pair becomes a 24-bit key, 9 bits per frequency and 6 bits of time delta, stored with the anchor's frame.
4. **Index.** An inverted file from key to (track, frame) postings packed in 24 bits. On disk: varint key deltas, a count, and 3 bytes per posting, gzipped and split into shards of 1,000 tracks. In memory, a 65,536-entry bucket table on the top 16 key bits narrows each lookup to a binary search over a few keys. `zig/src/index.zig`
5. **Matching.** For every hit, the matcher computes reference frame minus query frame and counts votes per (track, offset) across all loaded shards in an open-addressing hash table, adding the neighbouring offsets to absorb one-frame jitter. A true match piles its votes on one offset; chance hits scatter. "See how it matched" on the result screen draws that histogram and the matched peak pairs.
6. **Sub-hop passes.** A recording's frames almost never line up with the indexed track's, which breaks many hashes. Queries are fingerprinted four times, shifted by a quarter hop each, and the hashes pooled. This is the single biggest accuracy gain in the project ([details](STUDY.md#sub-hop-shifted-queries)).
7. **Decision.** humm reports a song only if at least 14 hashes agree and the score is 2.5 times the runner-up's; otherwise it shows the closest candidates. Both numbers come from the false-positive study.

The page keeps the last 15 seconds of microphone audio (echo cancellation, noise suppression and auto-gain off, since they smear music), re-fingerprints the latest 12 seconds every 0.7 s, and stops at the first confident match.

### Why Zig

The DSP and the search are tight loops over flat arrays, which is where Zig is pleasant: explicit allocators, no hidden allocation, slices with bounds checks in debug builds and none in release, and `zig test` for the same code natively. The core has no dependencies beyond the standard library and builds to a small `wasm32-freestanding` module with SIMD enabled. The same module runs on the page and in Node, so the index builder, the study and the browser all use byte-for-byte the same fingerprinting code.

### Why SvelteKit

The page is one screen with six states, so the framework's job is small: Svelte 5 compiles it to little JavaScript, and the static adapter prerenders the HTML so the first paint needs no script at all. Vercel serves the `build/` folder as static files; it never needs Zig, because the WebAssembly module is committed and CI checks that it matches a fresh build.

## The data

The index covers tracks from the [Free Music Archive dataset](https://github.com/mdeff/fma) `fma_small` set (Defferrard, Benzi, Vandergheynst and Bresson, "FMA: A Dataset for Music Analysis", ISMIR 2017), which holds a 30-second clip of each of 8,000 songs.

Each clip's licence is checked before it is indexed (`scripts/lib/licenses.ts`). Indexed: Creative Commons licences without "No Derivatives" terms, CC0, public domain and the Free Art Licence, which is 5,194 of the 8,000 clips. Left out: every "No Derivatives" variant, the retired Sampling Plus licences and clips with no licence recorded. The index stores fingerprints, titles and artist names, never audio; every match links the track's own licence. The dataset has no cover art, so humm draws a small landscape for each track from its id. The six demo samples are 12-second excerpts of CC BY and CC BY-SA tracks, credited in [SAMPLES.md](SAMPLES.md). The DM Sans font is under the SIL Open Font Licence (`static/fonts/OFL.txt`).

The 4,000 indexed tracks are a seeded random draw from the eligible clips after removing 22 duplicate uploads (an instrumental next to its vocal mix, a radio edit next to the album version, one file under two ids), and 500 more are held out as unseen audio for the study.

## Running it

Needs Zig 0.17.1 (`pip install ziglang==0.17.1` works anywhere), Node 22.18 or later and ffmpeg for the data scripts.

```sh
npm ci
npm run test:zig     # Zig unit tests (FFT vs naive DFT, peaks, index round-trip, shards, matcher)
npm run build:wasm   # zig build -> static/songid.wasm
npm test             # end-to-end tests through the WASM module in Node
npm run typecheck    # TypeScript and Svelte
npm run dev          # the page at http://localhost:5173 (the microphone needs localhost or HTTPS)
npm run build:web    # static site in build/, from the committed songid.wasm (what Vercel runs)
```

To rebuild the index and rerun the study:

```sh
mkdir -p data/fma && cd data/fma
curl -O https://os.unil.cloud.switch.ch/fma/fma_metadata.zip   # 342 MB
curl -O https://os.unil.cloud.switch.ch/fma/fma_small.zip      # 7.2 GB
unzip -q fma_metadata.zip fma_metadata/tracks.csv && unzip -q fma_small.zip && cd ../..
npm run index:fma                                       # about 30 minutes, mostly MP3 decoding
npm run study                                           # about 25 minutes
node scripts/size-study.ts                              # index size against accuracy
node scripts/validate-negatives.ts --limit 1000         # out-of-sample false-match check
node scripts/build-melody-index.ts && node scripts/hum-study.ts   # melody index and humming study
node scripts/make-samples.ts && node scripts/render-demo.ts
```

## Layout

```
zig/src/          fft, spectrogram, resample, fingerprint, index (and matcher), pipeline, melody
                  (pitch tracking and humming search), wasm exports
src/routes/       the humm page (Svelte 5)
src/lib/          engine.ts (WASM + shards), store.ts (background download, IndexedDB), capture.ts
                  (AudioWorklet), view.ts (canvas), components/, core/songid.ts (WASM wrapper)
static/           songid.wasm, data/ (index shards, melody index, track list, manifest), samples/, fonts/
scripts/          index builders, studies (accuracy, size, humming), validation, samples, demo
study/            results.json, size.json, humming.json, density.json and the charts
test/             Node tests through the WASM module
```

## Limits

- Humming search is in beta and untested with real hums; it depends on extracting the melody from a full mix, which fails when the lead is quieter than the band.
- Only the indexed 30-second clip of each song can be recognised.
- Not robust to pitch or speed changes, by design of the hash.
- The study uses additive noise and a simple phone model; reverberation isn't measured yet.
- The thresholds were tuned for 4,000 tracks; a much larger catalogue would need them re-tuned.

## References

- Avery Li-Chun Wang, "An Industrial-Strength Audio Search Algorithm", ISMIR 2003.
- Justin Salamon, Emilia Gómez, "Melody Extraction from Polyphonic Music Signals using Pitch Contour Characteristics", IEEE TASLP, 2012.
- Michaël Defferrard, Kirell Benzi, Pierre Vandergheynst, Xavier Bresson, "FMA: A Dataset for Music Analysis", ISMIR 2017.
- Marcel van Herk, "A fast algorithm for local minimum and maximum filters on rectangular and octagonal kernels", Pattern Recognition Letters, 1992.

## Licence

Code: MIT. Indexed metadata and demo excerpts: under each track's own licence, listed in `static/data/tracks.json` and [SAMPLES.md](SAMPLES.md). DM Sans: SIL Open Font Licence.

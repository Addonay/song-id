# song-id

Song recognition from scratch, in the browser. Play a song near your laptop and the page names it from a few seconds of audio. The spectrogram, the fingerprints and the search all run on the page, in Zig compiled to WebAssembly; no audio leaves your device.

It is a from-scratch implementation of the spectrogram peak-pair fingerprints in Avery Wang's 2003 Shazam paper, with an index of 4,000 Creative Commons tracks from the Free Music Archive and a [published accuracy-versus-noise study](STUDY.md).

**Try it: [song-id-alpha.vercel.app](https://song-id-alpha.vercel.app)** (Chrome, Firefox or Safari; the 15 MB index downloads once and is kept in the browser)

[![CI](https://github.com/Addonay/song-id/actions/workflows/ci.yml/badge.svg)](https://github.com/Addonay/song-id/actions/workflows/ci.yml)

![An 8-second excerpt with pink noise at 5 dB SNR being recognised: spectrogram, constellation peaks, matched peak pairs and the offset histogram](docs/demo.gif)

*One real recognition, drawn from the engine's own output by `scripts/render-demo.ts`: an 8-second excerpt with pink noise at 5 dB SNR, started off the frame grid on purpose. 224 hashes agree at one time offset; the runner-up track gets 12.*

## Results

From [STUDY.md](STUDY.md): 400 indexed tracks, random excerpts, three kinds of noise, nine SNRs, 31,200 queries, plus 13,500 queries of audio that isn't in the index.

| 5-second query | 0 dB | 5 dB | 10 dB | no noise |
| --- | --- | --- | --- | --- |
| Pink noise | 82.3% | 93.8% | 97.5% | 99.3% |
| White noise | 88.8% | 92.8% | 97.5% | 99.3% |
| Phone speaker + pink noise | 92.8% | 96.3% | 98.0% | 98.8% |

- When the decision rule reports a match, it was the right track in every one of the 31,200 queries; misses are "no match", not wrong answers.
- On 8,985 queries of unindexed tracks the threshold had never seen, one was a false match (0.011%). 23 more matched an indexed instrumental that those songs are sung over, which is the fingerprint doing its job.
- Fingerprinting and searching 5 seconds of audio takes about 24 ms.

![Accuracy with pink noise, by query length](study/accuracy-pink.svg)

## How it works

```
microphone ─► AudioWorklet ─► resample to 11,025 Hz ─► STFT ─► constellation ─► peak pairs ─► hash lookup ─► offset histogram ─► match
 (Web Audio)                    (Zig, windowed sinc)   (Zig)       (Zig)          (Zig)          (Zig)            (Zig)
```

1. **Spectrogram.** 1,024-sample Hann windows every 512 samples (93 ms every 46 ms), 512 frequency bins up to 5.5 kHz. The FFT packs n real samples into an n/2-point complex FFT and untangles the result, so a real spectrum costs half a complex one. `zig/src/fft.zig`
2. **Constellation.** A point is a peak if it is the maximum within ±12 bins and ±5 frames, stands 6 dB above its frame's mean and is no more than 60 dB below the loudest point. The 2-D maximum filter is separable and uses the van Herk/Gil-Werman algorithm, so its cost doesn't grow with the neighbourhood. A peak then survives only if fewer than 10 more prominent peaks sit within ±11 frames. Unlike fixed one-second blocks, that cap gives the same answer wherever a recording starts. `zig/src/fingerprint.zig`
3. **Hashes.** Each peak (the anchor) pairs with up to four later peaks 1 to 63 frames ahead and within 96 bins. A pair becomes a 24-bit key, 9 bits per frequency and 6 bits of time delta, stored with the anchor's frame. About 36 hashes per second of audio.
4. **Index.** An inverted file from key to (track, frame) postings, packed in 24 bits each. On disk: varint key deltas, a count, and 3 bytes per posting, 15 MB for 4,000 tracks. In memory, a 65,536-entry bucket table on the top 16 key bits narrows each lookup to a binary search over about 15 keys. `zig/src/index.zig`
5. **Matching.** For every hit, the matcher computes reference frame minus query frame and counts votes per (track, offset) in an open-addressing hash table, adding the neighbouring offsets to absorb one-frame jitter. A true match piles its votes on one offset; chance hits scatter. The page draws this histogram for the winner and the runner-up.
6. **Sub-hop passes.** A recording's frames almost never line up with the indexed track's, which breaks many hashes. Queries are fingerprinted four times, shifted by a quarter hop each, and the hashes pooled. This one change takes 5-second queries at 0 dB from 43% to 82% ([details](STUDY.md#sub-hop-shifted-queries)).
7. **Decision.** Report a match only if at least 16 hashes agree and the score is 2.5 times the runner-up's. Both numbers come from the false-positive study.

The page keeps the last 15 seconds of microphone audio (echo cancellation, noise suppression and auto-gain off, since they smear music), re-fingerprints the latest 12 seconds every 0.6 s, and stops at the first confident match. The index is downloaded once and kept in IndexedDB, so later visits skip the download; decoding it into the engine takes about 120 ms.

### Why Zig

The DSP and the search are tight loops over flat arrays, which is where Zig is pleasant: explicit allocators, no hidden allocation, slices with bounds checks in debug builds and none in release, and `zig test` for the same code natively. The core has no dependencies beyond the standard library and builds to a 115 KB `wasm32-freestanding` module with SIMD enabled. The same module runs on the page and in Node, so the index builder, the study and the browser all use byte-for-byte the same fingerprinting code.

## The data

The index covers tracks from the [Free Music Archive dataset](https://github.com/mdeff/fma) `fma_small` set (Defferrard, Benzi, Vandergheynst and Bresson, "FMA: A Dataset for Music Analysis", ISMIR 2017), which holds a 30-second clip of each of 8,000 songs.

Each clip's licence is checked before it is indexed (`scripts/lib/licenses.ts`). Indexed: Creative Commons licences without "No Derivatives" terms, CC0, public domain and the Free Art Licence, which is 5,194 of the 8,000 clips. Left out: every "No Derivatives" variant, the retired Sampling Plus licences and clips with no licence recorded. The index stores fingerprints, titles and artist names, never audio; every match on the page links the track's own licence. The six demo samples are 12-second excerpts of CC BY and CC BY-SA tracks, credited in [SAMPLES.md](SAMPLES.md).

The 4,000 indexed tracks are a seeded random draw from the eligible clips after removing 22 duplicate uploads, and 500 more are held out as unseen audio for the study.

## Running it

Needs Zig 0.17.1 (`pip install ziglang==0.17.1` works anywhere), Node 22.18 or later and ffmpeg for the data scripts.

```sh
npm ci
npm run test:zig     # Zig unit tests (FFT vs naive DFT, peaks, index round-trip, matcher)
npm run build:wasm   # zig build -> web/public/songid.wasm
npm test             # end-to-end tests through the WASM module in Node
npm run dev          # the page at http://localhost:5173 (microphone needs localhost or HTTPS)
npm run build        # Zig build, then the static site in web/dist/
npm run build:web    # the site only, from the committed songid.wasm (what Vercel runs)
```

The built `songid.wasm` and the index are committed, so the site builds without Zig or the dataset. CI rebuilds the module and fails if the committed copy differs.

To rebuild the index and rerun the study:

```sh
mkdir -p data/fma && cd data/fma
curl -O https://os.unil.cloud.switch.ch/fma/fma_metadata.zip   # 342 MB
curl -O https://os.unil.cloud.switch.ch/fma/fma_small.zip      # 7.2 GB
unzip -q fma_metadata.zip fma_metadata/tracks.csv && unzip -q fma_small.zip && cd ../..
npm run index:fma                       # about 30 minutes, mostly MP3 decoding
npm run study                           # about 20 minutes
node scripts/density-study.ts           # hash density sweep
node scripts/validate-negatives.ts      # out-of-sample false-positive check
node scripts/make-samples.ts && node scripts/render-demo.ts
```

## Layout

```
zig/src/       fft.zig, spectrogram.zig, resample.zig, fingerprint.zig, index.zig,
               pipeline.zig, wasm.zig (exports), root.zig (tests)
web/           the page: index.html, src/main.ts, src/capture.ts (AudioWorklet),
               src/store.ts (IndexedDB), src/view.ts (canvas), src/core/songid.ts (WASM wrapper)
web/public/    songid.wasm, data/ (index, track list, manifest), samples/
scripts/       index builder, study, density sweep, validation, samples, demo GIF
study/         results.json, density.json and the charts
test/          Node tests through the WASM module
```

## Limits

- Only the indexed 30-second clip of each song can be recognised.
- Not robust to pitch or speed changes, by design of the hash.
- The noise study uses additive noise and a simple phone model; reverberation isn't measured yet.
- The threshold was tuned for 4,000 tracks; a much larger catalogue would need it re-tuned.

## References

- Avery Li-Chun Wang, "An Industrial-Strength Audio Search Algorithm", ISMIR 2003.
- Michaël Defferrard, Kirell Benzi, Pierre Vandergheynst, Xavier Bresson, "FMA: A Dataset for Music Analysis", ISMIR 2017.
- Marcel van Herk, "A fast algorithm for local minimum and maximum filters on rectangular and octagonal kernels", Pattern Recognition Letters, 1992.

## Licence

Code: MIT. Indexed metadata and demo excerpts: under each track's own licence, listed in `web/public/data/tracks.json` and [SAMPLES.md](SAMPLES.md).

# Accuracy versus noise

How often does humm name the right track when the audio is short, noisy or played through a phone speaker, how often does it name a track when the audio isn't in the index at all, and what does shrinking the index from 15 MB to 4.4 MB cost?

Everything here is reproducible from the repository: `npm run study` writes `study/results.json` and the charts, `node scripts/size-study.ts` writes `study/size.json`, and `node scripts/validate-negatives.ts` adds the out-of-sample false-positive check. The numbers below come from the run committed in `study/`.

## Setup

**Index.** 4,000 tracks from the Free Music Archive `fma_small` set (Defferrard et al., 2017): 33.3 hours of 30-second clips, 1.33 million hashes (11 per second of audio), 4.41 MB as four gzip shards (5.4 MB unpacked). Only tracks under Creative Commons licences without "No Derivatives" terms, CC0 or public domain are indexed: 5,194 of the 8,000 clips qualify. Before indexing, every candidate was matched against all the others, and 21 re-uploads of another track's recording were dropped (an instrumental next to its vocal mix, a radio edit next to the album version, one file under two ids).

**Queries.** 400 indexed tracks chosen at random. From each, one excerpt of 3, 5 and 10 seconds, starting at a random sample, so the query's frames almost never line up with the indexed frames. Each excerpt is degraded three ways at nine signal-to-noise ratios (−15 to +20 dB, plus no noise):

- **White noise**, flat across the spectrum.
- **Pink noise**, falling 3 dB per octave, closer to room, traffic and crowd noise. Most of its energy lands where most of the peaks are.
- **Phone speaker**: 250 Hz to 4 kHz band-pass and soft clipping (a small speaker, a phone microphone), then pink noise.

That is 31,200 positive queries, plus 3,600 more for the ablation below. SNR is measured across the whole band, so for the phone condition part of the noise falls outside the band the music still occupies.

**Unseen audio.** 500 eligible tracks were held out of the index. One excerpt of each length, clean, with pink noise at 5 dB, and through the phone chain at 10 dB: 4,500 queries. 105 of them hit a track by the same artist, which is usually another version of the same recording (a remix, a clean edit, an instrumental) that FMA lists under its own id; those are counted separately and not as false positives.

**Decision rule.** The matcher always returns a best track. A match is reported only if its score (hashes agreeing at one time offset, ±1 frame) is at least 14 **and** at least 2.5 times the runner-up's. Of the 35 rules tried, this one accepts the most true matches (5 s, pink, 0 dB) while accepting none of the 4,395 unrelated held-out queries. Every accuracy figure below counts a query as correct only if this rule accepts it and the track is right.

## Results

![Accuracy with pink noise](study/accuracy-pink.svg)

![Accuracy with white noise](study/accuracy-white.svg)

![Accuracy through a phone speaker](study/accuracy-phone.svg)

Accepted and correct, 5-second queries:

| SNR | −10 dB | −5 dB | 0 dB | 5 dB | 10 dB | 20 dB | no noise |
| --- | --- | --- | --- | --- | --- | --- | --- |
| White noise | 12.5% | 40.2% | 67.8% | 84.0% | 93.0% | 97.5% | 98.5% |
| Pink noise | 11.8% | 42.2% | 71.0% | 88.8% | 96.2% | 98.0% | 98.5% |
| Phone speaker + pink noise | 31.2% | 67.8% | 89.0% | 92.5% | 97.0% | 97.8% | 98.0% |

By query length, pink noise:

| SNR | 3 s | 5 s | 10 s |
| --- | --- | --- | --- |
| −5 dB | 24.2% | 42.2% | 70.0% |
| 0 dB | 52.2% | 71.0% | 87.0% |
| 5 dB | 74.2% | 88.8% | 94.2% |
| 10 dB | 86.5% | 96.2% | 96.5% |
| no noise | 99.2% | 98.5% | 99.2% |

**No wrong track was ever accepted** among the positives: when the rule said yes, the answer was right in all 31,200 queries. The failures are all "no match".

What the numbers say:

- **Five seconds is enough in a quiet room; ten is better in a noisy one.** At 10 dB and above, 5-second queries are right 93% to 98% of the time. At 5 dB, 5 seconds gives 84% to 93% and 10 seconds 94% to 98%.
- **Length buys about 5 dB.** Doubling the query from 5 to 10 seconds gives roughly the accuracy that 5 more dB of SNR would.
- **Pink noise is harder than white at the same SNR in the old index, but not in this one**, because the index now ignores everything below 150 Hz, where pink noise is strongest (see [the low cut](#ignoring-the-bass)).
- **The phone chain looks easier than plain pink noise**, mostly because of how SNR is measured: once the music is band-limited to 250 Hz to 4 kHz, the share of the noise outside that band still counts in the SNR but barely touches the peaks the fingerprint uses.

### Sub-hop shifted queries

A recording starts at an arbitrary sample, so its 46 ms analysis frames fall between the indexed track's frames, and peak times and hash time-deltas shift by a frame often enough to break many hashes. The query side therefore fingerprints the audio four times, starting 0, 128, 256 and 384 samples in, and pools the hashes. One of the four passes is always within 64 samples of the indexed framing.

| Pink noise | 1 pass | 4 passes |
| --- | --- | --- |
| no noise, 3 s | 45.3% | 99.3% |
| no noise, 5 s | 70.0% | 98.5% |
| 5 dB, 5 s | 38.5% | 88.8% |
| 0 dB, 5 s | 22.5% | 71.0% |
| 0 dB, 10 s | 61.5% | 87.0% |

This is the single biggest improvement in the project, and it matters even more with the sparse index: with only 11 hashes per second stored, losing half of them to misalignment leaves too few to clear the threshold. It costs four times the query-side work and nothing in the index.

## Index size

The first public version shipped a 15.2 MB index (36.5 hashes per second). That is a lot to download before a page can answer, so this version asks how small the index can get before accuracy falls apart.

### Sparse index, dense query

The size of the index is set by how many peaks it keeps per second-wide window and how many later peaks each one is paired with (the fan-out). Wang's paper uses the same density on both sides. humm doesn't: the index keeps the 6 most prominent peaks per window with fan-out 2, and the query keeps 14 with fan-out 8.

Because peaks are ranked by prominence, the index's 6 peaks in a window are almost always among the query's 14, so every pair the index stored is also produced by the query. The query just carries extra hashes that miss. Those extra hashes cost a little matching time and raise the chance-collision floor slightly; they cost nothing in download.

### The trade-off

`scripts/size-study.ts` rebuilds the index for the first 1,000 tracks at each setting and queries the same 200 tracks under five conditions (5-second clips), with 600 unrelated held-out clips to pick a threshold that accepts none of them. Sizes are scaled to 4,000 tracks, gzipped.

| Index peaks / fan-out | Query peaks / fan-out | Hashes per second | Size (gz) | Pink 5 dB | Pink 0 dB | Pink −5 dB | Phone 5 dB |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 / 4 (old) | 10 / 4 | 36.5 | 13.0 MB | 97.5% | 91.5% | 65.5% | 97.5% |
| 8 / 3 | 8 / 3 | 22.0 | 8.1 MB | 95.0% | 81.0% | 46.0% | 95.0% |
| 8 / 3 | 14 / 8 | 22.0 | 8.1 MB | 97.5% | 90.0% | 65.0% | 98.0% |
| 6 / 3 | 14 / 8 | 16.4 | 6.1 MB | 96.5% | 86.5% | 59.0% | 96.5% |
| 6 / 2 | 14 / 8 | 11.1 | 4.3 MB | 94.5% | 83.0% | 53.5% | 94.0% |
| **6 / 2, from 150 Hz** | **14 / 8** | **11.1** | **4.35 MB** | **95.0%** | **82.0%** | **58.5%** | **97.0%** |
| 5 / 2 | 12 / 8 | 9.2 | 3.6 MB | 90.5% | 67.5% | 40.0% | 82.0% |
| 4 / 2 | 12 / 8 | 7.3 | 2.9 MB | 52.5% | 23.5% | 6.5% | 29.0% |

What it shows:

- **The dense query is worth a whole step of index size.** At 8 MB, the asymmetric setting matches the old 13 MB index; the same 8/3 setting on both sides loses 10 points at 0 dB.
- **Below about 10 hashes per second it falls off a cliff.** At 3.6 MB accuracy at 0 dB drops to 68%, and at 2.9 MB to 24%. Chance hits stay the same while true hits run out.
- **4.35 MB is the knee.** It keeps 95% at 5 dB in this 1,000-track test for a third of the old download. The bold row ships.

These 1,000-track numbers are for comparing settings. A bigger index needs a higher threshold (14 rather than 6 here, because more tracks mean more chance collisions), which is why the full study above reports lower figures for the same setting. Against the old 15 MB index on the full study, 5-second clips lose about 5 points at 5 dB (88.8% against 93.8%, pink) and 11 at 0 dB (71.0% against 82.3%). 10-second clips lose 3 points at 5 dB (94.2% against 97.3%).

If those points matter more than download size, the 8 MB setting (index 8/3, query 14/8) gets the old accuracy back at about half the old size. It is one flag on the build script: `npm run index:fma -- --index-peaks 8 --index-fanout 3`.

### Ignoring the bass

The first sparse build was much worse through a phone speaker (75.5% for clean 3-second clips) than with plain noise. With only 6 peaks per window, the index spent many of them on bass notes below 150 Hz, which a phone or laptop speaker barely plays. Starting peak picking at 150 Hz instead of 43 Hz fixed it at no cost in size: phone at 5 dB went from 94% to 97% in the size study, and clean 3-second phone clips from 75.5% to 92.8% in the full study. Starting at 260 Hz was slightly worse on every condition.

## False positives

| | Queries | Accepted |
| --- | --- | --- |
| Held-out tracks, unrelated artists (rule picked on these) | 4,395 | 0 |
| Held-out tracks, same artist as the best match | 105 | 36 |
| Out-of-sample: 1,000 `fma_small` tracks kept out by their licence, unrelated artists | 8,987 | 21 (20 shared audio, 1 false positive) |
| Out-of-sample, same artist as the best match | 13 | 9 |

Unrelated held-out queries score a median of 9 and at most 29, but their best score is never more than 2.6 times the runner-up's (99th percentile: 1.75). True 5-second matches with no noise score a median of 89. The ratio test does most of the work: a loud wrong match is still only one of several similar piles of votes.

Picking the rule and measuring it on the same 4,395 queries flatters it, so `scripts/validate-negatives.ts` checks it on audio it has never seen: excerpts of 1,000 `fma_small` tracks whose licence kept them out of the index, mostly "No Derivatives" ones (analysed locally, never indexed or shared). The rule accepted 21 of 8,987 unrelated-artist queries. Reading them one by one:

- **20 are right, in a sense the metadata hides.** They are vocal tracks by different artists on two compilations (*Money No Mystic* and *La Boîte à Sons*), all recorded over the same instrumental, "Mystic riddim" by Volfoniq, which is in the index. Reggae and dancehall release dozens of songs on one riddim; the fingerprint hears the shared backing track and names it.
- **1 is a genuine false positive**: a 5-second clip through the phone chain that scored 16 against 5, just over the threshold.

So the out-of-sample false-positive rate on unrelated audio is 1 in 8,987 (0.011%, 95% upper bound 0.062%), the same as with the 15 MB index. A larger catalogue, or an app where a wrong answer costs more, would want a higher score threshold for short queries.

## Speed

Fingerprinting plus matching, four passes, median in Node 22 on one core of the build machine: **15 ms** for 3 s, **26 ms** for 5 s, **51 ms** for 10 s of audio (95th percentile 29 ms for 5 s). The dense query makes fingerprinting slightly slower than before; the smaller index makes lookups faster, and the two roughly cancel. Building the whole index (4,000 fingerprints) takes about three minutes; decoding the MP3s takes longer than fingerprinting them.

Loading the four shards into WebAssembly memory takes about 80 ms in Node. In the browser, searching works as soon as the first shard is in. On the live site, a 5-second sample clip at 5 dB is found in 70 to 100 ms in a cloud browser.

## What this study doesn't cover

- **Reverberation.** Real rooms smear peaks in time. Noise here is additive, and the phone model has no room. A microphone test across rooms would be the next measurement.
- **Speed and pitch changes.** Wang's hashes use absolute frequencies and frame deltas, so a DJ's pitch shift or a sped-up video breaks them by design. The same is true of humming, which matches neither the recording's timbre nor its key.
- **Scale.** 4,000 tracks is small. Chance collisions grow with the index, so the threshold would need re-tuning for a catalogue a hundred times larger.
- **Only the indexed 30 seconds.** FMA's small set stores a 30-second clip of each song, so a recording of another part of the song is, to this index, unseen audio.

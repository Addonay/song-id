# Accuracy versus noise

How often does song-id name the right track when the audio is short, noisy or played through a phone speaker, and how often does it name a track when the audio isn't in the index at all?

Everything here is reproducible from the repository: `npm run study` writes `study/results.json` and the charts, `node scripts/density-study.ts` writes `study/density.json`, and `node scripts/validate-negatives.ts` adds the out-of-sample false-positive check. The numbers below come from the run committed in `study/`.

## Setup

**Index.** 4,000 tracks from the Free Music Archive `fma_small` set (Defferrard et al., 2017): 33.3 hours of 30-second clips, 4.38 million hashes (36.5 per second of audio), 15.2 MB on disk. Only tracks under Creative Commons licences without "No Derivatives" terms, CC0 or public domain are indexed: 5,194 of the 8,000 clips qualify. Before indexing, every candidate was matched against all the others, and 22 re-uploads of another track's recording were dropped (an instrumental next to its vocal mix, a radio edit next to the album version, one file under two ids).

**Queries.** 400 indexed tracks chosen at random. From each, one excerpt of 3, 5 and 10 seconds, starting at a random sample, so the query's frames almost never line up with the indexed frames. Each excerpt is degraded three ways at nine signal-to-noise ratios (−15 to +20 dB, plus no noise):

- **White noise**, flat across the spectrum.
- **Pink noise**, falling 3 dB per octave, closer to room, traffic and crowd noise. Most of its energy lands where most of the peaks are.
- **Phone speaker**: 250 Hz to 4 kHz band-pass and soft clipping (a small speaker, a phone microphone), then pink noise.

That is 31,200 positive queries, plus 3,600 more for the ablation below. SNR is measured across the whole band, so for the phone condition part of the noise falls outside the band the music still occupies.

**Unseen audio.** 500 eligible tracks were held out of the index. One excerpt of each length, clean, with pink noise at 5 dB, and through the phone chain at 10 dB: 4,500 queries. 110 of them hit a track by the same artist, which is usually another version of the same recording (a remix, a clean edit, an instrumental) that FMA lists under its own id; those are counted separately and not as false positives.

**Decision rule.** The matcher always returns a best track. A match is reported only if its score (hashes agreeing at one time offset, ±1 frame) is at least 16 **and** at least 2.5 times the runner-up's. Of the 35 rules tried, this one accepts the most true matches (5 s, pink, 0 dB) while accepting none of the 4,390 unrelated held-out queries. Every accuracy figure below counts a query as correct only if this rule accepts it and the track is right.

## Results

![Accuracy with pink noise](study/accuracy-pink.svg)

![Accuracy with white noise](study/accuracy-white.svg)

![Accuracy through a phone speaker](study/accuracy-phone.svg)

Accepted and correct, 5-second queries:

| SNR | −10 dB | −5 dB | 0 dB | 5 dB | 10 dB | 20 dB | no noise |
| --- | --- | --- | --- | --- | --- | --- | --- |
| White noise | 28.0% | 68.3% | 88.8% | 92.8% | 97.5% | 98.3% | 99.3% |
| Pink noise | 19.8% | 57.5% | 82.3% | 93.8% | 97.5% | 98.8% | 99.3% |
| Phone speaker + pink noise | 40.3% | 79.0% | 92.8% | 96.3% | 98.0% | 98.5% | 98.8% |

By query length, pink noise:

| SNR | 3 s | 5 s | 10 s |
| --- | --- | --- | --- |
| −5 dB | 36.3% | 57.5% | 72.3% |
| 0 dB | 68.5% | 82.3% | 92.8% |
| 5 dB | 88.5% | 93.8% | 97.3% |
| no noise | 100% | 99.3% | 100% |

**No wrong track was ever accepted** among the positives: when the rule said yes, the answer was right in all 31,200 queries. The failures are all "no match".

What the numbers say:

- **Five seconds is enough in a normal room.** At 5 dB and above, 5-second queries are right 93% to 98% of the time; at 10 dB, 97% or better.
- **Length buys about 5 dB.** Doubling the query from 5 to 10 seconds gives roughly the accuracy that 5 more dB of SNR would.
- **Pink noise is harder than white at the same SNR**, because it puts its energy in the low and middle frequencies where the strongest spectral peaks are. White noise spreads into the top octave, where music has few peaks to destroy.
- **The phone chain looks easier than plain pink noise**, but mostly because of how SNR is measured: once the music is band-limited to 250 Hz to 4 kHz, the share of the noise below 250 Hz still counts in the SNR but barely touches the peaks the fingerprint uses. Clipping and band-limiting by themselves cost about one point (98.8% versus 99.3% with no noise).

### Sub-hop shifted queries

A recording starts at an arbitrary sample, so its 46 ms analysis frames fall between the indexed track's frames, and peak times and hash time-deltas shift by a frame often enough to break many hashes. The query side therefore fingerprints the audio four times, starting 0, 128, 256 and 384 samples in, and pools the hashes. One of the four passes is always within 64 samples of the indexed framing.

| Pink noise | 1 pass | 4 passes |
| --- | --- | --- |
| no noise, 3 s | 76.8% | 100% |
| no noise, 5 s | 92.3% | 99.3% |
| 5 dB, 5 s | 72.3% | 93.8% |
| 0 dB, 5 s | 43.3% | 82.3% |
| 0 dB, 10 s | 78.0% | 92.8% |

This is the single biggest improvement in the project. It costs four times the query-side work and nothing in the index.

### Hash density against index size

`scripts/density-study.ts` rebuilds the index for the first 1,000 tracks at five densities and queries the same 600 noisy 5-second excerpts against each. The acceptance threshold for each setting is picked so none of 300 unrelated held-out excerpts is accepted.

| Peaks per ±0.5 s | Fan-out | Hashes per second | Size for 4,000 tracks | Pink 0 dB | Pink −5 dB | Phone 5 dB |
| --- | --- | --- | --- | --- | --- | --- |
| 8 | 3 | 22.0 | 10.3 MB | 76.5% | 38.5% | 95.0% |
| **10** | **4** | **36.5** | **16.9 MB** | **90.5%** | **64.5%** | **97.5%** |
| 12 | 4 | 43.9 | 20.2 MB | 91.5% | 68.0% | 97.5% |
| 14 | 5 | 63.5 | 29.1 MB | 92.5% | 69.5% | 98.0% |
| 18 | 6 | 96.7 | 43.7 MB | 86.0% | 55.0% | 96.5% |

Top-1 accuracy (before the rule) barely moves across settings; what density changes is the margin over chance hits. Too few hashes and true matches don't clear the threshold; too many and random collisions rise with them, so the threshold has to rise too, and accuracy falls again. The shipped setting (bold) keeps the index small enough to download once on a phone and gives up a few points at very low SNR.

### False positives

| | Queries | Accepted |
| --- | --- | --- |
| Held-out tracks, unrelated artists (rule picked on these) | 4,390 | 0 |
| Held-out tracks, same artist as the best match | 110 | 40 |
| Out-of-sample: 1,000 `fma_small` tracks kept out by their licence, unrelated artists | 8,985 | 24 (23 shared audio, 1 false positive) |
| Out-of-sample, same artist as the best match | 15 | 9 |

Unrelated held-out queries score a median of 11 and at most 55, but their best score is never more than 2.8 times the runner-up's (99th percentile: 1.75). True 5-second matches with no noise score a median of 238. The ratio test does most of the work: a loud wrong match is still only one of several similar piles of votes.

Picking the rule and measuring it on the same 4,390 queries flatters it, so `scripts/validate-negatives.ts` checks it on audio it has never seen: excerpts of 1,000 `fma_small` tracks whose licence kept them out of the index, mostly "No Derivatives" ones (analysed locally, never indexed or shared). The rule accepted 24 of 8,985 unrelated-artist queries. Reading them one by one:

- **23 are right, in a sense the metadata hides.** They are vocal tracks by five different artists on two compilations (*Money No Mystic* and *La Boîte à Sons*), all recorded over the same instrumental, "Mystic riddim" by Volfoniq, which is in the index. Reggae and dancehall release dozens of songs on one riddim; the fingerprint hears the shared backing track and names it.
- **1 is a genuine false positive**: a 5-second clean excerpt that scored 16 against 6, exactly at the threshold.

So the out-of-sample false-positive rate on unrelated audio is 1 in 8,985 (0.011%, 95% upper bound 0.062%). A larger catalogue, or an app where a wrong answer costs more, would want a higher score threshold for short queries.

The 40 accepted same-artist queries in the held-out set are worth reading as results, not errors: most of them found the indexed instrumental, edit or remix of the held-out recording, which is what a fingerprint built on the backing track should do.

## Speed

Fingerprinting plus matching, four passes, median in Node 22 on one core of the build machine: **15 ms** for 3 s, **24 ms** for 5 s, **50 ms** for 10 s of audio. Building the whole index (4,000 fingerprints) takes about three minutes; decoding the MP3s takes longer than fingerprinting them. In the browser, loading the 15 MB index into WebAssembly memory takes about 120 ms.

## What this study doesn't cover

- **Reverberation.** Real rooms smear peaks in time. Noise here is additive, and the phone model has no room. A microphone test across rooms would be the next measurement.
- **Speed and pitch changes.** Wang's hashes use absolute frequencies and frame deltas, so a DJ's pitch shift or a sped-up video breaks them by design.
- **Scale.** 4,000 tracks is small. Chance collisions grow with the index, so the threshold would need re-tuning for a catalogue a hundred times larger.
- **Only the indexed 30 seconds.** FMA's small set stores a 30-second clip of each song, so a recording of another part of the song is, to this index, unseen audio.

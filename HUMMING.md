# Humming search

humm's main search matches a recording by the exact spectral peaks it shares with the indexed track. A hummed tune shares none of them: different timbre, a different key, a different tempo, and only the melody line instead of the whole arrangement. So humming needs a second, separate search, built on the one thing a hum and a recording do share: the shape of the melody.

It is in beta. Everything below runs in the browser, in Zig compiled to WebAssembly, and the melody index is downloaded only when someone first taps **Hum a tune** (0.77 MB, cached afterwards).

## How it works

1. **Pitch salience.** Each 93 ms frame (hop 23 ms, at 11,025 Hz) gets a spectrum. Every spectral peak, with its frequency refined by parabolic interpolation, votes for the fundamentals it could be a harmonic of (it as the 1st to 8th harmonic, weights falling by 0.8 per harmonic) across 200 bins of a fifth of a semitone from 104 Hz to 1,047 Hz. This is a simplified form of the salience function in Salamon and Gómez's melody extractor (2012).
2. **Tracking.** A Viterbi pass picks one pitch per frame, paying 0.04 per semitone jumped. Charging linearly for jumps makes each step a max-convolution that two sweeps solve in linear time. Frames are voiced only where the chosen pitch is at least 0.8 times the track's mean salience and the frame isn't silent.
3. **Notes and contour.** The pitch track becomes a contour of 10 values per second (median of voiced frames), smoothed by a three-point median, then split into notes. One-frame notes are folded into a neighbour or dropped, and notes more than an octave from the local median pitch are dropped: in songs these are mostly the bass or a chord tone picked up while the melody rests.
4. **Index.** For each song: its notes (pitch, length, gap; 3 bytes each) and its contour (1 byte per 100 ms). 4,000 songs take 1.6 MB, 0.77 MB gzipped. 3,689 songs have enough steady melody to keep; the rest have an empty entry.
5. **Search, stage one.** Local alignment (Smith-Waterman) of the hum's note *intervals* against every song's. Intervals make it key-free and ignoring durations makes it tempo-free. A step may skip up to two song notes or one hum note, and the interval is then measured across the skipped notes, so one stray note costs a small penalty instead of breaking two intervals. The inner loop runs eight song notes at a time with WebAssembly SIMD.
6. **Search, stage two.** The 20 songs with the best alignments are re-ranked by aligning the hum's contour against the song's, over start positions and 16 tempo scales (0.7 to 1.45), coarse grid first and then a finer one around its best point. The transposition at each alignment is the median pitch difference; errors are folded by octave and capped at 2.5 semitones. The result is the mean pitch error in semitones, the song's start time, the tempo and the key shift.
7. **Decision.** A hum is called a match when the best error is at most 0.9 semitones and at least 0.34 below the runner-up's. Otherwise humm shows its five best guesses.

The same extractor runs on hums and on songs, so the two sides make the same kinds of mistakes.

## How well it works, and what that means

There are no recordings of people humming these 4,000 songs, so every number here comes from simulated hums. Two different tests answer two different questions.

### Synthetic songs with a known melody

`scripts/hum-lab.ts` builds full arrangements (a voice-like lead with vibrato, bass line, chords and drums) around random tunes, so the true melody is known. It measures the extractor, then the whole chain: 300 such songs are indexed, and a model singer hums 10 seconds of a random one, transposed by up to 7 semitones, 0.8 to 1.3 times the tempo, with pitch drift, wrong and skipped notes, rendered as a nasal hum in room noise.

| Lead melody against the band | Pitch right (within a quarter tone) | Voiced frames found |
| --- | --- | --- |
| +6 dB | 90.7% | 90.7% |
| +3 dB | 90.3% | 90.5% |
| 0 dB | 84.0% | 92.9% |
| −3 dB | 48.2% | 91.7% |

| 10-second hums, 300 songs | Top 1 | Top 5 |
| --- | --- | --- |
| Careful singer | 98.0% | 99.0% |
| Casual singer | 98.0% | 99.0% |
| Rough singer | 93.5% | 95.5% |

These songs are far easier than real music: one clean lead, simple accompaniment. They show that the matching holds up against a singer's errors when the melody is extracted well.

### The real index

`scripts/hum-study.ts` hums the real songs. For a random song and a random 6, 10 or 15 seconds of it, the model singer hums back **the notes humm itself extracted from that song**, and the hum is searched against all 4,000. 200 songs, nine hums each:

| | Top 1 | Top 5 | Called a match (and right) | Called a match (and wrong) |
| --- | --- | --- | --- | --- |
| 6 s, casual | 58.0% | 63.8% | 34.6% | 0.5% |
| 10 s, careful | 80.0% | 83.0% | 62.5% | 0% |
| 10 s, casual | 76.8% | 80.8% | 59.6% | 0% |
| 10 s, rough | 65.5% | 67.5% | 53.3% | 0.5% |
| 15 s, casual | 89.0% | 91.5% | 74.0% | 0% |
| 15 s, rough | 83.5% | 87.5% | 64.5% | 0.5% |

Of 400 hums of random tunes that are in no song, 4 (1%) were called a match; the decision rule was picked to allow at most that.

**What this does and doesn't show.** It shows that a hum of what humm hears in a song can be picked out of 4,000 songs, at about 100 ms per search (median 99 ms, 95th percentile 135 ms, for 10 seconds, extraction included, in Node on one core). It does not show that humm hears the melody a person would hum. In a real song the extractor often follows the bass, a synth line or the drums' pitch instead of the vocal, and a person humming the vocal line would then not match. That gap is invisible to this test (the genre split even puts hip-hop near the top, because the "melody" humm extracts from a rap track is whatever it extracts, and the simulated singer hums exactly that). The synthetic test shows the extractor is right about 84% to 91% of the time when the lead is as loud as the band or louder, and much less below that.

So the honest summary: the search side is fast and holds up against a singer's errors; real accuracy depends on melody extraction from real mixes, which no number here measures. Real hums recorded by people are the next test.

## Speed and size

| | |
| --- | --- |
| Melody index | 0.77 MB gzipped, downloaded on first hum, cached |
| WebAssembly module | 186 KB (64 KB gzipped), up from 124 KB |
| Extracting the melody of a 10 s hum | about 20 ms |
| Searching 4,000 songs | about 70 to 100 ms |
| Building the melody index | 110 ms per song, 7.5 minutes for 4,000 |

## Reproducing

```sh
node scripts/build-melody-index.ts        # writes static/data/melody.<sha>.mgz and melody.json
node scripts/hum-lab.ts --level casual    # synthetic songs: extraction and end to end
node scripts/hum-study.ts                 # real index, simulated hums; writes study/humming.json
```

## Ideas not tried yet

- A contour-based voicing decision (Salamon and Gómez keep or drop whole pitch contours by their salience and length), which should cut the bass and chord notes picked up between vocal phrases.
- Weighting the note stage by rhythm (ratios of inter-onset intervals are tempo-free too).
- Searching only the songs most people hum: choruses repeat, so indexing repeated sections twice would bias matches toward them.

# Engine reference

The plain-English tour with diagrams is [TECHNOLOGY.md](TECHNOLOGY.md); this page maps the files.

```
song file ──decode──> AudioBuffer ──mono──> Analyzer (worker) ──> Score (beats, bars + bar features, phrases, sections)
                                    │                                   │
                                    └──> Cutter (cut points, fades) <───┘
                                                  │
                         Looper: cues, next/prev/goTo ──> Deck (Web Audio segments) ──> speakers
                                    │
           (optional) VoicePass: YAMNet (worker) ──> score.envelopes.voice ──> changes wait for a gap
```

## Files

| File | What it does |
|---|---|
| `src/index.ts` | The package entry: everything another app may import. |
| `src/engine/looper.ts` | **The one class an app needs.** `load(file)`, `cues`, `goTo(i)`, `next()`, `prev()`, `play()`, `stop()`, `loop(from, to)`, `release()`, `pause(fadeSec)` (fades out, then suspends the clock), `resume(rewindSec, fadeSec)` (restarts from the bar line at least `rewindSec` before, keeping the hold and the riff's walk, fading in), `setVolume(gain, rampSec)`, `dispose()`, `state()`; `holds()` finds the passages worth waiting in, and `autoHold` makes a song playing on wait at each loop or riff cue it reaches. A rack of songs: `add(file)` decodes and analyses one while the music plays on, `songs`, `select(i)`, `remove(i)`, `song` (the current one, whose `cues` these are), `bytes`, `voiceOf(song)`. Falls back to analysing on the main thread when a Worker can't be created. |
| `src/engine/holds.ts` | `findHolds(score, tools)`: every section of four bars or more as a `Hold`, riff (at least `RIFF_MIN_JUMPS` jumps, and no voice) or loop, the wrap checked, the two longest riffs and the two longest loops `suggested`. Pure, so the join test runs it. |
| `src/engine/deck.ts` | Live playback: a chain of `AudioBufferSourceNode`s, each with a gain node for its crossfades, queued 2.5 s ahead on the AudioContext clock, through a fade gain (`fadeTo`, for pause and resume) and the master gain `out` (`setVolume`). Quantised changes (`change`), loops (`setLoop`), play on (`release`). |
| `src/engine/ticker.ts` | `every(ms, fn)`: the timer behind the deck and `autoHold`, run in a tiny worker (from a `blob:` URL) because browsers slow a hidden, silent page's own timers to once a minute, which let a muted hold run out. Falls back to `setInterval` where a content policy forbids the worker (allow `worker-src blob:` to keep it). |
| `src/engine/cuts.ts` | Sample-level cuts, pure TypeScript: attack refinement, join fitting, the crossfade curve, the join score, and `render()` (the same chain, offline, for tests). |
| `src/engine/riff.ts` | Riffing: `Riff` builds the bar graph of a passage (`jumps`, from `score.bars` and the Cutter's join score and seam) and walks it with a seeded random generator, planning ahead (`start(k)`, `next()` gives the next run of bars). `barSimilarity`, `seedOf`. |
| `src/engine/plan.ts` | Musical decisions on the score: bar starts, the next beat/bar/phrase, the following section, section letters; the voice curve (`voiceAt`, `voiceAcross`) and the voice-aware next cut (`nextCut`). |
| `src/analysis/voice.ts`, `voice.worker.ts` | The voice pass: YAMNet (via MediaPipe, WebAssembly) in a worker writes `score.envelopes.voice`, final up to `score.soundsFrontier`. Cut down from Gondryator's sound pass. The model files are `public/models/`. |
| `src/audio/capture.ts` | `TabCapture.start()` (from a click) asks for a browser tab and records its sound: `onTake(take)` for each whole song, `onSkip`, `onStop`, `sec`, `level`, `problem`, `hearing`, `mark()`, `rejoin()`, `stop()`. `canCaptureTab()` says whether the browser can (Chrome and Edge on a computer). `takeFile(take, name)` makes a 24-bit WAV `File` for `Looper.add`. Its own audio context, so the Looper's pause doesn't touch it. |
| `src/audio/takes.ts` | `TakeFinder`: finds where songs begin and end in a stream of sound (see [Recording](#recording)). Pure, so the capture test runs it. |
| `src/main.ts`, `src/view.ts` | The page, a thin layer over `Looper`: the rack (songs with friendly names and a colour, kept in IndexedDB `vamper-rack` so they are back next visit), the holds found and armed on load, Play / Pause / Back / Go on, the canvas strip and waveform (singing washed pink), the fine-tune list (choices saved in `localStorage` by file hash). |
| `src/analysis/*`, `src/score/*`, `src/audio/tags.ts` | Vendored from Gondryator, unchanged except the worker (no auto-tune), the cache's database name and the voice pass (above). |
| `public/sw.js`, `public/manifest.webmanifest`, `public/icon*` | The installable app: manifest, icons, and a service worker that caches the page (network first) and the hashed build files (cache first) so it opens offline. Bump `CACHE` in `sw.js` if its caching rules change. |
| `tools/join-test.mjs` | The headless join test (`npm test`): a loop-and-change session and a 32-bar riff per track, the riff walk's rules, the holds found per track, the voice-aware choice of bar on a made-up voice curve, and that no part starts on a one-bar break. |
| `tools/capture-test.mjs` | The headless capture test (part of `npm test`): gaps, a dead stop, fades, an advert, a quiet player, songs run together, a cut undone, part-way starts and stops; each take must be the song itself. |
| `tools/capture-tab.mjs` | The real thing: Chromium shares a playing tab with the built page, and each song must arrive whole with a riff in it. Needs Playwright and a display (`xvfb-run`). |
| `tools/take-probe.mjs` | For real songs (`node tools/take-probe.mjs [--gaps 0.4,1] [--gain 0.1] song.wav ...`): plays them in a row through the finder and prints every gap and what was made of it. |
| `tools/riff-probe.mjs` | For real songs (`node tools/riff-probe.mjs [--engine <other checkout>] song.mp3 ...`, needs ffmpeg): riffs on every part for 64 bars and prints how much of it is heard, how much it repeats, how far jumps land off the beat and how alike the sound is across them; with `--engine`, the same for another version. |
| `tools/section-probe.mjs` | For real songs (`node tools/section-probe.mjs song.mp3 ...`, needs ffmpeg): every section line with the loudness and drums of the bars around it, and every one-bar break with where the nearest line sits (on the break, after it, a bar before). `-v` lists the bars. |

Using the engine elsewhere: install it from this repository, pinned to a commit (`npm install github:FrunkQ/vamper#<commit>`), rather than copying files, so every fix arrives exactly. The README's "Use the engine in your own app" has a worked example; Mappadux is the first app to use it (`src/audio/VamperSongPlayer.ts` there).

- **The package** is TypeScript source: `exports` points at `src/index.ts`, and `files` in `package.json` lists what an app receives (the engine, analysis, score cache, tag reader, licence and docs). The app's bundler compiles it.
- **Public API** = what `src/index.ts` exports. Add to it; don't rename or remove, or a pinned app breaks on its next update.
- **Strictness:** `tsconfig.lib.json` compiles the engine under Mappadux's flags (`exactOptionalPropertyTypes`, `noUnused*`, `verbatimModuleSyntax`); `npm run typecheck` runs it, and so does CI.
- **Worker:** loaded with `new URL('../analysis/worker.ts', import.meta.url)`, which Vite and webpack understand (with Vite, list `vamper` in `optimizeDeps.exclude`); elsewhere it quietly analyses on the main thread instead.
- **Cues:** a `once` cue plays on from `from` to the end of the song; its `to` is ignored. `barSpan(score, from, to)` turns rough seconds into a whole-bar passage at least one bar long (`to` null = the last bar).
- **Storage:** scores are cached in IndexedDB database `vamper` (store `scores`), keyed by a hash of the file. (The page's rack keeps the song files themselves in its own database, `vamper-rack`; the engine never stores audio.)
- **Several songs:** `add(file)` puts a decoded, analysed song in `songs` without touching what is playing (`load` is `add` plus `select`); `select(i)` loads it into the deck (stopping playback) and swaps `buffer`, `mono`, `score` and `cues`, which stay with each song; `remove(i)` frees it. Each song is roughly `duration × sampleRate × (channels + 1) × 4` bytes in memory (`bytes`): about 60 MB for a four-minute stereo song.

**The voice pass is opt-in** for other apps, because it needs the model files served: copy Vamper's `public/models/` folder (it comes with the package, in `node_modules/vamper/public/models/`) (YAMNet, about 4 MB, and MediaPipe's WebAssembly runtime, about 7 MB) to your app's static files and pass its URL:

```ts
import { Looper, voiceModel } from 'vamper';
const looper = new Looper({ voice: voiceModel(new URL('models/', document.baseURI).href) });
looper.voice;            // { state: 'off' | 'loading' | 'running' | 'done' | 'failed', done, etaSec, why }
looper.voiceWaitBars = 2; // how many extra bars a change may wait for a gap in the vocal (0: never)
```

`load()` still resolves when the song is playable; the voice pass carries on behind it (`onChange` fires as it goes) and saves its curve with the cached score. Without the option nothing changes, and the pass's worker (about 57 kB, it pulls in `@mediapipe/tasks-audio`, Vamper's one dependency) is never loaded.


## Segments and joins

Playback is a list of segments of the source, `{ s, e }` in samples. Each segment after the first starts `XFADE` (20 ms) before its join and overlaps the end of the one before; the two crossfade over that overlap.

Where a join goes:

1. **The grid is only frame-accurate** (about 11.6 ms; on the test tracks bar lines are off by up to 13 ms). So every cut is refined: `findAttack` looks within ±15 ms of the grid beat for the biggest rise in 2 ms energy over the 5 ms before it, then walks back to where a soft attack starts. No 6 dB rise means no attack (a pad); the grid time is used.
2. **Cut just before the hit.** A join sits 3 to 20 ms before the attacks on both sides, so the hit plays whole on the new side and masks the join.
3. **Both cut points move together** (`fit`): the offset is chosen where the two sides of the crossfade differ least (smallest sum of squared differences), which picks either matching audio or a quiet spot. Moving both by the same amount keeps the groove exact. First, `align` slides the incoming side (within ±20 ms) to where the rises in its lows and highs over the next half second best agree with those that would have followed the outgoing cut, then to the sample when the waves match (r over 0.8): the attack finder may have picked the hat on one side and the kick on the other. It only moves when the hits clearly agree (0.5 or more, and 0.05 better than unmoved), so unlike music, and most live drumming, keeps its attacks.
4. **The fade adapts to the material:** `fadeGains(x, r)` is equal power for unrelated audio (r = 0), equal gain for identical audio (r = 1, so a loop of identical bars doesn't bump), and boosted for partly cancelling audio (r down to -0.5).
5. **Lengths come from the recording,** never from a tempo: a loop is the audio between two refined downbeats.

**Voice.** With a voice curve, `Deck.change` asks `nextCut` (plan.ts) instead of `nextBoundary`: when the voice is above `VOICE_QUIET` (0.3) on both sides of the next quantise point (±0.3 s), it may wait up to `voiceWaitBars` (2) more bars for one that isn't, else takes the least-bad (a phrase start counts 0.2 better). `pending.forVoice` says it waited. Every `JoinLog` carries `voice`, the worse of `voiceAcross` at its two grid times (null where the pass hasn't listened). A loop's own wrap is where the cue says, so the hold finder (holds.ts) shortens a loop whose wrap cuts a vocal, and the page's list says so when it can't.

The join score (`Cutter.score`) is the loudness step between what would have followed the cut and what follows instead, over 80 ms. For a loop's wrap, more than 3 dB is flagged as likely audible (a red mark under the waveform, ⚠ in the debug list). For a change of section a big step is just the music changing.

## Riffs

A `riff` cue (`{ mode: 'riff', seed? }`) stays inside its passage like a loop but plays its bars in a varied order. `Looper.riffFor(cue)` builds the `Riff`; `Deck.setRiff(a, b, riff)` plays it (inside the passage: the playing segment ends at the next reachable bar line and the walk starts there; outside: a change, as for a loop).

**Bar features.** The analyser's per-bar features go into the score as `score.bars` (one `BarFeature` per bar: `grid` 3×16 drum velocities, `chroma` 12, `bass` pitch-class histogram 12, band `db` 3, `density` 3), rounded to two decimals, about 400 bytes a bar. Scores cached before this (`ENGINE_KEY` v9) are re-analysed once.

**The graph.** Over the passage's n bars, bar i is followed by i+1 (the last by the first: the loop's own wrap), and may jump to j when:
- j keeps the place in the phrase: `place(j) = place(i+1)`, where a bar's place is its offset in the song's own phrase (`score.phrases`, 0 for a phrase start), so a jump at a phrase line lands on a phrase line wherever the passage starts (without phrases: `(j − (i+1)) mod unit = 0`, `unit` 4 for passages of whole phrases of 8+ bars, 2 for other even lengths, else 1);
- `0.65 × barSimilarity(j, i+1) + 0.35 × barSimilarity(j−1, i)` ≥ 0.8 (`minSimilarity`). `barSimilarity` is the cosine of the drum grid, chroma and bass histogram (weights 1, 0.64, 0.36, as the analyser compares phrases), less 0.03 per dB of band loudness difference beyond 2 dB;
- the sound carries across the cut: `Cutter.seam` ≥ 0.6 (`minSeam`), how alike the spectra are (64 bands, semitones above 220 Hz) in the 0.19 s before both bar lines and the two 0.19 s after. A better seam eases the similarity asked for, by up to 0.16 at a seam of 1: the music goes on from there as recorded, so what matters most is the cut;
- the cut's loudness step (`Cutter.score` between the bar it lands on and the bar that would have played: i+1, or the first bar after the last) is at most 3 dB (`maxDb`).
Without bar features (an old or MIDI score) the similarity is `1 − step/6`.

**The walk** (`Riff.next`) plans ahead (`plan`): it makes up 40 ways to play the next 16 bars at random (in order, with jumps at least `jumpEvery − 1` bars after the last join, mostly at a phrase start, never the same jump twice running, only where `voiceClear`: no voice across the cut or the landing), scores them, and plays the first 8 bars of the best before planning again. A plan loses for each join (0.3, plus 3 × what its match lacks of 1; the loop's own wrap is matched by `Riff.wrap`, how well the last bar leads back to the first, so a part whose last bar leads elsewhere is left before its end), and for each bar that completes four in a row already played in the last 48 (up to 1.1, more the more recent); it gains for a bar not heard yet (0.6) or not for a while (up to 0.3). A planned jump is checked against the voice curve again when it comes, so the curve can arrive later. The random generator is seeded (`seed`, else `seedOf(songHash:cueStart)`), so the same cue from the same bar replays the same riff. Each run of bars in order is one segment; jumps are logged as `JoinLog` `kind: 'riff'` with `riff: { after, into, sim }` (song bars); the wrap is `kind: 'loop'`. `state().riff` has the path (song bars, latest last, including what is queued) and the passage's jump count.

## Recording

`TabCapture` reads the shared tab's samples straight off the track (`MediaStreamTrackProcessor`; an AudioWorklet where that is missing) and feeds `TakeFinder`, which keeps the stream on a tape in memory and a loudness per 10 ms:

- **A gap** is 0.3 s or more at least 45 dB below the song's own level so far (kept between -80 and -50 dB, so the player's volume hardly matters).
- **5 s of gap ends the song.** A shorter one waits for 12 s of what follows, and `endsSong` weighs its length against how different the sound is across it (`unlike`: loudness in 24 bands and in the twelve notes, 12 s either side): 0.45 for a gap under 0.8 s, 0.28 under 1.5 s, else 0.2, and more while the song is young. A gap within 4 s of a longer one is only the song dying away.
- **The edges** follow a fade 12 dB further down, for up to 4 s, then keep 30 ms before and 150 ms after.
- **Under 40 s is not a song** (an advert, a jingle): `onSkip`. Over 15 minutes is cut.
- **No gap, no cut:** crossfaded and gapless songs come out as one, unless `mark()` cuts (at the quietest 0.1 s of the last 4 s). `rejoin()` undoes the last cut, until the next one or a minute of silence.
- A take says what is missing: `start: 'partway'`, `end: 'stopped'`, and `dropouts` (dead silence that starts and stops in mid-wave).

Chromium keeps shared sound in step with its own clock by resampling it very slightly, so a recording is never bit for bit the original.

## Holds

`findHolds(score, { riff, joinDb })` (holds.ts) is how a song "just works": every section of `minBars` (4) or more becomes a `Hold` over the section's bars. It **riffs** when `voiceShare` (the share of the passage with `voiceAt ≥ VOICE_QUIET`, null until the voice pass has reached it) is at most `RIFF_VOICE_MAX` (0.2) and the riff has at least `RIFF_MIN_JUMPS` (3) jumps that are `voiceClear`; else it **loops** (one or two jumps would mostly repeat, which only confuses). The wrap (`joinDb(to, from)`) is recorded as `wrapDb` and `wrapVoice`, and `rough` when over `WRAP_MAX_DB` (3) or across a vocal; a loop whose wrap cuts a vocal is shortened to the longest run of whole phrases whose wrap is clear (`bars < sectionBars`). A loudness step alone is only reported: at a section's end, what would have followed is the next section, so a step there is often just the music changing. Up to four holds are `suggested`: the two longest riffs and the two longest loops, never the intro, a breakdown or the outro (`PASSING`) while there are others (a few is plenty to start with; the page lists the rest to switch on).

`Looper.holds()` wires it to the deck's cutter. With `looper.autoHold = true`, a 50 ms watcher holds at any loop or riff cue the playhead enters while playing on (`goTo` with the playhead inside, so nothing jumps: the loop's wrap is set, or the riff takes over at the next bar line), unless the cue says `hold: false`; `release()` lets the current hold go, and that cue isn't held again until the playhead has left it. The page arms the suggested holds and lets the user switch any on or off.

## Changes

`Deck.change(target, loop, label)` finds the next quantise point after now + 120 ms (`beat`, `bar`, `phrase`, or `loop` = the end of the current pass), ends the playing segment there and queues the target. A change inside the passage being looped (`setLoop` with the playhead inside) just moves the wrap point. `release()` lets the loop play on into the song. The readout's countdown comes from `deck.pending`.

## The join test

`npm test` generates the three synthetic test tracks (Gondryator's generator), analyses them, finds their holds (whole bars inside a section, riff only with jumps, all loops under a sung line, the two longest riffs and loops suggested and never the intro, a breakdown or the outro), and renders a session per track: a 4-bar loop three times, a change at the next bar mid-pass to the next section, then back to the loop. For every join it checks: no sample-to-sample jump larger than the track's own largest; loudness across the crossfade stays between the two sides (5 ms windows, within 1.5 dB, ignoring near-silence); and the bar spanning the join is as long as in the source, within 3 ms. The rendered WAVs are in `test-tracks/out/`. It also turns the last bar of each part down 20 dB and checks no section starts on that one-bar break (`breakBar` in the analyser moves the line to the bar where the music returns).

What it can't tell you: whether a join on real music is heard. That's Alex's listening tests.

## Not yet

A change between songs on the beat (fade the old one out over a bar, start the new one on its first downbeat; `select` just stops and `play` starts). Riffs that follow the game's intensity (a riff that leans toward its louder bars as tension rises). Changes on the analyser's moments (a stop, a build). Grid repair (shift downbeat, halve/double, drag a bar line). An AudioWorklet deck.

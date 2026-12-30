# Notes for agents

Vamper: music that waits for the game (named after *vamping*, holding a phrase until the action moves on). The game master drops in local songs; each is analysed and the parts it can wait in (holds: riff or loop) are found and armed; in play the song holds at each until Go on, and the music changes at the next bar with an inaudible join. A rack holds several songs, kept in the browser, and a pack file carries them elsewhere. Read `docs/TECHNOLOGY.md` for the plain-English tour, then `docs/ENGINE.md`, which maps every file. Keep both accurate when the code changes.

## How Alex likes to work

- Working code over ideas. Iterate on your own and show results. Keep code lean and readable by an LLM with a modest context window.
- Free, private, local: browser only, nothing uploaded, no accounts, no trackers.
- Never a blank screen; every wait shows progress and a time.
- The engine must stay small and framework-free: Alex reuses it in other apps. `Looper` (src/engine/looper.ts) is the public face; keep UI out of `src/engine`.
- The engine is a package other apps install from this repo by commit (Mappadux does: `"vamper": "github:FrunkQ/vamper#<commit>"`). Its public API is `src/index.ts`; changing anything exported there can break them, so add rather than rename. They compile the source with stricter flags than the app, so `npm run typecheck` (which includes `tsconfig.lib.json`) must pass. Files they get are listed in `package.json` `files`.
- Licence: MIT plus a credit condition (anything made with it credits Vamper by name with a link where its audience can see it), since commit e938185 on 2026-11-04; before that plain MIT (from 2026-10-21), and The Unlicense before that. Credit third-party code in the README. The files vendored from Gondryator keep their 'The Unlicense' header: that is the licence they came under.
- Alex listens on the deployed site, https://vamper.sublime.co.uk. You can't judge audio in a container: ship, give the commit hash, and ask which joins they hear. The debug list (Joins) gives times to talk about.

## Rules of the engine

- Cut, fade and fit code lives only in `src/engine/cuts.ts`, so the deck and the join test can't drift apart. If you change how a join is made, `npm test` must still pass, and add a case if you found a new way to fail. For riffs, compare versions on real songs with `tools/riff-probe.mjs --engine <other checkout>`.
- Never assume a fixed tempo: lengths come from refined downbeats of the recording.
- The vendored analyser (`src/analysis`, `src/score/types.ts`) is unchanged from Gondryator commit 2f0fa70, except two unused fields removed from `analyzer.ts` the per-bar features sent as `score.bars` (for riffing), and a section never starting on a one-bar break (`breakBar`). If you change it, say so at the top of the file, and bump `ENGINE_KEY` in `src/score/cache.ts` when the score changes.
- The voice pass (`src/analysis/voice.ts`, cut down from Gondryator's sound pass) is the only neural model, and it is optional: `new Looper({ voice })` turns it on, the app does, other apps must serve `public/models/` to use it. It runs after the fast analysis and never blocks playing; keep it that way. `@mediapipe/tasks-audio` is pinned exactly because its WebAssembly files in `public/models/mediapipe/` must match it: update both together. Voice decisions live in `plan.ts` (`voiceAcross`, `nextCut`), so the join test can check them. `?novoice` turns the pass off in the app; `window.__vamper` is the page's Looper, for headless checks.

- Holds (which parts of a song the page waits in, riff or loop) are found by `src/engine/holds.ts`, pure, and tested in `tools/join-test.mjs`; `Looper.autoHold` does the waiting. The page only arms and lists them: keep the deciding in the engine.
- Riffing lives in `src/engine/riff.ts` (the bar graph and the seeded walk), pure like `plan.ts`, so the join test walks the same graph the deck plays. The deck plays one segment per run of bars in order and asks `Riff.next()` for the next; keep the walk's rules (phrase place, no repeated jump, voice) and its planning there and tested in `tools/join-test.mjs`.

- Recording a tab: `src/audio/capture.ts` (the browser part) and `src/audio/takes.ts` (pure: where songs begin and end). Read samples with MediaStreamTrackProcessor, not through an AudioContext: in a one-minute test the context tore the sound and the processor didn't. Recordings are for the visit only (Alex agreed to that): keep them out of IndexedDB and packs. If you change `endsSong`, run `tools/take-probe.mjs` on real songs, and `tools/capture-tab.mjs` for the real browser path.

## Deploy

Live at https://vamper.sublime.co.uk, deployed by Cloudflare Workers Builds on every push to `main` (see README). The build stamp (commit and date) in the page header shows which build is live: `npm run build`, `npx wrangler deploy`, Node 22. `npm run preview` writes `.cache/artifact.html`, a one-file build for sharing before a deploy.

## Checks

`npx tsc` (types), `npm test` (headless join and capture tests, about 30 s), `npm run build`.

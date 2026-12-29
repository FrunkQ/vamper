// Headless join test: no browser. For each synthetic test track it runs the analyser, plans a
// session the way the deck would (loop four bars three times, advance mid-pass at a bar line to the
// next section, then step back to the loop), renders it offline with the same cut and crossfade
// code the deck uses (src/engine/cuts.ts), writes the WAV, and measures every join:
//   - click: no sample-to-sample jump larger than the track's own largest;
//   - level: short-term loudness across the crossfade stays between the two sides (no dip, no bump),
//     wherever it is within 20 dB of the music around it;
//   - groove: the bar spanning the join is as long as the same bar in the source, within 3 ms.
// Then it riffs on eight bars of each track (src/engine/riff.ts) for 32 bars, checks the walk keeps
// its rules (jumps happen, mostly in order, never the same jump twice running, the place in the
// phrase kept, the same seed replays it, a sung line stops jumps), and measures those joins too.
// Last it finds the holds of each track (src/engine/holds.ts): whole bars inside a section, a riff
// where there are jumps, a loop everywhere once a sung line covers the song, the two longest riffs and loops suggested.
//   node tools/join-test.mjs [track]    (every track at once, each in its own process, or just one; exits 1 if any join fails)
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const ALL = ['test-124', 'test-100', 'test-120'], only = process.argv[2];
if (ALL.some(t => !fs.existsSync(`test-tracks/${t}.wav`))) execFileSync('node', ['tools/make-test-tracks.mjs'], { stdio: 'inherit' });
if (!only) {
  const runs = await Promise.all(ALL.map(t => new Promise(done => {
    let text = '';
    const p = spawn(process.execPath, [process.argv[1], t]);
    for (const s of [p.stdout, p.stderr]) s.on('data', d => { text += d; });
    p.on('close', code => done({ text, code }));
  })));
  for (const r of runs) process.stdout.write(r.text);
  const bad = runs.filter(r => r.code !== 0).length;
  console.log(bad ? `\n${bad} of ${ALL.length} tracks failed` : `\nall ${ALL.length} tracks ok`);
  process.exit(bad ? 1 : 0);
}
if (!ALL.includes(only)) { console.error(`no such track: ${only}`); process.exit(1); }
const TRACKS = [only], bundle = `.cache/engine-${only}.mjs`;
fs.mkdirSync('.cache', { recursive: true });
buildSync({ stdin: { contents: "export * from './src/analysis/analyzer'; export * from './src/engine/cuts'; export * from './src/engine/plan'; export * from './src/engine/riff'; export * from './src/engine/holds';", resolveDir: '.', loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'error' });
const { Analyzer, Cutter, Riff, render, barStarts, followingSection, nextCut, findHolds, PASSING, RIFF_MIN_JUMPS } = await import(pathToFileURL(bundle).href + '?' + Date.now());

fs.mkdirSync('test-tracks/out', { recursive: true });

function readWav(file) {
  const b = fs.readFileSync(file), sr = b.readUInt32LE(24), n = b.readUInt32LE(40) / 2, x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = b.readInt16LE(44 + i * 2) / 32768;
  return { x, sr };
}
function writeWav(file, x, sr) {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + x.length * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, x[i])) * 32767), 44 + i * 2);
  fs.writeFileSync(file, b);
}
const maxJump = (x, a = 1, b = x.length) => { let m = 0; for (let i = Math.max(1, a); i < Math.min(x.length, b); i++) m = Math.max(m, Math.abs(x[i] - x[i - 1])); return m; };
const rmsDb = (x, a, n) => { let s = 0; for (let i = a; i < a + n; i++) s += (x[i] ?? 0) ** 2; return 10 * Math.log10(s / n + 1e-9); };

let failures = 0;
for (const name of TRACKS) {
  const { x, sr } = readWav(`test-tracks/${name}.wav`);
  const a = new Analyzer(x, sr, { chunkSec: 4 });
  const score = { beats: [], sections: [], phrases: [], bars: [], envelopes: {}, soundsFrontier: 0, final: true, track: { durationSec: x.length / sr } };
  while (!a.finished) { const d = a.step(); if (d) for (const k of ['beats', 'sections', 'phrases', 'bars']) score[k].push(...d[k]); }
  const bars = barStarts(score), cut = new Cutter(x, sr), X = cut.xfade;

  // The session: the first section with drums and at least 8 bars, looped 4 bars at a time.
  const sec = score.sections.find((s, i) => s.label !== 'intro' && s.label !== 'breakdown' && (score.sections[i + 1]?.bar ?? 1e9) - s.bar >= 8);
  const i0 = bars.findIndex(t => Math.abs(t - sec.t) < 0.05);
  const A = bars[i0], B = bars[i0 + 4], mid = bars[i0 + 2], next = followingSection(score, B);
  const nb = bars.findIndex(t => Math.abs(t - next.t) < 0.05);
  const plan = [];
  // As the deck does it: cut the playing segment at a bar (cutAt), then fit the next one to it.
  const add = (from, to, cutAt) => {
    const prev = plan.at(-1), seg = cut.segment(from, to);
    if (prev) { if (cutAt !== undefined) { prev.e = cut.join(cutAt); prev.to = cutAt; } cut.fit(prev, seg); }
    plan.push(seg);
  };
  add(A, B); add(A, B, B); add(A, B, B); // three passes
  add(next.t, bars[nb + 4], mid);        // advance at the next bar, mid-pass
  add(A, B, bars[nb + 4]);               // step back to the loop
  measure(name, x, sr, bars, cut, plan);
  console.log(`  (loop bars ${i0 + 1}-${i0 + 4} of "${sec.label}", advance to "${next.label}" at bar ${nb + 1})`);

  // A riff on eight bars from the same place, 32 bars long, as the deck plays it: one segment per run.
  const riffScore = score;
  const P = [bars[i0], bars[i0 + 8]], db = (o, i) => cut.score(cut.join(o), cut.join(i)).db, seam = (o, i) => cut.seam(o, i);
  const walk = (seed, sc = riffScore) => {
    const r = new Riff(sc, P[0], P[1], { seed, joinDb: db, seam }), runs = [];
    r.start(0);
    while (r.path.length < 32) runs.push(r.next());
    return { r, runs };
  };
  const { r, runs } = walk(7);
  const riffPlan = [];
  for (const run of runs) { const seg = cut.segment(run.from, run.to), prev = riffPlan.at(-1); if (prev) cut.fit(prev, seg); riffPlan.push(seg); }
  const jumps = runs.filter(u => u.jump).map(u => u.jump);
  const path = r.path.join(' ');
  console.log(`\n${name} riff on bars ${i0 + 1}-${i0 + 8}: ${r.jumpCount} possible jumps, unit ${r.unit}; path ${path}`);
  console.log(`  jumps taken: ${jumps.map(j => `${j.from + 1}→${j.to + 1} (sim ${j.sim}, ${j.db} dB)`).join(', ') || 'none'}`);
  const rules = [
    ['the passage has jumps', r.jumpCount > 0],
    ['it jumps at least once in 32 bars', jumps.length > 0],
    ['mostly in order (at least half the bars follow the one before)', r.path.filter((b, k) => k && b === r.path[k - 1] + 1).length >= 16],
    ['never the same jump twice running', jumps.every((j, k) => !k || j.from !== jumps[k - 1].from || j.to !== jumps[k - 1].to)],
    ['every jump keeps the place in the phrase', jumps.every(j => r.place(j.to) === r.place(j.from + 1))],
    ['a jump at a phrase line lands on a phrase line', jumps.every(j => r.place(j.from + 1) !== 0 || score.phrases.some(p => Math.abs(p.t - r.times[j.to]) < 1e-6))],
    ['the same seed replays the same riff', walk(7).r.path.join(' ') === path],
  ];
  // A sung line over the whole passage: no jumps, only the loop's own wrap.
  const sung = { ...riffScore, envelopes: { voice: { rate: 1, values: Array(Math.ceil(x.length / sr)).fill(0.9) } }, soundsFrontier: x.length / sr };
  rules.push(['a sung line everywhere stops every jump', walk(7, sung).runs.every(u => !u.jump)]);
  const twice = walk(7); while (twice.r.path.length < 64) twice.runs.push(twice.r.next());
  rules.push(['it uses every bar within 64', new Set(twice.r.path).size === r.bars]);
  rules.push(['a jump into a sung line that turns up mid-riff is dropped', (() => { const w = new Riff({ ...sung, envelopes: {} }, P[0], P[1], { seed: 7, joinDb: db, seam }); w.start(0); w.next(); Object.assign(w['score'].envelopes, sung.envelopes); w.next(); return [1, 2, 3, 4].every(() => !w.next().jump); })()]);
  for (const [what, ok] of rules) { if (!ok) failures++; console.log(`  ${what}: ${ok ? 'ok' : 'FAIL'}`); }
  measure(name + '-riff', x, sr, bars, cut, riffPlan);

  // The holds: what the page arms when a song is dropped in.
  const tools = { riff: (a, b) => new Riff(score, a, b, { joinDb: db, seam }), joinDb: db };
  const holds = findHolds(score, tools), sungHolds = findHolds(sung, tools);
  console.log(`\n${name} holds: ${holds.map(h => `${h.name} ${h.mode}${h.suggested ? '*' : ''} bars ${h.bars}${h.jumps ? ' jumps ' + h.jumps : ''}${h.rough ? ' rough' : ''}`).join(', ')}`);
  const whole = t => bars.some(b => Math.abs(b - t) < 1e-6);
  const holdRules = [
    ['there are holds', holds.length > 0],
    ['every hold is whole bars inside its section', holds.every(h => whole(h.from) && whole(h.to) && h.from === score.sections[h.section].t && h.to <= (score.sections[h.section + 1]?.t ?? Infinity) + 1e-6 && h.bars >= 4)],
    ['a riff hold has at least three jumps, a loop hold fewer', holds.every(h => (h.mode === 'riff') === h.jumps >= RIFF_MIN_JUMPS)],
    ['some hold riffs', holds.some(h => h.mode === 'riff')],
    ['the two longest riffs and loops are suggested, not the intro, breakdown or outro', ['riff', 'loop'].every(m => { const c = holds.filter(h => h.mode === m && !PASSING.has(h.label)), on = c.filter(h => h.suggested); return on.length === Math.min(2, c.length) && c.every(h => h.suggested || on.every(o => o.bars >= h.bars)); }) && holds.every(h => !h.suggested || !PASSING.has(h.label))],
    ['a sung line everywhere makes every hold a loop', sungHolds.every(h => h.mode === 'loop' && h.voice === 1)],
  ];
  for (const [what, ok] of holdRules) { if (!ok) failures++; console.log(`  ${what}: ${ok ? 'ok' : 'FAIL'}`); }
}

/** Render a plan, write its WAV, and measure every join in it (click, level, groove). */
function measure(name, x, sr, bars, cut, plan) {
  const X = cut.xfade;
  const [out] = render([x], plan, X);
  writeWav(`test-tracks/out/${name}-session.wav`, out, sr);
  // Where each join lands in the output.
  const limit = maxJump(x) * 1.0 + 1e-4, outCut = new Cutter(out, sr);
  let p = 0;
  console.log(`\n${name}: ${plan.length - 1} joins; source max jump ${limit.toFixed(3)}`);
  for (let k = 1; k < plan.length; k++) {
    p += plan[k - 1].e - plan[k - 1].s - X;
    const j = p + X; // the join in the output: where the incoming side is fully in
    const sc = cut.score(plan[k - 1].e, plan[k].s + X);
    const jump = maxJump(out, p - 4, j + 4);
    // Level across the crossfade, in 5 ms windows, against the two sides on their own.
    let worst = 0;
    const w = Math.round(0.005 * sr);
    for (let q = p - w; q < j + w; q += w) {
      const o = rmsDb(out, q, w), sOut = rmsDb(x, plan[k - 1].e - X + (q - p), w), sIn = rmsDb(x, plan[k].s + (q - p), w);
      const lo = Math.min(sOut, sIn), hi = Math.max(sOut, sIn);
      if (hi < rmsDb(out, q - 0.1 * sr, 0.2 * sr) - 20) continue; // a dip in near-silence is not heard
      worst = Math.max(worst, o < lo ? lo - o : o > hi ? o - hi : 0);
    }
    // Groove: in the output, the bar that ends at the join (from the outgoing side's last downbeat
    // to the incoming downbeat) must be as long as that bar is in the source, within 3 ms.
    const to = plan[k - 1].to, bi = bars.findIndex(t => Math.abs(t - to) < 1e-6);
    const barLen = (cut.attack(to) - cut.attack(bars[bi - 1])) / sr;
    const after = outCut.attack((j + 0.01 * sr) / sr), before = outCut.attack(after / sr - barLen);
    const groove = Math.abs((after - before) / sr - barLen) * 1000;
    const ok = jump <= limit && worst <= 1.5 && groove <= 3;
    if (!ok) failures++;
    console.log(`  join ${k} at ${(j / sr).toFixed(3)} s: jump ${jump.toFixed(3)}, level off by ${worst.toFixed(1)} dB, bar ${groove.toFixed(1)} ms off, score ${sc.db} dB / r ${sc.r}  ${ok ? 'ok' : 'FAIL'}`);
  }
}

// Voice-aware changes (plan.ts nextCut), on a made-up voice curve over one track: a sung line
// across the next two bar lines makes a change wait for the third; with no voice it doesn't wait;
// a line across every bar in reach falls back to the least-bad one (a phrase start if there is one).
if (only === 'test-120') {
  const name = only, { x, sr } = readWav(`test-tracks/${name}.wav`), a = new Analyzer(x, sr, { chunkSec: 4 });
  const score = { beats: [], sections: [], phrases: [], envelopes: {}, soundsFrontier: x.length / sr };
  while (!a.finished) { const d = a.step(); if (d) for (const k of ['beats', 'sections', 'phrases']) score[k].push(...d[k]); }
  const bars = barStarts(score), rate = 1 / 0.975, n = Math.ceil((x.length / sr) * rate);
  const curve = (sung) => { score.envelopes.voice = { rate, values: Array.from({ length: n }, (_, i) => (sung((i + 0.5) / rate) ? 0.8 : 0.02)) }; };
  const k = bars.findIndex(t => t > 10), t0 = bars[k] - 0.5;
  const checks = [];
  curve(() => false);
  checks.push(['no voice: next bar', nextCut(score, t0, 'bar'), bars[k], false]);
  curve(t => t > bars[k] - 1 && t < bars[k + 1] + 1);
  checks.push(['line across two bar lines: waits for the third', nextCut(score, t0, 'bar'), bars[k + 2], true]);
  checks.push(['waiting off: next bar', nextCut(score, t0, 'bar', Infinity, 0), bars[k], false]);
  curve(() => true);
  const ph = score.phrases.map(p => p.t).find(t => t > bars[k] + 0.01 && t <= bars[k + 2] + 0.01);
  checks.push(['voice everywhere: least bad', nextCut(score, t0, 'bar'), ph ?? bars[k], ph !== undefined]);
  console.log(`\nvoice-aware changes on ${name} (from ${t0.toFixed(2)} s):`);
  for (const [what, got, at, held] of checks) {
    const ok = got && Math.abs(got.at - at) < 1e-6 && got.held === held;
    if (!ok) failures++;
    console.log(`  ${what}: ${got ? got.at.toFixed(3) + ' s' + (got.held ? ' (held)' : '') : 'none'}  ${ok ? 'ok' : 'FAIL (want ' + at.toFixed(3) + ' s)'}`);
  }
}

// One-bar breaks: the last bar of each part turned down 20 dB (the music drops out for a bar, then
// the next part comes in). No part may start on the break, or a hold would open with it: the break
// ends the part before, and the next part starts where the music returns.
for (const name of TRACKS) {
  const { x, sr } = readWav(`test-tracks/${name}.wav`);
  const analyse = pcm => { const a = new Analyzer(pcm, sr, { chunkSec: 4 }), s = { beats: [], sections: [] }; while (!a.finished) { const d = a.step(); if (d) for (const k of ['beats', 'sections']) s[k].push(...d[k]); } return s; };
  const plain = analyse(x), bars = barStarts(plain), y = x.slice(), breaks = [];
  for (const s of plain.sections) {
    const i = bars.findIndex(t => Math.abs(t - s.t) < 0.05);
    if (i < 8 || i + 4 >= bars.length) continue;
    breaks.push([bars[i - 1], bars[i]]);
    for (let k = Math.round(bars[i - 1] * sr); k < Math.round(bars[i] * sr); k++) y[k] *= 0.1;
  }
  const got = analyse(y).sections.map(s => s.t);
  const onBreak = got.filter(t => breaks.some(([a, b]) => t > a - 0.05 && t < b - 0.05)), after = breaks.filter(([, b]) => got.some(t => Math.abs(t - b) < 0.05));
  const ok = breaks.length > 0 && onBreak.length === 0 && after.length === breaks.length;
  if (!ok) failures++;
  console.log(`\n${name} with ${breaks.length} one-bar breaks: ${onBreak.length} parts start on a break, ${after.length} start where the music returns  ${ok ? 'ok' : 'FAIL'}`);
}

// Lining up (Cutter.align): the same bars, but the incoming side is moved by a few ms, as when the
// attack finder picks a different hit there; the cut must come back to the true place, to 0.1 ms.
{
  const { x, sr } = readWav(`test-tracks/${only}.wav`), a = new Analyzer(x, sr, { chunkSec: 4 }), score = { beats: [], sections: [] };
  while (!a.finished) { const d = a.step(); if (d) for (const k of ['beats', 'sections']) score[k].push(...d[k]); }
  const cut = new Cutter(x, sr), bars = barStarts(score), s = score.sections.find(s => s.label !== 'intro' && s.label !== 'breakdown'), k = bars.findIndex(t => Math.abs(t - s.t) < 0.05);
  const out = cut.attack(bars[k]), into = cut.attack(bars[k + 4]);
  for (const ms of [-15, -4, 0, 4, 15]) {
    const off = ((cut.align(out, into + Math.round((ms * sr) / 1000)) - cut.align(out, into)) / sr) * 1000, ok = Math.abs(off) <= 0.1;
    if (!ok) failures++;
    console.log(`${only}: a cut ${ms} ms off is lined up to within ${Math.abs(off).toFixed(2)} ms  ${ok ? 'ok' : 'FAIL'}`);
  }
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall joins ok');
process.exit(failures ? 1 : 0);

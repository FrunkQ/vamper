// Riff probe: riff on every part of real songs and put numbers on it, to compare versions of the
// engine. Prints numbers only. For each part of four bars or more it walks 64 bars and reports:
//   heard    share of the part's bars that were played at all;
//   tape     share of the walk's four-bar stretches that were already played in the last 16 bars;
//   and over all the jumps (and, apart, the loop wraps) as they are cut:
//   late     how far (ms) the hits after the join fall from where the song itself would have put them,
//            measured over the whole bar after it; only where the two bars' hits agree (r over 0.6, so rarely on live drums);
//   seam     how alike (0..1) the sound is either side of the cut (Cutter.seam of this version).
//   node tools/riff-probe.mjs [--engine <other checkout>] [--json] <songs...>   (needs ffmpeg)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const args = process.argv.slice(2), opt = f => { const i = args.indexOf(f); return i < 0 ? null : args.splice(i, 2)[1]; };
const engine = path.resolve(opt('--engine') ?? '.'), json = args.includes('--json');
const files = args.filter(a => !a.startsWith('--')), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'riff-'));
async function engineFrom(dir) {
  const out = path.join(tmp, `e${Math.abs(dir.split('').reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7))}.mjs`);
  buildSync({ stdin: { contents: ['analysis/analyzer', 'engine/cuts', 'engine/plan', 'engine/riff'].map(f => `export * from './src/${f}';`).join(''), resolveDir: dir, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' });
  return import(pathToFileURL(out).href);
}
const E = await engineFrom(engine), HERE = await engineFrom(path.resolve('.'));
const med = v => { const s = [...v].sort((a, b) => a - b); return s.length ? s[s.length >> 1] : NaN; }, pct = (v, p) => { const s = [...v].sort((a, b) => a - b); return s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))] : NaN; };
const mean = v => (v.length ? v.reduce((a, b) => a + b, 0) / v.length : NaN);

/** Loudness rises above 1 kHz or so, per 0.5 ms (a different measure from the engine's own). */
function rises(x, s, n, sr) {
  const h = sr / 2000, e = new Float32Array(n + 8), o = new Float32Array(n);
  for (let m = 0; m < n + 8; m++) { let p = 0; const a = Math.round(s + (m - 8) * h); for (let i = a; i < a + h * 2; i++) { const d = (x[i] ?? 0) - (x[i - 1] ?? 0); p += d * d; } e[m] = Math.sqrt(p); }
  for (let m = 0; m < n; m++) o[m] = Math.max(0, e[m + 8] - e[m]);
  return o;
}
function late(x, sr, jOut, jIn, bar) {
  const n = Math.round(bar * 2000), L = 60, a = rises(x, jOut, n, sr), b = rises(x, jIn - (L * sr) / 2000, n + 2 * L, sr);
  let best = 0, r = -1;
  for (let k = 0; k <= 2 * L; k++) { let ab = 0, aa = 0, bb = 0; for (let i = 0; i < n; i++) { ab += a[i] * b[i + k]; aa += a[i] ** 2; bb += b[i + k] ** 2; } const c = aa * bb ? ab / Math.sqrt(aa * bb) : 0; if (c > r) { r = c; best = k - L; } }
  return { ms: best / 2, r };
}

const all = { short: 0, few: 0, family: 0, parts: 0, riffs: 0, jumps: [], places: [], late: [], seam: [], wseam: [], heard: [], tape: [] };
for (const file of files) {
  const raw = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '44100', '-f', 'f32le', '-'], { maxBuffer: 1 << 30 });
  const x = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.length)), sr = 44100;
  const a = new E.Analyzer(x, sr, { chunkSec: 4 }), score = { beats: [], sections: [], phrases: [], bars: [], envelopes: {}, soundsFrontier: 0, final: true, track: { durationSec: x.length / sr } };
  while (!a.finished) { const d = a.step(); if (d) for (const k of ['beats', 'sections', 'phrases', 'bars']) score[k].push(...d[k]); }
  const bars = E.barStarts(score), cut = new E.Cutter(x, sr), judge = new HERE.Cutter(x, sr), db = (o, i) => cut.score(cut.join(o), cut.join(i)).db;
  const S = { late: [], seam: [], wseam: [], heard: [], tape: [], riffs: 0, parts: 0 };
  score.sections.forEach((s, i) => {
    const end = score.sections[i + 1]?.t ?? bars.at(-1), n = bars.filter(t => t >= s.t - 0.02 && t < end - 0.02).length;
    if (n < 4) return;
    S.parts++; all.parts++;
    const r = new E.Riff(score, s.t, end, { seed: 5, joinDb: db, ...(cut.seam ? { seam: (o, k) => cut.seam(o, k) } : {}) });
    all.places.push(r.jumpCount);
    if (r.jumpCount < 3) {
      // Why it only loops: too short to have two like places, or long enough but its bars differ; and whether a like part elsewhere could lend it bars.
      all[n <= 8 ? 'short' : 'few']++;
      if (s.group !== undefined && score.sections.some((o, k) => k !== i && o.group === s.group)) all.family++;
      return;
    }
    S.riffs++; all.riffs++;
    const runs = [], full = [];
    r.start(0);
    while (full.length < 64) { const u = r.next(); runs.push(u); for (let k = u.first; k < r.bars && r.times[k] < u.to - 0.02; k++) full.push(k); }
    all.jumps.push(runs.filter(u => u.jump).length);
    S.heard.push(new Set(full).size / Math.min(n, 64));
    let same = 0, tot = 0;
    for (let k = 16; k + 4 <= full.length; k += 1) { tot++; for (let b = k - 16; b + 4 <= k; b++) if ([0, 1, 2, 3].every(q => full[b + q] === full[k + q])) { same++; break; } }
    S.tape.push(same / tot);
    let prev = null;
    for (const u of runs) {
      const seg = cut.segment(u.from, u.to);
      if (prev) {
        cut.fit(prev, seg);
        const X = cut.xfade, o = prev.to;
        if (u.jump) { const l = late(x, sr, prev.e, seg.s + X, r.times[u.first + 1] - r.times[u.first]); if (l.r > 0.6) S.late.push(Math.abs(l.ms)); S.seam.push(judge.seam(o, u.from)); }
        else S.wseam.push(judge.seam(o, u.from));
      }
      prev = seg;
    }
  });
  for (const k of ['late', 'seam', 'wseam', 'heard', 'tape']) all[k].push(...S[k]);
  if (!json) console.log(`${path.basename(file).slice(0, 40).padEnd(40)} parts ${S.parts} riff ${S.riffs}  heard ${mean(S.heard).toFixed(2)} tape ${mean(S.tape).toFixed(2)}  late median ${med(S.late).toFixed(1)} p90 ${pct(S.late, 0.9).toFixed(1)} ms (${S.late.length}/${S.seam.length})  seam ${med(S.seam).toFixed(2)} p10 ${pct(S.seam, 0.1).toFixed(2)}`);
}
fs.rmSync(tmp, { recursive: true });
const out = { songs: files.length, parts: all.parts, riffs: all.riffs, loops: { short: all.short, few: all.few, withLikePart: all.family }, jumpsPerPart: mean(all.places), jumpsIn64: mean(all.jumps), heard: mean(all.heard), tape: mean(all.tape), late: { n: all.late.length, of: all.seam.length, median: med(all.late), p90: pct(all.late, 0.9), over5: mean(all.late.map(v => +(v > 5))) }, seam: { median: med(all.seam), p10: pct(all.seam, 0.1) }, wrapSeam: { median: med(all.wseam), p10: pct(all.wseam, 0.1) } };
console.log('TOTAL ' + JSON.stringify(out, (k, v) => (typeof v === 'number' ? Math.round(v * 1000) / 1000 : v)));

// Section probe: analyse real songs (decoded by ffmpeg) and print, around every section line, what
// the bars either side look like, so a line that sits a bar early or late can be seen in numbers.
//   node tools/section-probe.mjs <song.mp3> [more songs...]     (needs ffmpeg on the PATH)
import fs from 'node:fs';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

fs.mkdirSync('.cache/pcm', { recursive: true });
buildSync({ stdin: { contents: "export * from './src/analysis/analyzer';", resolveDir: '.', loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: '.cache/analyzer.mjs', logLevel: 'error' });
const { Analyzer } = await import(pathToFileURL('.cache/analyzer.mjs').href + '?' + Date.now());

const SR = 44100;
const decode = file => {
  const c = '.cache/pcm/' + crypto.createHash('md5').update(file).digest('hex') + '.f32';
  if (!fs.existsSync(c)) fs.writeFileSync(c, execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(SR), '-f', 'f32le', '-'], { maxBuffer: 1 << 30 }));
  const b = fs.readFileSync(c);
  return new Float32Array(b.buffer, b.byteOffset, b.length >> 2).slice();
};
const cos = (a, b) => { let d = 0, x = 0, y = 0; for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; x += a[i] * a[i]; y += b[i] * b[i]; } return x && y ? d / Math.sqrt(x * y) : x || y ? 0 : 1; };
/** riff.ts barSimilarity on the analyser's raw bar features. */
const sim = (p, q) => {
  if (!p || !q) return NaN;
  const s = (cos(p.grid, q.grid) + 0.64 * cos(p.chroma, q.chroma) + 0.36 * cos(p.bassPc, q.bassPc)) / 2;
  const loud = Math.max(...p.db.map((v, i) => Math.abs(v - q.db[i])));
  return Math.max(0, s - Math.max(0, loud - 2) * 0.03);
};
const mx = (...v) => Math.max(...v.filter(x => !isNaN(x)), 0);
const f2 = v => (isNaN(v) ? ' -- ' : v.toFixed(2));
const verbose = process.argv.includes('-v');
const total = { lines: 0, oddFirst: 0, oddLast: 0, moment: 0 }, brk = {};

for (const file of process.argv.slice(2).filter(a => a !== '-v')) {
  const x = decode(file);
  const a = new Analyzer(x, SR, { chunkSec: 3 });
  while (!a.finished) a.step();
  const F = a.barFeatures, S = a.sectionsOut, M = a.momentsOut, B = k => F[k - 1];
  console.log(`\n=== ${file.split(/[\\/]/).pop()}  (${F.length} bars, ${S.length} sections)`);
  for (const s of S) {
    const b = s.bar;
    if (b <= 1 || b + 3 > F.length) continue;
    // Is the section's first bar unlike the bars that follow it, while they are like each other
    // (a break or a fill that belongs to the end of the part before)? And the same for the bar before the line.
    const own = mx(sim(B(b), B(b + 1)), sim(B(b), B(b + 2)), sim(B(b), B(b + 3))), rest = mx(sim(B(b + 1), B(b + 2)), sim(B(b + 1), B(b + 3)));
    const lastOwn = mx(sim(B(b - 1), B(b - 2)), sim(B(b - 1), B(b - 3)), sim(B(b - 1), B(b - 4))), before = mx(sim(B(b - 2), B(b - 3)), sim(B(b - 2), B(b - 4)));
    const oddFirst = own < rest - 0.15, oddLast = lastOwn < before - 0.15;
    const byMoment = M.some(m => m.bar === b && m.beat === 1 && m.size >= 0.3);
    total.lines++; if (oddFirst) total.oddFirst++; if (oddLast) total.oddLast++; if (byMoment) total.moment++;
    const mom = M.filter(m => Math.abs(m.bar - b) <= 1).map(m => `${m.kind}@${m.bar}.${m.beat}(${m.size})`).join(' ');
    console.log(`  ${s.label.padEnd(9)} bar ${String(b).padStart(3)} ${s.t.toFixed(1).padStart(6)}s  first bar ${f2(own)} vs rest ${f2(rest)}${oddFirst ? ' ODD-FIRST' : '          '}  bar before ${f2(lastOwn)} vs its part ${f2(before)}${oddLast ? ' odd-last' : '         '}  dB ${[-2, -1, 0, 1, 2].map(k => B(b + k)?.midDb.toFixed(0).padStart(4) ?? '').join('')}  drums ${[-2, -1, 0, 1, 2].map(k => (B(b + k) ? (B(b + k).density[0] + B(b + k).density[1]).toFixed(1) : '')).join(' ')}  ${mom}`);
    if (verbose) for (let k = b - 3; k <= b + 3; k++) { const f = B(k); if (f) console.log(`      bar ${String(k).padStart(3)}${k === b ? '*' : ' '} midDb ${f.midDb.toFixed(1).padStart(6)}  low/mid/high ${f.db.map(v => v.toFixed(0).padStart(4)).join('')}  kick/snare/hat ${f.density.map(v => v.toFixed(2)).join(' ')}  sim to next ${f2(sim(f, B(k + 1)))}  novelty ${a.novelty[k]?.toFixed(1) ?? '-'}`); }
  }
  // One-bar breaks: a bar at least 3 dB quieter than the two bars before it and the two after.
  const lines = new Set(S.map(s => s.bar));
  for (let b = 3; b + 2 <= F.length; b++) {
    const before = (B(b - 2).midDb + B(b - 1).midDb) / 2, after = (B(b + 1).midDb + B(b + 2).midDb) / 2, dip = Math.min(before, after) - B(b).midDb;
    if (dip < 2 || B(b).midDb < -50 || before < -45) continue;
    const where = lines.has(b) ? 'LINE ON THE BREAK' : lines.has(b + 1) ? 'line after it' : lines.has(b - 1) ? 'line a bar before' : 'no line';
    brk[where] = (brk[where] ?? 0) + (dip >= 3 ? 1 : 0);
    console.log(`  break bar ${String(b).padStart(3)} ${(a.frameTime(F[b - 1].fs)).toFixed(1).padStart(6)}s  dip ${dip.toFixed(1)} dB  drums ${[-1, 0, 1].map(k => (B(b + k).density[0] + B(b + k).density[1]).toFixed(1)).join(' ')}  ${where}`);
  }
}
console.log('\nOne-bar breaks (3 dB or more):', JSON.stringify(brk));
console.log(`\n${total.lines} section lines: ${total.oddFirst} start on a bar unlike the rest of the section (the line looks a bar early), ${total.oddLast} follow such a bar (the break is left with the part before), ${total.moment} have a sudden change on the line.`);

// Checks the track finder (src/audio/takes.ts) without a browser: the synthetic test tracks are fed
// to it as a tab would play them, and every take must be the song itself, sample for sample, from
// its beginning to its end. Cases: gaps, a stop inside a song, fades, an advert, a player turned
// down, songs run together, a wrong cut undone, joining and leaving part-way, a torn recording.
//   node tools/capture-test.mjs    (exits 1 if any fails)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const NAMES = ['test-124', 'test-100', 'test-120'];
if (NAMES.some(t => !fs.existsSync(`test-tracks/${t}.wav`))) execFileSync('node', ['tools/make-test-tracks.mjs'], { stdio: 'inherit' });
fs.mkdirSync('.cache', { recursive: true });
const bundle = path.resolve('.cache/takes.mjs');
buildSync({ stdin: { contents: "export * from './src/audio/takes'; export * from './src/audio/capture';", resolveDir: '.', loader: 'ts' }, bundle: true, format: 'esm', platform: 'node', outfile: bundle, logLevel: 'error' });
const { TakeFinder, takeFile } = await import(pathToFileURL(bundle).href);

const SR = 44100;
const [A, B, C] = NAMES.map(n => { const b = fs.readFileSync(`test-tracks/${n}.wav`), x = new Float32Array(b.readUInt32LE(40) / 2); for (let i = 0; i < x.length; i++) x[i] = b.readInt16LE(44 + i * 2) / 32768; return x; });
const quiet = s => new Float32Array(Math.round(s * SR));
const gain = (x, g) => x.map((v, i) => v * (typeof g === 'number' ? g : g(i / SR, x.length / SR)));
const join = (...p) => { const o = new Float32Array(p.reduce((a, x) => a + x.length, 0)); let at = 0; for (const x of p) { o.set(x, at); at += x.length; } return o; };
const sound = x => { let a = 0, b = x.length - 1; while (Math.abs(x[a]) < 1e-3) a++; while (Math.abs(x[b]) < 1e-3) b--; return [a, b]; };

/** Plays the parts through a finder; a function among them is a press of a button at that moment. */
function play(parts, end = true) {
  const f = new TakeFinder(SR), takes = [], skips = [];
  f.onTake = t => takes.push(t); f.onSkip = s => skips.push(s);
  for (const p of parts) {
    if (typeof p === 'function') { p(f); continue; }
    for (let i = 0; i < p.length; i += 4096) { const L = p.slice(i, i + 4096); f.add(L, gain(L, 0.5)); } // the right side at half, to tell them apart
  }
  if (end) f.stop();
  return { takes, skips };
}
let failures = 0;
const check = (name, ok, note = '') => { if (!ok) failures++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${note ? `  (${note})` : ''}`); };
/** The take holds all of the song's sound, exactly, in both channels, with little silence round it. */
function whole(t, song) {
  if (!t) return 'no take';
  const [a, b] = sound(song), [ta] = sound(t.L), off = a - ta, slack = (t.L.length - (b - a)) / SR;
  let worst = 0;
  for (let i = Math.max(a, 300 + off); i <= b; i++) worst = Math.max(worst, Math.abs((t.L[i - off] ?? 0) - song[i]), Math.abs((t.R[i - off] ?? 0) - song[i] * 0.5));
  return worst > 2e-3 ? `differs by ${worst.toFixed(3)}` : slack > 1 ? `${slack.toFixed(1)} s of silence kept` : '';
}
const each = (name, r, songs) => { const why = songs.map((s, i) => whole(r.takes[i], s)).filter(Boolean); check(name, r.takes.length === songs.length && !why.length, `${r.takes.length} takes${why.length ? '; ' + why.join('; ') : ''}`); };

for (const g of [0.5, 1, 3, 8]) each(`${g} s between songs`, play([quiet(3), A, quiet(g), B, quiet(g), C, quiet(6)]), [A, B, C]);
each('a player turned right down (-26 dB)', play([quiet(3), gain(A, 0.05), quiet(1), gain(B, 0.05), quiet(6)]), [gain(A, 0.05), gain(B, 0.05)]);
const fade = (t, d) => Math.min(1, t / 8) * Math.min(1, (d - t) / 12), FA = gain(A, fade);
{ const r = play([quiet(3), FA, quiet(2), B, quiet(6)]), [a, b] = sound(FA); check('a slow fade in and out is kept', r.takes.length === 2 && (b - a) / SR - r.takes[0].sec < 0.3, `${r.takes[0]?.sec.toFixed(1)} s of ${((b - a) / SR).toFixed(1)}`); }
{ const cut = Math.round(40 * SR), D = join(A.slice(0, cut), quiet(1.2), A.slice(cut)); each('a dead stop of 1.2 s inside a song', play([quiet(3), D, quiet(6)]), [D]); }
{ const ad = gain(C.slice(30 * SR, 50 * SR), 0.8), r = play([quiet(3), A, quiet(1), ad, quiet(1), B, quiet(6)]); each('a 20 s advert between songs is left out', r, [A, B]); }
{ const r = play([A.slice(20 * SR), quiet(2), B.slice(0, 60 * SR)]); check('joined part-way, stopped part-way', r.takes.length === 2 && r.takes[0].start === 'partway' && r.takes[0].end === 'found' && r.takes[1].start === 'found' && r.takes[1].end === 'stopped', r.takes.map(t => `${t.start}/${t.end}`).join(', ')); }
{ const [a0, a1] = sound(A), [b0, b1] = sound(B), a = A.slice(a0, a1), b = B.slice(b0, b1), r = play([quiet(3), a, b.slice(0, 2 * SR), f => f.mark(), b.slice(2 * SR), quiet(6)]); check('songs run together, New song pressed 2 s late', r.takes.length === 2 && Math.abs(r.takes[0].sec - a.length / SR) < 2.5 && r.takes[0].end === 'marked', r.takes.map(t => t.sec.toFixed(1)).join(' s, ')); }
{ const D = join(A.slice(0, 50 * SR), quiet(7), B), r = play([quiet(3), D.slice(0, 80 * SR), f => f.rejoin(), D.slice(80 * SR), quiet(6)]); check('a cut undone gives the whole song back', r.takes.length === 2 && !whole(r.takes[1], D), whole(r.takes[1], D)); }
{ const T = A.slice(); for (const s of [30, 45]) T.fill(0, Math.round((s + 0.01) * SR), Math.round((s + 0.03) * SR)); const r = play([quiet(3), T, quiet(6)]); check('holes in the sound are counted', r.takes[0]?.dropouts >= 1, `${r.takes[0]?.dropouts}`); check('...and none in a clean one', play([quiet(3), A, quiet(6)]).takes[0].dropouts === 0); }
{ const f = new TakeFinder(SR); f.onTake = () => {}; for (const p of [A, quiet(300)]) for (let i = 0; i < p.length; i += 4096) f.add(p.slice(i, i + 4096), p.slice(i, i + 4096)); check('silence is not kept', f.bytes < 5 * SR * 8, `${(f.bytes / 2 ** 20).toFixed(1)} MB after 5 minutes of it`); }
{ const t = play([quiet(3), A, quiet(6)]).takes[0], b = Buffer.from(await takeFile(t, 'x').arrayBuffer()); let worst = 0; for (let i = 0; i < t.L.length; i += 7) worst = Math.max(worst, Math.abs(b.readIntLE(44 + i * 6, 3) / 8388608 - t.L[i])); check('the WAV is the recording to 24 bits', b.readUInt32LE(24) === SR && worst < 2 ** -23, `off by ${worst.toExponential(1)}`); }

console.log(failures ? `\n${failures} capture check(s) failed` : '\nall capture checks ok');
process.exit(failures ? 1 : 0);

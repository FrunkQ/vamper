// Take probe: does the track finder (src/audio/takes.ts) find where real songs begin and end? Plays
// songs one after another through it, as a tab would, with gaps of several lengths, and prints
// numbers only: every quiet moment inside a song with how different the sound is after it, the same
// for the true gaps between songs, and how many songs came out whole.
//   node tools/take-probe.mjs [--gaps 0.4,1,2.5] [--gain 1] <songs...>   (WAV, or anything with ffmpeg)
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildSync } from 'esbuild';

const args = process.argv.slice(2), opt = (f, d) => { const i = args.indexOf(f); return i < 0 ? d : args.splice(i, 2)[1]; };
const gaps = opt('--gaps', '0.4,1,2.5').split(',').map(Number), gain = Number(opt('--gain', 1));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'take-')), out = path.join(tmp, 'takes.mjs');
buildSync({ entryPoints: ['src/audio/takes.ts'], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' });
const { TakeFinder } = await import(pathToFileURL(out).href);

/** Stereo samples of a file: 16-bit PCM WAV read here, the rest through ffmpeg. */
function read(file) {
  let b = null, rate = 48000;
  if (/\.wav$/i.test(file)) {
    const w = fs.readFileSync(file);
    let ch = 0, bits = 0;
    for (let o = 12; o + 8 <= w.length;) {
      const id = w.toString('latin1', o, o + 4), n = w.readUInt32LE(o + 4);
      if (id === 'fmt ') { ch = w.readUInt16LE(o + 10); rate = w.readUInt32LE(o + 12); bits = w.readUInt16LE(o + 22); }
      if (id === 'data') { b = w.subarray(o + 8, Math.min(w.length, o + 8 + n)); break; }
      o += 8 + n + (n & 1);
    }
    if (ch !== 2 || bits !== 16) b = null;
  }
  if (!b) { rate = 48000; b = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 's16le', '-ac', '2', '-ar', '48000', '-'], { maxBuffer: 2 ** 31 }); }
  const n = b.length >> 2, L = new Float32Array(n), R = new Float32Array(n);
  for (let i = 0; i < n; i++) { L[i] = (b.readInt16LE(i * 4) / 32768) * gain; R[i] = (b.readInt16LE(i * 4 + 2) / 32768) * gain; }
  return { L, R, rate, name: path.basename(file).replace(/\.[^.]+$/, '').slice(0, 34) };
}
const songs = args.map(read), rate = songs[0].rate, list = songs.filter(s => s.rate === rate);
if (list.length < songs.length) console.log(`${songs.length - list.length} songs at another sample rate left out`);

let bad = 0;
for (const gap of gaps) {
  const f = new TakeFinder(rate), takes = [], truth = [], seen = [];
  let at = 0, now = 0; // seconds fed
  f.onTake = t => takes.push(t);
  f.onSkip = s => console.log(`   skipped ${s.toFixed(1)} s`);
  f.onGap = g => seen.push({ ...g, ...f.lastUnlike });
  const feed = (L, R) => { for (let i = 0; i < L.length; i += 4096) f.add(L.slice(i, i + 4096), R.slice(i, i + 4096)); now += L.length / rate; };
  const quiet = s => feed(new Float32Array(Math.round(s * rate)), new Float32Array(Math.round(s * rate)));
  quiet(3);
  for (const s of list) { truth.push({ from: now, to: now + s.L.length / rate, name: s.name }); feed(s.L, s.R); quiet(gap); }
  quiet(6); f.stop();
  console.log(`\n== ${gap} s between songs: ${takes.length} takes from ${list.length} songs`);
  // The finder's clock starts after dropped silence only at the very start, so times match within a song.
  for (const g of seen) {
    const t = truth.find(t => g.at > t.from + 1 && g.at + g.sec < t.to - 0.2 && g.at < t.to - 1), inside = !!t;
    const wrong = inside === g.cut;
    console.log(`${wrong ? '✗' : ' '} ${inside ? 'inside ' : 'between'} at ${(g.at / 60).toFixed(2)} min, ${g.sec.toFixed(2)} s, song ${g.sung.toFixed(0)} s old: unlike ${g.unlike.toFixed(2)} (tone ${g.tone.toFixed(1)} dB, notes ${g.notes.toFixed(2)}) ${g.cut ? 'CUT' : ''} ${t?.name ?? ''}`);
  }
  let i = 0;
  for (const t of truth) {
    const want = t.to - t.from, k = takes[i++];
    if (!k || k.sec > want + 0.5 || k.sec < want - 12) { bad++; console.log(`✗ ${t.name}: ${want.toFixed(1)} s came out as ${k?.sec.toFixed(1)}`); if (k && k.sec > want + 5) { let extra = k.sec - want; while (extra > 20 && truth[i]) { extra -= truth[i].to - truth[i].from; i++; } } }
    else console.log(`  ${t.name}: ${want.toFixed(1)} s, take ${k.sec.toFixed(1)} s, ${k.start}/${k.end}, ${k.dropouts} dropouts`);
  }
}
fs.rmSync(tmp, { recursive: true, force: true });
console.log(bad ? `\n${bad} not whole` : '\nevery song whole');

// The real thing, end to end: a second tab plays the test tracks one after another, Chromium's own
// tab sharing records it, and the page must end up with each song whole, analysed and with parts to
// riff on. The playing tab is in front, so Vamper's page is hidden, as it is in use. Real time.
//   npm run build, then xvfb-run -a node tools/capture-tab.mjs [--shots <dir>] [--query novoice]
// Chromium keeps the shared sound in step with its own clock by resampling it very slightly, so the
// copy drifts by a few samples ("slips", under a third of a millisecond) and is never bit for bit the
// original; a torn or repeated piece shows as a longer slip or a bad match ("worst").
// Needs Playwright with a full Chromium (not a dependency; found wherever require can see it).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');

const args = process.argv.slice(2), opt = (f, d) => { const i = args.indexOf(f); return i < 0 ? d : args[i + 1]; };
const shots = opt('--shots', null), query = opt('--query', 'novoice'), GAP = 1, LEN = 48; // seconds of each: long enough to be a song and to have parts
const SONGS = ['test-100', 'test-120'];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.wav': 'audio/wav', '.svg': 'image/svg+xml' };
const server = http.createServer((q, r) => {
  const p = decodeURIComponent(new URL(q.url, 'http://x').pathname);
  if (p === '/player') { r.setHeader('content-type', 'text/html'); r.end('<title>PLAYER</title>a pretend music player'); return; }
  const f = p.startsWith('/test-') ? path.join('test-tracks', p) : path.join('dist', p === '/' ? 'index.html' : p);
  if (!fs.existsSync(f)) { r.writeHead(404); r.end(); return; }
  r.setHeader('content-type', TYPES[path.extname(f)] ?? 'application/octet-stream'); fs.createReadStream(f).pipe(r);
}).listen(0);
const at = `http://localhost:${server.address().port}`;
const browser = await chromium.launch({ headless: false, args: ['--autoplay-policy=no-user-gesture-required', '--auto-select-tab-capture-source-by-title=PLAYER'] });
const ctx = await browser.newContext({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2 }), errors = [];
const player = await ctx.newPage(); await player.goto(`${at}/player`);
const page = await ctx.newPage(); page.on('pageerror', e => errors.push(e.message)); page.on('dialog', d => d.accept());
await page.goto(`${at}/?${query}`);
const shot = async n => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, `${n}.png`) }); } };
await shot('1-start');
await page.click('#record0');
await page.waitForFunction(() => !document.querySelector('#recorder').hidden);
await shot('2-ready');
const secs = await player.evaluate(async ({ songs, gap, len }) => {
  const c = new AudioContext(), bufs = [];
  for (const s of songs) bufs.push(await c.decodeAudioData(await (await fetch(`/${s}.wav`)).arrayBuffer()));
  let t = Math.ceil(c.currentTime + 2); // whole seconds, so the songs start exactly on a sample
  for (const b of bufs) { const n = c.createBufferSource(); n.buffer = b; n.connect(c.destination); n.start(t, 0, len); t += len + gap; }
  return bufs.map(() => len);
}, { songs: SONGS, gap: GAP, len: LEN });
await player.bringToFront();
await page.waitForTimeout((secs[0] * 0.4 + 2) * 1000);
await page.bringToFront(); await page.waitForTimeout(400); await shot('3-recording'); await player.bringToFront();
const total = secs.reduce((a, b) => a + b + GAP, 0);
await page.waitForFunction(n => window.__vamper.songs.filter(s => s.score.final).length === n, SONGS.length, { timeout: (total + 25) * 1000, polling: 500 }).catch(() => {});
await page.bringToFront(); await page.waitForTimeout(600); await shot('4-done');

let bad = 0;
for (let i = 0; i < SONGS.length; i++) {
  const r = await page.evaluate(async ({ i, src, len }) => {
    const L = window.__vamper, s = L.songs[i];
    if (!s) return null;
    if (L.song !== s) L.select(i);
    // Compare with what was played, at the point where the two line up best; both at this context's rate.
    const o = await L.deck.ctx.decodeAudioData(await (await fetch(src)).arrayBuffer()), a = s.buffer.getChannelData(0), b = o.getChannelData(0), sr = o.sampleRate, n = sr;
    const err = (from, lag) => { let e = 0, p = 1e-9; for (let k = 0; k < n; k += 2) { const x = b[from + k] ?? 0, d = (a[from + k + lag] ?? 0) - x; e += d * d; p += x * x; } return p < 1 ? 0 : e / p; };
    let lag = 0, low = Infinity;
    for (let l = -4 * sr; l < 0.5 * sr; l++) { const e = (() => { let e = 0; for (let k = 0; k < 2000; k += 2) e += ((a[30 * sr + k + l] ?? 0) - b[30 * sr + k]) ** 2; return e; })(); if (e < low) { low = e; lag = l; } }
    const track = []; let l = lag;
    for (let t = 4; t < len - 3; t++) { let e = err(t * sr, l), best = l; if (e > 1e-3) for (let d = -800; d <= 800; d++) { const x = err(t * sr, l + d); if (x < e) { e = x; best = l + d; } } if (best !== l) track.push(`${t}s: ${best - l}`); l = best; track.worst = Math.max(track.worst ?? 0, e); }
    return { name: s.name, sec: s.buffer.duration, played: len, worst: track.worst, slips: [...track], bars: s.score.beats.filter(x => x.downbeat).length, bpm: s.score.tempo.at(-1)?.bpm, holds: L.holds().map(h => `${h.name} ${h.mode}`) };
  }, { i, src: `/${SONGS[i]}.wav`, len: LEN });
  const ok = r && Math.abs(r.sec - r.played) < 5 && r.worst < 0.1 && r.slips.every(x => Math.abs(x.split(' ')[1]) < 16) && r.holds.some(h => h.endsWith('riff'));
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${SONGS[i]}: ${JSON.stringify(r)}`);
}
const db = await page.evaluate(() => new Promise(r => { const q = indexedDB.open('vamper-rack', 1); q.onsuccess = () => { const g = q.result.transaction('songs').objectStore('songs').count(); g.onsuccess = () => r(g.result); }; }));
if (db) bad++;
console.log(`${db ? 'FAIL' : 'ok  '} recordings kept on disk: ${db}`);
await page.click('#rec-stop'); await page.waitForTimeout(300); await shot('5-stopped');
if (errors.length) { bad++; console.log('page errors:', errors); }
await browser.close(); server.close();
console.log(bad ? `\n${bad} failed` : '\nevery song came through whole');
process.exit(bad ? 1 : 0);

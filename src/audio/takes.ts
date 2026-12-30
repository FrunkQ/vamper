// Finds the songs in a stream of sound: where each one begins and where it ends. Pure (no browser),
// fed block by block as a tab plays (capture.ts), so tools/capture-test.mjs can check it.
//
// Every 10 ms gets a loudness. A stretch well below the song's own level is a gap. A long gap ends
// the song. A short one may be a stop inside it, so the finder keeps listening and compares the
// sound (tone colour and notes) either side: the longer the gap, the less different it need be.
// Then the edges: the quiet start of a fade-in and the tail of a fade-out belong to the song, the
// silence around them does not. Songs that run into each other leave no gap: mark() cuts there by
// hand, and rejoin() undoes the last cut.
import { FFT } from '../analysis/dsp';

/** How a take starts: from silence, or already playing when the recording began. */
export type TakeStart = 'found' | 'partway';
/** Why it ends: the silence after it, mark(), stop() while it still played, or the length limit. */
export type TakeEnd = 'found' | 'marked' | 'stopped' | 'limit';

/** One song, cut from the stream at its own beginning and end. */
export interface Take {
  L: Float32Array; R: Float32Array; rate: number; sec: number;
  start: TakeStart; end: TakeEnd;
  /** Highest sample (1 is full scale). */
  peak: number;
  /** Short holes torn in the sound (the machine was too busy, or the player stuttered). */
  dropouts: number;
}

/** A gap this long always ends the song (seconds). */
const SURE = 5;
/** A gap shorter than this is only a rest. */
const REST = 0.3;
/** How much of the sound either side of a short gap is compared, and the least to go on. */
const COMPARE = 12, COMPARE_MIN = 5;
/** Less than this is not a song: a jingle, an advert, a click. */
const MIN_SONG = 40;
/** Nobody meant this to be one song. */
const MAX_SONG = 15 * 60;
/** A gap is this far (dB) below the song's own level, within these limits, so the player's volume hardly matters. */
const BELOW = 45, GAP_MAX = -50, GAP_MIN = -80;
/** Edges are followed this much further down (dB), for at most this long, to keep a fade whole. */
const FADE_DB = 12, FADE_SEC = 4;

/** How long after the music stops the last cut can still be undone (seconds). */
const UNDO = 60;

const BANDS = 24, FFT_N = 4096, EVERY = 10;
interface Chunk { at: number; L: Float32Array; R: Float32Array }
interface Gap { from: number; to: number }

/** A gap this soon before a longer one is only the song dying away. */
const TAIL = 4;
/** Less sound than this between two silences is a click or a last echo, not worth a mention. */
const CRUMB = 5;

/**
 * Is a short gap the end of a song? `unlike` is how different the sound is after it (0 same, 1 very),
 * `sung` how long the song had run. On real songs (tools/take-probe.mjs) a stop of a second comes
 * back as much the same sound, two songs by one band are 0.32 apart at the closest, most over 0.4.
 */
export function endsSong(gapSec: number, unlike: number, sung: number): boolean {
  if (gapSec >= SURE) return true;
  const need = gapSec >= 1.5 ? 0.2 : gapSec >= 0.8 ? 0.28 : 0.45;
  return unlike >= need + (sung < MIN_SONG ? 0.2 : sung < 90 ? 0.1 : 0);
}

export class TakeFinder {
  /** A song is complete. */
  onTake: ((t: Take) => void) | null = null;
  /** Something too short to be a song went by (seconds). */
  onSkip: ((sec: number) => void) | null = null;
  /** Each short gap and what was made of it, for tests. */
  onGap: ((g: { at: number; sec: number; unlike: number; sung: number; cut: boolean }) => void) | null = null;

  private readonly hop: number;
  private chunks: Chunk[] = [];
  private n = 0;            // samples kept so far (silence between songs is not)
  private total = 0;        // samples heard so far
  // One entry per hop from the start of the tape: loudness (dB) and, every EVERY hops, the sound's colour.
  private db: number[] = [];
  private colour: (Float32Array | null)[] = [];
  private base = 0;         // the hop db[0] stands for
  private sum = 0; private fill = 0;
  private ring = new Float32Array(FFT_N); private ringAt = 0;
  private fft = new FFT(FFT_N); private mags = new Float32Array(FFT_N / 2 + 1); private flat = new Float32Array(FFT_N);
  // The take under way (sample positions; -1 when there is none), and the one before it, for rejoin().
  private from = -1; private startKind: TakeStart = 'found';
  private before: { from: number; start: TakeStart } | null = null;
  private lastLoud = 0;     // the end of the last hop above the gap level
  private power = 0; private loudHops = 0;
  private gaps: Gap[] = [];
  private floor = 0;        // where the song before ended: this one can't start earlier

  constructor(readonly rate: number, private opts: { minSong?: number } = {}) { this.hop = Math.round(rate / 100); }

  private get minSong() { return this.opts.minSong ?? MIN_SONG; }
  /** Seconds of the song under way (0 between songs). */
  get sec() { return this.from < 0 ? 0 : (this.lastLoud - this.from) / this.rate; }
  /** Seconds since the last sound, while a song is under way. */
  get quietSec() { return this.from < 0 ? 0 : (this.n - this.lastLoud) / this.rate; }
  get partway() { return this.from >= 0 && this.startKind === 'partway'; }
  /** Whether the last cut can be undone. */
  get canRejoin() { return this.before !== null; }
  /** Memory the tape takes, in bytes. */
  get bytes() { return this.chunks.reduce((a, c) => a + c.L.length * 8, 0); }

  /** The next stretch of sound. The arrays are kept, not copied. */
  add(L: Float32Array, R: Float32Array) {
    this.chunks.push({ at: this.n, L, R });
    for (let i = 0; i < L.length; i++) {
      const l = L[i], r = R[i];
      this.sum += l * l + r * r;
      this.ring[this.ringAt] = (l + r) / 2;
      this.ringAt = (this.ringAt + 1) % FFT_N;
      this.n++; this.total++;
      if (++this.fill === this.hop) { this.step(10 * Math.log10(this.sum / (2 * this.hop) + 1e-12)); this.fill = 0; this.sum = 0; }
    }
    // Between songs only the last moments are kept (a fade-in starts below the gap level), and after a
    // while the last cut can no longer be undone.
    if (this.from < 0 && this.before && this.n - this.lastLoud > UNDO * this.rate) this.before = null;
    if (this.from < 0) this.forget(Math.min(this.before?.from ?? Infinity, this.n - FADE_SEC * this.rate));
  }

  /** The level below which this song counts as silent, in dB. */
  private get gapDb() { return Math.max(GAP_MIN, Math.min(GAP_MAX, 10 * Math.log10(this.power / Math.max(1, this.loudHops) + 1e-12) - BELOW)); }

  private step(db: number) {
    const hop = this.base + this.db.length, at = (hop + 1) * this.hop;
    this.db.push(db);
    this.colour.push(hop % EVERY === 0 && db > GAP_MIN ? this.listen() : null);
    const loud = db > (this.from < 0 ? GAP_MAX - 10 : this.gapDb);
    if (loud) {
      if (this.from < 0) {
        this.from = at - this.hop; this.power = 0; this.loudHops = 0; this.gaps = [];
        this.startKind = this.total < this.rate * 1.5 ? 'partway' : 'found';
      } else if (at - this.hop - this.lastLoud >= REST * this.rate) this.gaps.push({ from: this.lastLoud, to: at - this.hop });
      this.lastLoud = at;
      this.power += 10 ** (db / 10); this.loudHops++;
    }
    if (this.from < 0) return;
    if (this.n - this.lastLoud >= SURE * this.rate) { this.settle(true); if (this.from >= 0) this.finish(this.lastLoud, this.n, 'found'); this.from = -1; return; }
    if (hop % EVERY === 0) this.settle(false);
    if (this.from >= 0 && this.n - this.from >= MAX_SONG * this.rate) this.finish(this.n, this.n, 'limit');
  }

  /** Decides on the short gaps so far that have enough sound after them (or, with `now`, on all of them). */
  private settle(now: boolean) {
    while (this.gaps.length) {
      const g = this.gaps[0], after = (this.lastLoud - g.to) / this.rate;
      if (!now && after < COMPARE) return;
      const then = this.gaps[1], long = (x: Gap) => x.to - x.from;
      this.gaps.shift();
      if (then && then.from - g.to < TAIL * this.rate && long(then) > long(g)) continue;
      const unlike = after < COMPARE_MIN ? 0 : this.unlike(g), sec = (g.to - g.from) / this.rate, sung = (g.from - this.from) / this.rate;
      const cut = endsSong(sec, unlike, sung);
      this.onGap?.({ at: g.from / this.rate, sec, unlike, sung, cut });
      if (cut) this.finish(g.from, g.to, 'found');
    }
  }

  /** The song under way ends at `end`; the next, if any sound follows, begins at `next`. */
  private finish(end: number, next: number, kind: TakeEnd) {
    const a = this.edge(this.from, -1, this.floor), b = this.edge(end, 1, next > end ? next : end), start = this.startKind, sec = (b - a) / this.rate;
    if (sec >= (kind === 'marked' ? 5 : this.minSong)) this.onTake?.(this.cut(a, Math.max(a, b), start, kind));
    else if (sec >= CRUMB) this.onSkip?.(sec);
    if (sec >= CRUMB) this.before = { from: this.from, start };
    this.forget(this.before?.from ?? this.from);
    this.floor = b; this.power = 0; this.loudHops = 0;
    this.from = next; this.startKind = kind === 'found' ? 'found' : 'partway';
    this.lastLoud = Math.max(this.lastLoud, next);
    if (kind === 'marked') this.startKind = 'found';
  }

  /** Follows a fade from a loud edge outwards (dir -1: back from a start, 1: on from an end), then leaves a breath; never past `limit`. */
  private edge(at: number, dir: 1 | -1, limit: number): number {
    const low = this.gapDb - FADE_DB, max = Math.round(FADE_SEC * 100);
    let h = Math.round(at / this.hop) - this.base - (dir < 0 ? 1 : 0), k = 0;
    while (k < max && h >= 0 && h < this.db.length && this.db[h] > low) { h += dir; k++; }
    const breath = (dir < 0 ? 0.03 : 0.15) * this.rate;
    const to = Math.round(at + dir * (k * this.hop + breath));
    return dir < 0 ? Math.max(this.chunks[0]?.at ?? 0, limit, to) : Math.min(this.n, limit, to);
  }

  private cut(a: number, b: number, start: TakeStart, end: TakeEnd): Take {
    const L = new Float32Array(b - a), R = new Float32Array(b - a);
    for (const c of this.chunks) {
      const from = Math.max(a, c.at), to = Math.min(b, c.at + c.L.length);
      if (to > from) { L.set(c.L.subarray(from - c.at, to - c.at), from - a); R.set(c.R.subarray(from - c.at, to - c.at), from - a); }
    }
    let peak = 0, dropouts = 0, hole = 0;
    const torn = (i: number) => Math.abs(L[i]) + Math.abs(R[i]) > 0.02;
    for (let i = 0; i < L.length; i++) {
      peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
      if (L[i] === 0 && R[i] === 0) { hole++; continue; }
      // Dead silence that starts and stops in the middle of a wave is a hole, not a rest.
      if (hole > this.rate * 0.002 && hole < this.rate * 0.25 && i > hole && torn(i) && torn(i - hole - 1)) dropouts++;
      hole = 0;
    }
    // A cut into sound would click: a few milliseconds of fade.
    const f = Math.min(L.length >> 1, Math.round(this.rate * 0.005));
    for (let i = 0; i < f; i++) { const g = i / f, j = L.length - 1 - i; L[i] *= g; R[i] *= g; L[j] *= g; R[j] *= g; }
    return { L, R, rate: this.rate, sec: L.length / this.rate, start, end, peak, dropouts };
  }

  /** Drops the tape before `at`. */
  private forget(at: number) {
    let k = 0;
    while (k < this.chunks.length && this.chunks[k].at + this.chunks[k].L.length <= at) k++;
    if (k) this.chunks.splice(0, k);
    const h = Math.floor((this.chunks[0]?.at ?? this.n) / this.hop) - this.base;
    if (h > 0) { this.db.splice(0, h); this.colour.splice(0, h); this.base += h; }
  }

  /** A new song starts about now (the listener says so): cut at the quietest moment of the last few seconds. */
  mark() {
    if (this.from < 0) return;
    this.settle(true);
    const end = this.db.length, w = 10; // 100 ms
    let best = end, low = Infinity;
    for (let h = Math.max(Math.round(this.from / this.hop) - this.base + 100, end - 400); h + w <= end; h++) {
      let s = 0;
      for (let k = 0; k < w; k++) s += 10 ** (this.db[h + k] / 10);
      if (s < low) { low = s; best = h + w / 2; }
    }
    const at = Math.min(this.n, (this.base + best) * this.hop);
    this.gaps = [];
    this.finish(at, at, 'marked');
  }

  /** The last cut was wrong: what went before belongs to the song under way. False if it can't be undone. */
  rejoin(): boolean {
    if (!this.before) return false;
    if (this.from < 0) this.lastLoud = this.n;
    this.from = this.before.from; this.startKind = this.before.start; this.before = null; this.floor = 0;
    return true;
  }

  /** The stream is over: whatever is under way ends here. */
  stop() {
    this.settle(true);
    if (this.from >= 0) { const quiet = this.quietSec >= REST; this.finish(this.lastLoud, this.n, quiet ? 'found' : 'stopped'); }
    this.from = -1; this.chunks = []; this.before = null;
  }

  /** The colour of the last FFT_N samples: loudness in BANDS bands (half-octaves or so), then the twelve notes. */
  private listen(): Float32Array {
    const f = this.flat, m = this.mags, v = new Float32Array(BANDS + 12);
    f.set(this.ring.subarray(this.ringAt)); f.set(this.ring.subarray(0, this.ringAt), FFT_N - this.ringAt);
    this.fft.magnitudes(f, 0, m);
    for (let k = 3; k < m.length; k++) {
      const hz = (k * this.rate) / FFT_N, p = m[k] * m[k];
      if (hz > 14000) break;
      v[Math.min(BANDS - 1, Math.floor((BANDS * Math.log2(hz / 30)) / Math.log2(14000 / 30)))] += p;
      if (hz > 110 && hz < 2000) v[BANDS + (((Math.round(12 * Math.log2(hz / 440)) % 12) + 12) % 12)] += m[k];
    }
    return v;
  }

  /** How different the sound is after a gap from before it: 0 the same, about 1 another record. */
  private unlike(g: Gap): number {
    const mean = (from: number, to: number) => {
      const v = new Float64Array(BANDS + 12);
      let n = 0;
      for (let h = Math.max(0, Math.round(from / this.hop) - this.base); h < Math.min(this.colour.length, Math.round(to / this.hop) - this.base); h++) {
        const c = this.colour[h];
        if (c) { for (let k = 0; k < v.length; k++) v[k] += c[k]; n++; }
      }
      const tone = Array.from(v.subarray(0, BANDS), p => 10 * Math.log10(p / Math.max(1, n) + 1e-9)), mid = tone.reduce((a, b) => a + b, 0) / BANDS;
      return { tone: tone.map(d => d - mid), notes: v.subarray(BANDS) };
    };
    const a = mean(Math.max(this.from, g.from - COMPARE * this.rate), g.from), b = mean(g.to, g.to + COMPARE * this.rate);
    const tone = Math.sqrt(a.tone.reduce((s, d, i) => s + (d - b.tone[i]) ** 2, 0) / BANDS);
    let ab = 0, aa = 0, bb = 0;
    const ma = a.notes.reduce((x, y) => x + y, 0) / 12, mb = b.notes.reduce((x, y) => x + y, 0) / 12;
    for (let i = 0; i < 12; i++) { const x = a.notes[i] - ma, y = b.notes[i] - mb; ab += x * y; aa += x * x; bb += y * y; }
    const notes = aa * bb ? 1 - ab / Math.sqrt(aa * bb) : 0;
    this.lastUnlike = { tone, notes };
    return Math.min(1, tone / 16 + notes * 0.35);
  }
  /** The last comparison's two parts, for tests: tone (dB) and notes (0..2). */
  lastUnlike = { tone: 0, notes: 0 };
}

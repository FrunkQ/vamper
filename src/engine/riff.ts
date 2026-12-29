// Riffing: play a passage's bars in a varied order, the way a band vamps, instead of a tape loop.
// A graph over the passage's bars says which bar may follow which: always the next one (the last
// bar's next is the first, the loop's own wrap), plus a jump i -> j wherever bar j sounds like the
// bar that would have followed i (and j's bar before sounds like i), and the cut is not a loudness
// step, and what rings across the bar line is alike. A seeded walk then picks the bars: mostly in
// order, a jump every few bars, preferably where a phrase starts, never the same jump twice running,
// never out of or into a sung line, and always to the same place in a phrase (the song's own phrases,
// from the score), so the music keeps breathing in fours. It remembers and thinks ahead: every few
// bars it makes up a handful of ways to play the next sixteen and takes the one with the best cuts
// and the least of what was just heard (see plan()). Pure, so the deck and the Node join test share it.
import type { BarFeature, Score } from '../score/types';
import { voiceAcross, VOICE_QUIET } from './plan';

export interface RiffOptions {
  /** The same seed gives the same riff (from the same bar, with the same voice curve). */
  seed?: number;
  /** About how many bars between jumps (default 4). */
  jumpEvery?: number;
  /** How alike (0..1) two bars must sound for a jump between them (default 0.8). With `seam`, a cut that sounds right makes up for some of it: down to 0.16 less where the sound across it is the same. */
  minSimilarity?: number;
  /** Loudness step (dB) of a cut from grid time `out` to grid time `into` (Cutter.score); jumps above `maxDb` are refused. */
  joinDb?: (out: number, into: number) => number;
  /** How alike (0..1) the sound is either side of a cut from grid time `out` to `into` (Cutter.seam); jumps below `minSeam` are refused. */
  seam?: (out: number, into: number) => number;
  /** Default 0.6. */
  minSeam?: number;
  /** Default 3 dB, the level at which a loop's wrap is flagged as likely audible. */
  maxDb?: number;
}

/** A possible jump: after bar `from` (0-based in the passage) play bar `to`; how alike the bars are (0..1), the cut's loudness step (dB, null when not measured) and how alike the sound is across it (0..1, when measured). */
export interface RiffJump { from: number; to: number; sim: number; db: number | null; seam?: number }

/** A stretch the deck plays in one go: grid times `from`..`to` (whole bars in order), entered by `jump` (null: the start, or the loop's wrap). */
export interface RiffRun { from: number; to: number; first: number; jump: RiffJump | null }

/** The walk plans this many bars ahead, plays this many of them before it plans again, and picks from this many plans. */
const PLAN_BARS = 16, PLAN_KEEP = 8, PLANS = 40;
/** It counts a stretch of four bars as repeated when it was played within this many bars. */
const MEMORY = 48;

/** How alike two bars sound, 0..1: drum grid, harmony and bass notes (as the analyser compares phrases), less a little for a loudness difference. */
export function barSimilarity(a: BarFeature, b: BarFeature): number {
  const parts: [number[], number[], number][] = [[a.grid, b.grid, 1], [a.chroma, b.chroma, 0.64], [a.bass, b.bass, 0.36]];
  let s = 0, w = 0;
  for (const [x, y, k] of parts) { s += k * cosine(x, y); w += k; }
  const loud = Math.max(...a.db.map((v, i) => Math.abs(v - (b.db[i] ?? v))));
  return Math.max(0, s / w - Math.max(0, loud - 2) * 0.03);
}

function cosine(a: number[], b: number[]) {
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * (b[i] ?? 0); na += a[i] * a[i]; nb += (b[i] ?? 0) ** 2; }
  return na > 0 && nb > 0 ? d / Math.sqrt(na * nb) : na === 0 && nb === 0 ? 1 : 0;
}

/** A small seeded random generator (mulberry32), 0..1. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

/** A seed from text (a song's hash and a cue's start), so a cue riffs the same way every time until rerolled. */
export function seedOf(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

/** How much less alike two bars may be when the sound across the cut is the same. */
const SEAM_EASE = 0.16;

interface Step { bar: number; jump: RiffJump | null }

export class Riff {
  /** Downbeat times of the passage's bars, plus its end: bar k is times[k]..times[k + 1]. */
  readonly times: number[];
  /** Possible jumps out of each bar (index = the bar played before the jump). */
  readonly jumps: RiffJump[][];
  /** Fallback when the score has no phrases: bars a jump keeps the place in, 4 when the passage is whole phrases of at least 8 bars, 2 for other even lengths, else 1. */
  readonly unit: number;
  /** Each bar's place in its phrase (0 = a phrase start), from the song's phrases; see place(). */
  private places: number[];
  /** Song bar numbers (1-based) of the bars chosen so far, the latest last (up to 64), for the readout. */
  readonly path: number[] = [];
  private rng: () => number;
  private every: number;
  private since = 0;
  private lastJump = '';
  /** The bars planned but not yet played, each with the jump into it, if any. */
  private queue: Step[] = [];
  /** How well the passage's last bar leads back to its first (0..1): as well as the best place inside it where a like bar comes round again. */
  readonly wrap: number;
  /** The bars played (0-based in the passage), the latest last (up to MEMORY), and when each was last played (never: absent). */
  private played: number[] = [];
  private heard = new Map<number, number>();
  private step = 0;
  private upcoming: Step = { bar: 0, jump: null };
  private firstBar: number;

  constructor(private score: Score, from: number, to: number, opts: RiffOptions = {}) {
    const downbeats = score.beats.filter(b => b.downbeat).map(b => b.t);
    this.times = [...downbeats.filter(t => t >= from - 0.02 && t < to - 0.02), to];
    const n = this.bars;
    this.firstBar = downbeats.filter(t => t < from - 0.02).length + 1;
    this.unit = n >= 8 && n % 4 === 0 ? 4 : n >= 4 && n % 2 === 0 ? 2 : 1;
    this.places = this.times.slice(0, n).map((_, k) => {
      const bar = this.firstBar + k, p = score.phrases.find(x => bar >= x.bar && bar < x.bar + x.bars);
      return p ? bar - p.bar : k % this.unit;
    });
    this.rng = seeded(opts.seed ?? 1);
    this.every = Math.max(2, opts.jumpEvery ?? 4);
    const min = opts.minSimilarity ?? 0.8, maxDb = opts.maxDb ?? 3, minSeam = opts.minSeam ?? 0.6;
    const feats = this.times.slice(0, n).map(t => score.bars?.find(b => Math.abs(b.t - t) < 0.05) ?? null);
    this.jumps = this.times.slice(0, n).map((_, i) => {
      const out: RiffJump[] = [], nat = (i + 1) % n;
      for (let j = 0; j < n; j++) {
        if (j === nat || this.places[j] !== this.places[nat]) continue;
        // Bar j must sound like the bar it replaces, and the bar before j like bar i: the jump then
        // lands in the same musical place.
        const fi = feats[i], fn = feats[nat], fj = feats[j], fp = feats[(j - 1 + n) % n];
        // The cut's step compares what we land on with what would have played: the next bar, or
        // after the last bar the first (the loop's own wrap, already accepted with the passage).
        const step = () => (opts.joinDb ? opts.joinDb(this.times[nat === 0 ? 0 : i + 1], this.times[j]) : null);
        let sim: number, db: number | null = null;
        if (fi && fn && fj && fp) sim = 0.65 * barSimilarity(fj, fn) + 0.35 * barSimilarity(fp, fi);
        else if (opts.joinDb) sim = 1 - (db = step())! / 6; // no features (an old score): the audio alone
        else continue;
        if (sim < min - (opts.seam ? SEAM_EASE : 0)) continue;
        db ??= step();
        if (db !== null && db > maxDb) continue;
        // What the ear gets is the cut: where the sound carries straight across, the bars may differ more
        // (a drummer's fill, a busier bass), since the music goes on from there as it was recorded.
        const seam = opts.seam?.(this.times[i + 1], this.times[j]);
        if (seam !== undefined && (seam < minSeam || sim < min - SEAM_EASE * Math.min(1, (seam - minSeam) / (1 - minSeam)))) continue;
        out.push({ from: i, to: j, sim: Math.round(sim * 100) / 100, db: db === null ? null : Math.round(db * 10) / 10, ...(seam === undefined ? {} : { seam: Math.round(seam * 100) / 100 }) });
      }
      return out;
    });
    const first = feats[0], last = feats[n - 1];
    let wrap = first && last ? 0 : 1;
    if (first && last) for (let k = 0; k < n - 1; k++) {
      const a = feats[k], b = feats[k + 1];
      if (a && b && this.places[k + 1] === this.places[0]) wrap = Math.max(wrap, 0.65 * barSimilarity(b, first) + 0.35 * barSimilarity(a, last));
    }
    this.wrap = wrap;
  }

  get bars() { return this.times.length - 1; }
  /** Bar k's place in its phrase, 0 for a phrase start: a jump only lands on a bar with the same place as the one it replaces. */
  place(k: number) { return this.places[((k % this.bars) + this.bars) % this.bars]; }
  /** How many jumps the graph has (before the voice curve rules any out). */
  get jumpCount() { return this.jumps.reduce((a, js) => a + js.length, 0); }
  /** The bar (0-based in the passage) playing at song time t, or -1 outside it. */
  barAt(t: number): number {
    for (let k = this.bars - 1; k >= 0; k--) if (t >= this.times[k] - 0.02) return t < this.times[this.bars] ? k : -1;
    return -1;
  }
  /** True when grid time t is the end of one of the passage's bars (where a run can end). */
  ends(t: number) { return this.times.some((x, k) => k > 0 && Math.abs(x - t) < 1e-6); }

  /** Whether a jump is clear of sung lines at both its cut (out) and where it lands (in). Unknown voice counts as clear. */
  voiceClear(j: RiffJump): boolean {
    const a = voiceAcross(this.score, this.times[j.from + 1]), b = voiceAcross(this.score, this.times[j.to]);
    return (a === null || a < VOICE_QUIET) && (b === null || b < VOICE_QUIET);
  }

  /** Start (or restart) the walk at bar k; the next run begins there. */
  start(k: number) { this.upcoming = { bar: Math.max(0, Math.min(this.bars - 1, k)), jump: null }; this.since = 0; this.queue = []; }

  /** The next stretch to play: from the bar chosen last time, in order, until the walk jumps or wraps. */
  next(): RiffRun {
    const first = this.upcoming;
    let k = first.bar;
    for (;;) {
      this.note(k);
      const d = this.after(k);
      if (d.jump || d.bar !== k + 1) { this.upcoming = d; break; }
      k = d.bar;
    }
    return { from: this.times[first.bar], to: this.times[k + 1], first: first.bar, jump: first.jump };
  }

  /** What follows bar i, from the plan (made afresh when it runs out, or when a voice turns out to lie across its next jump). */
  private after(i: number): Step {
    this.since++;
    const planned = this.queue[0];
    if (!planned || (planned.jump && !this.voiceClear(planned.jump))) this.queue = this.plan(i).slice(0, PLAN_KEEP);
    const d = this.queue.shift()!;
    if (d.jump || d.bar !== i + 1) this.since = 0;
    if (d.jump) this.lastJump = `${d.jump.from}>${d.jump.to}`;
    return d;
  }

  /**
   * The next PLAN_BARS bars after bar i: the best of PLANS made up at random. A plan loses for every
   * join (more for a poorer match, the loop's own wrap included, so a part whose last bar leads
   * elsewhere is left before its end) and for every four bars in a row that were played not long ago
   * (more the more recent), and gains for bars not heard yet or not for a while.
   */
  private plan(i: number): Step[] {
    const clear = this.jumps.map(js => js.filter(j => this.voiceClear(j)));
    let best: Step[] = [], top = -Infinity;
    for (let p = 0; p < PLANS; p++) {
      const steps: Step[] = [], past = [...this.played], fresh = new Set<number>();
      let bar = i, since = this.since, score = 0, lastJump = this.lastJump;
      for (let k = 0; k < PLAN_BARS; k++) {
        const nat = (bar + 1) % this.bars;
        let jump: RiffJump | null = null;
        // Mostly in order: a jump after at least `every` - 1 bars, usually where a phrase starts.
        if (since >= this.every - 1 && this.rng() < (this.places[nat] === 0 ? 0.6 : since > this.every ? 0.25 : 0.08)) {
          const o = clear[bar].filter(j => `${j.from}>${j.to}` !== lastJump);
          jump = o[Math.floor(this.rng() * o.length)] ?? null;
        }
        if (jump) { score -= 0.3 + 3 * (1 - (jump.sim + (jump.seam ?? jump.sim)) / 2); lastJump = `${jump.from}>${jump.to}`; }
        else if (nat !== bar + 1) score -= 0.3 + 3 * (1 - this.wrap);
        since = jump || nat !== bar + 1 ? 1 : since + 1;
        bar = jump ? jump.to : nat;
        steps.push({ bar, jump });
        const ago = this.heard.get(bar);
        if (ago === undefined && !fresh.has(bar)) score += 0.6;
        else score += 0.3 * Math.min(1, fresh.has(bar) ? 0 : (this.step + k - ago!) / this.bars);
        fresh.add(bar);
        past.push(bar);
        const back = repeatedAgo(past);
        if (back) score -= 1.1 * (1 - back / MEMORY);
      }
      if (score > top) { top = score; best = steps; }
    }
    return best;
  }

  private note(k: number) { this.heard.set(k, this.step++); this.played.push(k); if (this.played.length > MEMORY) this.played.shift(); this.path.push(this.firstBar + k); if (this.path.length > 64) this.path.shift(); }
}

/** How many bars ago the last four bars of `past` were played in the same order, or 0 if they weren't within MEMORY. */
function repeatedAgo(past: number[]): number {
  const n = past.length;
  for (let back = 1; back <= MEMORY && back + 4 <= n; back++) {
    let same = true;
    for (let q = 1; q <= 4 && same; q++) same = past[n - q] === past[n - q - back];
    if (same) return back;
  }
  return 0;
}

// Records what another browser tab is playing, through the browser's own share prompt, and hands over
// each song whole (takes.ts finds where it begins and ends). The sound is the tab's own, before the
// speakers: stereo, with the browser's voice processing off and nothing compressed again.
//
// The samples are read straight off the shared track (MediaStreamTrackProcessor), which keeps every one.
// The usual way, through an audio context, runs on a second clock and now and then drops or repeats a
// few milliseconds to keep up (tools/capture-tab.mjs would hear it); it is only the fallback. Either
// way, pausing Vamper's music or a busy page doesn't disturb the recording. Chrome and Edge on a computer can do this; Firefox and
// Safari share no tab sound. Recordings live in memory; nothing is sent or stored from here.
import { TakeFinder, type Take } from './takes';

/** What the reader may fall behind by while the page is busy, in 10 ms pieces. */
const SPARE = 3000;
const BLOCK = 4096;
const RECORDER = `registerProcessor('tab-recorder', class extends AudioWorkletProcessor {
  constructor() { super(); this.n = 0; this.L = new Float32Array(${BLOCK}); this.R = new Float32Array(${BLOCK}); }
  process(inputs) {
    const l = inputs[0][0], r = inputs[0][1] || l;
    if (l) { this.L.set(l, this.n); this.R.set(r, this.n); }
    this.n += 128;
    if (this.n >= ${BLOCK}) {
      this.port.postMessage([this.L, this.R], [this.L.buffer, this.R.buffer]);
      this.L = new Float32Array(${BLOCK}); this.R = new Float32Array(${BLOCK}); this.n = 0;
    }
    return true;
  }
});`;

/** Whether this browser can share a tab's sound at all. */
export const canCaptureTab = () => typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getDisplayMedia === 'function'
  && typeof AudioWorkletNode === 'function' && !/Android|iPhone|iPad|Firefox/i.test(navigator.userAgent) && /Chrom/.test(navigator.userAgent);

export class TabCapture {
  /** A song came through, whole. */
  onTake: ((t: Take) => void) | null = null;
  /** Something too short to be a song went by (seconds). */
  onSkip: ((sec: number) => void) | null = null;
  /** The sharing ended: stop() was called, the tab closed, or the browser's own Stop button. */
  onStop: (() => void) | null = null;
  /** Loudness now, 0..1, for a meter. */
  level = 0;
  live = true;
  private finder: TakeFinder;
  private startedAt = performance.now(); private everLoud = false;
  private clipped = 0;
  private hear: GainNode | null = null;
  private reader: ReadableStreamDefaultReader<AudioData> | null = null;

  private constructor(private ctx: AudioContext, private stream: MediaStream) {
    this.finder = new TakeFinder(ctx.sampleRate);
    this.finder.onTake = t => this.onTake?.(t);
    this.finder.onSkip = s => this.onSkip?.(s);
  }

  /** Asks for a tab (call it from a click). Rejects with words for the user when there is no sound to record. */
  static async start(): Promise<TabCapture> {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        // The browser insists on a picture: the smallest will do.
        video: { displaySurface: 'browser', frameRate: 1, width: 320, height: 180 },
        // Each of these left on would treat the music as a voice on a call, and may fold it to mono.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 }, suppressLocalAudioPlayback: true },
        systemAudio: 'exclude', selfBrowserSurface: 'exclude', surfaceSwitching: 'exclude', preferCurrentTab: false,
      } as DisplayMediaStreamOptions);
    } catch (e) { throw new Error((e as Error).name === 'NotAllowedError' ? 'No tab was shared.' : `This browser couldn't share a tab (${(e as Error).message}).`); }
    const drop = () => stream.getTracks().forEach(t => t.stop());
    const track = stream.getAudioTracks()[0], surface = stream.getVideoTracks()[0]?.getSettings().displaySurface;
    if (surface && surface !== 'browser') { drop(); throw new Error('That was a window or a screen. Pick a browser tab, so only the music is recorded.'); }
    if (!track) { drop(); throw new Error('That tab came without its sound. Share it again with "Also share tab audio" switched on.'); }
    const set = track.getSettings() as MediaTrackSettings & { suppressLocalAudioPlayback?: boolean };
    const ctx = new AudioContext({ latencyHint: 'playback', ...(set.sampleRate ? { sampleRate: set.sampleRate } : {}) });
    const c = new TabCapture(ctx, stream);
    try { await c.connect(track, !!set.suppressLocalAudioPlayback); } catch (e) { drop(); void ctx.close(); throw e; }
    return c;
  }

  private async connect(track: MediaStreamTrack, silenced: boolean) {
    const ctx = this.ctx, src = ctx.createMediaStreamSource(new MediaStream([track]));
    void ctx.resume();
    const Processor = (globalThis as { MediaStreamTrackProcessor?: new (o: { track: MediaStreamTrack; maxBufferSize: number }) => { readable: ReadableStream<AudioData> } }).MediaStreamTrackProcessor;
    if (Processor) { this.reader = new Processor({ track, maxBufferSize: SPARE }).readable.getReader(); void this.read(this.reader); }
    else {
      const url = URL.createObjectURL(new Blob([RECORDER], { type: 'text/javascript' }));
      try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      const node = new AudioWorkletNode(ctx, 'tab-recorder', { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: 'explicit' });
      node.port.onmessage = e => this.block(e.data[0], e.data[1]);
      src.connect(node).connect(ctx.destination); // it puts out silence, but only runs when it leads somewhere
    }
    // The tab itself is silenced while it is shared, so it can be heard (or not) from here.
    if (silenced) { this.hear = ctx.createGain(); src.connect(this.hear).connect(ctx.destination); }
    for (const t of this.stream.getTracks()) t.addEventListener('ended', () => this.stop());
  }

  /** Reads the track, gathered into blocks of about a tenth of a second. */
  private async read(from: ReadableStreamDefaultReader<AudioData>) {
    let L = new Float32Array(BLOCK), R = new Float32Array(BLOCK), n = 0;
    try {
      for (;;) {
        const { value: d, done } = await from.read();
        if (done || !this.live) { d?.close(); break; }
        const l = new Float32Array(d.numberOfFrames), r = d.numberOfChannels > 1 ? new Float32Array(d.numberOfFrames) : l;
        d.copyTo(l, { planeIndex: 0, format: 'f32-planar' });
        if (r !== l) d.copyTo(r, { planeIndex: 1, format: 'f32-planar' });
        d.close();
        for (let i = 0; i < l.length;) {
          const k = Math.min(BLOCK - n, l.length - i);
          L.set(l.subarray(i, i + k), n); R.set(r.subarray(i, i + k), n);
          n += k; i += k;
          if (n === BLOCK) { this.block(L, R); L = new Float32Array(BLOCK); R = new Float32Array(BLOCK); n = 0; }
        }
      }
    } catch (e) { console.warn('recording stopped', e); this.stop(); }
  }

  private block(L: Float32Array, R: Float32Array) {
    if (!this.live) return;
    let sum = 0, peak = 0;
    for (let i = 0; i < L.length; i++) { sum += L[i] * L[i] + R[i] * R[i]; peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i])); }
    const rms = Math.sqrt(sum / (2 * L.length)), lv = Math.min(1, Math.sqrt(rms) * 1.6);
    this.level = Math.max(lv, this.level * 0.8);
    if (rms > 0.001) this.everLoud = true;
    this.clipped = peak >= 1 ? this.clipped + 1 : Math.max(0, this.clipped - 0.05);
    this.finder.add(L, R);
  }

  /** Seconds of the song under way (0 between songs), and whether its beginning was missed. */
  get sec() { return this.finder.sec; }
  get partway() { return this.finder.partway; }
  /** The sample rate the recording is made at. */
  get rate() { return this.ctx.sampleRate; }
  /** Whether the tab can be heard from here, and hearing it. */
  get canHear() { return this.hear !== null; }
  get hearing() { return this.hear !== null && this.hear.gain.value > 0; }
  set hearing(on: boolean) { if (this.hear) this.hear.gain.value = on ? 1 : 0; }
  /** What is wrong with the sound coming in, in words for the user, or null. */
  get problem(): string | null {
    if (!this.everLoud && performance.now() - this.startedAt > 8000) return 'No sound from the tab yet. Is it playing, with its own volume up?';
    if (this.clipped > 8) return 'It is distorting. Turn the player\'s own volume down a little.';
    if (this.sec > 8 * 60) return 'No gap for a long while. If the player blends songs together, switch its crossfade off, or press New song when one starts.';
    return null;
  }
  /** A new song has just started, with no gap before it: cut here. */
  mark() { this.finder.mark(); }
  /** The last cut was wrong: put what went before back on the front of the song under way. */
  rejoin(): boolean { return this.finder.rejoin(); }
  get canRejoin() { return this.finder.canRejoin; }

  /** Stop sharing. A song under way is handed over as it is. */
  stop() {
    if (!this.live) return;
    this.live = false;
    this.stream.getTracks().forEach(t => t.stop());
    void this.reader?.cancel().catch(() => { /* already over */ });
    this.finder.stop();
    void this.ctx.close();
    this.onStop?.();
  }
}

/**
 * A take as a WAV file (24-bit, so nothing is lost), ready for Looper.add. One recorded with the
 * player's volume turned well down is brought up to a normal level.
 */
export function takeFile(t: Take, name: string): File {
  const n = t.L.length, b = new Uint8Array(44 + n * 6), v = new DataView(b.buffer), gain = t.peak > 0 && t.peak < 0.4 ? 0.9 / t.peak : 1;
  const text = (o: number, s: string) => { for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i); };
  text(0, 'RIFF'); v.setUint32(4, 36 + n * 6, true); text(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true);
  v.setUint32(24, t.rate, true); v.setUint32(28, t.rate * 6, true); v.setUint16(32, 6, true); v.setUint16(34, 24, true); text(36, 'data'); v.setUint32(40, n * 6, true);
  for (let i = 0, o = 44; i < n; i++) for (const x of [t.L[i], t.R[i]]) {
    const s = Math.max(-8388608, Math.min(8388607, Math.round(x * gain * 8388608)));
    b[o++] = s; b[o++] = s >> 8; b[o++] = s >> 16;
  }
  return new File([b], `${name}.wav`, { type: 'audio/wav' });
}

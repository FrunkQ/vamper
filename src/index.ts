// The engine as a package: what another app imports (`import { Looper } from 'vamper'`).
// Everything here is plain TypeScript over Web Audio, a Worker and IndexedDB; see docs/ENGINE.md.
export { Looper, type Cue, type LoadProgress, type LooperOptions, type LooperState, type Song } from './engine/looper';
export { voiceModel, type VoiceModel, type VoiceProgress } from './analysis/voice';
export type { JoinLog } from './engine/deck';
export { Riff, barSimilarity, seedOf, type RiffJump, type RiffOptions, type RiffRun } from './engine/riff';
export { findHolds, voiceShare, RIFF_VOICE_MAX, WRAP_MAX_DB, type Hold, type HoldTools } from './engine/holds';
export { barSpan, barStarts, barIndexAt, lastBar, snapToBar, sectionNames, voiceAt, voiceAcross, type Quantise } from './engine/plan';
export type { BarFeature, Score, Section } from './score/types';
export { TabCapture, canCaptureTab, takeFile } from './audio/capture';
export { TakeFinder, type Take, type TakeStart, type TakeEnd } from './audio/takes';

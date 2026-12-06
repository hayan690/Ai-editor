import type {
  AudioAsset,
  AudioClip,
  AudioDuckingSettings,
  AudioHeadroomReport,
  Cue,
  SfxClip,
  SfxMetadata,
  TrackMuteState,
  VolumeKeyframe,
} from '../types/studio';

const TAU = Math.PI * 2;
const noise = () => Math.random() * 2 - 1;

let sharedAC: AudioContext | null = null;
let audioUid = 1;

export const DEFAULT_DUCKING: AudioDuckingSettings = {
  enabled: true,
  duringNarration: 0.14,
  inPauses: 0.32,
  attackMs: 200,
  releaseMs: 450,
  thresholdDb: -36,
};

export const BUILT_IN_SFX_METADATA: Record<string, SfxMetadata> = {
  'Soft click': {
    sourceKind: 'builtin',
    license: 'Built-in Studio License (Royalty-free)',
    author: 'Studio Synth Engine',
    attribution: 'Built-in Soft click synthesis (no attribution required)',
  },
  Whoosh: {
    sourceKind: 'builtin',
    license: 'Built-in Studio License (Royalty-free)',
    author: 'Studio Synth Engine',
    attribution: 'Built-in Whoosh synthesis (no attribution required)',
  },
  Pop: {
    sourceKind: 'builtin',
    license: 'Built-in Studio License (Royalty-free)',
    author: 'Studio Synth Engine',
    attribution: 'Built-in Pop synthesis (no attribution required)',
  },
  Click: {
    sourceKind: 'builtin',
    license: 'Built-in Studio License (Royalty-free)',
    author: 'Studio Synth Engine',
    attribution: 'Built-in Click synthesis (no attribution required)',
  },
  Boom: {
    sourceKind: 'builtin',
    license: 'Built-in Studio License (Royalty-free)',
    author: 'Studio Synth Engine',
    attribution: 'Built-in Boom synthesis (no attribution required)',
  },
  Ding: {
    sourceKind: 'builtin',
    license: 'Built-in Studio License (Royalty-free)',
    author: 'Studio Synth Engine',
    attribution: 'Built-in Ding synthesis (no attribution required)',
  },
  Riser: {
    sourceKind: 'builtin',
    license: 'Built-in Studio License (Royalty-free)',
    author: 'Studio Synth Engine',
    attribution: 'Built-in Riser synthesis (no attribution required)',
  },
};

export function nextAudioId(): string {
  return `aud_${Date.now()}_${audioUid++}`;
}

export function getAudioContext(): AudioContext {
  if (!sharedAC) {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    sharedAC = new Ctor();
  }
  return sharedAC;
}

function synthBuffer(
  ac: AudioContext,
  sec: number,
  fn: (t: number, k: number, state: { p: number; l: number }, sampleRate: number) => number
): AudioBuffer {
  const r = ac.sampleRate;
  const n = Math.floor(sec * r);
  const b = ac.createBuffer(1, n, r);
  const d = b.getChannelData(0);
  const s = { p: 0, l: 0 };
  for (let i = 0; i < n; i++) {
    d[i] = fn(i / r, i / n, s, r);
  }
  return b;
}

export function createBuiltInSfx(): Record<string, AudioBuffer> {
  const ac = getAudioContext();
  return {
    'Soft click': synthBuffer(ac, 0.07, (t, k, s) => {
      s.l += (noise() - s.l) * 0.25;
      return (
        (Math.sin(TAU * 1500 * t) * 0.35 * Math.exp(-t * 90) + s.l * 0.5 * Math.exp(-t * 220)) *
        Math.min(1, t * 2000) *
        (1 - k)
      );
    }),
    Whoosh: synthBuffer(ac, 0.55, (_t, k, s) => {
      s.l += (noise() - s.l) * (0.02 + 0.3 * Math.sin(Math.PI * k));
      return s.l * Math.sin(Math.PI * k) ** 2 * 1.4;
    }),
    Pop: synthBuffer(ac, 0.14, (_t, k, s, r) => {
      s.p += (TAU * (700 - 500 * k)) / r;
      return Math.sin(s.p) * (1 - k) ** 2;
    }),
    Click: synthBuffer(ac, 0.05, (_t, k) => noise() * (1 - k) ** 6),
    Boom: synthBuffer(ac, 0.8, (t, k, s, r) => {
      s.p += (TAU * (90 - 50 * k)) / r;
      return (
        (Math.sin(s.p) + noise() * 0.3 * Math.exp(-t * 30)) *
        Math.exp(-t * 5) *
        Math.min(1, (1 - k) * 10)
      );
    }),
    Ding: synthBuffer(ac, 0.9, (t, k) => {
      return (
        (Math.sin(TAU * 1320 * t) + 0.5 * Math.sin(TAU * 1980 * t)) *
        0.5 *
        Math.exp(-t * 5) *
        (1 - k)
      );
    }),
    Riser: synthBuffer(ac, 0.6, (_t, k, s, r) => {
      s.p += (TAU * (200 + 1400 * k * k)) / r;
      return Math.sin(s.p) * k * Math.min(1, (1 - k) * 12) * 0.6;
    }),
  };
}

export async function decodeAudioBlob(blob: Blob): Promise<AudioBuffer> {
  const ac = getAudioContext();
  return ac.decodeAudioData(await blob.arrayBuffer());
}

export function computeWaveformPeaks(buf: AudioBuffer, bucketCount = 400): number[] {
  const ch0 = buf.getChannelData(0);
  const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : null;
  const total = ch0.length;
  if (total === 0) return [];
  const count = Math.max(24, Math.min(bucketCount, total));
  const step = total / count;
  const peaks = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    const start = Math.floor(i * step);
    const end = Math.min(total, Math.floor((i + 1) * step));
    const stride = Math.max(1, Math.floor((end - start) / 24));
    let maxVal = 0;
    for (let j = start; j < end; j += stride) {
      const a = Math.abs(ch0[j]);
      const b = ch1 ? Math.abs(ch1[j]) : 0;
      const v = a > b ? a : b;
      if (v > maxVal) maxVal = v;
    }
    peaks[i] = Math.min(1, maxVal);
  }
  return peaks;
}

export async function createAudioAsset(
  blob: Blob,
  name: string,
  existingId?: string,
  existingBuf?: AudioBuffer
): Promise<AudioAsset> {
  const buf = existingBuf || (await decodeAudioBlob(blob));
  const durationMs = Math.max(1, Math.round((buf.length / buf.sampleRate) * 1000));
  const bucketCount = Math.min(1200, Math.max(120, Math.round(durationMs / 100)));
  return {
    id: existingId || nextAudioId(),
    name,
    file: blob,
    buf,
    durationMs,
    peaks: computeWaveformPeaks(buf, bucketCount),
  };
}

export function linearToDb(linear: number): number {
  if (linear <= 0.00001) return -96;
  return Math.round(20 * Math.log10(linear) * 10) / 10;
}

const bufferPeakCache = new WeakMap<AudioBuffer, number>();

export function computeBufferPeak(buf: AudioBuffer): number {
  const cached = bufferPeakCache.get(buf);
  if (cached !== undefined) return cached;
  let peak = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const ch = buf.getChannelData(c);
    const stride = Math.max(1, Math.floor(ch.length / 120000));
    for (let i = 0; i < ch.length; i += stride) {
      const v = Math.abs(ch[i]);
      if (v > peak) peak = v;
    }
  }
  bufferPeakCache.set(buf, peak);
  return peak;
}

/**
 * Returns normalization multiplier to target -1.0 dBFS (0.89125 peak),
 * bounded to [0.25, 6.0] so silence is never boosted into noise.
 */
export function getNormalizeGain(buf: AudioBuffer, enabled?: boolean): number {
  if (!enabled) return 1;
  const peak = computeBufferPeak(buf);
  if (peak < 0.002) return 1;
  const target = 0.89125; // -1.0 dBFS
  return Math.max(0.25, Math.min(6.0, target / peak));
}

export function evaluateVolumeKeyframes(
  keyframes: VolumeKeyframe[] | undefined,
  tNorm: number,
  fallbackVol: number
): number {
  if (!keyframes || keyframes.length === 0) return fallbackVol;
  const sorted = keyframes.slice().sort((a, b) => a.t - b.t);
  const t = Math.max(0, Math.min(1, tNorm));
  if (t <= sorted[0].t) return sorted[0].volume;
  const last = sorted[sorted.length - 1];
  if (t >= last.t) return last.volume;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i];
    const b = sorted[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = Math.max(0.0001, b.t - a.t);
      const u = (t - a.t) / span;
      return a.volume + (b.volume - a.volume) * u;
    }
  }
  return fallbackVol;
}

function sampleSegmentPeakInBuffer(buf: AudioBuffer, startSec: number, endSec: number): number {
  const sr = buf.sampleRate;
  const i0 = Math.max(0, Math.min(buf.length - 1, Math.floor(startSec * sr)));
  const i1 = Math.max(i0 + 1, Math.min(buf.length, Math.ceil(endSec * sr)));
  const ch0 = buf.getChannelData(0);
  const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : null;
  const stride = Math.max(1, Math.floor((i1 - i0) / 16));
  let peak = 0;
  for (let i = i0; i < i1; i += stride) {
    const a = Math.abs(ch0[i]);
    const b = ch1 ? Math.abs(ch1[i]) : 0;
    if (a > peak) peak = a;
    if (b > peak) peak = b;
  }
  return peak;
}

function sampleSegmentRmsInBuffer(buf: AudioBuffer, startSec: number, endSec: number): number {
  const sr = buf.sampleRate;
  const i0 = Math.max(0, Math.min(buf.length - 1, Math.floor(startSec * sr)));
  const i1 = Math.max(i0 + 1, Math.min(buf.length, Math.ceil(endSec * sr)));
  const ch0 = buf.getChannelData(0);
  const stride = Math.max(1, Math.floor((i1 - i0) / 16));
  let sumSq = 0;
  let count = 0;
  for (let i = i0; i < i1; i += stride) {
    const v = ch0[i];
    sumSq += v * v;
    count++;
  }
  return count > 0 ? Math.sqrt(sumSq / count) : 0;
}

export interface DuckingCurveData {
  stepMs: number;
  gains: Float32Array;
  activeSpeechRatio: number;
}

/**
 * Computes a smooth music ducking envelope across [0, totalDurationMs] based on actual
 * voiceover energy (with cue fallback if voice waveform is empty) and hangover/attack/release smoothing.
 */
export function buildMusicDuckingCurve(params: {
  totalDurationMs: number;
  voiceAsset: AudioAsset | null;
  voiceClips: AudioClip[];
  cues: Cue[];
  voiceMuted: boolean;
  ducking?: AudioDuckingSettings;
  stepMs?: number;
}): DuckingCurveData {
  const {
    totalDurationMs,
    voiceAsset,
    voiceClips,
    voiceMuted,
    ducking = DEFAULT_DUCKING,
    stepMs = 40,
  } = params;

  const numSteps = Math.max(2, Math.ceil(Math.max(100, totalDurationMs) / stepMs) + 1);
  const gains = new Float32Array(numSteps);

  if (!ducking.enabled || voiceMuted || !voiceAsset || voiceClips.length === 0) {
    gains.fill(ducking.enabled ? ducking.inPauses : 1);
    return { stepMs, gains, activeSpeechRatio: 0 };
  }

  const thresholdLin = Math.pow(10, ducking.thresholdDb / 20);
  const rawActive = new Uint8Array(numSteps);

  for (let i = 0; i < numSteps; i++) {
    const tMs = i * stepMs;
    let isSpeech = false;
    for (const vc of voiceClips) {
      if (tMs >= vc.startMs && tMs < vc.endMs) {
        const bufStartSec = (vc.offsetMs + (tMs - vc.startMs)) / 1000;
        const bufEndSec = bufStartSec + stepMs / 1000;
        if (bufStartSec < voiceAsset.buf.duration) {
          const rms = sampleSegmentRmsInBuffer(voiceAsset.buf, bufStartSec, bufEndSec);
          if (rms >= thresholdLin) {
            isSpeech = true;
            break;
          }
        }
      }
    }
    rawActive[i] = isSpeech ? 1 : 0;
  }

  // Hangover pass (~200ms) so micro-pauses between words stay ducked smoothly
  const hangoverFrames = Math.max(1, Math.round(200 / stepMs));
  const speech = new Uint8Array(numSteps);
  let lastSpeechIdx = -9999;
  for (let i = 0; i < numSteps; i++) {
    if (rawActive[i]) lastSpeechIdx = i;
    if (i - lastSpeechIdx <= hangoverFrames) speech[i] = 1;
  }

  // Lookahead pre-attack (~100ms) so music dips smoothly right as voice enters
  const lookaheadFrames = Math.max(1, Math.round(100 / stepMs));
  for (let i = 0; i < numSteps; i++) {
    if (!speech[i]) {
      for (let k = 1; k <= lookaheadFrames && i + k < numSteps; k++) {
        if (rawActive[i + k]) {
          speech[i] = 1;
          break;
        }
      }
    }
  }

  let activeCount = 0;
  let current = speech[0] ? ducking.duringNarration : ducking.inPauses;
  const attackStep = Math.min(1, stepMs / Math.max(20, ducking.attackMs));
  const releaseStep = Math.min(1, stepMs / Math.max(20, ducking.releaseMs));

  for (let i = 0; i < numSteps; i++) {
    if (speech[i]) activeCount++;
    const target = speech[i] ? ducking.duringNarration : ducking.inPauses;
    const rate = target < current ? attackStep : releaseStep;
    current += (target - current) * rate;
    gains[i] = Math.max(0, Math.min(1, current));
  }

  return {
    stepMs,
    gains,
    activeSpeechRatio: numSteps > 0 ? activeCount / numSteps : 0,
  };
}

export function sampleDuckingAtMs(curve: DuckingCurveData, timeMs: number): number {
  const f = Math.max(0, timeMs / curve.stepMs);
  const i0 = Math.min(curve.gains.length - 1, Math.floor(f));
  const i1 = Math.min(curve.gains.length - 1, i0 + 1);
  const u = f - Math.floor(f);
  return curve.gains[i0] + (curve.gains[i1] - curve.gains[i0]) * u;
}

export function buildClipEnvelopeArray(params: {
  clipStartMs: number;
  clipEndMs: number;
  playStartMs: number;
  baseVolume: number;
  fadeInMs?: number;
  fadeOutMs?: number;
  normalizeGain?: number;
  volumeKeyframes?: VolumeKeyframe[];
  duckingCurve?: DuckingCurveData;
  duckEnabled?: boolean;
}): Float32Array {
  const {
    clipStartMs,
    clipEndMs,
    playStartMs,
    baseVolume,
    fadeInMs = 0,
    fadeOutMs = 0,
    normalizeGain = 1,
    volumeKeyframes,
    duckingCurve,
    duckEnabled = false,
  } = params;

  const totalDur = Math.max(1, clipEndMs - clipStartMs);
  const remDur = Math.max(1, clipEndMs - playStartMs);
  const count = Math.max(8, Math.min(480, Math.ceil(remDur / 30)));
  const arr = new Float32Array(count);

  for (let i = 0; i < count; i++) {
    const frac = count > 1 ? i / (count - 1) : 0;
    const tMs = playStartMs + frac * remDur;
    const withinMs = tMs - clipStartMs;
    const tNorm = withinMs / totalDur;

    let vol = evaluateVolumeKeyframes(volumeKeyframes, tNorm, baseVolume);
    if (duckEnabled && duckingCurve) {
      const duckTarget = sampleDuckingAtMs(duckingCurve, tMs);
      // Scale relative to 0.32 reference baseline so default 25-32% music clips hit target 14%/32%
      const trim = Math.max(0, Math.min(2.5, vol / 0.32));
      vol = duckTarget * trim;
    }

    let fadeGain = 1;
    if (fadeInMs > 0 && withinMs < fadeInMs) {
      fadeGain *= Math.max(0, withinMs / fadeInMs);
    }
    const remMs = clipEndMs - tMs;
    if (fadeOutMs > 0 && remMs < fadeOutMs) {
      fadeGain *= Math.max(0, remMs / fadeOutMs);
    }

    arr[i] = Math.max(0, Math.min(4, vol * normalizeGain * fadeGain));
  }
  return arr;
}

/**
 * Estimates combined master-mix peak and clipping regions in milliseconds across Voice + Music + SFX.
 */
export function analyzeAudioHeadroom(params: {
  totalDurationMs: number;
  voiceAsset: AudioAsset | null;
  musicAsset: AudioAsset | null;
  voiceClips: AudioClip[];
  musicClips: AudioClip[];
  sfxClips: SfxClip[];
  sfxMap: Record<string, AudioBuffer>;
  cues: Cue[];
  mutes: TrackMuteState;
  ducking?: AudioDuckingSettings;
}): AudioHeadroomReport {
  const {
    totalDurationMs,
    voiceAsset,
    musicAsset,
    voiceClips,
    musicClips,
    sfxClips,
    sfxMap,
    cues,
    mutes,
    ducking = DEFAULT_DUCKING,
  } = params;

  const stepMs = 40;
  const durMs = Math.max(100, totalDurationMs);
  const steps = Math.max(1, Math.ceil(durMs / stepMs));
  const duckCurve = buildMusicDuckingCurve({
    totalDurationMs: durMs,
    voiceAsset,
    voiceClips,
    cues,
    voiceMuted: mutes.voice,
    ducking,
    stepMs,
  });

  let maxLinear = 0;
  const clippedRegions: Array<{ startMs: number; endMs: number; peakDb: number }> = [];
  let activeClipStart: number | null = null;
  let activeClipPeak = 0;

  for (let i = 0; i < steps; i++) {
    const tMs = i * stepMs;
    let sumPeak = 0;

    if (!mutes.voice && voiceAsset) {
      for (const vc of voiceClips) {
        if (tMs >= vc.startMs && tMs < vc.endMs) {
          const bufS = (vc.offsetMs + (tMs - vc.startMs)) / 1000;
          if (bufS < voiceAsset.buf.duration) {
            const norm = getNormalizeGain(voiceAsset.buf, vc.normalize);
            const tNorm = (tMs - vc.startMs) / Math.max(1, vc.endMs - vc.startMs);
            let gain = evaluateVolumeKeyframes(vc.volumeKeyframes, tNorm, vc.volume) * norm;
            if ((vc.fadeInMs || 0) > 0 && tMs - vc.startMs < (vc.fadeInMs || 0)) {
              gain *= (tMs - vc.startMs) / (vc.fadeInMs || 1);
            }
            if ((vc.fadeOutMs || 0) > 0 && vc.endMs - tMs < (vc.fadeOutMs || 0)) {
              gain *= (vc.endMs - tMs) / (vc.fadeOutMs || 1);
            }
            sumPeak += sampleSegmentPeakInBuffer(voiceAsset.buf, bufS, bufS + stepMs / 1000) * gain;
          }
        }
      }
    }

    if (!mutes.music && musicAsset) {
      for (const mc of musicClips) {
        if (tMs >= mc.startMs && tMs < mc.endMs) {
          const bufS = (mc.offsetMs + (tMs - mc.startMs)) / 1000;
          if (bufS < musicAsset.buf.duration) {
            const norm = getNormalizeGain(musicAsset.buf, mc.normalize);
            const tNorm = (tMs - mc.startMs) / Math.max(1, mc.endMs - mc.startMs);
            let gain = evaluateVolumeKeyframes(mc.volumeKeyframes, tNorm, mc.volume);
            if (ducking.enabled) {
              const duckVal = sampleDuckingAtMs(duckCurve, tMs);
              gain = duckVal * Math.max(0, Math.min(2.5, gain / 0.32));
            }
            gain *= norm;
            if ((mc.fadeInMs || 0) > 0 && tMs - mc.startMs < (mc.fadeInMs || 0)) {
              gain *= (tMs - mc.startMs) / (mc.fadeInMs || 1);
            }
            if ((mc.fadeOutMs || 0) > 0 && mc.endMs - tMs < (mc.fadeOutMs || 0)) {
              gain *= (mc.endMs - tMs) / (mc.fadeOutMs || 1);
            }
            sumPeak += sampleSegmentPeakInBuffer(musicAsset.buf, bufS, bufS + stepMs / 1000) * gain;
          }
        }
      }
    }

    if (!mutes.sfx) {
      for (const sc of sfxClips) {
        const buf = sfxMap[sc.sfxName];
        if (!buf || tMs < sc.startMs || tMs >= sc.endMs) continue;
        const rate = Math.max(0.25, Math.min(4, sc.playbackRate ?? 1));
        const rawOffsetS = ((tMs - sc.startMs) / 1000) * rate;
        const bufS = sc.loop ? rawOffsetS % Math.max(0.01, buf.duration) : rawOffsetS;
        if (bufS < buf.duration) {
          const tNorm = (tMs - sc.startMs) / Math.max(1, sc.endMs - sc.startMs);
          let gain = evaluateVolumeKeyframes(sc.volumeKeyframes, tNorm, sc.volume);
          if ((sc.fadeInMs || 0) > 0 && tMs - sc.startMs < (sc.fadeInMs || 0)) {
            gain *= (tMs - sc.startMs) / (sc.fadeInMs || 1);
          }
          if ((sc.fadeOutMs || 0) > 0 && sc.endMs - tMs < (sc.fadeOutMs || 0)) {
            gain *= (sc.endMs - tMs) / (sc.fadeOutMs || 1);
          }
          sumPeak += sampleSegmentPeakInBuffer(buf, bufS, bufS + (stepMs / 1000) * rate) * gain;
        }
      }
    }

    if (sumPeak > maxLinear) maxLinear = sumPeak;
    if (sumPeak > 0.99) {
      if (activeClipStart === null) {
        activeClipStart = tMs;
        activeClipPeak = sumPeak;
      } else {
        if (sumPeak > activeClipPeak) activeClipPeak = sumPeak;
      }
    } else if (activeClipStart !== null) {
      clippedRegions.push({
        startMs: activeClipStart,
        endMs: tMs,
        peakDb: linearToDb(activeClipPeak),
      });
      activeClipStart = null;
      activeClipPeak = 0;
    }
  }

  if (activeClipStart !== null) {
    clippedRegions.push({
      startMs: activeClipStart,
      endMs: steps * stepMs,
      peakDb: linearToDb(activeClipPeak),
    });
  }

  return {
    peakLinear: maxLinear,
    peakDb: linearToDb(maxLinear),
    clipping: maxLinear > 0.99,
    clippedRegions: clippedRegions.slice(0, 8),
    duckActivePercent: Math.round(duckCurve.activeSpeechRatio * 100),
  };
}

export function scheduleClipBuffer(params: {
  ac: BaseAudioContext;
  dest: AudioNode;
  buf: AudioBuffer;
  when: number;
  offsetSec: number;
  durationSec: number;
  envelope: Float32Array;
  playbackRate?: number;
  loop?: boolean;
}): AudioBufferSourceNode {
  const {
    ac,
    dest,
    buf,
    when,
    offsetSec,
    durationSec,
    envelope,
    playbackRate = 1,
    loop = false,
  } = params;

  const src = ac.createBufferSource();
  const gain = ac.createGain();
  src.buffer = buf;
  src.playbackRate.value = Math.max(0.25, Math.min(4, playbackRate));
  src.loop = Boolean(loop);
  if (loop) {
    src.loopStart = 0;
    src.loopEnd = buf.duration;
  }

  const safeDur = Math.max(0.01, durationSec);
  const safeOffset = loop
    ? Math.max(0, offsetSec) % Math.max(0.01, buf.duration)
    : Math.max(0, offsetSec);

  try {
    gain.gain.setValueCurveAtTime(envelope, when, safeDur);
  } catch {
    gain.gain.setValueAtTime(envelope[0] ?? 1, when);
  }

  src.connect(gain).connect(dest);
  if (loop) {
    src.start(when, safeOffset, safeDur);
  } else {
    src.start(when, safeOffset, safeDur);
  }
  return src;
}

export function playAudioBuffer(
  buf: AudioBuffer,
  dest: AudioNode,
  when = 0,
  gainValue = 1,
  offset = 0,
  duration?: number
): AudioBufferSourceNode {
  const ac = getAudioContext();
  const src = ac.createBufferSource();
  const gain = ac.createGain();
  src.buffer = buf;
  gain.gain.value = gainValue;
  src.connect(gain).connect(dest);
  if (duration !== undefined && duration > 0) {
    src.start(when, Math.max(0, offset), duration);
  } else {
    src.start(when, Math.max(0, offset));
  }
  return src;
}

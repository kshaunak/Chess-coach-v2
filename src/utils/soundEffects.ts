import type { ChessComMoveClass } from './moveNotation.ts';

export type ChessSoundKind =
  | 'move'
  | 'capture'
  | 'check'
  | 'castle'
  | 'promote'
  | 'blunder'
  | 'brilliant'
  | 'success'
  | 'error';

const SOUND_STORAGE_KEY = 'chess_coach_sound_enabled';

let audioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!audioCtx) {
    try {
      audioCtx = new Ctor();
    } catch {
      return null;
    }
  }
  if (audioCtx.state === 'suspended') {
    void audioCtx.resume().catch(() => {});
  }
  return audioCtx;
}

export function getSoundEnabled(): boolean {
  if (typeof window === 'undefined') return true;
  try {
    const raw = window.localStorage.getItem(SOUND_STORAGE_KEY);
    if (raw === null) return true;
    return raw === '1';
  } catch {
    return true;
  }
}

export const SOUND_CHANGE_EVENT = 'chess-coach-sound-change';

export function setSoundEnabled(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SOUND_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage quota errors
  }
  window.dispatchEvent(new CustomEvent(SOUND_CHANGE_EVENT, { detail: enabled }));
}

function playWoodTap(ctx: AudioContext, startTime: number, freq: number, gainPeak: number, dur = 0.06): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(freq, startTime);
  osc.frequency.exponentialRampToValueAtTime(Math.max(60, freq * 0.42), startTime + dur);

  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.linearRampToValueAtTime(gainPeak, startTime + 0.005);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + dur);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startTime);
  osc.stop(startTime + dur + 0.01);
}

function playNoiseBurst(ctx: AudioContext, startTime: number, gainPeak: number, dur = 0.035, filterFreq = 1800): void {
  const sampleCount = Math.max(1, Math.floor(ctx.sampleRate * dur));
  const buffer = ctx.createBuffer(1, sampleCount, ctx.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < sampleCount; i++) {
    data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (sampleCount * 0.32));
  }

  const source = ctx.createBufferSource();
  source.buffer = buffer;

  const filter = ctx.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.setValueAtTime(filterFreq, startTime);
  filter.Q.setValueAtTime(1.1, startTime);

  const gain = ctx.createGain();
  gain.gain.setValueAtTime(gainPeak, startTime);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + dur);

  source.connect(filter);
  filter.connect(gain);
  gain.connect(ctx.destination);
  source.start(startTime);
}

function playTone(
  ctx: AudioContext,
  startTime: number,
  freq: number,
  gainPeak: number,
  dur: number,
  type: OscillatorType = 'sine',
): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, startTime);

  gain.gain.setValueAtTime(0.0001, startTime);
  gain.gain.linearRampToValueAtTime(gainPeak, startTime + 0.008);
  gain.gain.exponentialRampToValueAtTime(0.0001, startTime + dur);

  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(startTime);
  osc.stop(startTime + dur + 0.015);
}

export function playChessSound(kind: ChessSoundKind): void {
  if (!getSoundEnabled()) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  const now = ctx.currentTime;

  switch (kind) {
    case 'move':
      playWoodTap(ctx, now, 260, 0.24, 0.055);
      playNoiseBurst(ctx, now, 0.07, 0.025, 1600);
      break;
    case 'capture':
      playWoodTap(ctx, now, 190, 0.28, 0.075);
      playNoiseBurst(ctx, now, 0.16, 0.045, 2200);
      break;
    case 'castle':
      playWoodTap(ctx, now, 250, 0.22, 0.05);
      playWoodTap(ctx, now + 0.085, 290, 0.22, 0.05);
      break;
    case 'check':
      playWoodTap(ctx, now, 240, 0.22, 0.06);
      playTone(ctx, now + 0.015, 620, 0.1, 0.14, 'triangle');
      playTone(ctx, now + 0.075, 480, 0.08, 0.16, 'triangle');
      break;
    case 'promote':
      playWoodTap(ctx, now, 260, 0.2, 0.05);
      playTone(ctx, now + 0.03, 523.25, 0.1, 0.14, 'triangle');
      playTone(ctx, now + 0.1, 659.25, 0.11, 0.18, 'triangle');
      break;
    case 'blunder':
      playWoodTap(ctx, now, 160, 0.2, 0.07);
      playTone(ctx, now + 0.02, 195, 0.09, 0.22, 'sine');
      playTone(ctx, now + 0.09, 146, 0.09, 0.24, 'sine');
      break;
    case 'brilliant':
      playWoodTap(ctx, now, 260, 0.18, 0.05);
      playTone(ctx, now + 0.02, 587.33, 0.09, 0.16, 'sine');
      playTone(ctx, now + 0.09, 880, 0.08, 0.22, 'sine');
      break;
    case 'success':
      playTone(ctx, now, 523.25, 0.09, 0.12, 'triangle');
      playTone(ctx, now + 0.07, 659.25, 0.1, 0.16, 'triangle');
      break;
    case 'error':
      playTone(ctx, now, 220, 0.09, 0.14, 'sine');
      playTone(ctx, now + 0.07, 175, 0.09, 0.18, 'sine');
      break;
  }
}

export function playMoveSoundForSan(san: string, classification?: ChessComMoveClass): void {
  if (!getSoundEnabled()) return;
  if (classification === 'brilliant') {
    playChessSound('brilliant');
    return;
  }
  if (san.includes('+') || san.includes('#')) {
    playChessSound('check');
    return;
  }
  if (san.includes('=')) {
    playChessSound('promote');
    return;
  }
  if (san.startsWith('O-O')) {
    playChessSound('castle');
    return;
  }
  if (classification === 'blunder') {
    playChessSound('blunder');
    return;
  }
  if (san.includes('x')) {
    playChessSound('capture');
    return;
  }
  playChessSound('move');
}

export const MIN_REQUIRED_APP_VOLUME = 0.99;
export const VOLUME_TAMPER_COOLDOWN_MS = 1200;

export type VolumeKeyClassification = 'volume_down' | 'volume_mute' | 'volume_up' | 'other';

export type VolumeTamperReason =
  | 'hardware_mute_key'
  | 'hardware_volume_down_key'
  | 'audio_element_muted'
  | 'audio_element_lowered'
  | 'audio_context_suspended';

export interface PreExamVolumeReadinessState {
  audioEngineReady: boolean;
  testTonePlayed: boolean;
  userConfirmedMax: boolean;
  appVolumeLevel: number;
  appMuted: boolean;
}

export interface PreExamVolumeReadinessResult {
  ready: boolean;
  appVolumeOk: boolean;
  reason: string | null;
}

export function classifyVolumeKeyboardEvent(input: {
  key?: string;
  code?: string;
  keyCode?: number;
}): VolumeKeyClassification {
  const key = (input.key || '').trim();
  const code = (input.code || '').trim();
  const keyCode = typeof input.keyCode === 'number' ? input.keyCode : 0;

  if (
    key === 'AudioVolumeMute' ||
    key === 'VolumeMute' ||
    code === 'AudioVolumeMute' ||
    code === 'VolumeMute' ||
    keyCode === 173
  ) {
    return 'volume_mute';
  }

  if (
    key === 'AudioVolumeDown' ||
    key === 'VolumeDown' ||
    code === 'AudioVolumeDown' ||
    code === 'VolumeDown' ||
    keyCode === 174
  ) {
    return 'volume_down';
  }

  if (
    key === 'AudioVolumeUp' ||
    key === 'VolumeUp' ||
    code === 'AudioVolumeUp' ||
    code === 'VolumeUp' ||
    keyCode === 175
  ) {
    return 'volume_up';
  }

  return 'other';
}

export function evaluatePreExamVolumeReadiness(
  state: PreExamVolumeReadinessState
): PreExamVolumeReadinessResult {
  const appVolumeOk = !state.appMuted && state.appVolumeLevel >= MIN_REQUIRED_APP_VOLUME;

  if (!appVolumeOk) {
    return {
      ready: false,
      appVolumeOk: false,
      reason:
        'Audio peramban atau tab ujian sedang disenyapkan/dikecilkan. Pastikan suara tab aktif 100%.',
    };
  }

  if (!state.testTonePlayed) {
    return {
      ready: false,
      appVolumeOk: true,
      reason:
        'Wajib klik "Ambil Alih & Paksa Volume 100%" terlebih dahulu untuk mengunci audio sistem dan memastikan speaker menyala maksimal.',
    };
  }

  if (!state.audioEngineReady) {
    return {
      ready: false,
      appVolumeOk: true,
      reason:
        'Sistem audio belum siap. Klik ulang "Ambil Alih & Paksa Volume 100%" dan pastikan browser mengizinkan pemutaran suara.',
    };
  }

  if (!state.userConfirmedMax) {
    return {
      ready: false,
      appVolumeOk: true,
      reason:
        'Wajib centang konfirmasi bahwa volume HP/Laptop sudah dinaikkan ke MAKSIMAL (100%) sebelum masuk ujian.',
    };
  }

  return {
    ready: true,
    appVolumeOk: true,
    reason: null,
  };
}

export function formatVolumeTamperReasonLabel(kind: VolumeTamperReason): string {
  switch (kind) {
    case 'hardware_mute_key':
      return 'Tombol Mute / Senyapkan Volume ditekan saat ujian';
    case 'hardware_volume_down_key':
      return 'Tombol Kecilkan Volume ditekan saat ujian';
    case 'audio_element_muted':
      return 'Audio ujian atau tab peramban disenyapkan (Mute)';
    case 'audio_element_lowered':
      return 'Volume audio aplikasi diturunkan di bawah 100%';
    case 'audio_context_suspended':
      return 'Output audio peramban dijeda/dinonaktifkan saat ujian berlangsung';
  }
}

export function detectMediaVolumeTamper(params: {
  muted: boolean;
  volume: number;
  audioContextState?: string;
  isTabVisible: boolean;
  isAlarmSuppressedCooldown: boolean;
}): {
  tampered: boolean;
  kind: VolumeTamperReason | null;
  message: string | null;
} {
  if (params.isAlarmSuppressedCooldown) {
    return { tampered: false, kind: null, message: null };
  }

  if (params.muted) {
    const kind: VolumeTamperReason = 'audio_element_muted';
    return {
      tampered: true,
      kind,
      message: formatVolumeTamperReasonLabel(kind),
    };
  }

  if (typeof params.volume === 'number' && params.volume < MIN_REQUIRED_APP_VOLUME) {
    const kind: VolumeTamperReason = 'audio_element_lowered';
    return {
      tampered: true,
      kind,
      message: formatVolumeTamperReasonLabel(kind),
    };
  }

  if (params.isTabVisible && params.audioContextState === 'suspended') {
    const kind: VolumeTamperReason = 'audio_context_suspended';
    return {
      tampered: true,
      kind,
      message: formatVolumeTamperReasonLabel(kind),
    };
  }

  return { tampered: false, kind: null, message: null };
}

export function shouldTriggerVolumeTamper(
  lastTriggerAtMs: number,
  nowMs: number,
  cooldownMs: number = VOLUME_TAMPER_COOLDOWN_MS
): boolean {
  return nowMs - lastTriggerAtMs >= cooldownMs;
}

export interface MediaTargetLike {
  muted: boolean;
  volume: number;
  tagName?: string;
  dataset?: Record<string, string | undefined>;
}

/**
 * Returns true for any <audio> or <video> output element except the student's own
 * local webcam/mic preview (marked with data-camera-preview="true") so we never
 * unmute local microphone loopbacks while forcing 100% playback volume on everything else.
 */
export function shouldEnforceMediaElementVolume(el: MediaTargetLike): boolean {
  const tag = (el.tagName || '').toUpperCase();
  if (tag === 'VIDEO' && el.dataset?.cameraPreview === 'true') {
    return false;
  }
  return true;
}

export function forceMediaElementMaxVolume(el: MediaTargetLike): {
  adjusted: boolean;
  prevVolume: number;
  prevMuted: boolean;
} {
  const prevVolume = typeof el.volume === 'number' ? el.volume : 1;
  const prevMuted = Boolean(el.muted);
  if (!shouldEnforceMediaElementVolume(el)) {
    return { adjusted: false, prevVolume, prevMuted };
  }
  const needsAdjust = prevMuted || prevVolume < MIN_REQUIRED_APP_VOLUME;
  if (needsAdjust) {
    el.muted = false;
    el.volume = 1.0;
  }
  return { adjusted: needsAdjust, prevVolume, prevMuted };
}

export function getAudioTakeoverStatusSummary(status: {
  takenOver: boolean;
  volume: number;
  muted: boolean;
  audioSessionMode?: string;
  contextState: string;
}): {
  enforced100: boolean;
  label: string;
} {
  const enforced100 =
    status.takenOver && !status.muted && status.volume >= MIN_REQUIRED_APP_VOLUME;
  if (!enforced100) {
    return {
      enforced100: false,
      label: status.muted
        ? 'Saluran audio browser masih dibisukan'
        : 'Menunggu pengambilalihan saluran audio 100%',
    };
  }
  const channelLabel =
    status.audioSessionMode === 'playback' ? 'Playback Prioritas (iOS/WebKit)' : 'Audio Focus Aktif';
  const engineState = status.contextState === 'running' ? 'Mesin Audio Siap' : 'Audio HTML5 Aktif';
  return {
    enforced100: true,
    label: `${channelLabel} · Volume Aplikasi: 100% Terkunci · ${engineState}`,
  };
}

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyVolumeKeyboardEvent,
  detectMediaVolumeTamper,
  evaluatePreExamVolumeReadiness,
  forceMediaElementMaxVolume,
  getAudioTakeoverStatusSummary,
  shouldEnforceMediaElementVolume,
  shouldTriggerVolumeTamper,
} from './volumeGuard';

test('classifyVolumeKeyboardEvent identifies hardware mute, volume down, and volume up keys', () => {
  assert.equal(classifyVolumeKeyboardEvent({ key: 'AudioVolumeMute' }), 'volume_mute');
  assert.equal(classifyVolumeKeyboardEvent({ key: 'VolumeMute' }), 'volume_mute');
  assert.equal(classifyVolumeKeyboardEvent({ keyCode: 173 }), 'volume_mute');

  assert.equal(classifyVolumeKeyboardEvent({ key: 'AudioVolumeDown' }), 'volume_down');
  assert.equal(classifyVolumeKeyboardEvent({ code: 'VolumeDown' }), 'volume_down');
  assert.equal(classifyVolumeKeyboardEvent({ keyCode: 174 }), 'volume_down');

  assert.equal(classifyVolumeKeyboardEvent({ key: 'AudioVolumeUp' }), 'volume_up');
  assert.equal(classifyVolumeKeyboardEvent({ keyCode: 175 }), 'volume_up');

  assert.equal(classifyVolumeKeyboardEvent({ key: 'Enter' }), 'other');
});

test('evaluatePreExamVolumeReadiness requires unmuted 100% app volume, played test tone, and confirmation', () => {
  const notTested = evaluatePreExamVolumeReadiness({
    audioEngineReady: true,
    testTonePlayed: false,
    userConfirmedMax: false,
    appVolumeLevel: 1.0,
    appMuted: false,
  });
  assert.equal(notTested.ready, false);
  assert.match(notTested.reason || '', /Putar Tes Suara|Ambil Alih/i);

  const mutedTab = evaluatePreExamVolumeReadiness({
    audioEngineReady: true,
    testTonePlayed: true,
    userConfirmedMax: true,
    appVolumeLevel: 1.0,
    appMuted: true,
  });
  assert.equal(mutedTab.ready, false);
  assert.equal(mutedTab.appVolumeOk, false);

  const notConfirmed = evaluatePreExamVolumeReadiness({
    audioEngineReady: true,
    testTonePlayed: true,
    userConfirmedMax: false,
    appVolumeLevel: 1.0,
    appMuted: false,
  });
  assert.equal(notConfirmed.ready, false);
  assert.match(notConfirmed.reason || '', /centang konfirmasi/i);

  const ready = evaluatePreExamVolumeReadiness({
    audioEngineReady: true,
    testTonePlayed: true,
    userConfirmedMax: true,
    appVolumeLevel: 1.0,
    appMuted: false,
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.reason, null);
});

test('detectMediaVolumeTamper detects muted audio, lowered volume, and suspended visible context while honoring cooldown', () => {
  const mutedRes = detectMediaVolumeTamper({
    muted: true,
    volume: 1.0,
    audioContextState: 'running',
    isTabVisible: true,
    isAlarmSuppressedCooldown: false,
  });
  assert.equal(mutedRes.tampered, true);
  assert.equal(mutedRes.kind, 'audio_element_muted');

  const loweredRes = detectMediaVolumeTamper({
    muted: false,
    volume: 0.4,
    audioContextState: 'running',
    isTabVisible: true,
    isAlarmSuppressedCooldown: false,
  });
  assert.equal(loweredRes.tampered, true);
  assert.equal(loweredRes.kind, 'audio_element_lowered');

  const suspendedRes = detectMediaVolumeTamper({
    muted: false,
    volume: 1.0,
    audioContextState: 'suspended',
    isTabVisible: true,
    isAlarmSuppressedCooldown: false,
  });
  assert.equal(suspendedRes.tampered, true);
  assert.equal(suspendedRes.kind, 'audio_context_suspended');

  const cooldownSuppressed = detectMediaVolumeTamper({
    muted: true,
    volume: 0,
    audioContextState: 'suspended',
    isTabVisible: true,
    isAlarmSuppressedCooldown: true,
  });
  assert.equal(cooldownSuppressed.tampered, false);

  const normal = detectMediaVolumeTamper({
    muted: false,
    volume: 1.0,
    audioContextState: 'running',
    isTabVisible: true,
    isAlarmSuppressedCooldown: false,
  });
  assert.equal(normal.tampered, false);
});

test('shouldTriggerVolumeTamper debounces rapid duplicate events cleanly', () => {
  assert.equal(shouldTriggerVolumeTamper(1000, 1500, 1200), false);
  assert.equal(shouldTriggerVolumeTamper(1000, 2300, 1200), true);
});

test('forceMediaElementMaxVolume forces unmuted 1.0 on audio/video while skipping camera self-previews', () => {
  const alarmEl = { tagName: 'AUDIO', muted: true, volume: 0.2 };
  assert.equal(shouldEnforceMediaElementVolume(alarmEl), true);
  const res = forceMediaElementMaxVolume(alarmEl);
  assert.equal(res.adjusted, true);
  assert.equal(alarmEl.muted, false);
  assert.equal(alarmEl.volume, 1.0);

  const camPreviewEl = {
    tagName: 'VIDEO',
    muted: true,
    volume: 0,
    dataset: { cameraPreview: 'true' },
  };
  assert.equal(shouldEnforceMediaElementVolume(camPreviewEl), false);
  const previewRes = forceMediaElementMaxVolume(camPreviewEl);
  assert.equal(previewRes.adjusted, false);
  assert.equal(camPreviewEl.muted, true);
  assert.equal(camPreviewEl.volume, 0);
});

test('getAudioTakeoverStatusSummary formats clear enforced status vs muted fallback', () => {
  const locked = getAudioTakeoverStatusSummary({
    takenOver: true,
    volume: 1.0,
    muted: false,
    audioSessionMode: 'playback',
    contextState: 'running',
  });
  assert.equal(locked.enforced100, true);
  assert.match(locked.label, /100% Terkunci/);

  const uninitialized = getAudioTakeoverStatusSummary({
    takenOver: false,
    volume: 1.0,
    muted: false,
    contextState: 'uninitialized',
  });
  assert.equal(uninitialized.enforced100, false);
});

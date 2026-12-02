import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { APP_BUILD_HASH, APP_SCHEMA_VERSION, APP_VERSION } from '../config/version';
import {
  APP_BUILD_HASH_STORAGE_KEY,
  APP_VERSION_STORAGE_KEY,
  RELOADED_BUILD_STORAGE_KEY,
  RELOADED_VERSION_STORAGE_KEY,
  RELOAD_ATTEMPTS_STORAGE_KEY,
  SW_RELOAD_TIMESTAMP_KEY,
  buildCacheBustUrl,
  diagnoseVersionSync,
  isNewerAppVersion,
  migrateLegacyStorageSchema,
  resolveRemotePulseUpdateTarget,
  resolveServerManifestCandidates,
  shouldPurgeCacheName,
  shouldReloadForServiceWorkerUpdate,
  shouldTriggerAppUpdate,
  type VersionSyncDiagnosis,
} from '../utils/updaterLogic';
import { fetchWithTimeout } from '../utils/connectionUtils';

interface VersionPayload {
  version?: string;
  buildHash?: string;
  buildId?: string;
  schemaVersion?: number;
  builtAt?: string;
}

export interface ServerManifestSnapshot {
  version: string | null;
  buildHash: string | null;
  buildId: string | null;
  schemaVersion: number | null;
  source: '/api/version' | '/version.json' | 'sse' | null;
  checkedAt: string | null;
  error: string | null;
}

export interface ServiceWorkerDiagnosticInfo {
  supported: boolean;
  registrationsCount: number;
  controllerState: string | null;
  waitingPresent: boolean;
  installingPresent: boolean;
  updateViaCache: string | null;
  cacheBuckets: string[];
}

export interface VersionDiagnosticsBundle {
  clientVersion: string;
  clientBuildHash: string;
  clientSchemaVersion: number;
  runtimeMode: 'PWA Standalone' | 'Browser Web';
  serverManifest: ServerManifestSnapshot;
  swInfo: ServiceWorkerDiagnosticInfo;
  diagnosis: VersionSyncDiagnosis;
}

interface ReloadAttemptState {
  version: string;
  count: number;
  atMs: number;
}

const VERSION_BC_NAME = 'cbt_app_version_sync_v1';

async function inspectSwAndCaches(): Promise<ServiceWorkerDiagnosticInfo> {
  const info: ServiceWorkerDiagnosticInfo = {
    supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    registrationsCount: 0,
    controllerState: null,
    waitingPresent: false,
    installingPresent: false,
    updateViaCache: null,
    cacheBuckets: [],
  };

  try {
    if (info.supported) {
      info.controllerState = navigator.serviceWorker.controller?.state ?? null;
      const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
      info.registrationsCount = regs.length;
      const primary = regs[0];
      if (primary) {
        info.waitingPresent = Boolean(primary.waiting);
        info.installingPresent = Boolean(primary.installing);
        info.updateViaCache = primary.updateViaCache ?? null;
      }
    }
  } catch {
    // Ignore SW inspection errors
  }

  try {
    if (typeof window !== 'undefined' && 'caches' in window) {
      info.cacheBuckets = await window.caches.keys();
    }
  } catch {
    // Ignore Cache Storage API errors
  }

  return info;
}

async function sendPurgeAckToSw(sw: ServiceWorker | null | undefined): Promise<void> {
  if (!sw) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const timer = window.setTimeout(done, 550);
    try {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        window.clearTimeout(timer);
        try {
          ch.port1.close();
        } catch {
          // Ignore
        }
        done();
      };
      sw.postMessage({ type: 'PURGE_CACHES' }, [ch.port2]);
    } catch {
      window.clearTimeout(timer);
      done();
    }
  });
}

async function clearAllStaleAppCaches(
  unregisterServiceWorkers: boolean,
  purgeAllCaches = false
): Promise<void> {
  try {
    if ('serviceWorker' in navigator) {
      const registrations = await navigator.serviceWorker.getRegistrations().catch(() => []);
      await Promise.all(
        registrations.map(async (reg) => {
          try {
            reg.waiting?.postMessage({ type: 'SKIP_WAITING' });
          } catch {
            // Ignore postMessage errors
          }
          await Promise.all([
            sendPurgeAckToSw(reg.active),
            sendPurgeAckToSw(reg.waiting),
          ]);
          if (unregisterServiceWorkers) {
            try {
              await reg.unregister();
            } catch {
              // Ignore unregister errors
            }
          }
        })
      );
    }
  } catch {
    // Ignore SW errors
  }

  try {
    if ('caches' in window) {
      const keys = await window.caches.keys();
      await Promise.all(
        keys
          .filter((k) => purgeAllCaches || shouldPurgeCacheName(k))
          .map((k) => window.caches.delete(k))
      );
    }
  } catch {
    // Ignore Cache Storage API errors
  }
}

export async function fetchServerVersionManifest(): Promise<{
  payload: VersionPayload;
  source: '/api/version' | '/version.json';
} | null> {
  const cb = Date.now();
  const sameOrigin = typeof window !== 'undefined' ? window.location?.origin || null : null;
  const candidates = resolveServerManifestCandidates(sameOrigin);

  for (const candidate of candidates) {
    try {
      const sep = candidate.url.includes('?') ? '&' : '?';
      const res = await fetchWithTimeout(
        `${candidate.url}${sep}_cb=${cb}`,
        {
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache' },
        },
        4500
      );
      if (!res.ok) continue;
      const contentType = (res.headers?.get('content-type') || '').toLowerCase();
      const rawText = await res.text();
      const trimmed = rawText.trim();
      if (
        contentType.includes('text/html') ||
        /^<!doctype\s+html/i.test(trimmed) ||
        /^<html[\s>]/i.test(trimmed)
      ) {
        continue;
      }
      const payload = JSON.parse(trimmed) as VersionPayload;
      if (payload && (payload.version || payload.buildHash || payload.buildId)) {
        return { payload, source: candidate.source };
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
}

function readReloadAttempts(): ReloadAttemptState | null {
  try {
    const raw = window.sessionStorage.getItem(RELOAD_ATTEMPTS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ReloadAttemptState>;
    if (
      typeof parsed.version === 'string' &&
      typeof parsed.count === 'number' &&
      typeof parsed.atMs === 'number'
    ) {
      return parsed as ReloadAttemptState;
    }
  } catch {
    // Ignore
  }
  return null;
}

export function useAppUpdater(
  isExamActive: boolean,
  remotePulseVersion?: string | null,
  remotePulseBuildHash?: string | null
) {
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [isReloading, setIsReloading] = useState(false);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [latestKnownVersion, setLatestKnownVersion] = useState<string>(APP_VERSION);
  const [serverManifest, setServerManifest] = useState<ServerManifestSnapshot>({
    version: null,
    buildHash: null,
    buildId: null,
    schemaVersion: null,
    source: null,
    checkedAt: null,
    error: null,
  });
  const [swInfo, setSwInfo] = useState<ServiceWorkerDiagnosticInfo>({
    supported: typeof navigator !== 'undefined' && 'serviceWorker' in navigator,
    registrationsCount: 0,
    controllerState: null,
    waitingPresent: false,
    installingPresent: false,
    updateViaCache: null,
    cacheBuckets: [],
  });

  const examActiveRef = useRef(isExamActive);
  const pendingTargetRef = useRef<{
    version?: string;
    buildId?: string;
    buildHash?: string;
    forceCacheBreak?: boolean;
  } | null>(null);
  const hasTriggeredRef = useRef(false);
  const lastCheckedPulseRef = useRef<string>('');
  const bcRef = useRef<BroadcastChannel | null>(null);
  const reloadTimerRef = useRef<number | null>(null);

  const runtimeMode: 'PWA Standalone' | 'Browser Web' = useMemo(() => {
    if (typeof window === 'undefined') return 'Browser Web';
    const isStandalone =
      window.matchMedia?.('(display-mode: standalone)').matches ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    return isStandalone ? 'PWA Standalone' : 'Browser Web';
  }, []);

  const triggerSmoothReload = useCallback(
    (target?: {
      version?: string;
      buildId?: string;
      buildHash?: string;
      forceCacheBreak?: boolean;
      forceUniqueToken?: boolean;
    }) => {
      if (hasTriggeredRef.current) return;
      hasTriggeredRef.current = true;

      const targetVersion = (target?.version || '').trim();
      const targetBuild = (target?.buildHash || target?.buildId || '').trim();

      try {
        migrateLegacyStorageSchema(window.localStorage, APP_SCHEMA_VERSION);
      } catch {
        // Ignore storage errors
      }

      try {
        // Clear any stale pre-boot reload guard keys so fresh navigation is never suppressed
        for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
          const k = window.sessionStorage.key(i);
          if (k && k.startsWith('cbt_preboot_reload_')) {
            window.sessionStorage.removeItem(k);
          }
        }
        // Never stamp targetVersion/targetBuild into localStorage before the reload completes;
        // remove them so the incoming new HTML bundle writes its real compile-time version.
        window.localStorage.removeItem(APP_VERSION_STORAGE_KEY);
        window.localStorage.removeItem(APP_BUILD_HASH_STORAGE_KEY);

        if (targetVersion && !target?.forceUniqueToken) {
          window.sessionStorage.setItem(RELOADED_VERSION_STORAGE_KEY, targetVersion);
          const attemptKey = targetBuild ? `${targetVersion}:${targetBuild}` : targetVersion;
          const prevAttempts = readReloadAttempts();
          const nextCount =
            prevAttempts && prevAttempts.version === attemptKey ? prevAttempts.count + 1 : 1;
          window.sessionStorage.setItem(
            RELOAD_ATTEMPTS_STORAGE_KEY,
            JSON.stringify({ version: attemptKey, count: nextCount, atMs: Date.now() })
          );
        } else if (target?.forceUniqueToken) {
          window.sessionStorage.removeItem(RELOADED_VERSION_STORAGE_KEY);
          window.sessionStorage.removeItem(RELOADED_BUILD_STORAGE_KEY);
          window.sessionStorage.removeItem(RELOAD_ATTEMPTS_STORAGE_KEY);
        }
        if (targetBuild && !target?.forceUniqueToken) {
          window.sessionStorage.setItem(RELOADED_BUILD_STORAGE_KEY, targetBuild);
        }
        if (!targetVersion && !targetBuild) {
          window.sessionStorage.setItem(SW_RELOAD_TIMESTAMP_KEY, String(Date.now()));
        }
      } catch {
        // Ignore sessionStorage/localStorage restrictions
      }

      setUpdateAvailable(true);
      setIsReloading(true);

      const shouldUnregisterSw = Boolean(targetVersion || targetBuild || target?.forceCacheBreak);
      const baseKey = targetBuild || targetVersion || String(Date.now());
      const cacheKey = target?.forceUniqueToken
        ? `${baseKey}-${Date.now().toString(36)}`
        : baseKey;
      const bustUrl = buildCacheBustUrl(window.location.href, cacheKey);

      const purgeAndWarm = async () => {
        await Promise.all([
          clearAllStaleAppCaches(shouldUnregisterSw, Boolean(target?.forceUniqueToken)),
          fetchWithTimeout(
            `/api/purge-http-cache?_cb=${Date.now()}`,
            { cache: 'no-store', credentials: 'same-origin' },
            1100
          ).catch(() => null),
        ]);
        if (shouldUnregisterSw) {
          await fetchWithTimeout(
            bustUrl,
            { cache: 'reload', credentials: 'same-origin' },
            1400
          ).catch(() => null);
        }
      };

      void purgeAndWarm().finally(() => {
        if (reloadTimerRef.current !== null) window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = window.setTimeout(() => {
          reloadTimerRef.current = null;
          if (shouldUnregisterSw) {
            window.location.replace(bustUrl);
          } else {
            window.location.reload();
          }
          // Failsafe recovery if a platform blocks location.replace
          window.setTimeout(() => {
            hasTriggeredRef.current = false;
            setIsReloading(false);
          }, 3500);
        }, 120);
      });
    },
    []
  );

  useEffect(() => {
    examActiveRef.current = isExamActive;
    if (!isExamActive && pendingTargetRef.current !== null) {
      const pending = pendingTargetRef.current;
      pendingTargetRef.current = null;
      triggerSmoothReload(pending);
    }
  }, [isExamActive, triggerSmoothReload]);

  // React to Firestore cbt_sync_pulse version/buildHash updates by verifying authoritative server manifest
  useEffect(() => {
    const serverVer = (remotePulseVersion || '').trim();
    const pulseHash = (remotePulseBuildHash || '').trim();
    if ((!serverVer && !pulseHash) || hasTriggeredRef.current) return;

    if (serverVer && isNewerAppVersion(serverVer, APP_VERSION)) {
      setLatestKnownVersion(serverVer);
    }

    // If authoritative server manifest already matches this client's buildHash & version AND we already checked
    // this exact pulse signature, ignore stale buildHash values coming from an older device's Firestore pulse write.
    const pulseSignature = `${serverVer}:${pulseHash}`;
    const serverVersionKnown = serverManifest.version;
    const serverHashKnown = serverManifest.buildHash;
    if (
      lastCheckedPulseRef.current === pulseSignature &&
      serverHashKnown &&
      serverHashKnown === APP_BUILD_HASH &&
      (!serverVer || !isNewerAppVersion(serverVer, APP_VERSION))
    ) {
      return;
    }

    // If pulse announces a different version/hash, check authoritative server manifest right away,
    // and fall back cleanly to the newer Firestore pulse release if the HTTP manifest is unreachable or stale-cached.
    let cancelled = false;
    lastCheckedPulseRef.current = pulseSignature;
    void fetchServerVersionManifest().then((manifest) => {
      if (cancelled || hasTriggeredRef.current) return;
      const authVer = manifest ? (manifest.payload.version || '').trim() : '';
      const authHash = manifest
        ? (manifest.payload.buildHash || manifest.payload.buildId || '').trim()
        : '';

      if (manifest) {
        setServerManifest({
          version: authVer || null,
          buildHash: authHash || null,
          buildId: (manifest.payload.buildId || authHash || '').trim() || null,
          schemaVersion:
            typeof manifest.payload.schemaVersion === 'number'
              ? manifest.payload.schemaVersion
              : null,
          source: manifest.source,
          checkedAt: new Date().toISOString(),
          error: null,
        });
      }

      let alreadyReloadedTarget: string | null = null;
      let alreadyReloadedBuildId: string | null = null;
      try {
        alreadyReloadedTarget = window.sessionStorage.getItem(RELOADED_VERSION_STORAGE_KEY);
        alreadyReloadedBuildId = window.sessionStorage.getItem(RELOADED_BUILD_STORAGE_KEY);
      } catch {
        // Ignore
      }
      const attempts = readReloadAttempts();

      const resolution = resolveRemotePulseUpdateTarget({
        clientVersion: APP_VERSION,
        clientBuildHash: APP_BUILD_HASH,
        pulseVersion: serverVer,
        pulseBuildHash: pulseHash,
        manifestVersion: authVer || serverVersionKnown || null,
        manifestBuildHash: authHash || serverHashKnown || null,
        manifestSource: manifest?.source ?? serverManifest.source,
        alreadyReloadedTarget,
        alreadyReloadedBuildId,
        versionReloadAttempts:
          attempts &&
          (attempts.version ===
            (authHash
              ? `${authVer}:${authHash}`
              : pulseHash
                ? `${serverVer}:${pulseHash}`
                : serverVer || authVer))
            ? attempts.count
            : undefined,
        lastReloadAttemptAtMs:
          attempts &&
          (attempts.version ===
            (authHash
              ? `${authVer}:${authHash}`
              : pulseHash
                ? `${serverVer}:${pulseHash}`
                : serverVer || authVer))
            ? attempts.atMs
            : undefined,
        maxAttempts: 3,
        retryCooldownMs: 6_000,
      });

      if (resolution.shouldUpdate) {
        const target = {
          version: resolution.effectiveVersion || APP_VERSION,
          buildHash: resolution.effectiveBuildHash,
          forceCacheBreak: true,
        };
        if (examActiveRef.current) {
          pendingTargetRef.current = target;
          setUpdateAvailable(true);
        } else {
          triggerSmoothReload(target);
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [
    remotePulseVersion,
    remotePulseBuildHash,
    serverManifest.version,
    serverManifest.buildHash,
    serverManifest.source,
    triggerSmoothReload,
  ]);

  const evaluateServerPayload = useCallback(
    (
      data: VersionPayload,
      source: '/api/version' | '/version.json' | 'sse',
      broadcastToTabs = true
    ) => {
      if (hasTriggeredRef.current) return;

      const serverVersion = (data.version || '').trim();
      const serverBuildHash = (data.buildHash || data.buildId || '').trim();
      const serverBuildId = (data.buildId || data.buildHash || '').trim();

      setServerManifest({
        version: serverVersion || null,
        buildHash: serverBuildHash || null,
        buildId: serverBuildId || null,
        schemaVersion: typeof data.schemaVersion === 'number' ? data.schemaVersion : null,
        source,
        checkedAt: new Date().toISOString(),
        error: null,
      });

      if (serverVersion && isNewerAppVersion(serverVersion, APP_VERSION)) {
        setLatestKnownVersion(serverVersion);
      }

      let alreadyReloadedTarget: string | null = null;
      let alreadyReloadedBuildId: string | null = null;
      try {
        alreadyReloadedTarget = window.sessionStorage.getItem(RELOADED_VERSION_STORAGE_KEY);
        alreadyReloadedBuildId = window.sessionStorage.getItem(RELOADED_BUILD_STORAGE_KEY);
      } catch {
        // Ignore
      }
      const attempts = readReloadAttempts();
      const attemptKey = serverBuildHash
        ? `${serverVersion}:${serverBuildHash}`
        : serverVersion;

      const shouldUpdate = shouldTriggerAppUpdate({
        clientVersion: APP_VERSION,
        serverVersion,
        alreadyReloadedTarget,
        clientBuildHash: APP_BUILD_HASH,
        serverBuildHash,
        alreadyReloadedBuildId,
        versionReloadAttempts:
          attempts && attempts.version === attemptKey ? attempts.count : undefined,
        lastReloadAttemptAtMs:
          attempts && attempts.version === attemptKey ? attempts.atMs : undefined,
        maxAttempts: 3,
        retryCooldownMs: 6_000,
      });

      if (shouldUpdate) {
        const target = {
          version: serverVersion,
          buildId: serverBuildId,
          buildHash: serverBuildHash,
          forceCacheBreak: true,
        };
        if (broadcastToTabs && bcRef.current) {
          try {
            bcRef.current.postMessage({ type: 'UPDATE_AVAILABLE', ...target });
          } catch {
            // Ignore BC errors
          }
        }
        if (examActiveRef.current) {
          pendingTargetRef.current = target;
          setUpdateAvailable(true);
        } else {
          triggerSmoothReload(target);
        }
      }
    },
    [triggerSmoothReload]
  );

  useEffect(() => {
    let cancelled = false;

    const checkServerVersion = async () => {
      if (cancelled || hasTriggeredRef.current) return;
      const manifest = await fetchServerVersionManifest();
      if (cancelled) return;
      if (manifest) {
        evaluateServerPayload(manifest.payload, manifest.source);
      } else {
        setServerManifest((prev) => ({
          ...prev,
          checkedAt: new Date().toISOString(),
          error: 'Endpoint manifest server tidak terjangkau',
        }));
      }
      const nextSw = await inspectSwAndCaches();
      if (!cancelled) setSwInfo(nextSw);
    };

    // Defer real-time SSE listener slightly so initial UI hydration & database sync take priority,
    // and support clean reconnects if the browser suspends/closes the EventSource.
    let es: EventSource | null = null;
    let sseStartTimerId: number | null = null;
    const connectSse = () => {
      if (cancelled || typeof window === 'undefined' || !('EventSource' in window)) return;
      if (es && es.readyState !== 2) return;
      try {
        if (es) {
          es.close();
          es = null;
        }
        const nextEs = new EventSource('/api/version-stream');
        const handleSsePayload = (ev: MessageEvent) => {
          if (cancelled) return;
          try {
            const parsed = JSON.parse(String(ev.data || '{}')) as VersionPayload;
            evaluateServerPayload(parsed, 'sse');
          } catch {
            // Ignore malformed keepalive/event payloads
          }
        };
        nextEs.addEventListener('version', handleSsePayload as EventListener);
        nextEs.onmessage = handleSsePayload;
        es = nextEs;
      } catch {
        // Fallback polling continues seamlessly if EventSource fails
      }
    };

    if (typeof window !== 'undefined' && 'EventSource' in window) {
      sseStartTimerId = window.setTimeout(() => {
        connectSse();
      }, 250);
    }

    // Cross-tab instant synchronization
    if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
      try {
        const bc = new BroadcastChannel(VERSION_BC_NAME);
        bcRef.current = bc;
        bc.onmessage = (ev) => {
          const msg = ev.data as {
            type?: string;
            version?: string;
            buildId?: string;
            buildHash?: string;
          } | null;
          if (msg?.type === 'UPDATE_AVAILABLE') {
            evaluateServerPayload(
              { version: msg.version, buildId: msg.buildId, buildHash: msg.buildHash },
              'sse',
              false
            );
          }
        };
      } catch {
        // Ignore
      }
    }

    const triggerSwReloadGuarded = (swVersion?: string, swBuildHash?: string) => {
      const hashMismatch = Boolean(swBuildHash && swBuildHash !== APP_BUILD_HASH);
      const versionMismatch = Boolean(swVersion && swVersion !== APP_VERSION);
      if (versionMismatch || hashMismatch) {
        const target = {
          version: swVersion || APP_VERSION,
          buildHash: swBuildHash || undefined,
          forceCacheBreak: true,
        };
        if (examActiveRef.current) {
          pendingTargetRef.current = target;
          setUpdateAvailable(true);
        } else {
          triggerSmoothReload(target);
        }
        return;
      }

      let lastSwReloadAtMs: number | null = null;
      try {
        const raw = window.sessionStorage.getItem(SW_RELOAD_TIMESTAMP_KEY);
        if (raw) lastSwReloadAtMs = Number(raw);
      } catch {
        // Ignore
      }

      if (
        !shouldReloadForServiceWorkerUpdate({
          isProd: import.meta.env.PROD,
          lastSwReloadAtMs,
        })
      ) {
        return;
      }

      if (examActiveRef.current) {
        pendingTargetRef.current = {};
        setUpdateAvailable(true);
      } else {
        triggerSmoothReload();
      }
    };

    let swIntervalId: number | null = null;
    const onControllerChange = () => {
      triggerSwReloadGuarded();
    };
    const onSwMessage = (ev: MessageEvent) => {
      if (ev.data?.type === 'SW_ACTIVATED' || ev.data?.type === 'FORCE_CLIENT_RELOAD') {
        const swVer = typeof ev.data?.version === 'string' ? ev.data.version : undefined;
        const swHash = typeof ev.data?.buildHash === 'string' ? ev.data.buildHash : undefined;
        triggerSwReloadGuarded(swVer, swHash);
      }
    };

    let swReg: ServiceWorkerRegistration | null = null;
    let onUpdateFound: (() => void) | null = null;

    // Service Worker update detection in production builds (installed PWAs + web)
    if ('serviceWorker' in navigator && import.meta.env.PROD) {
      navigator.serviceWorker.addEventListener('controllerchange', onControllerChange);
      navigator.serviceWorker.addEventListener('message', onSwMessage);

      navigator.serviceWorker
        .getRegistration()
        .then((reg) => {
          if (!reg || cancelled) return;
          swReg = reg;
          if (reg.waiting && navigator.serviceWorker.controller) {
            reg.waiting.postMessage({ type: 'SKIP_WAITING' });
          }
          onUpdateFound = () => {
            const installing = reg.installing;
            if (!installing) return;
            const onStateChange = () => {
              if (installing.state === 'installed' && navigator.serviceWorker.controller) {
                installing.removeEventListener('statechange', onStateChange);
                installing.postMessage({ type: 'SKIP_WAITING' });
                triggerSwReloadGuarded();
              } else if (installing.state === 'redundant' || installing.state === 'activated') {
                installing.removeEventListener('statechange', onStateChange);
              }
            };
            installing.addEventListener('statechange', onStateChange);
          };
          reg.addEventListener('updatefound', onUpdateFound);
        })
        .catch(() => {});

      swIntervalId = window.setInterval(() => {
        navigator.serviceWorker
          .getRegistration()
          .then((r) => r?.update())
          .catch(() => {});
      }, 20_000);
    }

    // Immediate baseline check + fast 10s fallback polling + focus/online/pageshow triggers
    void checkServerVersion();
    const intervalId = window.setInterval(() => {
      void checkServerVersion();
    }, 10_000);
    const onFocusOrOnline = () => {
      connectSse();
      void checkServerVersion();
      if ('serviceWorker' in navigator && import.meta.env.PROD) {
        navigator.serviceWorker
          .getRegistration()
          .then((r) => r?.update())
          .catch(() => {});
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        onFocusOrOnline();
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocusOrOnline);
    window.addEventListener('online', onFocusOrOnline);
    window.addEventListener('pageshow', onFocusOrOnline);

    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      if (swIntervalId !== null) window.clearInterval(swIntervalId);
      if (reloadTimerRef.current !== null) {
        window.clearTimeout(reloadTimerRef.current);
        reloadTimerRef.current = null;
      }
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocusOrOnline);
      window.removeEventListener('online', onFocusOrOnline);
      window.removeEventListener('pageshow', onFocusOrOnline);
      if ('serviceWorker' in navigator && import.meta.env.PROD) {
        navigator.serviceWorker.removeEventListener('controllerchange', onControllerChange);
        navigator.serviceWorker.removeEventListener('message', onSwMessage);
        if (swReg && onUpdateFound) {
          swReg.removeEventListener('updatefound', onUpdateFound);
        }
      }
      if (sseStartTimerId !== null) {
        window.clearTimeout(sseStartTimerId);
      }
      if (es) es.close();
      if (bcRef.current) {
        bcRef.current.close();
        bcRef.current = null;
      }
    };
  }, [evaluateServerPayload, triggerSmoothReload]);

  // Manual diagnostic inspection without forcing reload unless mismatch demands it
  const refreshDiagnostics = useCallback(async () => {
    setIsCheckingUpdate(true);
    try {
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
        await Promise.all(regs.map((r) => r.update().catch(() => {})));
      }
      const manifest = await fetchServerVersionManifest();
      if (manifest) {
        setServerManifest({
          version: (manifest.payload.version || '').trim() || null,
          buildHash: (manifest.payload.buildHash || manifest.payload.buildId || '').trim() || null,
          buildId: (manifest.payload.buildId || manifest.payload.buildHash || '').trim() || null,
          schemaVersion:
            typeof manifest.payload.schemaVersion === 'number'
              ? manifest.payload.schemaVersion
              : null,
          source: manifest.source,
          checkedAt: new Date().toISOString(),
          error: null,
        });
      } else {
        setServerManifest((prev) => ({
          ...prev,
          checkedAt: new Date().toISOString(),
          error: 'Manifest server tidak dapat dijangkau',
        }));
      }
      const nextSw = await inspectSwAndCaches();
      setSwInfo(nextSw);
    } finally {
      setIsCheckingUpdate(false);
    }
  }, []);

  // Manual 1-tap hard cache purge & version check for installed PWAs
  const checkAndApplyUpdateNow = useCallback(
    async (forceRefreshEvenIfSameVersion = false): Promise<'updated' | 'up-to-date' | 'deferred'> => {
      if (examActiveRef.current) {
        setUpdateAvailable(true);
        return 'deferred';
      }
      if (forceRefreshEvenIfSameVersion) {
        hasTriggeredRef.current = false;
        try {
          for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
            const k = window.sessionStorage.key(i);
            if (k && (k.startsWith('cbt_preboot_reload_') || k.startsWith('cbt_sw_heartbeat_reloaded_'))) {
              window.sessionStorage.removeItem(k);
            }
          }
          window.sessionStorage.removeItem(RELOADED_VERSION_STORAGE_KEY);
          window.sessionStorage.removeItem(RELOADED_BUILD_STORAGE_KEY);
          window.sessionStorage.removeItem(RELOAD_ATTEMPTS_STORAGE_KEY);
          window.sessionStorage.removeItem(SW_RELOAD_TIMESTAMP_KEY);
        } catch {
          // Ignore
        }
      }
      setIsCheckingUpdate(true);
      try {
        if ('serviceWorker' in navigator) {
          const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
          await Promise.all(regs.map((r) => r.update().catch(() => {})));
        }

        const remoteVer = (remotePulseVersion || '').trim();
        const remoteHash = (remotePulseBuildHash || '').trim();
        const manifest = await fetchServerVersionManifest();
        if (manifest) {
          const data = manifest.payload;
          const serverVer = (data.version || '').trim();
          const serverHash = (data.buildHash || data.buildId || '').trim();
          setServerManifest({
            version: serverVer || null,
            buildHash: serverHash || null,
            buildId: (data.buildId || serverHash || '').trim() || null,
            schemaVersion: typeof data.schemaVersion === 'number' ? data.schemaVersion : null,
            source: manifest.source,
            checkedAt: new Date().toISOString(),
            error: null,
          });

          const targetVer =
            remoteVer && isNewerAppVersion(remoteVer, serverVer || APP_VERSION)
              ? remoteVer
              : serverVer;

          const hasVersionDiff = Boolean(
            targetVer && targetVer !== APP_VERSION && !isNewerAppVersion(APP_VERSION, targetVer)
          );
          const hasHashDiff = Boolean(serverHash && serverHash !== APP_BUILD_HASH);

          if (hasVersionDiff || hasHashDiff || forceRefreshEvenIfSameVersion) {
            triggerSmoothReload({
              version: targetVer || APP_VERSION,
              buildHash: serverHash || remoteHash || undefined,
              forceCacheBreak: true,
              forceUniqueToken: forceRefreshEvenIfSameVersion,
            });
            return 'updated';
          }
        } else if (
          forceRefreshEvenIfSameVersion ||
          (remoteVer && isNewerAppVersion(remoteVer, APP_VERSION))
        ) {
          triggerSmoothReload({
            version: remoteVer || APP_VERSION,
            buildHash: remoteHash || undefined,
            forceCacheBreak: true,
            forceUniqueToken: true,
          });
          return 'updated';
        }
        return 'up-to-date';
      } finally {
        setIsCheckingUpdate(false);
      }
    },
    [remotePulseVersion, remotePulseBuildHash, triggerSmoothReload]
  );

  // Explicit force-reset button in diagnostics UI: clears ALL reload retry guards + all caches + SW + reloads live
  const forceHardResetAndReload = useCallback(async () => {
    if (examActiveRef.current) {
      setUpdateAvailable(true);
      return;
    }
    setIsCheckingUpdate(true);
    try {
      for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
        const k = window.sessionStorage.key(i);
        if (k && (k.startsWith('cbt_preboot_reload_') || k.startsWith('cbt_sw_heartbeat_reloaded_'))) {
          window.sessionStorage.removeItem(k);
        }
      }
      window.sessionStorage.removeItem(RELOADED_VERSION_STORAGE_KEY);
      window.sessionStorage.removeItem(RELOADED_BUILD_STORAGE_KEY);
      window.sessionStorage.removeItem(RELOAD_ATTEMPTS_STORAGE_KEY);
      window.sessionStorage.removeItem(SW_RELOAD_TIMESTAMP_KEY);
      window.localStorage.removeItem('cbt_app_schema_version');
      window.localStorage.removeItem(APP_VERSION_STORAGE_KEY);
      window.localStorage.removeItem(APP_BUILD_HASH_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
    const freshManifest = await fetchServerVersionManifest().catch(() => null);
    const freshVer = freshManifest ? (freshManifest.payload.version || '').trim() : '';
    const freshHash = freshManifest
      ? (freshManifest.payload.buildHash || freshManifest.payload.buildId || '').trim()
      : '';
    hasTriggeredRef.current = false;
    setIsCheckingUpdate(false);
    triggerSmoothReload({
      version: freshVer || remotePulseVersion || serverManifest.version || APP_VERSION,
      buildHash: freshHash || remotePulseBuildHash || serverManifest.buildHash || String(Date.now()),
      forceCacheBreak: true,
      forceUniqueToken: true,
    });
  }, [
    remotePulseVersion,
    remotePulseBuildHash,
    serverManifest.buildHash,
    serverManifest.version,
    triggerSmoothReload,
  ]);

  const diagnosis = useMemo(
    () =>
      diagnoseVersionSync({
        clientVersion: APP_VERSION,
        clientBuildHash: APP_BUILD_HASH,
        serverVersion: serverManifest.version,
        serverBuildHash: serverManifest.buildHash,
        serverSource: serverManifest.source,
        pulseVersion: remotePulseVersion,
        pulseBuildHash: remotePulseBuildHash,
      }),
    [
      serverManifest.version,
      serverManifest.buildHash,
      serverManifest.source,
      remotePulseVersion,
      remotePulseBuildHash,
    ]
  );

  const diagnostics: VersionDiagnosticsBundle = useMemo(
    () => ({
      clientVersion: APP_VERSION,
      clientBuildHash: APP_BUILD_HASH,
      clientSchemaVersion: APP_SCHEMA_VERSION,
      runtimeMode,
      serverManifest,
      swInfo,
      diagnosis,
    }),
    [runtimeMode, serverManifest, swInfo, diagnosis]
  );

  return {
    updateAvailable,
    isReloading,
    isCheckingUpdate,
    currentVersion: APP_VERSION,
    currentBuildHash: APP_BUILD_HASH,
    latestKnownVersion,
    diagnostics,
    refreshDiagnostics,
    checkAndApplyUpdateNow,
    forceHardResetAndReload,
  };
}

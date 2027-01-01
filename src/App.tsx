import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCheck,
  Cloud,
  Database,
  Download,
  Info,
  KeyRound,
  LayoutGrid,
  Loader2,
  Pin,
  Play,
  RefreshCw,
  RotateCcw,
  Settings2,
  Sparkles,
  Square,
  Zap,
} from 'lucide-react';
import { BoxEditorView } from './components/BoxEditorView';
import { DeckStrip } from './components/DeckStrip';
import { RuleDetailModal } from './components/RuleDetailModal';
import { RuleSettingsModal } from './components/RuleSettingsModal';
import { arenaEnginePool, getHardwareThreads, getRecommendedWorkers } from './engine/enginePool';
import {
  buildTheoreticalBox,
  compactBoxChanges,
  discoverLatestEngine,
  fetchCatalog,
  getBandExpertSongs,
  haneokaAssetUrl,
  pickLocalized,
  pullTeamData,
  pushTeamChanges,
  resolveActiveArena,
  type EngineManifest,
} from './haneoka/api';
import {
  computeDeckDiff,
  computeRuleInputHash,
  createAllDefaultRuleSettings,
  extractDeckSnapshot,
  makeRuleId,
  missionKeyToCode,
  normalizeRuleSettings,
} from './haneoka/defaults';
import {
  buildDeckSelectionFromEntry,
  clampRuleMissionSettings,
  deckCanonicalId,
  resolveSelectionAfterSweep,
} from './haneoka/gekisoSweep';
import {
  formatJustTierWindow,
  getSteadyJustSnapTiers,
  resolveJustWindow,
} from './haneoka/justSnaps';
import { buildProgressionLookup, getMemberGrowthStatus } from './haneoka/progression';
import { idbGet, idbSet } from './storage/db';
import {
  compactResultsForCloud,
  mergeCloudPayload,
  normalizeRepoSlug,
  pullGitHubSync,
  pushGitHubSync,
  verifyGitHubRepo,
  type CloudSyncPayload,
  type GitHubSyncConfig,
} from './sync/githubSync';
import type {
  BandId,
  BoxChangeEntry,
  ChangeReason,
  DeckSelection,
  DeckSnapshot,
  EngineHit,
  HaneokaCatalog,
  JustSnapTierInfo,
  MissionKey,
  RuleGrowthAnalysis,
  RuleId,
  RuleResult,
  RuleSettings,
  ServerId,
  SweepDeckEntry,
  TeamDataSnapshot,
} from './types';
import { BAND_IDS, MISSION_ORDER, MUSIC_TYPE_META } from './types';

const LS_SERVER = 'ournotes-calc:server';
const LS_TOKEN_PREFIX = 'ournotes-calc:token:';
const LS_SETTINGS_PREFIX = 'ournotes-calc:rules:';
const LS_SETTINGS_TIMES_PREFIX = 'ournotes-calc:rule-times:';
const LS_GH_REPO = 'ournotes-calc:gh-repo';
const LS_GH_TOKEN = 'ournotes-calc:gh-token';
const LS_WORKERS = 'ournotes-calc:workers';

const REASON_SHORT: Record<ChangeReason, string> = {
  settings: '조건 변경',
  sync: 'Haneoka 동기화',
  'box-edit': '카드 수정',
  attribute: '속성 변경',
  initial: '최초 계산',
};

const fmtNum = (n: number | undefined) =>
  typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString('ko-KR') : '—';

const fmtSectionMetric = (mission: MissionKey, n: number | undefined) => {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  if (mission === 'luck') return `${Math.round(n).toLocaleString('ko-KR')}pt`;
  return n >= 1000 ? Math.round(n).toLocaleString('ko-KR') : n.toFixed(1);
};

function extractActiveDeckSnapshot(
  res: RuleResult | undefined,
  battleSort: RuleSettings['battleSort']
): DeckSnapshot | null {
  if (!res) return null;
  if (res.selectedDeck?.snapshot?.members?.length) {
    const s = res.selectedDeck.snapshot;
    return {
      leader: s.leader,
      members: [...s.members],
      snaps: [...s.snaps],
      score: s.score,
      power: s.power,
    };
  }
  return extractDeckSnapshot(res.hits, res.battleRows, battleSort);
}

function getActiveJustSnapCount(res: RuleResult | undefined): number | undefined {
  if (!res || res.mission !== 'just') return undefined;
  const activeSel = res.selectedDeck ?? null;
  if (activeSel) {
    const matchEntry = res.sweepEntries?.find((e) => e.id === activeSel.deckId);
    return (
      matchEntry?.justSnapCount ??
      activeSel.intent.justSnapCount ??
      activeSel.snapshot.justSnapCount ??
      res.justSnapTiers?.[0]?.snapCount
    );
  }
  const baseEntry = res.sweepEntries?.find((e) => e.kind === 'base');
  return baseEntry?.justSnapCount ?? res.justSnapTiers?.[0]?.snapCount;
}

function loadSavedRuleSettings(server: ServerId): Record<RuleId, RuleSettings> {
  const defaults = createAllDefaultRuleSettings();
  try {
    const raw = localStorage.getItem(LS_SETTINGS_PREFIX + server);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw) as Partial<Record<RuleId, Partial<RuleSettings>>>;
    for (const bandId of BAND_IDS) {
      for (const m of MISSION_ORDER) {
        const rid = makeRuleId(bandId, m.key);
        defaults[rid] = normalizeRuleSettings(m.key, parsed[rid]);
      }
    }
  } catch {
    // ignore corrupt storage
  }
  return defaults;
}

function saveRuleSettings(server: ServerId, map: Record<RuleId, RuleSettings>) {
  try {
    localStorage.setItem(LS_SETTINGS_PREFIX + server, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

function loadRuleSettingsTimes(
  server: ServerId,
  loadedSettings?: Record<RuleId, RuleSettings>
): Partial<Record<RuleId, number>> {
  let times: Partial<Record<RuleId, number>> = {};
  try {
    const raw = localStorage.getItem(LS_SETTINGS_TIMES_PREFIX + server);
    if (raw) times = JSON.parse(raw) as Partial<Record<RuleId, number>>;
  } catch {
    times = {};
  }
  if (loadedSettings) {
    const defaults = createAllDefaultRuleSettings();
    for (const bandId of BAND_IDS) {
      for (const m of MISSION_ORDER) {
        const rid = makeRuleId(bandId, m.key);
        if (
          times[rid] === undefined &&
          JSON.stringify(loadedSettings[rid]) !== JSON.stringify(defaults[rid])
        ) {
          // Legacy pre-timestamp customized rule: seed to 1ms so it beats untouched remote defaults (0)
          // while any real Date.now() edit supersedes it cleanly.
          times[rid] = 1;
        }
      }
    }
  }
  return times;
}

function saveRuleSettingsTimes(server: ServerId, map: Partial<Record<RuleId, number>>) {
  try {
    localStorage.setItem(LS_SETTINGS_TIMES_PREFIX + server, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

interface SessionRuleTracker {
  epoch: number;
  active: boolean;
  plannedStage2: boolean;
  plannedStage3: boolean;
  stage1Done: boolean;
  stage2Done: boolean;
  stage3Done: boolean;
}

interface PreRunBaseline {
  prevResult: RuleResult | undefined;
  prevSnap: DeckSnapshot | null;
  prevSel: DeckSelection | null;
  prevMusicType: number | undefined;
}

function computeSingleRuleHash(params: {
  catalog: HaneokaCatalog;
  server: ServerId;
  engineVersion: string;
  bandId: BandId;
  mission: MissionKey;
  musicType: number;
  settings: RuleSettings;
  box: TeamDataSnapshot;
}): string {
  const { catalog, server, engineVersion, bandId, mission, musicType, settings, box } = params;
  const effBox = settings.scope === 'theoretical' ? buildTheoreticalBox(catalog, server) : box;
  const bandMembers = effBox.members.filter(
    (cm) => catalog.members[String(cm.cardId)]?.bandId === bandId
  );
  const justRes = resolveJustWindow(catalog, bandId, settings, effBox.snaps);
  const justTiers =
    mission === 'just' ? getSteadyJustSnapTiers(catalog, bandId, effBox.snaps, settings) : undefined;
  const justSnapTiersSig = justTiers
    ? justTiers.map((t) => `${t.snapCount}:${t.percent}`).join(',')
    : undefined;
  const customOppSig =
    settings.mode === 'battle' && settings.battleSource === 'custom'
      ? settings.battleCustomOpponentIds.map((id) => box.teams.find((t) => t.id === id))
      : null;
  return computeRuleInputHash({
    server,
    releaseId: catalog.identity.releaseId,
    engineVersion,
    bandId,
    mission,
    musicType,
    settings,
    bandMembers,
    snaps: effBox.snaps,
    player: effBox.player,
    resolvedJustMs: justRes.minimumMs,
    justSnapTiersSig,
    customOpponentSig: customOppSig,
  });
}

function sanitizeRestoredResult(res: RuleResult): RuleResult {
  return {
    ...res,
    status:
      res.status === 'running' || res.status === 'queued'
        ? res.hits.length
          ? 'done'
          : 'idle'
        : res.status,
    stageText: undefined,
    sweepStatus: res.sweepStatus === 'running' ? 'idle' : res.sweepStatus,
    sweepStageText: undefined,
    growthStatus:
      res.growthStatus === 'running' ? (res.growthAnalysis ? 'done' : 'idle') : res.growthStatus,
    growthStageText: undefined,
  };
}

export default function App() {
  const [server, setServer] = useState<ServerId>(() => {
    const saved = localStorage.getItem(LS_SERVER);
    return saved === 'jp' ? 'jp' : 'intl';
  });
  const [activeTab, setActiveTab] = useState<'arena' | 'box'>('arena');

  const [catalog, setCatalog] = useState<HaneokaCatalog | null>(null);
  const [catalogErr, setCatalogErr] = useState<string>('');
  const [manifest, setManifest] = useState<EngineManifest | null>(null);
  const [bootMsg, setBootMsg] = useState('');

  // Attribute override: null = auto from current Arena regulation
  const [attrOverride, setAttrOverride] = useState<number | null>(null);

  // Haneoka API Token & Box state
  const [token, setToken] = useState<string>(() => localStorage.getItem(LS_TOKEN_PREFIX + server) ?? '');
  const [box, setBox] = useState<TeamDataSnapshot | null>(null);
  const [hasUserBox, setHasUserBox] = useState(false);
  const [syncStatus, setSyncStatus] = useState('');
  const [syncBusy, setSyncBusy] = useState(false);
  const [pendingChanges, setPendingChanges] = useState<BoxChangeEntry[]>([]);

  // Per-rule settings (15 independent configs) & timestamps
  const [ruleSettings, setRuleSettings] = useState<Record<RuleId, RuleSettings>>(() =>
    loadSavedRuleSettings(server)
  );
  const [ruleSettingsTimes, setRuleSettingsTimes] = useState<Partial<Record<RuleId, number>>>(() =>
    loadRuleSettingsTimes(server, ruleSettings)
  );

  // Per-rule results & pending change reasons
  const [results, setResults] = useState<Partial<Record<RuleId, RuleResult>>>({});
  const [pendingReasons, setPendingReasons] = useState<Partial<Record<RuleId, ChangeReason>>>({});

  // Private GitHub Repo Sync state (15-rule settings + computed decks)
  const [ghConfig, setGhConfig] = useState<GitHubSyncConfig>(() => ({
    repo: localStorage.getItem(LS_GH_REPO) ?? '',
    token: localStorage.getItem(LS_GH_TOKEN) ?? '',
  }));
  const [ghStatus, setGhStatus] = useState('');
  const [ghBusy, setGhBusy] = useState(false);
  const [ghVerifiedPrivate, setGhVerifiedPrivate] = useState<boolean | null>(null);
  const ghShaRef = useRef<string | null>(null);
  const ghPushTimerRef = useRef<number | null>(null);

  // Always-fresh refs & single-flight sync coordination refs
  const serverRef = useRef(server);
  serverRef.current = server;
  const tokenRef = useRef(token);
  tokenRef.current = token;
  const catalogRef = useRef(catalog);
  catalogRef.current = catalog;
  const boxRef = useRef(box);
  boxRef.current = box;
  const hasUserBoxRef = useRef(hasUserBox);
  hasUserBoxRef.current = hasUserBox;
  const ruleSettingsRef = useRef(ruleSettings);
  ruleSettingsRef.current = ruleSettings;
  const ruleSettingsTimesRef = useRef(ruleSettingsTimes);
  ruleSettingsTimesRef.current = ruleSettingsTimes;
  const resultsRef = useRef(results);
  resultsRef.current = results;
  const ghConfigRef = useRef(ghConfig);
  ghConfigRef.current = ghConfig;
  const manifestRef = useRef(manifest);
  manifestRef.current = manifest;
  const pendingReasonsRef = useRef(pendingReasons);
  pendingReasonsRef.current = pendingReasons;

  // GitHub sync serialization & stale-response protection
  const ghEpochRef = useRef(0);
  const ghMutationSeqRef = useRef(0);
  const ghPushedSeqRef = useRef(0);
  const ghOpInFlightRef = useRef<'none' | 'pull' | 'push'>('none');
  const ghOpPromiseRef = useRef<Promise<void> | null>(null);
  const ghWantPushRef = useRef<{ silent: boolean; keepalive?: boolean } | null>(null);
  const ghWantPullRef = useRef<{ silent: boolean } | null>(null);

  // Haneoka sync serialization & stale-pull protection
  const haneokaEpochRef = useRef(0);
  const boxMutationSeqRef = useRef(0);
  const haneokaOpInFlightRef = useRef<'none' | 'pull' | 'push'>('none');
  const haneokaOpPromiseRef = useRef<Promise<void> | null>(null);
  const haneokaWantPushRef = useRef<{ keepalive?: boolean } | null>(null);
  const haneokaWantPullRef = useRef<{ silent: boolean } | null>(null);

  const isGhConfigured = Boolean(normalizeRepoSlug(ghConfig.repo) && ghConfig.token.trim());

  // Worker pool size setting: null = auto (CPU threads - 1)
  const hwThreads = useMemo(() => getHardwareThreads(), []);
  const recommendedWorkers = useMemo(() => getRecommendedWorkers(), []);
  const [workerSetting, setWorkerSetting] = useState<number | null>(() => {
    const raw = localStorage.getItem(LS_WORKERS);
    if (!raw || raw === 'auto') return null;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 1 ? Math.min(64, Math.floor(n)) : null;
  });

  useEffect(() => {
    arenaEnginePool.setDesiredWorkers(workerSetting);
    localStorage.setItem(LS_WORKERS, workerSetting === null ? 'auto' : String(workerSetting));
  }, [workerSetting]);

  const workerOptions = useMemo(() => {
    const cap = Math.max(2, hwThreads);
    const presets = [1, 2, 4, 6, 8, 10, 12, 16, 20, 24, 32, cap];
    return [...new Set(presets.filter((n) => n >= 1 && n <= cap))].sort((a, b) => a - b);
  }, [hwThreads]);

  // Batch / per-rule concurrent queue state
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    activeCount: number;
    stage1Done: number;
    stage1Total: number;
    stage2Done: number;
    stage2Total: number;
    stage3Done: number;
    stage3Total: number;
    startedAt: number;
    elapsedMs: number;
  }>({
    activeCount: 0,
    stage1Done: 0,
    stage1Total: 0,
    stage2Done: 0,
    stage2Total: 0,
    stage3Done: 0,
    stage3Total: 0,
    startedAt: 0,
    elapsedMs: 0,
  });
  // Per-rule execution slots so enqueueing/restarting a rule never aborts unrelated running rules,
  // while restarting an already-running rule cleanly cancels its previous run first.
  const ruleAbortMapRef = useRef<Partial<Record<RuleId, AbortController>>>({});
  const ruleEpochMapRef = useRef<Partial<Record<RuleId, number>>>({});
  const ruleActiveHashMapRef = useRef<Partial<Record<RuleId, string>>>({});
  const preRunBaselineRef = useRef<Partial<Record<RuleId, PreRunBaseline>>>({});
  const sessionRulesRef = useRef<Map<RuleId, SessionRuleTracker>>(new Map());
  const sessionStartedAtRef = useRef<number>(0);
  const sessionTimerRef = useRef<number | null>(null);
  // Per-rule Stage 3 concurrency & cache refs (switching JUST snap-count main deck immediately
  // supersedes any in-flight Stage 3 for that rule without disturbing other rules)
  const stage3AbortMapRef = useRef<Partial<Record<RuleId, AbortController>>>({});
  const stage3EpochMapRef = useRef<Partial<Record<RuleId, number>>>({});
  const stage3TargetSnapMapRef = useRef<Partial<Record<RuleId, number | undefined>>>({});
  const stage3CacheRef = useRef<Map<string, RuleGrowthAnalysis>>(new Map());
  const autoHealAttemptedRef = useRef<Partial<Record<RuleId, string>>>({});
  const ruleHashesRef = useRef<Record<RuleId, string>>({} as Record<RuleId, string>);
  const workerSettingRef = useRef(workerSetting);
  workerSettingRef.current = workerSetting;
  const pendingChangesRef = useRef<BoxChangeEntry[]>([]);
  const pushTimerRef = useRef<number | null>(null);
  const lastFocusPullRef = useRef<number>(0);

  const syncBatchProgressState = useCallback(() => {
    const map = sessionRulesRef.current;
    let activeCount = 0;
    let stage1Done = 0;
    let stage1Total = 0;
    let stage2Done = 0;
    let stage2Total = 0;
    let stage3Done = 0;
    let stage3Total = 0;
    for (const t of map.values()) {
      if (t.active) activeCount++;
      stage1Total++;
      if (t.stage1Done) stage1Done++;
      if (t.plannedStage2) {
        stage2Total++;
        if (t.stage2Done) stage2Done++;
      }
      if (t.plannedStage3) {
        stage3Total++;
        if (t.stage3Done) stage3Done++;
      }
    }
    if (activeCount === 0) {
      if (sessionTimerRef.current !== null) {
        window.clearInterval(sessionTimerRef.current);
        sessionTimerRef.current = null;
      }
      map.clear();
      setBatchRunning(false);
      setBatchProgress({
        activeCount: 0,
        stage1Done: 0,
        stage1Total: 0,
        stage2Done: 0,
        stage2Total: 0,
        stage3Done: 0,
        stage3Total: 0,
        startedAt: 0,
        elapsedMs: 0,
      });
      return false;
    }
    const startedAt = sessionStartedAtRef.current;
    setBatchRunning(true);
    setBatchProgress({
      activeCount,
      stage1Done,
      stage1Total,
      stage2Done,
      stage2Total,
      stage3Done,
      stage3Total,
      startedAt,
      elapsedMs: Math.round(performance.now() - startedAt),
    });
    if (sessionTimerRef.current === null) {
      sessionTimerRef.current = window.setInterval(() => {
        if (sessionRulesRef.current.size === 0) return;
        setBatchProgress((p) => ({
          ...p,
          elapsedMs: Math.round(performance.now() - sessionStartedAtRef.current),
        }));
      }, 150);
    }
    return true;
  }, []);

  const abortAllRuleRuns = useCallback((resetUiState: boolean) => {
    for (const [k, ac] of Object.entries(ruleAbortMapRef.current)) {
      const rid = k as RuleId;
      ruleEpochMapRef.current[rid] = (ruleEpochMapRef.current[rid] ?? 0) + 1;
      ac?.abort();
    }
    ruleAbortMapRef.current = {};
    ruleActiveHashMapRef.current = {};
    preRunBaselineRef.current = {};
    sessionRulesRef.current.clear();
    if (sessionTimerRef.current !== null) {
      window.clearInterval(sessionTimerRef.current);
      sessionTimerRef.current = null;
    }
    if (resetUiState) {
      setBatchRunning(false);
      setBatchProgress({
        activeCount: 0,
        stage1Done: 0,
        stage1Total: 0,
        stage2Done: 0,
        stage2Total: 0,
        stage3Done: 0,
        stage3Total: 0,
        startedAt: 0,
        elapsedMs: 0,
      });
    }
  }, []);

  const beginStage3Slot = useCallback(
    (rid: RuleId, targetSnap: number | undefined, parentSignal?: AbortSignal) => {
      stage3AbortMapRef.current[rid]?.abort();
      const ac = new AbortController();
      stage3AbortMapRef.current[rid] = ac;
      const epoch = (stage3EpochMapRef.current[rid] ?? 0) + 1;
      stage3EpochMapRef.current[rid] = epoch;
      stage3TargetSnapMapRef.current[rid] = targetSnap;

      const onParentAbort = () => ac.abort();
      if (parentSignal) {
        if (parentSignal.aborted) ac.abort();
        else parentSignal.addEventListener('abort', onParentAbort, { once: true });
      }
      const cleanup = () => {
        if (parentSignal) parentSignal.removeEventListener('abort', onParentAbort);
        if (stage3AbortMapRef.current[rid] === ac) {
          delete stage3AbortMapRef.current[rid];
        }
        if (stage3EpochMapRef.current[rid] === epoch) {
          delete stage3TargetSnapMapRef.current[rid];
        }
      };
      return { ac, epoch, cleanup };
    },
    []
  );

  const abortAllStage3 = useCallback((clearCache: boolean) => {
    for (const [k, ac] of Object.entries(stage3AbortMapRef.current)) {
      ac?.abort();
      const rid = k as RuleId;
      stage3EpochMapRef.current[rid] = (stage3EpochMapRef.current[rid] ?? 0) + 1;
    }
    stage3AbortMapRef.current = {};
    stage3TargetSnapMapRef.current = {};
    if (clearCache) {
      stage3CacheRef.current.clear();
      autoHealAttemptedRef.current = {};
    }
  }, []);

  // Active modals & PWA install prompt
  const [editingRule, setEditingRule] = useState<{ bandId: BandId; mission: MissionKey } | null>(null);
  const [detailRuleId, setDetailRuleId] = useState<RuleId | null>(null);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);

  useEffect(() => {
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const onInstalled = () => setInstallPrompt(null);
    window.addEventListener('beforeinstallprompt', onBeforeInstall);
    window.addEventListener('appinstalled', onInstalled);
    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const handleInstallPwa = async () => {
    if (!installPrompt) return;
    await installPrompt.prompt();
    const choice = await installPrompt.userChoice;
    if (choice.outcome === 'accepted') setInstallPrompt(null);
  };

  // Switch server persistence (flushes pending edits for the outgoing server & isolates async epochs)
  const handleServerChange = (next: ServerId) => {
    if (next === server) return;
    abortAllRuleRuns(true);
    abortAllStage3(true);
    arenaEnginePool.cancelAll();

    // Cancel pending timers for the outgoing server and fire detached best-effort flushes
    const prevServer = serverRef.current;
    const prevToken = tokenRef.current.trim();
    const prevPendingBox = compactBoxChanges(pendingChangesRef.current);
    const hadPendingGhTimer = ghPushTimerRef.current !== null;
    const hadUnsyncedGh =
      hadPendingGhTimer ||
      ghWantPushRef.current !== null ||
      ghMutationSeqRef.current > ghPushedSeqRef.current;

    if (pushTimerRef.current !== null) {
      window.clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }
    if (ghPushTimerRef.current !== null) {
      window.clearTimeout(ghPushTimerRef.current);
      ghPushTimerRef.current = null;
    }

    if (prevToken && prevPendingBox.length > 0) {
      const priorHaneokaOp = haneokaOpPromiseRef.current;
      const sendDetached = () =>
        pushTeamChanges(prevServer, prevToken, prevPendingBox, undefined, { keepalive: true }).catch(
          () => {}
        );
      if (priorHaneokaOp) {
        void priorHaneokaOp.finally(sendDetached);
      } else {
        void sendDetached();
      }
    }

    const prevGhCfg = ghConfigRef.current;
    if (
      hadUnsyncedGh &&
      normalizeRepoSlug(prevGhCfg.repo) &&
      prevGhCfg.token.trim()
    ) {
      const prevPayload: CloudSyncPayload = {
        schema: 'ournotes-calc-sync-v1',
        server: prevServer,
        updatedAt: Date.now(),
        ruleSettings: ruleSettingsRef.current,
        ruleSettingsUpdatedAt: ruleSettingsTimesRef.current,
        results: compactResultsForCloud(resultsRef.current),
      };
      const prevSha = ghShaRef.current;
      const priorGhOp = ghOpPromiseRef.current;
      const sendDetachedGh = () =>
        pushGitHubSync(prevGhCfg, prevPayload, prevSha, undefined, { keepalive: true }).catch(
          () => {}
        );
      if (priorGhOp) {
        void priorGhOp.finally(sendDetachedGh);
      } else {
        void sendDetachedGh();
      }
    }

    // Bump async epochs so in-flight responses for the previous server never overwrite the new server
    haneokaEpochRef.current += 1;
    ghEpochRef.current += 1;
    haneokaOpInFlightRef.current = 'none';
    haneokaOpPromiseRef.current = null;
    haneokaWantPushRef.current = null;
    haneokaWantPullRef.current = null;
    boxMutationSeqRef.current = 0;

    ghOpInFlightRef.current = 'none';
    ghOpPromiseRef.current = null;
    ghWantPushRef.current = null;
    ghWantPullRef.current = null;
    ghMutationSeqRef.current = 0;
    ghPushedSeqRef.current = 0;
    ghShaRef.current = null;

    const nextToken = localStorage.getItem(LS_TOKEN_PREFIX + next) ?? '';
    const nextSettings = loadSavedRuleSettings(next);
    const nextTimes = loadRuleSettingsTimes(next, nextSettings);

    serverRef.current = next;
    tokenRef.current = nextToken;
    catalogRef.current = null;
    boxRef.current = null;
    hasUserBoxRef.current = false;
    ruleSettingsRef.current = nextSettings;
    ruleSettingsTimesRef.current = nextTimes;
    resultsRef.current = {};
    pendingChangesRef.current = [];

    localStorage.setItem(LS_SERVER, next);
    setServer(next);
    setAttrOverride(null);
    setToken(nextToken);
    setRuleSettings(nextSettings);
    setRuleSettingsTimes(nextTimes);
    setResults({});
    setPendingReasons({});
    setCatalog(null);
    setBox(null);
    setHasUserBox(false);
    setPendingChanges([]);
    setSyncBusy(false);
    setGhBusy(false);
  };

  const handleTokenChange = (next: string) => {
    haneokaEpochRef.current += 1;
    haneokaOpInFlightRef.current = 'none';
    haneokaOpPromiseRef.current = null;
    haneokaWantPushRef.current = null;
    haneokaWantPullRef.current = null;
    setSyncBusy(false);
    tokenRef.current = next;
    setToken(next);
    localStorage.setItem(LS_TOKEN_PREFIX + serverRef.current, next);
  };

  const handleGhConfigChange = (patch: Partial<GitHubSyncConfig>) => {
    if (ghPushTimerRef.current !== null) {
      window.clearTimeout(ghPushTimerRef.current);
      ghPushTimerRef.current = null;
    }
    ghEpochRef.current += 1;
    ghOpInFlightRef.current = 'none';
    ghOpPromiseRef.current = null;
    ghWantPushRef.current = null;
    ghWantPullRef.current = null;
    ghShaRef.current = null;
    setGhBusy(false);
    const next = { ...ghConfigRef.current, ...patch };
    ghConfigRef.current = next;
    localStorage.setItem(LS_GH_REPO, next.repo);
    localStorage.setItem(LS_GH_TOKEN, next.token);
    setGhConfig(next);
    setGhVerifiedPrivate(null);
  };

  // Persist rule results to IndexedDB
  const persistResults = useCallback(
    async (srv: ServerId, map: Partial<Record<RuleId, RuleResult>>) => {
      await idbSet('results', `arena-15:${srv}`, map).catch(() => {});
    },
    []
  );

  // Synchronously keeps resultsRef.current in lockstep with React state so concurrent runners,
  // cloud merge active-rule guards, and baseline snapshots never read stale status.
  const updateResults = useCallback(
    (
      updater: (prev: Partial<Record<RuleId, RuleResult>>) => Partial<Record<RuleId, RuleResult>>,
      persistServer?: ServerId
    ) => {
      const next = updater(resultsRef.current);
      if (next === resultsRef.current) return;
      resultsRef.current = next;
      setResults(next);
      if (persistServer) {
        void persistResults(persistServer, next);
      }
    },
    [persistResults]
  );

  // Initial load: Version-Check-First Catalog & Engine Manifest + Cached Box/Results + Silent WASM warmup
  useEffect(() => {
    let cancelled = false;
    const ac = new AbortController();
    setCatalogErr('');
    setBootMsg('');

    let hasDownloadMsg = false;
    const slowCheckTimer = window.setTimeout(() => {
      if (!cancelled && !hasDownloadMsg) {
        setBootMsg('Haneoka 최신 버전 확인 중…');
      }
    }, 450);

    const onCatalogStatus = (msg: string) => {
      if (cancelled) return;
      hasDownloadMsg = true;
      window.clearTimeout(slowCheckTimer);
      setBootMsg(msg);
    };

    const onEngineStatus = (msg: string) => {
      if (cancelled || hasDownloadMsg) return;
      hasDownloadMsg = true;
      window.clearTimeout(slowCheckTimer);
      setBootMsg(msg);
    };

    (async () => {
      try {
        const [cat, mf, savedResults, savedBox] = await Promise.all([
          fetchCatalog(server, ac.signal, onCatalogStatus),
          discoverLatestEngine(ac.signal, onEngineStatus).catch((err) => {
            if (ac.signal.aborted) throw err;
            return null;
          }),
          idbGet<Partial<Record<RuleId, RuleResult>>>('results', `arena-15:${server}`),
          idbGet<TeamDataSnapshot>('kv', `box:${server}`),
        ]);
        window.clearTimeout(slowCheckTimer);
        if (cancelled) return;

        if (mf) setManifest(mf);
        catalogRef.current = cat;
        setCatalog(cat);
        setBootMsg('');

        if (savedResults) {
          // Clear any stale 'running' state left over from reload
          const cleaned: Partial<Record<RuleId, RuleResult>> = {};
          for (const [k, v] of Object.entries(savedResults)) {
            if (!v) continue;
            cleaned[k as RuleId] = {
              ...v,
              status:
                v.status === 'running' || v.status === 'queued'
                  ? v.hits.length
                    ? 'done'
                    : 'idle'
                  : v.status,
              stageText: v.status === 'running' || v.status === 'queued' ? undefined : v.stageText,
              sweepStatus:
                v.sweepStatus === 'running'
                  ? v.sweepEntries?.length
                    ? 'done'
                    : 'idle'
                  : v.sweepStatus,
              sweepStageText: v.sweepStatus === 'running' ? undefined : v.sweepStageText,
              growthStatus:
                v.growthStatus === 'running'
                  ? v.growthAnalysis
                    ? 'done'
                    : 'idle'
                  : v.growthStatus,
              growthStageText: v.growthStatus === 'running' ? undefined : v.growthStageText,
            };
          }
          resultsRef.current = cleaned;
          setResults(cleaned);
        }

        if (savedBox && (savedBox.members.length > 0 || savedBox.revision > 0)) {
          boxRef.current = savedBox;
          setBox(savedBox);
          hasUserBoxRef.current = true;
          setHasUserBox(true);
        } else {
          const theo = buildTheoreticalBox(cat, server);
          boxRef.current = theo;
          setBox(theo);
          hasUserBoxRef.current = false;
          setHasUserBox(false);
        }

        // Silent background WASM + worker pool warmup (no layout-shifting banner)
        arenaEnginePool
          .ensureReady(cat, undefined, mf)
          .then((readyMf) => {
            if (!cancelled) setManifest(readyMf);
          })
          .catch((err) => {
            if (!cancelled) {
              console.warn('[enginePool] silent warmup failed:', err);
            }
          });
      } catch (err) {
        window.clearTimeout(slowCheckTimer);
        if (!cancelled && !ac.signal.aborted) {
          setCatalogErr(err instanceof Error ? err.message : String(err));
          setBootMsg('');
        }
      }
    })();

    return () => {
      cancelled = true;
      window.clearTimeout(slowCheckTimer);
      ac.abort();
    };
  }, [server]);

  // Active Arena regulation info (attribute auto-extracted!)
  const activeArena = useMemo(
    () => (catalog ? resolveActiveArena(catalog, server) : null),
    [catalog, server]
  );

  const progression = useMemo(
    () => (catalog ? buildProgressionLookup(catalog) : null),
    [catalog]
  );

  const ownedMemberByKey = useMemo(
    () => new Map((box?.members ?? []).map((m) => [m.key, m])),
    [box?.members]
  );

  const effectiveMusicType = attrOverride ?? activeArena?.musicType ?? 99;
  const musicTypeMeta = MUSIC_TYPE_META[effectiveMusicType] ?? MUSIC_TYPE_META[99];
  const effectiveMusicTypeRef = useRef(effectiveMusicType);
  effectiveMusicTypeRef.current = effectiveMusicType;
  const activeArenaRef = useRef(activeArena);
  activeArenaRef.current = activeArena;

  // Mutual-recursion runner refs for serialized Haneoka & GitHub sync queues
  const pullHaneokaRunnerRef = useRef<(silent?: boolean) => Promise<void>>(async () => {});
  const pushHaneokaRunnerRef = useRef<(opts?: { keepalive?: boolean }) => Promise<void>>(
    async () => {}
  );
  const pullGitHubRunnerRef = useRef<(silent?: boolean) => Promise<void>>(async () => {});
  const pushGitHubRunnerRef = useRef<
    (silent?: boolean, opts?: { keepalive?: boolean }) => Promise<void>
  >(async () => {});

  // Pull from Haneoka API Token (serialized with push & guarded against overwriting in-flight local edits)
  const handlePullFromHaneoka = useCallback(async (silent = false) => {
    const cleanToken = tokenRef.current.trim();
    const cat = catalogRef.current;
    if (!cleanToken || !cat) return;

    // Never overwrite unsaved local edits with a stale server pull
    if (pendingChangesRef.current.length > 0) {
      if (silent) {
        if (haneokaOpInFlightRef.current === 'none' && pushTimerRef.current === null) {
          void pushHaneokaRunnerRef.current();
        }
        return;
      }
      // Manual pull: push pending local edits first, then pull fresh state
      haneokaWantPullRef.current = { silent: false };
      if (haneokaOpInFlightRef.current === 'none') {
        void pushHaneokaRunnerRef.current();
      }
      return;
    }

    if (haneokaOpInFlightRef.current === 'push') {
      haneokaWantPullRef.current = silent
        ? (haneokaWantPullRef.current ?? { silent: true })
        : { silent: false };
      return;
    }
    if (haneokaOpInFlightRef.current === 'pull') {
      return;
    }

    const targetServer = serverRef.current;
    const opEpoch = haneokaEpochRef.current;
    const pullStartSeq = boxMutationSeqRef.current;

    haneokaOpInFlightRef.current = 'pull';
    setSyncBusy(true);
    if (!silent) setSyncStatus('Haneoka 계정에서 최신 박스 가져오는 중…');

    let op: Promise<void> | null = null;
    op = (async () => {
      try {
        const fresh = await pullTeamData(targetServer, cleanToken);
        if (haneokaEpochRef.current !== opEpoch || serverRef.current !== targetServer) return;

        // Local edits occurred while GET was in flight -> discard stale snapshot so edits are never wiped
        if (
          boxMutationSeqRef.current !== pullStartSeq ||
          pendingChangesRef.current.length > 0
        ) {
          if (!silent) {
            setSyncStatus('편집 중인 변경사항이 있어 먼저 반영합니다…');
          }
          return;
        }

        const prev = boxRef.current;
        const currentCat = catalogRef.current;
        if (prev && hasUserBoxRef.current && prev.revision !== fresh.revision && currentCat) {
          // Detect which bands changed so we tag affected rules with reason='sync'
          const prevSnapsSig = JSON.stringify(prev.snaps);
          const nextSnapsSig = JSON.stringify(fresh.snaps);
          const prevPlayerSig = JSON.stringify(prev.player);
          const nextPlayerSig = JSON.stringify(fresh.player);
          const globalChanged = prevSnapsSig !== nextSnapsSig || prevPlayerSig !== nextPlayerSig;

          setPendingReasons((rPrev) => {
            const nextReasons = { ...rPrev };
            for (const bid of BAND_IDS) {
              const pm = JSON.stringify(
                prev.members.filter((m) => currentCat.members[String(m.cardId)]?.bandId === bid)
              );
              const nm = JSON.stringify(
                fresh.members.filter((m) => currentCat.members[String(m.cardId)]?.bandId === bid)
              );
              if (globalChanged || pm !== nm) {
                for (const m of MISSION_ORDER) {
                  nextReasons[makeRuleId(bid, m.key)] = 'sync';
                }
              }
            }
            return nextReasons;
          });
        }

        boxRef.current = fresh;
        hasUserBoxRef.current = true;
        setBox(fresh);
        setHasUserBox(true);
        await idbSet('kv', `box:${targetServer}`, fresh);
        if (haneokaEpochRef.current !== opEpoch || serverRef.current !== targetServer) return;
        setSyncStatus(
          `동기화 완료 (Rev #${fresh.revision} · ${new Date().toLocaleTimeString('ko-KR')})`
        );
      } catch (err) {
        if (haneokaEpochRef.current === opEpoch) {
          setSyncStatus(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (haneokaEpochRef.current === opEpoch) {
          haneokaOpInFlightRef.current = 'none';
          if (haneokaOpPromiseRef.current === op) haneokaOpPromiseRef.current = null;
          setSyncBusy(false);

          if (
            pendingChangesRef.current.length > 0 &&
            (haneokaWantPushRef.current !== null || pushTimerRef.current === null)
          ) {
            const req = haneokaWantPushRef.current;
            haneokaWantPushRef.current = null;
            void pushHaneokaRunnerRef.current(req ?? undefined);
          }
        }
      }
    })();

    haneokaOpPromiseRef.current = op;
    await op;
  }, []);

  // ===== Private GitHub Repo Bidirectional Sync (single-flight serialized queue) =====
  const handleVerifyGitHub = useCallback(async () => {
    const cfg = ghConfigRef.current;
    const opEpoch = ghEpochRef.current;
    setGhBusy(true);
    setGhStatus('Private 저장소 연결 확인 중…');
    try {
      const res = await verifyGitHubRepo(cfg);
      if (ghEpochRef.current !== opEpoch) return;
      setGhVerifiedPrivate(res.isPrivate);
      setGhStatus(res.message);
    } catch (err) {
      if (ghEpochRef.current !== opEpoch) return;
      setGhVerifiedPrivate(null);
      setGhStatus(err instanceof Error ? err.message : String(err));
    } finally {
      if (ghEpochRef.current === opEpoch && ghOpInFlightRef.current === 'none') {
        setGhBusy(false);
      }
    }
  }, []);

  const applyRemoteGitHubMerge = useCallback(
    async (
      targetServer: ServerId,
      opEpoch: number,
      remotePayload: CloudSyncPayload
    ): Promise<boolean> => {
      const merged = mergeCloudPayload(
        {
          server: targetServer,
          ruleSettings: ruleSettingsRef.current,
          ruleSettingsUpdatedAt: ruleSettingsTimesRef.current,
          results: resultsRef.current,
        },
        remotePayload
      );
      if (ghEpochRef.current !== opEpoch || serverRef.current !== targetServer) return false;
      if (!merged.changedFromRemote) return false;

      ruleSettingsRef.current = merged.ruleSettings;
      ruleSettingsTimesRef.current = merged.ruleSettingsUpdatedAt;
      resultsRef.current = merged.results;
      setRuleSettings(merged.ruleSettings);
      setRuleSettingsTimes(merged.ruleSettingsUpdatedAt);
      setResults(merged.results);
      saveRuleSettings(targetServer, merged.ruleSettings);
      saveRuleSettingsTimes(targetServer, merged.ruleSettingsUpdatedAt);
      await persistResults(targetServer, merged.results);
      return true;
    },
    [persistResults]
  );

  const handlePullGitHub = useCallback(
    async (silent = false) => {
      const cfg = ghConfigRef.current;
      if (!normalizeRepoSlug(cfg.repo) || !cfg.token.trim()) return;

      if (ghOpInFlightRef.current !== 'none') {
        if (!silent) {
          ghWantPullRef.current = { silent: false };
        } else if (ghOpInFlightRef.current === 'push' && ghWantPullRef.current === null) {
          ghWantPullRef.current = { silent: true };
        }
        return;
      }

      // Skip silent focus-pull while local changes are waiting in debounce so we don't race
      if (silent && ghPushTimerRef.current !== null) {
        return;
      }

      const targetServer = serverRef.current;
      const opEpoch = ghEpochRef.current;

      ghOpInFlightRef.current = 'pull';
      setGhBusy(true);
      if (!silent) setGhStatus('Private 저장소에서 15규칙 설정·덱 결과 가져오는 중…');

      let op: Promise<void> | null = null;
      op = (async () => {
        try {
          const remote = await pullGitHubSync(cfg, targetServer);
          if (ghEpochRef.current !== opEpoch || serverRef.current !== targetServer) return;
          ghShaRef.current = remote.sha;
          if (!remote.exists) {
            setGhStatus(
              `원격 파일(sync-${targetServer}.json)이 아직 없습니다. 설정을 변경하거나 [지금 올리기]를 누르면 자동 생성됩니다.`
            );
            return;
          }
          const changed = await applyRemoteGitHubMerge(targetServer, opEpoch, remote.payload);
          if (ghEpochRef.current !== opEpoch || serverRef.current !== targetServer) return;
          setGhStatus(
            `클라우드 동기화 완료 (${changed ? '최신 변경 반영' : '이미 최신'} · ${new Date().toLocaleTimeString('ko-KR')})`
          );
        } catch (err) {
          if (ghEpochRef.current === opEpoch) {
            setGhStatus(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (ghEpochRef.current === opEpoch) {
            ghOpInFlightRef.current = 'none';
            if (ghOpPromiseRef.current === op) ghOpPromiseRef.current = null;
            setGhBusy(false);

            if (ghWantPushRef.current !== null) {
              const req = ghWantPushRef.current;
              ghWantPushRef.current = null;
              void pushGitHubRunnerRef.current(req.silent, { keepalive: req.keepalive });
            }
          }
        }
      })();

      ghOpPromiseRef.current = op;
      await op;
    },
    [applyRemoteGitHubMerge]
  );

  const handlePushGitHub = useCallback(
    async (silent = false, options?: { keepalive?: boolean }) => {
      const cfg = ghConfigRef.current;
      if (!normalizeRepoSlug(cfg.repo) || !cfg.token.trim()) return;

      if (ghPushTimerRef.current !== null) {
        window.clearTimeout(ghPushTimerRef.current);
        ghPushTimerRef.current = null;
      }

      if (ghOpInFlightRef.current !== 'none') {
        const prevWant = ghWantPushRef.current;
        ghWantPushRef.current = {
          silent: prevWant ? prevWant.silent && silent : silent,
          keepalive: Boolean(options?.keepalive || prevWant?.keepalive),
        };
        return;
      }

      const targetServer = serverRef.current;
      const opEpoch = ghEpochRef.current;
      const startSeq = ghMutationSeqRef.current;

      ghOpInFlightRef.current = 'push';
      setGhBusy(true);
      if (!silent) setGhStatus('Private 저장소에 15규칙 설정·덱 결과 저장 중…');

      let succeeded = false;
      let op: Promise<void> | null = null;
      op = (async () => {
        try {
          const payload: CloudSyncPayload = {
            schema: 'ournotes-calc-sync-v1',
            server: targetServer,
            updatedAt: Date.now(),
            ruleSettings: ruleSettingsRef.current,
            ruleSettingsUpdatedAt: ruleSettingsTimesRef.current,
            results: compactResultsForCloud(resultsRef.current),
          };
          const { sha, remotePayload } = await pushGitHubSync(
            cfg,
            payload,
            ghShaRef.current,
            undefined,
            options
          );
          if (ghEpochRef.current !== opEpoch || serverRef.current !== targetServer) return;

          succeeded = true;
          ghShaRef.current = sha;
          ghPushedSeqRef.current = Math.max(ghPushedSeqRef.current, startSeq);

          // NEVER overwrite live local state with the stale pre-push snapshot!
          // Only merge if remote data was actually fetched (initial unknown SHA or 409 conflict),
          // preserving all newer local edits made while this push was in flight.
          if (remotePayload) {
            await applyRemoteGitHubMerge(targetServer, opEpoch, remotePayload);
            if (ghEpochRef.current !== opEpoch || serverRef.current !== targetServer) return;
          }

          setGhStatus(
            `Private 저장소 자동 저장 완료 (${new Date().toLocaleTimeString('ko-KR')})`
          );
        } catch (err) {
          if (ghEpochRef.current === opEpoch) {
            setGhStatus(err instanceof Error ? err.message : String(err));
          }
        } finally {
          if (ghEpochRef.current === opEpoch) {
            ghOpInFlightRef.current = 'none';
            if (ghOpPromiseRef.current === op) ghOpPromiseRef.current = null;
            setGhBusy(false);

            if (succeeded) {
              const hasNewerMutations = ghMutationSeqRef.current > startSeq;
              if (ghWantPushRef.current !== null) {
                const req = ghWantPushRef.current;
                ghWantPushRef.current = null;
                void pushGitHubRunnerRef.current(req.silent, { keepalive: req.keepalive });
              } else if (hasNewerMutations && ghPushTimerRef.current === null) {
                void pushGitHubRunnerRef.current(true);
              } else if (ghWantPullRef.current !== null && ghPushTimerRef.current === null) {
                const pullReq = ghWantPullRef.current;
                ghWantPullRef.current = null;
                void pullGitHubRunnerRef.current(pullReq.silent);
              }
            } else {
              // Avoid tight retry loops on persistent auth/network errors
              ghWantPushRef.current = null;
              ghWantPullRef.current = null;
            }
          }
        }
      })();

      ghOpPromiseRef.current = op;
      await op;
    },
    [applyRemoteGitHubMerge]
  );

  const scheduleGhPush = useCallback((delayMs = 1500) => {
    const cfg = ghConfigRef.current;
    if (!normalizeRepoSlug(cfg.repo) || !cfg.token.trim()) return;
    if (ghPushTimerRef.current !== null) {
      window.clearTimeout(ghPushTimerRef.current);
    }
    ghPushTimerRef.current = window.setTimeout(() => {
      ghPushTimerRef.current = null;
      void pushGitHubRunnerRef.current(true);
    }, delayMs);
  }, []);

  // Push debounced box changes back to Haneoka (single-flight serialized queue)
  const flushPushChanges = useCallback(async (options?: { keepalive?: boolean }) => {
    if (pushTimerRef.current !== null) {
      window.clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }

    const cleanToken = tokenRef.current.trim();
    if (!cleanToken || !pendingChangesRef.current.length) return;

    if (haneokaOpInFlightRef.current !== 'none') {
      haneokaWantPushRef.current = {
        keepalive: Boolean(options?.keepalive || haneokaWantPushRef.current?.keepalive),
      };
      return;
    }

    const targetServer = serverRef.current;
    const opEpoch = haneokaEpochRef.current;
    const dedup = compactBoxChanges(pendingChangesRef.current);
    if (!dedup.length) return;

    pendingChangesRef.current = [];
    setPendingChanges([]);
    haneokaOpInFlightRef.current = 'push';
    setSyncBusy(true);
    setSyncStatus(`Haneoka에 변경사항 ${dedup.length}건 동기화 중…`);

    let succeeded = false;
    let op: Promise<void> | null = null;
    op = (async () => {
      try {
        const resp = await pushTeamChanges(targetServer, cleanToken, dedup, undefined, options);
        if (haneokaEpochRef.current !== opEpoch || serverRef.current !== targetServer) return;

        succeeded = true;
        if (boxRef.current) {
          const nextRev = Math.max(
            boxRef.current.revision,
            resp.revision || boxRef.current.revision + 1
          );
          const nextBox = { ...boxRef.current, revision: nextRev };
          boxRef.current = nextBox;
          setBox(nextBox);
          idbSet('kv', `box:${targetServer}`, nextBox).catch(() => {});
        }
        setSyncStatus(
          `양방향 저장 완료 (Rev #${resp.revision}, ${resp.changed}건 반영 · ${new Date().toLocaleTimeString('ko-KR')})`
        );
      } catch (err) {
        if (haneokaEpochRef.current === opEpoch) {
          // Prepend failed changes before any newer edits made while POST was in flight, then compact
          pendingChangesRef.current = compactBoxChanges([...dedup, ...pendingChangesRef.current]);
          setPendingChanges(pendingChangesRef.current);
          setSyncStatus(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (haneokaEpochRef.current === opEpoch) {
          haneokaOpInFlightRef.current = 'none';
          if (haneokaOpPromiseRef.current === op) haneokaOpPromiseRef.current = null;
          setSyncBusy(false);

          if (succeeded) {
            if (
              pendingChangesRef.current.length > 0 &&
              (haneokaWantPushRef.current !== null || pushTimerRef.current === null)
            ) {
              const req = haneokaWantPushRef.current;
              haneokaWantPushRef.current = null;
              void pushHaneokaRunnerRef.current(req ?? undefined);
            } else if (
              pendingChangesRef.current.length === 0 &&
              haneokaWantPullRef.current !== null
            ) {
              const pullReq = haneokaWantPullRef.current;
              haneokaWantPullRef.current = null;
              void pullHaneokaRunnerRef.current(pullReq.silent);
            }
          } else {
            // Stop draining on error so failed pushes don't tight-loop or get wiped by a queued pull
            haneokaWantPushRef.current = null;
            haneokaWantPullRef.current = null;
          }
        }
      }
    })();

    haneokaOpPromiseRef.current = op;
    await op;
  }, []);

  pullHaneokaRunnerRef.current = handlePullFromHaneoka;
  pushHaneokaRunnerRef.current = flushPushChanges;
  pullGitHubRunnerRef.current = handlePullGitHub;
  pushGitHubRunnerRef.current = handlePushGitHub;

  // Auto-pull on initial ready if token exists
  useEffect(() => {
    if (!catalog) return;
    if (tokenRef.current.trim()) void handlePullFromHaneoka(true);
    if (normalizeRepoSlug(ghConfigRef.current.repo) && ghConfigRef.current.token.trim()) {
      void handlePullGitHub(true);
    }
  }, [catalog, server, handlePullFromHaneoka, handlePullGitHub]);

  // Flush pending debounced edits on tab hide/close, and auto-pull on focus return
  useEffect(() => {
    const flushPendingOnLeave = () => {
      if (pushTimerRef.current !== null && pendingChangesRef.current.length > 0) {
        void pushHaneokaRunnerRef.current({ keepalive: true });
      }
      if (
        ghPushTimerRef.current !== null ||
        ghMutationSeqRef.current > ghPushedSeqRef.current
      ) {
        void pushGitHubRunnerRef.current(true, { keepalive: true });
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        flushPendingOnLeave();
        return;
      }
      if (document.visibilityState !== 'visible' || !catalogRef.current) return;
      if (Date.now() - lastFocusPullRef.current < 15_000) return;
      lastFocusPullRef.current = Date.now();
      if (tokenRef.current.trim()) void pullHaneokaRunnerRef.current(true);
      if (normalizeRepoSlug(ghConfigRef.current.repo) && ghConfigRef.current.token.trim()) {
        void pullGitHubRunnerRef.current(true);
      }
    };

    const onFocus = () => {
      if (document.visibilityState !== 'visible' || !catalogRef.current) return;
      if (Date.now() - lastFocusPullRef.current < 15_000) return;
      lastFocusPullRef.current = Date.now();
      if (tokenRef.current.trim()) void pullHaneokaRunnerRef.current(true);
      if (normalizeRepoSlug(ghConfigRef.current.repo) && ghConfigRef.current.token.trim()) {
        void pullGitHubRunnerRef.current(true);
      }
    };

    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('pagehide', flushPendingOnLeave);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('pagehide', flushPendingOnLeave);
    };
  }, []);

  // Clean up timers and in-flight jobs on unmount
  useEffect(() => {
    return () => {
      if (pushTimerRef.current !== null) window.clearTimeout(pushTimerRef.current);
      if (ghPushTimerRef.current !== null) window.clearTimeout(ghPushTimerRef.current);
      abortAllRuleRuns(false);
      abortAllStage3(false);
      arenaEnginePool.cancelAll();
    };
  }, [abortAllRuleRuns, abortAllStage3]);

  const handleApplyBoxEdits = useCallback(
    (
      updater: (prev: TeamDataSnapshot) => TeamDataSnapshot,
      changes: BoxChangeEntry[],
      affectedBand: BandId | 'all'
    ) => {
      const prevBox = boxRef.current;
      if (!prevBox) return;
      const targetServer = serverRef.current;
      const nextBox = updater(prevBox);
      boxRef.current = nextBox;
      hasUserBoxRef.current = true;
      boxMutationSeqRef.current += 1;
      setBox(nextBox);
      setHasUserBox(true);
      idbSet('kv', `box:${targetServer}`, nextBox).catch(() => {});

      // Mark only affected rules as box-edit dirty
      setPendingReasons((prev) => {
        const next = { ...prev };
        const bands = affectedBand === 'all' ? BAND_IDS : [affectedBand];
        for (const bid of bands) {
          for (const m of MISSION_ORDER) {
            next[makeRuleId(bid, m.key)] = 'box-edit';
          }
        }
        return next;
      });

      if (tokenRef.current.trim()) {
        pendingChangesRef.current = compactBoxChanges([...pendingChangesRef.current, ...changes]);
        setPendingChanges(pendingChangesRef.current);
        if (pushTimerRef.current !== null) window.clearTimeout(pushTimerRef.current);
        pushTimerRef.current = window.setTimeout(() => {
          pushTimerRef.current = null;
          void pushHaneokaRunnerRef.current();
        }, 1200);
      }
    },
    []
  );

  const handleFullGrowthMember = useCallback(
    (
      cardId: number,
      bandId: BandId,
      vals: { awake: number; level: number; liveSkillLevel: number; gekisoSkillLevel: number }
    ) => {
      handleApplyBoxEdits(
        (prev) => ({
          ...prev,
          members: prev.members.map((m) => (m.cardId === cardId ? { ...m, ...vals } : m)),
        }),
        [
          { key: `m.${cardId}.awk`, value: vals.awake },
          { key: `m.${cardId}.lvl`, value: vals.level },
          { key: `m.${cardId}.sk`, value: vals.liveSkillLevel },
          { key: `m.${cardId}.gsk`, value: vals.gekisoSkillLevel },
        ],
        bandId
      );
    },
    [handleApplyBoxEdits]
  );

  // Compute current input hash for every one of the 15 rules (instant dirty detection!)
  const ruleHashes = useMemo(() => {
    const out = {} as Record<RuleId, string>;
    if (!catalog || !box) return out;
    const engineVersion = manifest?.modelVersion ?? 'pending';

    for (const bandId of BAND_IDS) {
      for (const m of MISSION_ORDER) {
        const rid = makeRuleId(bandId, m.key);
        out[rid] = computeSingleRuleHash({
          catalog,
          server,
          engineVersion,
          bandId,
          mission: m.key,
          musicType: effectiveMusicType,
          settings: ruleSettings[rid],
          box,
        });
      }
    }
    return out;
  }, [catalog, box, manifest, ruleSettings, server, effectiveMusicType]);
  ruleHashesRef.current = ruleHashes;

  const dirtyRuleIds = useMemo(() => {
    const list: RuleId[] = [];
    for (const bandId of BAND_IDS) {
      for (const m of MISSION_ORDER) {
        const rid = makeRuleId(bandId, m.key);
        const res = results[rid];
        const hash = ruleHashes[rid];
        if (!res || res.status === 'error' || (hash && res.inputHash !== hash)) {
          list.push(rid);
        }
      }
    }
    return list;
  }, [results, ruleHashes]);

  // Dirty rules that are NOT already running up-to-date (if a running rule's inputs changed
  // after it started, it IS included so clicking "변경 규칙 추가" restarts that stale rule).
  const actionableDirtyRuleIds = useMemo(() => {
    return dirtyRuleIds.filter((rid) => {
      if (!ruleAbortMapRef.current[rid]) return true;
      const runningHash = ruleActiveHashMapRef.current[rid];
      const latestHash = ruleHashes[rid];
      return Boolean(latestHash && runningHash && runningHash !== latestHash);
    });
  }, [dirtyRuleIds, ruleHashes, batchProgress]);

  const hasAnyWorkerActivity = useMemo(
    () =>
      batchRunning ||
      Object.values(results).some(
        (r) =>
          r?.status === 'running' ||
          r?.status === 'queued' ||
          r?.sweepStatus === 'running' ||
          r?.growthStatus === 'running'
      ),
    [batchRunning, results]
  );

  const unacknowledgedDiffCount = useMemo(
    () =>
      Object.values(results).filter(
        (r) => (r?.diff?.changed && !r.diff.acknowledged) || Boolean(r?.selectionResolution?.needsReview)
      ).length,
    [results]
  );

  const isCurrentRuleRun = useCallback(
    (rid: RuleId, runEpoch: number, targetServer: ServerId) =>
      ruleEpochMapRef.current[rid] === runEpoch && serverRef.current === targetServer,
    []
  );

  // Cancel a specific subset of rules (or all active rules) without disturbing unrelated rules.
  const cancelRuleRuns = useCallback(
    (targetIds: RuleId[], options?: { restoreUi?: boolean }) => {
      const uniqueIds = [...new Set(targetIds)];
      if (!uniqueIds.length) return;
      const restoreUi = options?.restoreUi ?? true;
      const targetServer = serverRef.current;

      for (const rid of uniqueIds) {
        ruleEpochMapRef.current[rid] = (ruleEpochMapRef.current[rid] ?? 0) + 1;
        ruleAbortMapRef.current[rid]?.abort();
        delete ruleAbortMapRef.current[rid];
        delete ruleActiveHashMapRef.current[rid];

        stage3AbortMapRef.current[rid]?.abort();
        delete stage3AbortMapRef.current[rid];
        delete stage3TargetSnapMapRef.current[rid];
        stage3EpochMapRef.current[rid] = (stage3EpochMapRef.current[rid] ?? 0) + 1;

        sessionRulesRef.current.delete(rid);
      }

      if (restoreUi && serverRef.current === targetServer) {
        updateResults((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const rid of uniqueIds) {
            const cur = prev[rid];
            const baseline = preRunBaselineRef.current[rid];
            delete preRunBaselineRef.current[rid];
            if (!cur) continue;

            if (cur.status === 'queued' || cur.status === 'running') {
              changed = true;
              if (baseline?.prevResult) {
                const restored = sanitizeRestoredResult(baseline.prevResult);
                // Preserve any manual deck selection change performed while Stage 1 was running
                if (
                  (cur.selectedDeckUpdatedAt ?? 0) > (restored.selectedDeckUpdatedAt ?? 0)
                ) {
                  restored.selectedDeck = cur.selectedDeck ?? null;
                  restored.selectedDeckUpdatedAt = cur.selectedDeckUpdatedAt;
                  restored.selectionResolution = cur.selectionResolution ?? null;
                }
                next[rid] = restored;
              } else {
                next[rid] = {
                  ...cur,
                  status: 'idle',
                  hits: [],
                  stageText: '중단됨',
                  sweepStatus: 'idle',
                  sweepStageText: undefined,
                  growthStatus: 'idle',
                  growthStageText: undefined,
                };
              }
            } else if (cur.sweepStatus === 'running' || cur.growthStatus === 'running') {
              changed = true;
              next[rid] = {
                ...cur,
                sweepStatus: cur.sweepStatus === 'running' ? 'idle' : cur.sweepStatus,
                sweepStageText: undefined,
                growthStatus:
                  cur.growthStatus === 'running'
                    ? cur.growthAnalysis
                      ? 'done'
                      : 'idle'
                    : cur.growthStatus,
                growthStageText: undefined,
              };
            }
          }
          return changed ? next : prev;
        });
      } else {
        for (const rid of uniqueIds) {
          delete preRunBaselineRef.current[rid];
        }
      }

      const stillRunning = syncBatchProgressState();
      if (!stillRunning && ghMutationSeqRef.current > ghPushedSeqRef.current) {
        scheduleGhPush(1500);
      }
    },
    [scheduleGhPush, syncBatchProgressState, updateResults]
  );

  // Core runner: enqueue any subset (1 rule, dirty rules, or all 15 rules) onto the shared
  // worker pool WITHOUT interrupting unrelated running rules. If any target rule is already
  // running (Stage 1/2/3), only that rule's old calculation is cancelled and restarted from Stage 1.
  const runRules = useCallback(
    async (
      targetIds: RuleId[],
      overrideSettingsMap?: Record<RuleId, RuleSettings>,
      overrideReason?: ChangeReason
    ) => {
      const cat = catalogRef.current;
      const runBox = boxRef.current;
      const uniqueIds = [...new Set(targetIds)];
      if (!cat || !runBox || !uniqueIds.length) return;

      const targetServer = serverRef.current;
      const settingsSource = overrideSettingsMap ?? ruleSettingsRef.current;
      const runMusicType = effectiveMusicTypeRef.current;
      const runArena = activeArenaRef.current;
      const runHasUserBox = hasUserBoxRef.current;
      const runStartedEpochMs = Date.now();
      const initialEngineVersion = manifestRef.current?.modelVersion ?? 'pending';

      const hasActiveSession = [...sessionRulesRef.current.values()].some((t) => t.active);
      if (!hasActiveSession) {
        sessionRulesRef.current.clear();
        sessionStartedAtRef.current = performance.now();
      }

      // Per-rule launch descriptors: cancel ONLY rules in `uniqueIds` that are already running
      const launches: Array<{
        rid: RuleId;
        bandId: BandId;
        mission: MissionKey;
        cfg: RuleSettings;
        ac: AbortController;
        epoch: number;
        plannedStage2: boolean;
        plannedStage3: boolean;
        tracker: SessionRuleTracker;
        prevSnap: DeckSnapshot | null;
        prevSel: DeckSelection | null;
        prevMusicType: number | undefined;
      }> = [];

      for (const rid of uniqueIds) {
        const [bStr, mKey] = rid.split(':') as [string, MissionKey];
        const bandId = Number(bStr) as BandId;
        const cfg = settingsSource[rid];
        const plannedStage2 = cfg.autoSweep;
        const plannedStage3 = runHasUserBox && cfg.scope !== 'theoretical';

        // 1) Bump epoch & cancel ONLY this rule's prior Stage 1/2/3 tasks (never other rules!)
        const nextEpoch = (ruleEpochMapRef.current[rid] ?? 0) + 1;
        ruleEpochMapRef.current[rid] = nextEpoch;
        ruleAbortMapRef.current[rid]?.abort();

        stage3AbortMapRef.current[rid]?.abort();
        delete stage3AbortMapRef.current[rid];
        delete stage3TargetSnapMapRef.current[rid];
        stage3EpochMapRef.current[rid] = (stage3EpochMapRef.current[rid] ?? 0) + 1;
        delete autoHealAttemptedRef.current[rid];

        // 2) Capture pre-run baseline once (if restarting mid-Stage-1, preserve original committed baseline)
        let baseline = preRunBaselineRef.current[rid];
        if (!baseline) {
          const existing = resultsRef.current[rid];
          baseline = {
            prevResult: existing,
            prevSnap: extractActiveDeckSnapshot(existing, cfg.battleSort),
            prevSel: existing?.selectedDeck ?? null,
            prevMusicType: existing?.musicType,
          };
          preRunBaselineRef.current[rid] = baseline;
        }

        // 3) Create per-rule controller & register in shared session progress tracker
        const ac = new AbortController();
        ruleAbortMapRef.current[rid] = ac;
        ruleActiveHashMapRef.current[rid] = computeSingleRuleHash({
          catalog: cat,
          server: targetServer,
          engineVersion: initialEngineVersion,
          bandId,
          mission: mKey,
          musicType: runMusicType,
          settings: cfg,
          box: runBox,
        });

        const tracker: SessionRuleTracker = {
          epoch: nextEpoch,
          active: true,
          plannedStage2,
          plannedStage3,
          stage1Done: false,
          stage2Done: false,
          stage3Done: false,
        };
        sessionRulesRef.current.set(rid, tracker);

        launches.push({
          rid,
          bandId,
          mission: mKey,
          cfg,
          ac,
          epoch: nextEpoch,
          plannedStage2,
          plannedStage3,
          tracker,
          prevSnap: baseline.prevSnap,
          prevSel: baseline.prevSel,
          prevMusicType: baseline.prevMusicType,
        });
      }

      // Immediately mark ONLY target rules as queued and clear stale Stage-2/3 UI at t=0
      // (preserve existing hits & selectedDeck so active adopted cards do not flash while running)
      updateResults((prev) => {
        const next = { ...prev };
        for (const item of launches) {
          const existing = prev[item.rid];
          next[item.rid] = {
            ruleId: item.rid,
            bandId: item.bandId,
            mission: item.mission,
            musicType: runMusicType,
            inputHash: existing?.inputHash ?? '',
            engineVersion: existing?.engineVersion ?? '',
            releaseId: cat.identity.releaseId,
            status: 'queued',
            stageText: '대기 중…',
            proven: false,
            elapsedMs: 0,
            hits: existing?.hits ?? [],
            battleRows: existing?.battleRows,
            justSnapTiers: undefined,
            baseSectionMetric: undefined,
            baseSectionMetrics: undefined,
            sweepStatus: 'idle',
            sweepStageText: undefined,
            sweepEntries: undefined,
            sweepElapsedMs: undefined,
            rankCutoffs: undefined,
            growthStatus: 'idle',
            growthStageText: undefined,
            growthAnalysis: undefined,
            selectedDeck: existing?.selectedDeck ?? null,
            selectedDeckUpdatedAt: existing?.selectedDeckUpdatedAt,
            selectionResolution: existing?.selectionResolution ?? null,
            computedAt: existing?.computedAt ?? 0,
            diff: existing?.diff ?? null,
          };
        }
        return next;
      });
      syncBatchProgressState();

      // Initialize / reuse shared worker pool (no-op if already initialized for this catalog)
      let mf: EngineManifest;
      try {
        arenaEnginePool.setDesiredWorkers(workerSettingRef.current);
        mf = await arenaEnginePool.ensureReady(
          cat,
          (msg) => {
            if (serverRef.current !== targetServer) return;
            updateResults((prev) => {
              let changed = false;
              const next = { ...prev };
              for (const item of launches) {
                if (
                  isCurrentRuleRun(item.rid, item.epoch, targetServer) &&
                  next[item.rid]?.status === 'queued'
                ) {
                  next[item.rid] = { ...next[item.rid]!, stageText: msg };
                  changed = true;
                }
              }
              return changed ? next : prev;
            });
          },
          manifestRef.current
        );
        if (serverRef.current !== targetServer) return;
        manifestRef.current = mf;
        setManifest(mf);
      } catch (err) {
        if (serverRef.current !== targetServer) return;
        const isAbort = (err as Error)?.name === 'AbortError';
        const errMsg = err instanceof Error ? err.message : String(err);
        updateResults((prev) => {
          let changed = false;
          const next = { ...prev };
          for (const item of launches) {
            if (!isCurrentRuleRun(item.rid, item.epoch, targetServer)) continue;
            if (ruleAbortMapRef.current[item.rid] === item.ac) {
              delete ruleAbortMapRef.current[item.rid];
            }
            delete ruleActiveHashMapRef.current[item.rid];
            delete preRunBaselineRef.current[item.rid];
            item.tracker.active = false;
            item.tracker.plannedStage2 = false;
            item.tracker.plannedStage3 = false;
            if (!isAbort && next[item.rid]) {
              next[item.rid] = {
                ...next[item.rid]!,
                status: 'error',
                stageText: undefined,
                sweepStatus: 'idle',
                error: errMsg,
              };
              changed = true;
            }
          }
          return changed ? next : prev;
        });
        syncBatchProgressState();
        return;
      }

      // CONTINUOUS PER-RULE 3-STAGE PIPELINE:
      // Each rule runs independently through 1 (priority=0) -> 2 (priority=5..100) -> 3 (priority=200+)
      // on the shared worker pool without interfering with any other running rules.
      await Promise.all(
        launches.map(async (item) => {
          const { rid, bandId, mission: mKey, cfg, ac, epoch: runEpoch, tracker } = item;
          try {
            if (!isCurrentRuleRun(rid, runEpoch, targetServer) || ac.signal.aborted) return;

            const resolvedReason: ChangeReason =
              overrideReason ??
              pendingReasonsRef.current[rid] ??
              (item.prevMusicType !== undefined && item.prevMusicType !== runMusicType
                ? 'attribute'
                : 'settings');

            const effBox =
              cfg.scope === 'theoretical' ? buildTheoreticalBox(cat, targetServer) : runBox;
            const justTiersForRule =
              mKey === 'just'
                ? getSteadyJustSnapTiers(cat, bandId, effBox.snaps, cfg)
                : undefined;
            const finalHash = computeSingleRuleHash({
              catalog: cat,
              server: targetServer,
              engineVersion: mf.modelVersion,
              bandId,
              mission: mKey,
              musicType: runMusicType,
              settings: cfg,
              box: runBox,
            });
            if (isCurrentRuleRun(rid, runEpoch, targetServer)) {
              ruleActiveHashMapRef.current[rid] = finalHash;
            }

            updateResults((prev) =>
              prev[rid] && isCurrentRuleRun(rid, runEpoch, targetServer)
                ? { ...prev, [rid]: { ...prev[rid]!, status: 'running', stageText: '1단계 탐색 중…' } }
                : prev
            );

            let baseHitForStage2: EngineHit | null = null;
            let topHitForStage3: EngineHit | null = null;
            let paretoEntriesForStage3: SweepDeckEntry[] = [];
            let latestJustTiers = justTiersForRule;
            let resolvedSelForStage3: DeckSelection | null = null;
            let anchorBaseRefForStage3: { score: number; floor4: number } | undefined = undefined;
            let ruleComputedAt = 0;
            let stage2Failed = false;

            // ===== STAGE 1 =====
            try {
              const out = await arenaEnginePool.solveRule(
                cat,
                {
                  ruleId: rid,
                  bandId,
                  mission: mKey,
                  musicType: runMusicType,
                  regulationId: runArena?.regulationIdsByBand[bandId] ?? null,
                  server: targetServer,
                  settings: cfg,
                  box: runBox,
                },
                {
                  onStage: (stageText) => {
                    if (!isCurrentRuleRun(rid, runEpoch, targetServer) || ac.signal.aborted) return;
                    updateResults((prev) =>
                      prev[rid] && isCurrentRuleRun(rid, runEpoch, targetServer)
                        ? { ...prev, [rid]: { ...prev[rid]!, stageText } }
                        : prev
                    );
                  },
                  onPreview: (hits) => {
                    if (!isCurrentRuleRun(rid, runEpoch, targetServer) || ac.signal.aborted) return;
                    updateResults((prev) =>
                      prev[rid] && isCurrentRuleRun(rid, runEpoch, targetServer)
                        ? { ...prev, [rid]: { ...prev[rid]!, hits, stageText: '최적 증명 중…' } }
                        : prev
                    );
                  },
                },
                ac.signal
              );

              if (!isCurrentRuleRun(rid, runEpoch, targetServer) || ac.signal.aborted) return;

              const willRunStage2 = Boolean(item.plannedStage2 && out.hits[0]);
              if (out.hits[0]) {
                topHitForStage3 = out.hits[0];
              } else {
                tracker.plannedStage3 = false;
              }
              if (willRunStage2) {
                baseHitForStage2 = out.hits[0];
              } else {
                tracker.plannedStage2 = false;
              }

              const existingNow = resultsRef.current[rid];
              const userChangedSelDuringStage1 =
                (existingNow?.selectedDeckUpdatedAt ?? 0) > runStartedEpochMs;
              const effectivePrevSel = userChangedSelDuringStage1
                ? existingNow?.selectedDeck ?? null
                : item.prevSel;

              // If the user adopted a non-base Pareto deck AND Stage 2 will run, defer selection
              // resolution & diff until Stage 2 finishes so there is zero flash or bogus #1 diff!
              const deferSelectionToStage2 = Boolean(willRunStage2 && effectivePrevSel);
              const nextBaseSnap = extractDeckSnapshot(out.hits, out.battleRows, cfg.battleSort);
              const stage1Diff = deferSelectionToStage2
                ? null
                : computeDeckDiff(item.prevSnap, nextBaseSnap, resolvedReason);

              const stage1Resolution =
                !deferSelectionToStage2 && effectivePrevSel
                  ? {
                      status: 'fallback-base' as const,
                      note: '2단계 파레토 비활성 · 기준 1위 적용',
                      previousDeckId: effectivePrevSel.deckId,
                      needsReview: true,
                      resolvedAt: Date.now(),
                    }
                  : null;

              const stage1ComputedAt = Date.now();
              ruleComputedAt = stage1ComputedAt;
              delete preRunBaselineRef.current[rid];

              updateResults((prev) => {
                if (!isCurrentRuleRun(rid, runEpoch, targetServer)) return prev;
                const existing = prev[rid];
                const finalResult: RuleResult = {
                  ruleId: rid,
                  bandId,
                  mission: mKey,
                  musicType: runMusicType,
                  inputHash: finalHash,
                  engineVersion: mf.modelVersion,
                  releaseId: cat.identity.releaseId,
                  status: 'done',
                  proven: out.proven,
                  stopReason: out.stopReason,
                  elapsedMs: out.elapsedMs,
                  hits: out.hits,
                  battleRows: out.battleRows,
                  appliedJustWindowMs: out.appliedJustWindowMs,
                  justSnapTiers: latestJustTiers,
                  sweepStatus: willRunStage2 ? 'running' : 'idle',
                  sweepStageText: willRunStage2
                    ? deferSelectionToStage2
                      ? '2단계 파레토 · 채택 덱 추적 중…'
                      : '2단계 시작 중…'
                    : undefined,
                  sweepEntries: undefined,
                  baseSectionMetric: undefined,
                  baseSectionMetrics: undefined,
                  growthStatus: 'idle',
                  growthStageText: undefined,
                  growthAnalysis: undefined,
                  selectedDeck: deferSelectionToStage2 ? effectivePrevSel : null,
                  selectedDeckUpdatedAt: existing?.selectedDeckUpdatedAt,
                  selectionResolution: deferSelectionToStage2
                    ? existing?.selectionResolution ?? null
                    : stage1Resolution,
                  computedAt: stage1ComputedAt,
                  diff: deferSelectionToStage2 ? existing?.diff ?? null : stage1Diff,
                };
                return { ...prev, [rid]: finalResult };
              }, targetServer);
              ghMutationSeqRef.current += 1;

              if (ruleHashesRef.current[rid] === finalHash) {
                setPendingReasons((prev) => {
                  if (!prev[rid]) return prev;
                  const copy = { ...prev };
                  delete copy[rid];
                  return copy;
                });
              }

              tracker.stage1Done = true;
              syncBatchProgressState();
            } catch (err) {
              if (!isCurrentRuleRun(rid, runEpoch, targetServer)) return;
              tracker.plannedStage2 = false;
              tracker.plannedStage3 = false;
              tracker.stage1Done = true;
              if ((err as Error)?.name === 'AbortError' || ac.signal.aborted) {
                return;
              }
              delete preRunBaselineRef.current[rid];
              updateResults((prev) =>
                prev[rid] && isCurrentRuleRun(rid, runEpoch, targetServer)
                  ? {
                      ...prev,
                      [rid]: {
                        ...prev[rid]!,
                        status: 'error',
                        stageText: undefined,
                        sweepStatus: 'idle',
                        error: err instanceof Error ? err.message : String(err),
                      },
                    }
                  : prev
              );
              syncBatchProgressState();
              return;
            }

            // ===== STAGE 2 =====
            if (
              baseHitForStage2 &&
              !ac.signal.aborted &&
              isCurrentRuleRun(rid, runEpoch, targetServer)
            ) {
              try {
                const sweepOut = await arenaEnginePool.solveRuleSweep(
                  cat,
                  {
                    ruleId: rid,
                    bandId,
                    mission: mKey,
                    musicType: runMusicType,
                    regulationId: runArena?.regulationIdsByBand[bandId] ?? null,
                    server: targetServer,
                    settings: cfg,
                    box: runBox,
                  },
                  baseHitForStage2,
                  {
                    previousSelectedDeck: item.prevSel
                      ? {
                          id: item.prevSel.deckId,
                          members: item.prevSel.snapshot.members,
                          snaps: item.prevSel.snapshot.snaps,
                        }
                      : null,
                    onStage: (sweepStageText) => {
                      if (!isCurrentRuleRun(rid, runEpoch, targetServer) || ac.signal.aborted) return;
                      updateResults((prev) =>
                        prev[rid] && isCurrentRuleRun(rid, runEpoch, targetServer)
                          ? { ...prev, [rid]: { ...prev[rid]!, sweepStageText } }
                          : prev
                      );
                    },
                    onPartial: (partial) => {
                      if (!isCurrentRuleRun(rid, runEpoch, targetServer) || ac.signal.aborted) return;
                      updateResults((prev) => {
                        const cur = prev[rid];
                        if (!cur || !isCurrentRuleRun(rid, runEpoch, targetServer)) return prev;
                        return {
                          ...prev,
                          [rid]: {
                            ...cur,
                            baseSectionMetric: partial.baseSectionMetric,
                            baseSectionMetrics: partial.baseSectionMetrics,
                            sweepEntries: partial.sweepEntries,
                            rankCutoffs: partial.rankCutoffs ?? cur.rankCutoffs,
                            justSnapTiers: partial.justSnapTiers ?? cur.justSnapTiers,
                          },
                        };
                      });
                    },
                  },
                  ac.signal
                );

                if (!isCurrentRuleRun(rid, runEpoch, targetServer) || ac.signal.aborted) return;

                paretoEntriesForStage3 = sweepOut.sweepEntries.filter((e) => e.pareto);
                if (sweepOut.justSnapTiers?.length) latestJustTiers = sweepOut.justSnapTiers;
                const refBaseEntry =
                  sweepOut.sweepEntries.find((e) => e.kind === 'zero-base') ??
                  sweepOut.sweepEntries.find((e) => e.kind === 'base');
                if (refBaseEntry) {
                  anchorBaseRefForStage3 = {
                    score: refBaseEntry.score,
                    floor4:
                      refBaseEntry.rankScores?.[3] ?? sweepOut.rankCutoffs?.score4to1 ?? 0,
                  };
                }
                const userChangedDuringRun =
                  (resultsRef.current[rid]?.selectedDeckUpdatedAt ?? 0) > runStartedEpochMs;
                const resolvedStage2 =
                  item.prevSel && !userChangedDuringRun
                    ? resolveSelectionAfterSweep({
                        mission: mKey,
                        previousSelection: item.prevSel,
                        sweepEntries: sweepOut.sweepEntries,
                        previousDeckEval: sweepOut.previousDeckEval,
                      })
                    : null;
                resolvedSelForStage3 = userChangedDuringRun
                  ? resultsRef.current[rid]?.selectedDeck ?? null
                  : resolvedStage2?.nextSelection ?? null;
                const stage2ComputedAt = Date.now();
                ruleComputedAt = stage2ComputedAt;

                updateResults((prev) => {
                  const cur = prev[rid];
                  if (!cur || !isCurrentRuleRun(rid, runEpoch, targetServer)) return prev;

                  let nextSelectedDeck = cur.selectedDeck ?? null;
                  let nextSelectionResolution = cur.selectionResolution ?? null;
                  let nextDiff = cur.diff ?? null;

                  if (resolvedStage2 && (cur.selectedDeckUpdatedAt ?? 0) <= runStartedEpochMs) {
                    nextSelectedDeck = resolvedStage2.nextSelection;
                    nextSelectionResolution = resolvedStage2.resolution;

                    if (resolvedStage2.resolution.status === 'kept') {
                      nextDiff = null;
                    } else {
                      const nextActiveSnap: DeckSnapshot | null = resolvedStage2.activeEntry
                        ? {
                            leader: resolvedStage2.activeEntry.members[0],
                            members: [...resolvedStage2.activeEntry.members],
                            snaps: [...resolvedStage2.activeEntry.snaps],
                            score: resolvedStage2.activeEntry.score,
                            power: resolvedStage2.activeEntry.power,
                          }
                        : extractDeckSnapshot(cur.hits, cur.battleRows, cfg.battleSort);
                      nextDiff = computeDeckDiff(item.prevSnap, nextActiveSnap, resolvedReason);
                    }
                  }

                  return {
                    ...prev,
                    [rid]: {
                      ...cur,
                      baseSectionMetric: sweepOut.baseSectionMetric,
                      baseSectionMetrics: sweepOut.baseSectionMetrics,
                      sweepStatus: 'done' as const,
                      sweepStageText: undefined,
                      sweepEntries: sweepOut.sweepEntries,
                      rankCutoffs: sweepOut.rankCutoffs,
                      justSnapTiers: sweepOut.justSnapTiers ?? cur.justSnapTiers,
                      sweepElapsedMs: sweepOut.sweepElapsedMs,
                      selectedDeck: nextSelectedDeck,
                      selectionResolution: nextSelectionResolution,
                      diff: nextDiff,
                      computedAt: stage2ComputedAt,
                    },
                  };
                }, targetServer);
                ghMutationSeqRef.current += 1;

                tracker.stage2Done = true;
                syncBatchProgressState();
              } catch (err) {
                stage2Failed = true;
                if (!isCurrentRuleRun(rid, runEpoch, targetServer)) return;
                tracker.stage2Done = true;
                tracker.plannedStage3 = false;
                if ((err as Error)?.name === 'AbortError' || ac.signal.aborted) {
                  return;
                }
                updateResults((prev) =>
                  prev[rid] && isCurrentRuleRun(rid, runEpoch, targetServer)
                    ? { ...prev, [rid]: { ...prev[rid]!, sweepStatus: 'error', sweepStageText: undefined } }
                    : prev
                );
                syncBatchProgressState();
                return;
              }
            }

            // ===== STAGE 3 (LOW PRIORITY 200+) =====
            if (
              tracker.plannedStage3 &&
              topHitForStage3 &&
              !stage2Failed &&
              !ac.signal.aborted &&
              isCurrentRuleRun(rid, runEpoch, targetServer)
            ) {
              const activeEntryForStage3 = resolvedSelForStage3
                ? paretoEntriesForStage3.find((e) => e.id === resolvedSelForStage3!.deckId)
                : paretoEntriesForStage3.find((e) => e.kind === 'base');
              const targetJustSnapCount =
                mKey === 'just'
                  ? activeEntryForStage3?.justSnapCount ??
                    resolvedSelForStage3?.intent.justSnapCount ??
                    resolvedSelForStage3?.snapshot.justSnapCount ??
                    latestJustTiers?.[0]?.snapCount
                  : undefined;

              const stage3ParetoInput: SweepDeckEntry[] =
                paretoEntriesForStage3.length > 0
                  ? paretoEntriesForStage3
                  : [
                      {
                        id: deckCanonicalId(topHitForStage3.members, topHitForStage3.snaps),
                        label: '기준 1위',
                        sources: ['기준 1위'],
                        kind: 'base',
                        ...(targetJustSnapCount !== undefined
                          ? { justSnapCount: targetJustSnapCount }
                          : {}),
                        members: [...topHitForStage3.members],
                        snaps: [...topHitForStage3.snaps],
                        power: topHitForStage3.power,
                        score: topHitForStage3.score?.mean ?? topHitForStage3.key,
                        scoreDelta: 0,
                        scoreLossPercent: 0,
                        sectionMetric: 0,
                        sectionMetricGainPercent: 0,
                        missionCount: 0,
                        proven: true,
                        pareto: true,
                      },
                    ];

              const stage3Slot = beginStage3Slot(rid, targetJustSnapCount, ac.signal);
              const stage3BoxSeq = boxMutationSeqRef.current;
              const stage3CacheKey = `${targetServer}|${rid}|${ruleComputedAt}|${finalHash}|b${stage3BoxSeq}|${targetJustSnapCount ?? 'single'}`;

              updateResults((prev) =>
                prev[rid] &&
                stage3EpochMapRef.current[rid] === stage3Slot.epoch &&
                isCurrentRuleRun(rid, runEpoch, targetServer)
                  ? {
                      ...prev,
                      [rid]: {
                        ...prev[rid]!,
                        growthStatus: 'running',
                        growthStageText:
                          targetJustSnapCount !== undefined
                            ? `${targetJustSnapCount}장 · 3단계 대기 중 (1·2단계 우선)…`
                            : '3단계 대기 중 (1·2단계 우선)…',
                      },
                    }
                  : prev
              );

              try {
                const growthAnalysis = await arenaEnginePool.solveRuleGrowth(
                  cat,
                  {
                    ruleId: rid,
                    bandId,
                    mission: mKey,
                    musicType: runMusicType,
                    regulationId: runArena?.regulationIdsByBand[bandId] ?? null,
                    server: targetServer,
                    settings: cfg,
                    box: runBox,
                  },
                  stage3ParetoInput,
                  {
                    onStage: (growthStageText) => {
                      if (
                        stage3EpochMapRef.current[rid] !== stage3Slot.epoch ||
                        !isCurrentRuleRun(rid, runEpoch, targetServer)
                      ) {
                        return;
                      }
                      const formatted =
                        targetJustSnapCount !== undefined
                          ? `${targetJustSnapCount}장 · ${growthStageText}`
                          : growthStageText;
                      updateResults((prev) =>
                        prev[rid] && stage3EpochMapRef.current[rid] === stage3Slot.epoch
                          ? { ...prev, [rid]: { ...prev[rid]!, growthStageText: formatted } }
                          : prev
                      );
                    },
                  },
                  stage3Slot.ac.signal,
                  200,
                  {
                    targetJustSnapCount,
                    anchorBaseRef: anchorBaseRefForStage3,
                  }
                );

                if (
                  stage3EpochMapRef.current[rid] !== stage3Slot.epoch ||
                  !isCurrentRuleRun(rid, runEpoch, targetServer)
                ) {
                  return;
                }

                stage3CacheRef.current.set(stage3CacheKey, growthAnalysis);
                delete autoHealAttemptedRef.current[rid];

                updateResults((prev) => {
                  const cur = prev[rid];
                  if (
                    !cur ||
                    stage3EpochMapRef.current[rid] !== stage3Slot.epoch ||
                    !isCurrentRuleRun(rid, runEpoch, targetServer)
                  ) {
                    return prev;
                  }
                  return {
                    ...prev,
                    [rid]: {
                      ...cur,
                      growthStatus: 'done' as const,
                      growthStageText: undefined,
                      growthAnalysis,
                    },
                  };
                }, targetServer);
                ghMutationSeqRef.current += 1;
              } catch (err) {
                if (
                  stage3EpochMapRef.current[rid] !== stage3Slot.epoch ||
                  !isCurrentRuleRun(rid, runEpoch, targetServer)
                ) {
                  // Superseded by a newer Stage 3 run or rule restart
                  return;
                }
                if ((err as Error)?.name === 'AbortError' || stage3Slot.ac.signal.aborted) {
                  updateResults((prev) =>
                    prev[rid] && stage3EpochMapRef.current[rid] === stage3Slot.epoch
                      ? {
                          ...prev,
                          [rid]: {
                            ...prev[rid]!,
                            growthStatus: prev[rid]!.growthAnalysis ? 'done' : 'idle',
                            growthStageText: undefined,
                          },
                        }
                      : prev
                  );
                  return;
                }
                updateResults((prev) =>
                  prev[rid] && stage3EpochMapRef.current[rid] === stage3Slot.epoch
                    ? {
                        ...prev,
                        [rid]: {
                          ...prev[rid]!,
                          growthStatus: 'error',
                          growthStageText: undefined,
                        },
                      }
                    : prev
                );
              } finally {
                stage3Slot.cleanup();
                if (isCurrentRuleRun(rid, runEpoch, targetServer)) {
                  tracker.stage3Done = true;
                  syncBatchProgressState();
                }
              }
            }
          } finally {
            if (isCurrentRuleRun(rid, runEpoch, targetServer)) {
              if (ruleAbortMapRef.current[rid] === ac) {
                delete ruleAbortMapRef.current[rid];
              }
              delete ruleActiveHashMapRef.current[rid];
              delete preRunBaselineRef.current[rid];
              tracker.active = false;
              const stillRunning = syncBatchProgressState();
              if (!stillRunning && ghMutationSeqRef.current > ghPushedSeqRef.current) {
                scheduleGhPush(600);
              }
            }
          }
        })
      );
    },
    [
      beginStage3Slot,
      isCurrentRuleRun,
      scheduleGhPush,
      syncBatchProgressState,
      updateResults,
    ]
  );

  // Run Stage 3 on a single already-solved rule (automatically on JUST snap-layer switch, auto-heal, or manual refresh)
  const runStage3ForRule = useCallback(
    async (
      rid: RuleId,
      overrideJustSnapCount?: number,
      options?: { useCache?: boolean; force?: boolean }
    ) => {
      const cat = catalogRef.current;
      const curBox = boxRef.current;
      if (!cat || !curBox || !hasUserBoxRef.current) return;
      const curRes = resultsRef.current[rid];
      const cfg = ruleSettingsRef.current[rid];
      if (
        !curRes ||
        curRes.status !== 'done' ||
        curRes.sweepStatus === 'running' ||
        !curRes.hits?.[0] ||
        !cfg ||
        cfg.scope === 'theoretical'
      ) {
        return;
      }

      const targetServer = serverRef.current;
      const targetJustSnapCount =
        curRes.mission === 'just'
          ? overrideJustSnapCount ?? getActiveJustSnapCount(curRes)
          : undefined;

      // If Stage 3 is already running for this exact same JUST snap layer and not forced, keep it running
      if (
        !options?.force &&
        curRes.growthStatus === 'running' &&
        stage3AbortMapRef.current[rid] &&
        stage3TargetSnapMapRef.current[rid] === targetJustSnapCount
      ) {
        return;
      }

      const curRuleHash = ruleHashesRef.current[rid] ?? curRes.inputHash;
      const boxSeq = boxMutationSeqRef.current;
      const buildCacheKey = (snapCnt: number | undefined) =>
        `${targetServer}|${rid}|${curRes.computedAt}|${curRuleHash}|b${boxSeq}|${snapCnt ?? 'single'}`;

      // Seed in-memory cache with the current valid analysis before switching away (e.g. after reload)
      if (
        curRes.growthStatus === 'done' &&
        curRes.growthAnalysis &&
        curRes.inputHash === curRuleHash
      ) {
        const prevSnap =
          curRes.mission === 'just' ? curRes.growthAnalysis.justSnapCount : undefined;
        stage3CacheRef.current.set(buildCacheKey(prevSnap), curRes.growthAnalysis);
      }

      const targetCacheKey = buildCacheKey(targetJustSnapCount);

      if (options?.useCache && !options?.force) {
        const cached = stage3CacheRef.current.get(targetCacheKey);
        if (cached) {
          stage3AbortMapRef.current[rid]?.abort();
          delete stage3AbortMapRef.current[rid];
          delete stage3TargetSnapMapRef.current[rid];
          stage3EpochMapRef.current[rid] = (stage3EpochMapRef.current[rid] ?? 0) + 1;

          const latest = resultsRef.current[rid];
          if (latest && latest.computedAt === curRes.computedAt) {
            const next = {
              ...resultsRef.current,
              [rid]: {
                ...latest,
                growthStatus: 'done' as const,
                growthStageText: undefined,
                growthAnalysis: cached,
              },
            };
            resultsRef.current = next;
            setResults(next);
            persistResults(targetServer, next);
            ghMutationSeqRef.current += 1;
            scheduleGhPush(1200);
          }
          return;
        }
      }

      const paretoEntries = (curRes.sweepEntries ?? []).filter((e) => e.pareto);
      const topHit = curRes.hits[0];
      const paretoInput: SweepDeckEntry[] =
        paretoEntries.length > 0
          ? paretoEntries
          : [
              {
                id: deckCanonicalId(topHit.members, topHit.snaps),
                label: '기준 1위',
                sources: ['기준 1위'],
                kind: 'base',
                ...(targetJustSnapCount !== undefined
                  ? { justSnapCount: targetJustSnapCount }
                  : {}),
                members: [...topHit.members],
                snaps: [...topHit.snaps],
                power: topHit.power,
                score: topHit.score?.mean ?? topHit.key,
                scoreDelta: 0,
                scoreLossPercent: 0,
                sectionMetric: curRes.baseSectionMetric ?? 0,
                sectionMetricGainPercent: 0,
                missionCount: 0,
                proven: curRes.proven,
                pareto: true,
              },
            ];

      const refBaseEntry =
        curRes.sweepEntries?.find((e) => e.kind === 'zero-base') ??
        curRes.sweepEntries?.find((e) => e.kind === 'base');
      const anchorBaseRef = refBaseEntry
        ? {
            score: refBaseEntry.score,
            floor4: refBaseEntry.rankScores?.[3] ?? curRes.rankCutoffs?.score4to1 ?? 0,
          }
        : undefined;

      const stage3Slot = beginStage3Slot(rid, targetJustSnapCount);
      const startComputedAt = curRes.computedAt;
      const layerChanged =
        curRes.mission === 'just' &&
        targetJustSnapCount !== undefined &&
        curRes.growthAnalysis?.justSnapCount !== targetJustSnapCount;
      const startStageText =
        targetJustSnapCount !== undefined
          ? `${targetJustSnapCount}장 기준 3단계 잠재력 분석 준비 중…`
          : '3단계 잠재력 분석 준비 중…';

      {
        const latest = resultsRef.current[rid];
        if (latest) {
          const next = {
            ...resultsRef.current,
            [rid]: {
              ...latest,
              growthStatus: 'running' as const,
              growthStageText: startStageText,
              ...(layerChanged ? { growthAnalysis: undefined } : {}),
            },
          };
          resultsRef.current = next;
          setResults(next);
        }
      }

      try {
        const growthAnalysis = await arenaEnginePool.solveRuleGrowth(
          cat,
          {
            ruleId: rid,
            bandId: curRes.bandId,
            mission: curRes.mission,
            musicType: curRes.musicType,
            regulationId: activeArena?.regulationIdsByBand[curRes.bandId] ?? null,
            server: targetServer,
            settings: cfg,
            box: curBox,
          },
          paretoInput,
          {
            onStage: (growthStageText) => {
              if (
                stage3EpochMapRef.current[rid] !== stage3Slot.epoch ||
                serverRef.current !== targetServer
              ) {
                return;
              }
              const formatted =
                targetJustSnapCount !== undefined
                  ? `${targetJustSnapCount}장 · ${growthStageText}`
                  : growthStageText;
              updateResults((prev) =>
                prev[rid] && stage3EpochMapRef.current[rid] === stage3Slot.epoch
                  ? { ...prev, [rid]: { ...prev[rid]!, growthStageText: formatted } }
                  : prev
              );
            },
          },
          stage3Slot.ac.signal,
          160,
          {
            targetJustSnapCount,
            anchorBaseRef,
          }
        );

        if (
          stage3EpochMapRef.current[rid] !== stage3Slot.epoch ||
          serverRef.current !== targetServer
        ) {
          return;
        }

        stage3CacheRef.current.set(targetCacheKey, growthAnalysis);
        const latestCur = resultsRef.current[rid];
        if (latestCur && latestCur.computedAt === startComputedAt) {
          const next = {
            ...resultsRef.current,
            [rid]: {
              ...latestCur,
              growthStatus: 'done' as const,
              growthStageText: undefined,
              growthAnalysis,
            },
          };
          resultsRef.current = next;
          setResults(next);
          persistResults(targetServer, next);
          ghMutationSeqRef.current += 1;
          scheduleGhPush(1200);
        }
      } catch (err) {
        if (
          stage3EpochMapRef.current[rid] !== stage3Slot.epoch ||
          serverRef.current !== targetServer
        ) {
          return;
        }
        const isAbort = (err as Error)?.name === 'AbortError';
        if (!isAbort) {
          console.warn('[runStage3ForRule] failed:', err);
        }
        updateResults((prev) => {
          const latest = prev[rid];
          if (!latest || stage3EpochMapRef.current[rid] !== stage3Slot.epoch) return prev;
          return {
            ...prev,
            [rid]: {
              ...latest,
              growthStatus: latest.growthAnalysis
                ? ('done' as const)
                : isAbort
                ? ('idle' as const)
                : ('error' as const),
              growthStageText: undefined,
            },
          };
        });
      } finally {
        stage3Slot.cleanup();
      }
    },
    [activeArena, beginStage3Slot, persistResults, scheduleGhPush, updateResults]
  );

  // Auto-run Stage 3 whenever a completed layered JUST rule's Stage 3 analysis is missing or mismatched
  // with the currently adopted main deck's JUST snap count (e.g. after reload or cloud sync).
  useEffect(() => {
    if (!catalog || !box || !hasUserBox || batchRunning) return;
    for (const bandId of BAND_IDS) {
      const rid = makeRuleId(bandId, 'just');
      const res = results[rid];
      const cfg = ruleSettings[rid];
      if (
        !res ||
        !cfg ||
        cfg.scope === 'theoretical' ||
        res.status !== 'done' ||
        !res.hits?.length ||
        res.sweepStatus === 'running' ||
        res.growthStatus === 'running' ||
        res.growthStatus === 'error'
      ) {
        continue;
      }
      const hasLayeredJust = Boolean(res.sweepEntries?.some((e) => e.justSnapCount !== undefined));
      if (!hasLayeredJust) continue;
      const expectedSnap = getActiveJustSnapCount(res);
      if (expectedSnap === undefined) continue;
      if (
        res.growthStatus !== 'done' ||
        !res.growthAnalysis ||
        res.growthAnalysis.justSnapCount !== expectedSnap
      ) {
        const healKey = `${res.computedAt}:${expectedSnap}`;
        if (autoHealAttemptedRef.current[rid] === healKey) continue;
        autoHealAttemptedRef.current[rid] = healKey;
        void runStage3ForRule(rid, expectedSnap, { useCache: true });
      }
    }
  }, [catalog, box, hasUserBox, batchRunning, results, ruleSettings, runStage3ForRule]);

  const handleStopRule = useCallback(
    (rid: RuleId) => {
      cancelRuleRuns([rid], { restoreUi: true });
    },
    [cancelRuleRuns]
  );

  const handleStopBatch = useCallback(() => {
    const activeIds = [
      ...new Set<RuleId>([
        ...(Object.keys(ruleAbortMapRef.current) as RuleId[]),
        ...(Object.keys(stage3AbortMapRef.current) as RuleId[]),
        ...sessionRulesRef.current.keys(),
      ]),
    ];
    cancelRuleRuns(activeIds, { restoreUi: true });
    arenaEnginePool.cancelAll();
  }, [cancelRuleRuns]);

  const handleSaveRuleSettings = (bandId: BandId, mission: MissionKey, nextCfg: RuleSettings, runNow: boolean) => {
    const rid = makeRuleId(bandId, mission);
    const now = Date.now();
    const targetServer = serverRef.current;
    const updatedMap = { ...ruleSettingsRef.current, [rid]: nextCfg };
    const updatedTimes = { ...ruleSettingsTimesRef.current, [rid]: now };
    ruleSettingsRef.current = updatedMap;
    ruleSettingsTimesRef.current = updatedTimes;
    ghMutationSeqRef.current += 1;
    setRuleSettings(updatedMap);
    setRuleSettingsTimes(updatedTimes);
    saveRuleSettings(targetServer, updatedMap);
    saveRuleSettingsTimes(targetServer, updatedTimes);
    setPendingReasons((prev) => ({ ...prev, [rid]: 'settings' }));
    setEditingRule(null);
    if (runNow) {
      runRules([rid], updatedMap, 'settings');
    } else {
      scheduleGhPush(1500);
    }
  };

  const handleCopySettingsToMission = (mission: MissionKey, sourceCfg: RuleSettings) => {
    const now = Date.now();
    const targetServer = serverRef.current;
    const updatedMap = { ...ruleSettingsRef.current };
    const updatedTimes = { ...ruleSettingsTimesRef.current };
    const nextReasons: Partial<Record<RuleId, ChangeReason>> = {};
    for (const bid of BAND_IDS) {
      const rid = makeRuleId(bid, mission);
      const existing = updatedMap[rid];
      // Copy general/mission rules while preserving band-specific card constraints & custom rivals
      const merged: RuleSettings = {
        ...sourceCfg,
        leader: existing.leader,
        requiredMembers: existing.requiredMembers,
        excludedMembers: existing.excludedMembers,
        bindings: existing.bindings,
        battleCustomOpponentIds: existing.battleCustomOpponentIds,
        chartWeights: existing.chartWeights,
      };
      if (catalog && boxRef.current) {
        const targetBox =
          merged.scope === 'theoretical' ? buildTheoreticalBox(catalog, targetServer) : boxRef.current;
        const targetBandMembers = targetBox.members.filter(
          (m) => catalog.members[String(m.cardId)]?.bandId === bid
        );
        updatedMap[rid] = clampRuleMissionSettings(catalog, mission, targetBandMembers, merged);
      } else {
        updatedMap[rid] = merged;
      }
      updatedTimes[rid] = now;
      nextReasons[rid] = 'settings';
    }
    ruleSettingsRef.current = updatedMap;
    ruleSettingsTimesRef.current = updatedTimes;
    ghMutationSeqRef.current += 1;
    setRuleSettings(updatedMap);
    setRuleSettingsTimes(updatedTimes);
    saveRuleSettings(targetServer, updatedMap);
    saveRuleSettingsTimes(targetServer, updatedTimes);
    setPendingReasons((prev) => ({ ...prev, ...nextReasons }));
    scheduleGhPush(1500);
  };

  const syncStage3AfterSelectionChange = useCallback(
    (rid: RuleId) => {
      const cur = resultsRef.current[rid];
      const cfg = ruleSettingsRef.current[rid];
      if (
        !cur ||
        !cfg ||
        !hasUserBoxRef.current ||
        cfg.scope === 'theoretical' ||
        cur.status !== 'done' ||
        !cur.hits?.length ||
        cur.sweepStatus === 'running'
      ) {
        return;
      }
      if (cur.mission !== 'just') return;
      const nextSnapCount = getActiveJustSnapCount(cur);
      if (nextSnapCount === undefined) return;
      const curAnalysisMatches =
        cur.growthStatus === 'done' &&
        Boolean(cur.growthAnalysis) &&
        cur.growthAnalysis?.justSnapCount === nextSnapCount;
      const alreadyRunningSameLayer =
        cur.growthStatus === 'running' &&
        Boolean(stage3AbortMapRef.current[rid]) &&
        stage3TargetSnapMapRef.current[rid] === nextSnapCount;
      if (!curAnalysisMatches && !alreadyRunningSameLayer) {
        delete autoHealAttemptedRef.current[rid];
        void runStage3ForRule(rid, nextSnapCount, { useCache: true });
      }
    },
    [runStage3ForRule]
  );

  const handleAdoptParetoDeck = useCallback(
    (rid: RuleId, entry: SweepDeckEntry) => {
      const cur = resultsRef.current[rid];
      if (!cur) return;
      const now = Date.now();
      const targetServer = serverRef.current;
      const nextSelected =
        entry.kind === 'base'
          ? null
          : buildDeckSelectionFromEntry(entry, {
              resolution: {
                status: 'manual',
                note: `직접 채택 (${entry.label})`,
                resolvedAt: now,
              },
              selectedAt: now,
            });
      const nextDiff = cur.diff ? { ...cur.diff, acknowledged: true } : null;
      const next = {
        ...resultsRef.current,
        [rid]: {
          ...cur,
          selectedDeck: nextSelected,
          selectedDeckUpdatedAt: now,
          selectionResolution: null,
          diff: nextDiff,
        },
      };
      resultsRef.current = next;
      ghMutationSeqRef.current += 1;
      setResults(next);
      persistResults(targetServer, next);
      scheduleGhPush(1500);
      syncStage3AfterSelectionChange(rid);
    },
    [persistResults, scheduleGhPush, syncStage3AfterSelectionChange]
  );

  const handleRevertToBase = useCallback(
    (rid: RuleId) => {
      const cur = resultsRef.current[rid];
      if (!cur) return;
      const now = Date.now();
      const targetServer = serverRef.current;
      const nextDiff = cur.diff ? { ...cur.diff, acknowledged: true } : null;
      const next = {
        ...resultsRef.current,
        [rid]: {
          ...cur,
          selectedDeck: null,
          selectedDeckUpdatedAt: now,
          selectionResolution: null,
          diff: nextDiff,
        },
      };
      resultsRef.current = next;
      ghMutationSeqRef.current += 1;
      setResults(next);
      persistResults(targetServer, next);
      scheduleGhPush(1500);
      syncStage3AfterSelectionChange(rid);
    },
    [persistResults, scheduleGhPush, syncStage3AfterSelectionChange]
  );

  const acknowledgeDiff = (rid: RuleId) => {
    const cur = resultsRef.current[rid];
    if (!cur || (!cur.diff && !cur.selectionResolution?.needsReview)) return;
    const targetServer = serverRef.current;
    const nextSelRes = cur.selectionResolution
      ? { ...cur.selectionResolution, needsReview: false }
      : cur.selectionResolution;
    const nextSel = cur.selectedDeck?.resolution
      ? {
          ...cur.selectedDeck,
          resolution: { ...cur.selectedDeck.resolution, needsReview: false },
        }
      : cur.selectedDeck;
    const next = {
      ...resultsRef.current,
      [rid]: {
        ...cur,
        diff: cur.diff ? { ...cur.diff, acknowledged: true } : cur.diff,
        selectionResolution: nextSelRes,
        selectedDeck: nextSel,
      },
    };
    resultsRef.current = next;
    ghMutationSeqRef.current += 1;
    setResults(next);
    persistResults(targetServer, next);
    scheduleGhPush(1500);
  };

  const acknowledgeAllDiffs = () => {
    const prev = resultsRef.current;
    const targetServer = serverRef.current;
    const next = { ...prev };
    let changed = false;
    for (const [k, v] of Object.entries(prev)) {
      if (!v) continue;
      const hasDiff = Boolean(v.diff && !v.diff.acknowledged);
      const hasReview = Boolean(v.selectionResolution?.needsReview);
      if (hasDiff || hasReview) {
        changed = true;
        next[k as RuleId] = {
          ...v,
          diff: v.diff ? { ...v.diff, acknowledged: true } : v.diff,
          selectionResolution: v.selectionResolution
            ? { ...v.selectionResolution, needsReview: false }
            : v.selectionResolution,
          selectedDeck: v.selectedDeck?.resolution
            ? {
                ...v.selectedDeck,
                resolution: { ...v.selectedDeck.resolution, needsReview: false },
              }
            : v.selectedDeck,
        };
      }
    }
    if (!changed) return;
    resultsRef.current = next;
    ghMutationSeqRef.current += 1;
    setResults(next);
    persistResults(targetServer, next);
    scheduleGhPush(1500);
  };

  const all15RuleIds = useMemo(
    () => BAND_IDS.flatMap((b) => MISSION_ORDER.map((m) => makeRuleId(b, m.key))),
    []
  );

  return (
    <div className="app-shell">
      {/* Sticky Top Header */}
      <header className="top-header">
        <div className="top-header__inner">
          <div className="brand-group">
            <img
              src={`${import.meta.env.BASE_URL}icon.svg`}
              alt="Our Notes 격주 아레나 계산기"
              className="brand-mark"
              width={36}
              height={36}
            />
            <div>
              <div className="brand-title">Our Notes 격주 아레나 계산기</div>
              <div className="brand-sub">
                <span>5밴드 × 3규칙 일괄 고속 계산</span>
                <span>·</span>
                <span className="tabular">{manifest ? manifest.modelVersion : 'Haneoka 최신 엔진'}</span>
                {arenaEnginePool.workerCount > 0 && (
                  <>
                    <span>·</span>
                    <span className="tabular">{arenaEnginePool.workerCount} workers</span>
                  </>
                )}
              </div>
            </div>
          </div>

          <nav className="nav-tabs">
            <button
              className={`nav-tab ${activeTab === 'arena' ? 'nav-tab--active' : ''}`}
              onClick={() => setActiveTab('arena')}
            >
              <LayoutGrid size={15} /> 격주 15규칙
              {unacknowledgedDiffCount > 0 && (
                <span className="badge badge--changed">{unacknowledgedDiffCount}</span>
              )}
            </button>
            <button
              className={`nav-tab ${activeTab === 'box' ? 'nav-tab--active' : ''}`}
              onClick={() => setActiveTab('box')}
            >
              <Database size={15} /> 내 카드함 / 동기화
              {pendingChanges.length > 0 && (
                <span className="badge badge--changed">{pendingChanges.length}</span>
              )}
            </button>
          </nav>

          <div className="header-actions">
            <div className="seg-group">
              <button
                type="button"
                className={`seg-btn ${server === 'intl' ? 'seg-btn--active' : ''}`}
                onClick={() => handleServerChange('intl')}
              >
                글로벌 (INTL)
              </button>
              <button
                type="button"
                className={`seg-btn ${server === 'jp' ? 'seg-btn--active' : ''}`}
                onClick={() => handleServerChange('jp')}
              >
                일본 (JP)
              </button>
            </div>

            {token.trim() ? (
              <button
                className="btn btn--sm"
                disabled={syncBusy || !catalog}
                onClick={() => handlePullFromHaneoka(false)}
                title="Haneoka 계정과 즉시 동기화"
              >
                <RefreshCw size={13} className={syncBusy ? 'spin' : ''} />
                {box?.revision ? `Rev #${box.revision}` : '동기화'}
              </button>
            ) : (
              <button className="btn btn--amber btn--sm" onClick={() => setActiveTab('box')}>
                <KeyRound size={13} /> Haneoka 토큰 연동
              </button>
            )}

            {isGhConfigured && (
              <button
                className="btn btn--sm"
                disabled={ghBusy}
                onClick={() => handlePullGitHub(false)}
                title="GitHub Private 저장소에서 15규칙 설정·덱 결과 즉시 가져오기"
              >
                <Cloud size={13} color="#c084fc" />
                {ghBusy ? '동기화 중…' : '클라우드'}
              </button>
            )}

            {installPrompt && (
              <button
                className="btn btn--primary btn--sm"
                onClick={handleInstallPwa}
                title="홈 화면에 PWA 앱으로 설치"
              >
                <Download size={13} /> 앱 설치
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="main-container">
        {catalogErr && (
          <div className="control-ribbon" style={{ borderColor: 'rgba(244, 63, 94, 0.5)', background: 'var(--danger-bg)' }}>
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, color: '#fecdd3', fontSize: 13 }}>
              <AlertTriangle size={16} /> 마스터 데이터 로드 오류: {catalogErr}
            </span>
          </div>
        )}

        {bootMsg && (
          <div className="control-ribbon">
            <span style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: '#7dd3fc' }}>
              <Loader2 size={15} className="spin" /> {bootMsg}
            </span>
          </div>
        )}

        {catalog && box && activeTab === 'arena' && (
          <>
            {/* Top Arena Attribute + 15-Rule Batch Controls */}
            <section className="control-ribbon">
              <div className="attr-banner">
                <div className="attr-pill">
                  <span className="attr-dot" style={{ background: musicTypeMeta.color, color: musicTypeMeta.color }} />
                  <span>
                    {attrOverride === null ? '현재 격주 속성:' : '수동 속성:'}{' '}
                    <strong style={{ color: musicTypeMeta.color }}>{musicTypeMeta.label}</strong>
                  </span>
                </div>

                {activeArena?.seasonId && (
                  <span className="badge badge--muted">
                    시즌 {activeArena.seasonId}
                    {activeArena.nextChangeAt
                      ? ` · 다음 변경 ${new Date(activeArena.nextChangeAt).toLocaleString('ko-KR', {
                          month: 'numeric',
                          day: 'numeric',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}`
                      : ''}
                  </span>
                )}

                <select
                  className="select"
                  style={{ width: 'auto', padding: '5px 10px', fontSize: 12 }}
                  value={attrOverride === null ? 'auto' : String(attrOverride)}
                  onChange={(e) => {
                    const val = e.target.value === 'auto' ? null : Number(e.target.value);
                    setAttrOverride(val);
                  }}
                  title="현재 규칙 속성 자동 추출 (또는 다른 속성 미리보기)"
                >
                  <option value="auto">
                    자동 (현재 규칙: {MUSIC_TYPE_META[activeArena?.musicType ?? 99]?.short ?? 'ALL'})
                  </option>
                  {[99, 1, 2, 3, 4, 5].map((mt) => (
                    <option key={mt} value={mt}>
                      수동: {MUSIC_TYPE_META[mt].label}
                    </option>
                  ))}
                </select>

                <select
                  className="select"
                  style={{ width: 'auto', padding: '5px 10px', fontSize: 12 }}
                  disabled={hasAnyWorkerActivity}
                  value={workerSetting === null ? 'auto' : String(workerSetting)}
                  onChange={(e) => {
                    const val = e.target.value === 'auto' ? null : Number(e.target.value);
                    setWorkerSetting(val);
                  }}
                  title={`병렬 Web Worker 수 (현재 브라우저 감지 CPU ${hwThreads}스레드 · 스레드 수를 초과하면 속도 이득 없이 메모리만 증가)`}
                >
                  <option value="auto">
                    워커: 자동 ({recommendedWorkers}개 / CPU {hwThreads}T)
                  </option>
                  {workerOptions.map((n) => (
                    <option key={n} value={String(n)}>
                      워커: {n}개{n === hwThreads ? ' (최대)' : ''}
                    </option>
                  ))}
                </select>

                {!hasUserBox && (
                  <span className="badge badge--changed" style={{ cursor: 'pointer' }} onClick={() => setActiveTab('box')}>
                    <Info size={11} /> 토큰 미연동 (이론상 풀육성으로 표시 중 · 클릭해 연동)
                  </span>
                )}
              </div>

              <div className="run-controls">
                {unacknowledgedDiffCount > 0 && (
                  <button className="btn btn--amber btn--sm" onClick={acknowledgeAllDiffs}>
                    <CheckCheck size={14} /> 변경 확인 ({unacknowledgedDiffCount})
                  </button>
                )}

                {batchRunning ? (
                  <>
                    {actionableDirtyRuleIds.length > 0 && (
                      <button
                        className="btn btn--amber btn--sm"
                        onClick={() => runRules(actionableDirtyRuleIds)}
                        title="현재 실행 중인 최신 규칙은 유지하고, 변경되었거나 대기 중인 규칙만 큐에 추가/재시작"
                      >
                        <Zap size={14} /> 변경 규칙 추가 ({actionableDirtyRuleIds.length})
                      </button>
                    )}
                    <button className="btn btn--danger btn--sm" onClick={handleStopBatch}>
                      <Square size={13} /> 전체 계산 중단
                    </button>
                  </>
                ) : (
                  <>
                    {hasAnyWorkerActivity && (
                      <button
                        className="btn btn--danger btn--sm"
                        onClick={handleStopBatch}
                        title="진행 중인 3단계 잠재력 분석 중단"
                      >
                        <Square size={13} /> 3단계 중단
                      </button>
                    )}
                    {dirtyRuleIds.length > 0 && dirtyRuleIds.length < 15 && (
                      <button
                        className="btn btn--amber btn--sm"
                        onClick={() => runRules(dirtyRuleIds)}
                      >
                        <Zap size={14} /> 변경된 규칙만 계산 ({dirtyRuleIds.length})
                      </button>
                    )}
                    <button
                      className="btn btn--primary"
                      onClick={() => runRules(all15RuleIds)}
                    >
                      <Play size={14} /> 15규칙 전체 고속 계산
                    </button>
                  </>
                )}
              </div>

              {batchRunning && (() => {
                const totalUnits =
                  batchProgress.stage1Total + batchProgress.stage2Total + batchProgress.stage3Total;
                const doneUnits =
                  batchProgress.stage1Done + batchProgress.stage2Done + batchProgress.stage3Done;
                const pct = totalUnits > 0 ? Math.max(4, Math.round((doneUnits / totalUnits) * 100)) : 0;
                return (
                  <div className="progress-bar-wrap">
                    <div className="progress-track">
                      <div className="progress-fill" style={{ width: `${pct}%` }} />
                    </div>
                    <div className="progress-meta tabular">
                      <span>
                        1단계 {batchProgress.stage1Done}/{batchProgress.stage1Total}
                        {batchProgress.stage2Total > 0
                          ? ` · 2단계 ${batchProgress.stage2Done}/${batchProgress.stage2Total}`
                          : ''}
                        {batchProgress.stage3Total > 0
                          ? ` · 3단계 잠재력 ${batchProgress.stage3Done}/${batchProgress.stage3Total}`
                          : ''}{' '}
                        완료 (실행 중 {batchProgress.activeCount}규칙 · 병렬 {arenaEnginePool.workerCount}워커 파이프라인)
                      </span>
                      <span>경과 {(batchProgress.elapsedMs / 1000).toFixed(1)}s</span>
                    </div>
                  </div>
                );
              })()}
            </section>

            {/* 5x3 Matrix Header (Desktop) */}
            <div className="matrix-header">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12, color: 'var(--text-muted)', fontWeight: 700 }}>
                5 밴드 · EXPERT 전곡
              </div>
              {MISSION_ORDER.map((m) => (
                <div className="matrix-col-head" key={m.key} style={{ borderTop: `2px solid ${m.color}` }}>
                  <span style={{ color: m.color }}>{m.label}</span>
                  <span style={{ fontSize: 11, color: 'var(--text-dim)', fontWeight: 500 }}>
                    ({m.key === 'just' ? 'JUST×3' : m.key === 'combo' ? 'COMBO×3' : 'LUCK×3'})
                  </span>
                </div>
              ))}
            </div>

            {/* 5 Band Rows × 3 Mission Cells = 15 Independent Rules */}
            <div className="matrix-rows">
              {BAND_IDS.map((bandId) => {
                const band = catalog.bands[String(bandId)];
                const bandName = band ? pickLocalized(band.bandName, `Band ${bandId}`) : `Band ${bandId}`;
                const songCount = getBandExpertSongs(catalog, bandId).length;
                const todayMissions = activeArena?.activeMissionsByBand[bandId];

                return (
                  <div className="band-row" key={bandId}>
                    {/* Band Label Card */}
                    <div
                      className="band-label-card"
                      style={{ '--band-color': band?.color || '#38bdf8' } as React.CSSProperties}
                    >
                      <div className="band-label-top">
                        {band?.icon && (
                          <img className="band-icon" src={haneokaAssetUrl(band.icon)} alt="" />
                        )}
                        <div className="band-name">{bandName}</div>
                      </div>
                      <div className="band-meta">
                        <span className="tabular">EXPERT 전곡 {songCount}곡</span>
                        <span>공용 덱 고정</span>
                      </div>
                    </div>

                    {/* 3 Mission Cells */}
                    {MISSION_ORDER.map((m) => {
                      const rid = makeRuleId(bandId, m.key);
                      const cfg = ruleSettings[rid];
                      const res = results[rid];
                      const isDirty = dirtyRuleIds.includes(rid);
                      const isRunning = res?.status === 'running' || res?.status === 'queued';
                      const isSweeping = res?.sweepStatus === 'running';
                      const isRuleActive = isRunning || isSweeping || res?.growthStatus === 'running';
                      const paretoAll = (res?.sweepEntries ?? []).filter((e) => e.pareto);
                      const zeroBaseEntry =
                        res?.sweepEntries?.find((e) => e.kind === 'zero-base') ?? null;
                      const paretoLayers = paretoAll.filter((e) => e.kind !== 'zero-base');
                      const paretoAlts = paretoLayers.filter((e) => e.kind !== 'base');
                      const maxGekisoAlt = paretoAlts.length
                        ? paretoAlts[paretoAlts.length - 1]
                        : null;
                      const activeSel = res?.selectedDeck ?? null;
                      const activeSweepEntry = activeSel
                        ? res?.sweepEntries?.find((e) => e.id === activeSel.deckId) ?? null
                        : null;
                      const activeIsZeroBase = Boolean(
                        activeSel && zeroBaseEntry && activeSel.deckId === zeroBaseEntry.id
                      );
                      const activeParetoIdx =
                        activeSel && !activeIsZeroBase
                          ? paretoLayers.findIndex((e) => e.id === activeSel.deckId)
                          : -1;
                      const hasUnreadDiff = Boolean(res?.diff?.changed && !res.diff.acknowledged);
                      const needsReview = Boolean(res?.selectionResolution?.needsReview);
                      const hasCardAlert = hasUnreadDiff || needsReview;
                      const topHit = res?.hits?.[0];
                      const displayMembers =
                        activeSweepEntry?.members ?? activeSel?.snapshot.members ?? topHit?.members;
                      const displaySnaps =
                        activeSweepEntry?.snaps ?? activeSel?.snapshot.snaps ?? topHit?.snaps;
                      const displayScore =
                        activeSweepEntry?.score ??
                        activeSel?.snapshot.score ??
                        (topHit ? topHit.score?.mean ?? topHit.key : undefined);
                      const displayPower =
                        activeSweepEntry?.power ?? activeSel?.snapshot.power ?? topHit?.power;
                      const displaySectionMetric =
                        activeSweepEntry?.sectionMetric ??
                        activeSel?.snapshot.sectionMetric ??
                        res?.baseSectionMetric;
                      const displayLossPct =
                        activeSweepEntry?.scoreLossPercent ?? activeSel?.snapshot.scoreLossPercent;
                      const displayGainPct =
                        activeSweepEntry?.sectionMetricGainPercent ??
                        activeSel?.snapshot.sectionMetricGainPercent;
                      const unmaxedMainCount =
                        hasUserBox &&
                        cfg.scope !== 'theoretical' &&
                        progression &&
                        displayMembers?.length
                          ? displayMembers.reduce((cnt, mk) => {
                              const owned = ownedMemberByKey.get(mk);
                              const card = owned ? catalog.members[String(owned.cardId)] : undefined;
                              if (!owned || !card) return cnt;
                              return getMemberGrowthStatus(owned, progression.getMemberBounds(card))
                                .isFullGrowth
                                ? cnt
                                : cnt + 1;
                            }, 0)
                          : 0;
                      const activeJustSnapForGrowth =
                        m.key === 'just' &&
                        res?.sweepEntries?.some((e) => e.justSnapCount !== undefined)
                          ? getActiveJustSnapCount(res)
                          : undefined;
                      const growthMatchesActiveLayer =
                        activeJustSnapForGrowth === undefined ||
                        res?.growthAnalysis?.justSnapCount === activeJustSnapForGrowth;
                      const externalPotentialCount =
                        hasUserBox &&
                        cfg.scope !== 'theoretical' &&
                        res?.growthAnalysis &&
                        growthMatchesActiveLayer &&
                        displayMembers?.length
                          ? (() => {
                              const activeSet = new Set(displayMembers);
                              return res.growthAnalysis.potentialMembers.filter((p) => {
                                if (activeSet.has(p.memberKey)) return false;
                                const owned = ownedMemberByKey.get(p.memberKey);
                                const card = owned
                                  ? catalog.members[String(owned.cardId)]
                                  : undefined;
                                if (!owned || !card || !progression) return false;
                                return !getMemberGrowthStatus(
                                  owned,
                                  progression.getMemberBounds(card)
                                ).isFullGrowth;
                              }).length;
                            })()
                          : 0;
                      const isTodayRule =
                        todayMissions &&
                        todayMissions.every((code) => code === missionKeyToCode(m.key));

                      const effBox =
                        cfg.scope === 'theoretical' ? buildTheoreticalBox(catalog, server) : box;
                      const liveJustTiers =
                        m.key === 'just'
                          ? getSteadyJustSnapTiers(catalog, bandId, effBox.snaps, cfg)
                          : [];
                      const activeJustTier =
                        m.key === 'just'
                          ? (() => {
                              const sc =
                                activeSweepEntry?.justSnapCount ??
                                activeSel?.snapshot.justSnapCount ??
                                activeSel?.intent.justSnapCount ??
                                res?.justSnapTiers?.[0]?.snapCount ??
                                liveJustTiers[0]?.snapCount;
                              const pct =
                                activeSweepEntry?.justWindowPercent ??
                                activeSel?.snapshot.justWindowPercent;
                              const ms =
                                activeSweepEntry?.justWindowMs ?? activeSel?.snapshot.justWindowMs;
                              if (sc !== undefined && pct !== undefined && ms !== undefined) {
                                return { snapCount: sc, percent: pct, minimumMs: ms };
                              }
                              return (
                                res?.justSnapTiers?.find((t) => t.snapCount === sc) ??
                                liveJustTiers.find((t) => t.snapCount === sc) ??
                                res?.justSnapTiers?.[0] ??
                                liveJustTiers[0] ??
                                null
                              );
                            })()
                          : null;
                      const justParetoLayerCounts =
                        m.key === 'just'
                          ? [
                              ...new Set(
                                paretoLayers
                                  .map((e) => e.justSnapCount)
                                  .filter((x): x is number => x !== undefined)
                              ),
                            ].sort((a, b) => a - b)
                          : [];

                      // Build compact active-settings chips
                      const chips: { text: string; accent?: boolean }[] = [];
                      if (activeJustTier) {
                        chips.push({
                          text: `JUST ${activeJustTier.snapCount}장 (${formatJustTierWindow(
                            activeJustTier.percent,
                            activeJustTier.minimumMs
                          )})`,
                          accent: true,
                        });
                      }
                      if (m.key === 'just' && cfg.minMissionMembers[2] > 0) {
                        chips.push({ text: `JUST ≥ ${cfg.minMissionMembers[2]}명`, accent: true });
                      } else if (m.key === 'combo' && cfg.minMissionMembers[0] > 0) {
                        chips.push({ text: `COMBO ≥ ${cfg.minMissionMembers[0]}명`, accent: true });
                      } else if (
                        m.key === 'luck' &&
                        (cfg.minLuckGaugeMembers > 0 || cfg.minLuckPtMembers > 0)
                      ) {
                        const parts: string[] = [];
                        if (cfg.minLuckGaugeMembers > 0) parts.push(`게이지≥${cfg.minLuckGaugeMembers}`);
                        if (cfg.minLuckPtMembers > 0) parts.push(`pt≥${cfg.minLuckPtMembers}`);
                        chips.push({ text: `LUCK ${parts.join(' · ')}`, accent: true });
                      }
                      if (cfg.leader) chips.push({ text: '리더고정' });
                      if (cfg.scope === 'theoretical') chips.push({ text: '이론상' });
                      if (cfg.k > 1) chips.push({ text: `Top ${cfg.k}` });

                      return (
                        <article
                          key={rid}
                          className={`rule-card ${isRunning ? 'rule-card--running' : ''} ${
                            hasCardAlert
                              ? 'rule-card--changed'
                              : activeSel
                              ? 'rule-card--adopted'
                              : isDirty && res
                              ? 'rule-card--dirty'
                              : ''
                          }`}
                        >
                          {/* Top Row: Mission & Status Badges + Quick Actions */}
                          <div className="rule-card__top">
                            <div className="rule-card__badges">
                              <span className="badge badge--muted" style={{ color: m.color }}>
                                {m.label}
                              </span>
                              {isTodayRule && <span className="badge badge--info">오늘 규칙</span>}
                              {activeSel && (
                                <span
                                  className="badge badge--adopted"
                                  title={`파레토 대안 채택 중: ${activeSel.label}`}
                                >
                                  <Pin size={10} /> {activeSel.label}
                                </span>
                              )}
                              {isRunning && (
                                <span className="badge badge--info">
                                  <Loader2 size={10} className="spin" /> {res?.stageText || '계산 중'}
                                </span>
                              )}
                              {!isRunning && res?.status === 'done' && res.proven && !isDirty && (
                                <span className="badge badge--ok">증명</span>
                              )}
                              {!isRunning && isDirty && res?.hits?.length ? (
                                <span className="badge badge--muted">재계산 필요</span>
                              ) : null}
                              {!isRunning && unmaxedMainCount > 0 && (
                                <span
                                  className="badge badge--growth tabular"
                                  title="현재 메인 덱 중 미육성(각성 제외) 멤버 수 — 클릭해 육성 추천 보기"
                                >
                                  미육성 {unmaxedMainCount}
                                </span>
                              )}
                              {!isRunning && !isSweeping && res?.growthStatus === 'running' && (
                                <span
                                  className="badge badge--muted"
                                  title={res.growthStageText || '3단계 잠재력 분석 중'}
                                >
                                  <Loader2 size={9} className="spin" /> 3단계
                                </span>
                              )}
                              {!isRunning &&
                                res?.growthStatus === 'done' &&
                                externalPotentialCount > 0 && (
                                  <span
                                    className="badge badge--potential tabular"
                                    title="메인 덱 외 풀육성 시 파레토를 개선하는 잠재력 멤버 수"
                                  >
                                    잠재력 +{externalPotentialCount}
                                  </span>
                                )}
                              {hasUnreadDiff && (
                                <span className="badge badge--changed">
                                  <Sparkles size={10} /> 덱 변경됨
                                </span>
                              )}
                              {!hasUnreadDiff && needsReview && (
                                <span className="badge badge--changed">파레토 확인</span>
                              )}
                            </div>

                            <div className="rule-card__actions">
                              <button
                                className="btn btn--icon btn--xs"
                                title="이 규칙 세부 설정"
                                onClick={() => setEditingRule({ bandId, mission: m.key })}
                              >
                                <Settings2 size={14} />
                              </button>
                              {isRuleActive ? (
                                <>
                                  <button
                                    className="btn btn--icon btn--xs"
                                    style={{ color: '#fda4af' }}
                                    title="이 규칙 계산만 중단 (다른 규칙 유지)"
                                    onClick={() => handleStopRule(rid)}
                                  >
                                    <Square size={11} />
                                  </button>
                                  <button
                                    className="btn btn--icon btn--xs"
                                    title="이 규칙 기존 계산 취소 후 1단계부터 다시 계산 (다른 규칙 유지)"
                                    onClick={() => runRules([rid])}
                                  >
                                    <RotateCcw size={12} />
                                  </button>
                                </>
                              ) : (
                                <button
                                  className="btn btn--icon btn--xs"
                                  title={
                                    batchRunning
                                      ? '진행 중인 계산을 유지하고 이 규칙을 대기열에 추가'
                                      : '이 규칙만 재계산'
                                  }
                                  onClick={() => runRules([rid])}
                                >
                                  <Play size={13} />
                                </button>
                              )}
                            </div>
                          </div>

                          {/* Active Rule Settings Chips */}
                          {chips.length > 0 && (
                            <div className="rule-card__chips">
                              {chips.map((ch, idx) => (
                                <span
                                  key={idx}
                                  className={`rule-chip ${ch.accent ? 'rule-chip--accent' : ''}`}
                                >
                                  {ch.text}
                                </span>
                              ))}
                            </div>
                          )}

                          {/* Error State */}
                          {res?.status === 'error' ? (
                            <div className="empty-rule-body" style={{ color: '#fda4af' }}>
                              <AlertTriangle size={16} />
                              <span>{res.error || '계산 오류'}</span>
                            </div>
                          ) : displayMembers?.length && displaySnaps ? (
                            <>
                              {/* Score + Delta + Submeta */}
                              <div
                                style={{ cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 6 }}
                                onClick={() => setDetailRuleId(rid)}
                              >
                                <div className="rule-card__score-row">
                                  <span className="rule-card__score tabular">
                                    {fmtNum(displayScore)}
                                    {activeSel &&
                                      typeof displayLossPct === 'number' &&
                                      displayLossPct > 0.05 && (
                                        <span
                                          className="rule-card__delta--neg"
                                          style={{ fontSize: 11.5, fontWeight: 700, marginLeft: 6 }}
                                        >
                                          (-{displayLossPct.toFixed(1)}%)
                                        </span>
                                      )}
                                  </span>
                                  {hasUnreadDiff && res?.diff && (
                                    <span
                                      className={`rule-card__delta tabular ${
                                        res.diff.scoreDelta >= 0
                                          ? 'rule-card__delta--pos'
                                          : 'rule-card__delta--neg'
                                      }`}
                                    >
                                      {res.diff.scoreDelta >= 0 ? '+' : ''}
                                      {fmtNum(res.diff.scoreDelta)}
                                    </span>
                                  )}
                                </div>

                                <div className="rule-card__submeta tabular">
                                  <span>종합력 {fmtNum(displayPower)}</span>
                                  {displaySectionMetric !== undefined && displaySectionMetric > 0 && (
                                    <span style={{ color: m.color, fontWeight: 700 }}>
                                      {m.label} {fmtSectionMetric(m.key, displaySectionMetric)}
                                      {activeSel &&
                                        typeof displayGainPct === 'number' &&
                                        displayGainPct > 0.05 && (
                                          <span style={{ color: '#4ade80', marginLeft: 4 }}>
                                            (+{displayGainPct.toFixed(1)}%)
                                          </span>
                                        )}
                                    </span>
                                  )}
                                  {res && res.elapsedMs > 0 && (
                                    <span>{(res.elapsedMs / 1000).toFixed(2)}s</span>
                                  )}
                                </div>

                                <DeckStrip
                                  catalog={catalog}
                                  members={displayMembers}
                                  snaps={displaySnaps}
                                  diff={res?.diff}
                                  highlightDiff
                                />

                                {/* Stage-2 Hybrid Pareto Summary Strip */}
                                {isRunning ? null : isSweeping ? (
                                  <div className="sweep-strip sweep-strip--running">
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                                      <Loader2 size={11} className="spin" />
                                      {res?.sweepStageText || '2단계 격주 확장 탐색 중…'}
                                    </span>
                                    {maxGekisoAlt && (
                                      <span className="tabular sweep-strip__text">
                                        중간 +{paretoAlts.length} · 최대 {m.label}{' '}
                                        {fmtSectionMetric(m.key, maxGekisoAlt.sectionMetric)}{' '}
                                        <strong style={{ color: '#4ade80' }}>
                                          (+{maxGekisoAlt.sectionMetricGainPercent.toFixed(1)}%)
                                        </strong>
                                      </span>
                                    )}
                                  </div>
                                ) : activeSel ? (
                                  <div className="sweep-strip sweep-strip--adopted">
                                    <span className="tabular sweep-strip__text">
                                      {activeIsZeroBase ? (
                                        <strong>0장 기준 채택</strong>
                                      ) : (
                                        <>
                                          파레토{' '}
                                          <strong>
                                            {activeParetoIdx >= 0
                                              ? `#${activeParetoIdx + 1}/${paretoLayers.length}`
                                              : '채택'}
                                          </strong>
                                        </>
                                      )}
                                      {topHit && (
                                        <span style={{ color: 'var(--text-dim)', marginLeft: 6 }}>
                                          · {zeroBaseEntry ? '1장 1위' : '1위'}{' '}
                                          {fmtNum(topHit.score?.mean ?? topHit.key)}
                                        </span>
                                      )}
                                    </span>
                                    <button
                                      type="button"
                                      className="btn btn--xs"
                                      title={zeroBaseEntry ? '1장 기준 1위 덱으로 복귀' : '기준 1위 덱으로 복귀'}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleRevertToBase(rid);
                                      }}
                                    >
                                      <RotateCcw size={10} /> {zeroBaseEntry ? '1장 1위로' : '1위로'}
                                    </button>
                                  </div>
                                ) : maxGekisoAlt ? (
                                  <div className="sweep-strip">
                                    <span className="badge badge--info">
                                      {justParetoLayerCounts.length > 1
                                        ? `${justParetoLayerCounts[0]}~${justParetoLayerCounts[justParetoLayerCounts.length - 1]}장 +${paretoAlts.length}`
                                        : `격주 대안 +${paretoAlts.length}`}
                                    </span>
                                    <span className="tabular sweep-strip__text">
                                      최대 {m.label} {fmtSectionMetric(m.key, maxGekisoAlt.sectionMetric)}{' '}
                                      <strong style={{ color: '#4ade80' }}>
                                        (+{maxGekisoAlt.sectionMetricGainPercent.toFixed(1)}%)
                                      </strong>{' '}
                                      · 총점{' '}
                                      <span style={{ color: '#fda4af' }}>
                                        -{maxGekisoAlt.scoreLossPercent.toFixed(1)}%
                                      </span>
                                    </span>
                                  </div>
                                ) : res?.sweepStatus === 'done' && res.sweepEntries?.length ? (
                                  <div className="sweep-strip sweep-strip--muted">
                                    <span>2단계 탐색 완료 · 기준 덱이 격주 최고 효율</span>
                                  </div>
                                ) : null}
                              </div>

                              {/* Changed Deck / Pareto Resolution Quick Action Bar */}
                              {hasCardAlert && (
                                <div className="rule-card__change-bar">
                                  <span>
                                    {res?.selectionResolution &&
                                    res.selectionResolution.status !== 'manual' &&
                                    res.selectionResolution.status !== 'kept' ? (
                                      <>
                                        <strong>{res.selectionResolution.note}</strong>
                                        {hasUnreadDiff && res.diff && (
                                          <>
                                            {' '}
                                            · 교체 {res.diff.memberChanges.length}멤버 /{' '}
                                            {res.diff.snapChanges.length}스냅
                                          </>
                                        )}
                                      </>
                                    ) : hasUnreadDiff && res?.diff ? (
                                      <>
                                        사유: <strong>{REASON_SHORT[res.diff.reason]}</strong> · 교체{' '}
                                        {res.diff.memberChanges.length}멤버 /{' '}
                                        {res.diff.snapChanges.length}스냅
                                      </>
                                    ) : null}
                                  </span>
                                  <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                                    <button
                                      className="btn btn--xs"
                                      onClick={() => setDetailRuleId(rid)}
                                    >
                                      비교
                                    </button>
                                    <button
                                      className="btn btn--amber btn--xs"
                                      onClick={() => acknowledgeDiff(rid)}
                                      title="변경 확인 완료"
                                    >
                                      <Check size={11} />
                                    </button>
                                  </div>
                                </div>
                              )}
                            </>
                          ) : (
                            <div className="empty-rule-body">
                              <span>
                                {isRunning
                                  ? res?.stageText || '계산 중…'
                                  : '상단 [15규칙 전체 고속 계산] 또는 ▶ 버튼으로 계산'}
                              </span>
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          </>
        )}

        {catalog && box && activeTab === 'box' && (
          <BoxEditorView
            catalog={catalog}
            server={server}
            token={token}
            onTokenChange={handleTokenChange}
            box={box}
            isUsingTheoretical={!hasUserBox}
            syncStatus={syncStatus}
            syncBusy={syncBusy}
            pendingCount={pendingChanges.length}
            onPullNow={() => handlePullFromHaneoka(false)}
            onPushNow={() => flushPushChanges()}
            onApplyBoxEdits={handleApplyBoxEdits}
            ghConfig={ghConfig}
            onGhConfigChange={handleGhConfigChange}
            ghStatus={ghStatus}
            ghBusy={ghBusy}
            ghVerifiedPrivate={ghVerifiedPrivate}
            onGhVerify={handleVerifyGitHub}
            onGhPullNow={() => handlePullGitHub(false)}
            onGhPushNow={() => handlePushGitHub(false)}
          />
        )}
      </main>

      {/* Footer with Required Haneoka Attribution */}
      <footer className="footer">
        <span>
          Team-building algorithm & data from{' '}
          <a href="https://haneoka.org" target="_blank" rel="noreferrer">
            Haneoka
          </a>
        </span>
        <span className="tabular">
          {catalog ? `Release ${catalog.identity.releaseId}` : ''}
          {manifest ? ` · Engine ${manifest.modelVersion}` : ''}
        </span>
      </footer>

      {/* Per-Rule Settings Modal */}
      {catalog && box && editingRule && (() => {
        const editRid = makeRuleId(editingRule.bandId, editingRule.mission);
        const editRes = results[editRid];
        const editIsRunning = Boolean(
          editRes &&
            (editRes.status === 'running' ||
              editRes.status === 'queued' ||
              editRes.sweepStatus === 'running' ||
              editRes.growthStatus === 'running')
        );
        return (
          <RuleSettingsModal
            catalog={catalog}
            server={server}
            bandId={editingRule.bandId}
            mission={editingRule.mission}
            settings={ruleSettings[editRid]}
            box={box}
            isRuleRunning={editIsRunning}
            onSave={(nextCfg, runNow) =>
              handleSaveRuleSettings(editingRule.bandId, editingRule.mission, nextCfg, runNow)
            }
            onCopyToSameMission={(nextCfg) => handleCopySettingsToMission(editingRule.mission, nextCfg)}
            onClose={() => setEditingRule(null)}
          />
        );
      })()}

      {/* Rule Detail + Deck Diff Modal */}
      {catalog && box && detailRuleId && results[detailRuleId] && (
        <RuleDetailModal
          catalog={catalog}
          server={server}
          box={box}
          hasUserBox={hasUserBox}
          regulationId={activeArena?.regulationIdsByBand[results[detailRuleId]!.bandId] ?? null}
          result={results[detailRuleId]!}
          settings={ruleSettings[detailRuleId]}
          onClose={() => setDetailRuleId(null)}
          onAcknowledgeDiff={() => acknowledgeDiff(detailRuleId)}
          onAdoptDeck={(entry) => handleAdoptParetoDeck(detailRuleId, entry)}
          onRevertToBase={() => handleRevertToBase(detailRuleId)}
          onFullGrowthMember={handleFullGrowthMember}
          onRunStage3={(targetJustSnapCount) =>
            runStage3ForRule(detailRuleId, targetJustSnapCount, { force: true })
          }
          onOpenSettings={() => {
            const r = results[detailRuleId]!;
            setDetailRuleId(null);
            setEditingRule({ bandId: r.bandId, mission: r.mission });
          }}
          onStopRule={() => handleStopRule(detailRuleId)}
          onRecalculate={() => {
            const rid = detailRuleId;
            setDetailRuleId(null);
            runRules([rid]);
          }}
        />
      )}
    </div>
  );
}

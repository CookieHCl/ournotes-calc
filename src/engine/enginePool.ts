import { encodeCatalogForWasm, encodeChartEntry } from '../haneoka/encode';
import {
  buildTheoreticalBox,
  discoverLatestEngine,
  fetchChartJson,
  fetchWasmBytes,
  getBandExpertSongs,
  type EngineManifest,
} from '../haneoka/api';
import { missionKeyToCode } from '../haneoka/defaults';
import {
  analyzeDeckGekiso,
  buildHybridSweepTasks,
  buildStage1LuckBranches,
  deckCanonicalId,
  finalizeParetoSweepEntries,
  type PreviousDeckCurrentEval,
  type RawSweepCandidate,
  type SweepBranchSpec,
} from '../haneoka/gekisoSweep';
import { resolveJustWindow } from '../haneoka/justSnaps';
import {
  BATTLE_TIER_LABELS,
  BATTLE_TIERS,
  buildCustomOpponents,
  buildTierOpponents,
  type OpponentEntry,
} from '../haneoka/opponents';
import type {
  BandId,
  BattleRow,
  EngineHit,
  HaneokaCatalog,
  MissionCode,
  MissionKey,
  RuleId,
  RuleSettings,
  ServerId,
  SongRef,
  SweepDeckEntry,
  TeamDataSnapshot,
} from '../types';
import {
  aggregateBattleRows,
  getChartWeightsArray,
  pickRepresentativeCharts,
  SCREEN_DRAWS,
  selectBattleFinalists,
  songKey,
  sortBattleRows,
  type BattleCandidateTeam,
  type RawMatchupScene,
} from './battle';

interface WorkerSlot {
  index: number;
  worker: Worker;
  busy: boolean;
  lastBand: BandId | null;
  activeJobId: number | null;
}

interface WaitEntry {
  priority: number;
  preferredBand: BandId | null;
  seq: number;
  resolve: (slot: WorkerSlot) => void;
}

export function getHardwareThreads(): number {
  return typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
}

export function getRecommendedWorkers(): number {
  const cores = getHardwareThreads();
  return Math.max(2, Math.min(32, cores >= 4 ? cores - 1 : cores));
}

interface PendingRpc {
  resolve: (val: unknown) => void;
  reject: (err: Error) => void;
  onSnapshot?: (hits: EngineHit[]) => void;
}

export interface SolveRuleInput {
  ruleId: RuleId;
  bandId: BandId;
  mission: MissionKey;
  musicType: number;
  regulationId: number | null;
  server: ServerId;
  settings: RuleSettings;
  box: TeamDataSnapshot;
}

export interface SolveRuleOutput {
  hits: EngineHit[];
  proven: boolean;
  stopReason?: string;
  elapsedMs: number;
  battleRows?: BattleRow[];
  appliedJustWindowMs?: number;
}

export interface SolveRuleCallbacks {
  onStage?: (text: string) => void;
  onPreview?: (hits: EngineHit[]) => void;
}

export interface SolveSweepOutput {
  baseSectionMetric: number;
  baseSectionMetrics: [number, number, number];
  sweepEntries: SweepDeckEntry[];
  sweepElapsedMs: number;
  previousDeckEval?: PreviousDeckCurrentEval | null;
}

export class ArenaEnginePool {
  private workers: WorkerSlot[] = [];
  private pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private manifest: EngineManifest | null = null;
  private wasmModule: WebAssembly.Module | null = null;
  private encodedCatalog: Uint8Array | null = null;
  private catalogReleaseKey = '';
  private chartCache = new Map<string, { song: SongRef; bytes: Uint8Array; noteCount: number }>();
  private chartInFlight = new Map<string, Promise<{ song: SongRef; bytes: Uint8Array; noteCount: number }>>();
  private waitQueue: WaitEntry[] = [];
  private nextWaitSeq = 1;
  private initPromise: Promise<EngineManifest> | null = null;
  private initManifestWasm = '';
  private desiredWorkers: number | null = null;
  public workerCount = 0;

  setDesiredWorkers(count: number | null) {
    const normalized =
      count === null || !Number.isFinite(count) || count <= 0
        ? null
        : Math.max(1, Math.min(64, Math.floor(count)));
    this.desiredWorkers = normalized;
  }

  getResolvedWorkerCount(): number {
    return this.desiredWorkers ?? getRecommendedWorkers();
  }

  async ensureReady(
    catalog: HaneokaCatalog,
    onProgress?: (msg: string) => void,
    knownManifest?: EngineManifest | null
  ): Promise<EngineManifest> {
    const targetWorkers = this.getResolvedWorkerCount();
    const key = `${catalog.identity.server}:${catalog.identity.releaseId}:${catalog.identity.sourceId}:w${targetWorkers}`;
    const wasmMatches = !knownManifest || this.manifest?.wasmFilename === knownManifest.wasmFilename;
    if (
      this.manifest &&
      this.workers.length === targetWorkers &&
      this.catalogReleaseKey === key &&
      wasmMatches
    ) {
      return this.manifest;
    }
    if (
      this.initPromise &&
      this.catalogReleaseKey === key &&
      (!knownManifest || !this.initManifestWasm || this.initManifestWasm === knownManifest.wasmFilename)
    ) {
      return this.initPromise;
    }
    this.catalogReleaseKey = key;
    this.initManifestWasm = knownManifest?.wasmFilename ?? '';
    const runKey = key;
    this.initPromise = this._init(catalog, targetWorkers, onProgress, knownManifest).catch((err) => {
      if (this.catalogReleaseKey === runKey) {
        this.initPromise = null;
        this.catalogReleaseKey = '';
        this.initManifestWasm = '';
      }
      throw err;
    });
    return this.initPromise;
  }

  private async _init(
    catalog: HaneokaCatalog,
    targetWorkers: number,
    onProgress?: (msg: string) => void,
    knownManifest?: EngineManifest | null
  ): Promise<EngineManifest> {
    let manifest = knownManifest ?? null;
    if (!manifest) {
      onProgress?.('Haneoka 최신 엔진 확인 중…');
      manifest = await discoverLatestEngine();
    }

    if (!this.wasmModule || this.manifest?.wasmFilename !== manifest.wasmFilename) {
      onProgress?.(`엔진 바이너리 로드 중 (${manifest.modelVersion})…`);
      const bytes = await fetchWasmBytes(manifest);
      this.wasmModule = await WebAssembly.compile(bytes);
    }
    this.manifest = manifest;
    this.encodedCatalog = encodeCatalogForWasm(catalog);

    // Tear down old workers if catalog or worker count changed
    this.disposeWorkers();

    this.workerCount = targetWorkers;

    onProgress?.(`워커 풀 ${targetWorkers}개 초기화 중…`);
    const slots: WorkerSlot[] = [];
    for (let i = 0; i < targetWorkers; i++) {
      const worker = new Worker(new URL('./wasmWorker.ts', import.meta.url), {
        type: 'module',
        name: `haneoka-w${i}`,
      });
      const slot: WorkerSlot = { index: i, worker, busy: true, lastBand: null, activeJobId: null };
      worker.onmessage = (ev: MessageEvent) => {
        const m = ev.data;
        const p = this.pending.get(m.id);
        if (!p) return;
        if (m.type === 'snapshot') {
          p.onSnapshot?.(m.hits as EngineHit[]);
          return;
        }
        this.pending.delete(m.id);
        slot.activeJobId = null;
        if (m.ok) p.resolve(m);
        else p.reject(new Error(m.error || 'worker-error'));
      };
      worker.onerror = (ev) => {
        const err = new Error(ev.message || 'WASM worker crashed');
        if (slot.activeJobId !== null) {
          const p = this.pending.get(slot.activeJobId);
          if (p) {
            this.pending.delete(slot.activeJobId);
            p.reject(err);
          }
          slot.activeJobId = null;
        }
      };
      slots.push(slot);
    }
    this.workers = slots;

    await Promise.all(
      slots.map(async (slot) => {
        await this.callSlot(slot, {
          op: 'init',
          wasmModule: this.wasmModule,
          encodedCatalog: this.encodedCatalog,
        });
        slot.busy = false;
      })
    );

    return manifest;
  }

  private disposeWorkers() {
    for (const s of this.workers) {
      s.worker.terminate();
    }
    this.workers = [];
    for (const p of this.pending.values()) {
      p.reject(new DOMException('Cancelled', 'AbortError'));
    }
    this.pending.clear();
    this.waitQueue = [];
  }

  cancelAll() {
    for (const s of this.workers) {
      if (s.activeJobId !== null) {
        s.worker.postMessage({ op: 'cancel', jobId: s.activeJobId });
      }
    }
  }

  private acquireSlot(
    preferredBand: BandId | null,
    signal?: AbortSignal,
    priority = 0
  ): Promise<WorkerSlot> {
    if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));
    // Prefer an idle worker that already warmed charts for this band
    const idlePreferred = this.workers.find((s) => !s.busy && s.lastBand === preferredBand);
    if (idlePreferred) {
      idlePreferred.busy = true;
      return Promise.resolve(idlePreferred);
    }
    const idleAny = this.workers.find((s) => !s.busy);
    if (idleAny) {
      idleAny.busy = true;
      return Promise.resolve(idleAny);
    }
    return new Promise<WorkerSlot>((resolve, reject) => {
      const entry: WaitEntry = {
        priority,
        preferredBand,
        seq: this.nextWaitSeq++,
        resolve: (slot) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(slot);
        },
      };
      const onAbort = () => {
        const idx = this.waitQueue.indexOf(entry);
        if (idx >= 0) this.waitQueue.splice(idx, 1);
        reject(new DOMException('Cancelled', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waitQueue.push(entry);
    });
  }

  private releaseSlot(slot: WorkerSlot, band: BandId | null) {
    slot.lastBand = band;
    if (this.waitQueue.length === 0) {
      slot.busy = false;
      return;
    }
    // Priority scheduling (lower number = higher priority), tie-breaking by warm band cache then FIFO
    let bestIdx = 0;
    for (let i = 1; i < this.waitQueue.length; i++) {
      const cur = this.waitQueue[i];
      const best = this.waitQueue[bestIdx];
      if (cur.priority < best.priority) {
        bestIdx = i;
      } else if (cur.priority === best.priority) {
        const curAff = band !== null && cur.preferredBand === band ? 1 : 0;
        const bestAff = band !== null && best.preferredBand === band ? 1 : 0;
        if (curAff > bestAff || (curAff === bestAff && cur.seq < best.seq)) {
          bestIdx = i;
        }
      }
    }
    const [next] = this.waitQueue.splice(bestIdx, 1);
    next.resolve(slot);
  }

  private callSlot(
    slot: WorkerSlot,
    msg: Record<string, unknown>,
    onSnapshot?: (hits: EngineHit[]) => void,
    signal?: AbortSignal
  ): Promise<Record<string, unknown>> {
    if (signal?.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));
    const id = this.nextId++;
    slot.activeJobId = id;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        slot.worker.postMessage({ op: 'cancel', jobId: id });
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val as Record<string, unknown>);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        onSnapshot,
      });
      slot.worker.postMessage({ ...msg, id });
    });
  }

  async loadBandCharts(
    catalog: HaneokaCatalog,
    songs: SongRef[],
    signal?: AbortSignal
  ): Promise<{ song: SongRef; bytes: Uint8Array; noteCount: number }[]> {
    const out: { song: SongRef; bytes: Uint8Array; noteCount: number }[] = new Array(songs.length);
    let cursor = 0;
    const concurrency = Math.min(8, songs.length);

    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (cursor < songs.length) {
          if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
          const i = cursor++;
          const song = songs[i];
          const key = `${catalog.identity.server}:${catalog.identity.releaseId}:${song.songId}:${song.difficulty}`;
          const hit = this.chartCache.get(key);
          if (hit) {
            out[i] = hit;
            continue;
          }
          let inflight = this.chartInFlight.get(key);
          if (!inflight) {
            inflight = (async () => {
              const raw = await fetchChartJson(catalog, song, signal);
              const encoded = encodeChartEntry(song, raw);
              const notes = (raw as { score?: { notes?: unknown[] } })?.score?.notes;
              const entry = {
                song,
                bytes: encoded.bytes,
                noteCount: Array.isArray(notes) ? notes.length : 0,
              };
              this.chartCache.set(key, entry);
              this.chartInFlight.delete(key);
              return entry;
            })().catch((err) => {
              this.chartInFlight.delete(key);
              throw err;
            });
            this.chartInFlight.set(key, inflight);
          }
          out[i] = await inflight;
        }
      })
    );
    return out;
  }

  /**
   * Builds Haneoka's exact engine `request` object for a single (bandId, mission) rule.
   * Songs are passively locked to ALL EXPERT charts of `bandId` in shared-deck mode.
   */
  buildEngineRequest(
    catalog: HaneokaCatalog,
    input: SolveRuleInput,
    songs: SongRef[],
    overrideForBattleRef = false
  ): { request: Record<string, unknown>; resolvedJustMs: number; effectiveBox: TeamDataSnapshot } {
    const { bandId, mission, musicType, regulationId, server, settings } = input;
    const effectiveBox =
      settings.scope === 'theoretical' ? buildTheoreticalBox(catalog, server) : input.box;

    const bandMembers = effectiveBox.members.filter(
      (m) => catalog.members[String(m.cardId)]?.bandId === bandId
    );
    const missionCode = missionKeyToCode(mission);
    const missions: [MissionCode, MissionCode, MissionCode] = [missionCode, missionCode, missionCode];

    const resolvedJust = resolveJustWindow(catalog, bandId, settings, effectiveBox.snaps);
    const justConstraint: Record<string, unknown> =
      mission === 'just' && settings.justWindowMode !== 'off' && resolvedJust.minimumMs > 0
        ? settings.justWindowMode === 'steady'
          ? { minJustWindowMs: resolvedJust.minimumMs }
          : {
              justWindow: {
                minimumMs: resolvedJust.minimumMs,
                minCoverage: Math.max(0, Math.min(1, settings.justCoveragePercent / 100)),
                minDurationMs: Math.max(0, settings.justDurationSeconds * 1000),
                minContinuousMs: Math.max(0, settings.justContinuousSeconds * 1000),
              },
            }
        : {};

    const effectiveMode = overrideForBattleRef ? 'score' : settings.mode;
    const effectiveRanks =
      settings.mode === 'battle'
        ? settings.battleRanks
        : effectiveMode === 'sections'
        ? ([1, 1, 1] as [number, number, number])
        : settings.ranks;

    // Always Haneoka default auto sampling: battle=8, sections=32, score=0 (exact DP)
    const effectiveSeeds =
      settings.mode === 'battle' && !overrideForBattleRef
        ? 8
        : effectiveMode === 'sections'
        ? 32
        : 0;

    const hasWeights = Object.keys(settings.chartWeights || {}).length > 0;
    const arenaPayload: Record<string, unknown> = {
      bandId,
      mode: 'shared', // Always shared deck across band's all EXPERT songs
      server,
      regulationId,
      musicType,
      missions,
      ...(hasWeights ? { chartWeights: settings.chartWeights } : {}),
    };

    if (effectiveMode === 'sections') {
      arenaPayload.objective = 'sections';
      if (settings.prioritySection > 0) arenaPayload.prioritySection = settings.prioritySection;
      arenaPayload.maxBaseLoss = Math.max(0, Math.min(1, settings.maxBaseLossPercent / 100));
    }

    // Always Haneoka default All Perfect (great: 0, just: 1)
    const accuracy: Record<string, unknown> = {
      great: 0,
      just: 1,
    };

    // Enforce only the active mission's minMissionMembers (LUCK branches pass explicit [0, totalLuckMin, 0])
    const activeMinMission: [number, number, number] =
      mission === 'combo'
        ? [Math.max(0, Math.floor(settings.minMissionMembers[0] || 0)), 0, 0]
        : mission === 'luck'
        ? [0, Math.max(0, Math.floor(settings.minMissionMembers[1] || 0)), 0]
        : [0, 0, Math.max(0, Math.floor(settings.minMissionMembers[2] || 0))];

    const constraints: Record<string, unknown> = {
      requiredMembers: settings.requiredMembers,
      excludedMembers: settings.excludedMembers,
      requiredSnaps: settings.requiredSnaps,
      excludedSnaps: settings.excludedSnaps,
      leader: settings.leader,
      bindings: settings.bindings,
      noSnaps: settings.noSnaps,
      minBonusPercent: null,
      ...(activeMinMission.some((v) => v > 0)
        ? { minMissionMembers: activeMinMission }
        : {}),
      ...(settings.skillRoles && Object.keys(settings.skillRoles).length > 0
        ? { skillRoles: settings.skillRoles, skillRoleMissions: [missionCode] }
        : {}),
    };

    const goal: Record<string, unknown> = {
      kind: 'gekiso',
      songs,
      criterion: 'mean',
      accuracy,
      rank: effectiveRanks[0],
      ranks: effectiveRanks,
      seeds: effectiveSeeds,
      arena: arenaPayload,
      ...(mission === 'combo' && settings.minComboBonus > 1
        ? { minComboBonus: Math.floor(settings.minComboBonus) }
        : {}),
      ...justConstraint,
    };

    const request: Record<string, unknown> = {
      members: bandMembers,
      snaps: effectiveBox.snaps,
      player: effectiveBox.player,
      unknownPolicy: settings.scope === 'theoretical' ? 'max' : settings.unknownPolicy,
      constraints,
      goal,
      k: overrideForBattleRef ? 1 : Math.max(1, Math.min(5, Math.floor(settings.k || 1))),
    };

    return { request, resolvedJustMs: resolvedJust.minimumMs, effectiveBox };
  }

  private getStage1LuckBranches(
    catalog: HaneokaCatalog,
    input: SolveRuleInput
  ): SweepBranchSpec[] | null {
    if (input.mission !== 'luck') return null;
    const effectiveBox =
      input.settings.scope === 'theoretical'
        ? buildTheoreticalBox(catalog, input.server)
        : input.box;
    const bandMembers = effectiveBox.members.filter(
      (m) => catalog.members[String(m.cardId)]?.bandId === input.bandId
    );
    return buildStage1LuckBranches(catalog, bandMembers, input.settings);
  }

  /**
   * Solves a single Arena rule (`score`, `sections`, or full `battle` simulation).
   */
  async solveRule(
    catalog: HaneokaCatalog,
    input: SolveRuleInput,
    callbacks: SolveRuleCallbacks = {},
    signal?: AbortSignal
  ): Promise<SolveRuleOutput> {
    const t0 = performance.now();
    const songs = getBandExpertSongs(catalog, input.bandId);
    if (!songs.length) {
      throw new Error(`밴드 ${input.bandId}의 EXPERT 채보가 없습니다.`);
    }

    callbacks.onStage?.(`채보 로드 중 (${songs.length}곡)…`);
    const loadedCharts = await this.loadBandCharts(catalog, songs, signal);

    if (input.settings.mode !== 'battle') {
      const luckBranches = this.getStage1LuckBranches(catalog, input);
      if (luckBranches !== null) {
        if (luckBranches.length === 0) {
          return {
            hits: [],
            proven: true,
            stopReason: 'infeasible',
            elapsedMs: Math.round(performance.now() - t0),
          };
        }
        callbacks.onStage?.(
          input.settings.mode === 'sections'
            ? `격주 구간 우선 탐색 중 (LUCK 조건 ${luckBranches.length}분기)…`
            : `최적 덱 탐색 중 (LUCK 조건 ${luckBranches.length}분기)…`
        );
        let bestPreviewKey = -Infinity;
        const branchOutputs = await Promise.all(
          luckBranches.map(async (br) => {
            const brSettings: RuleSettings = {
              ...input.settings,
              requiredMembers: br.requiredMembers,
              excludedMembers: br.excludedMembers,
              minMissionMembers: br.minMissionMembers,
            };
            const { request } = this.buildEngineRequest(
              catalog,
              { ...input, settings: brSettings },
              songs,
              false
            );
            const slot = await this.acquireSlot(input.bandId, signal);
            try {
              const out = await this.callSlot(
                slot,
                { op: 'run', request, charts: loadedCharts },
                (hits) => {
                  const top = hits[0];
                  const val = top ? top.key ?? top.score?.mean ?? -Infinity : -Infinity;
                  if (val > bestPreviewKey) {
                    bestPreviewKey = val;
                    callbacks.onPreview?.(hits);
                  }
                },
                signal
              );
              const res = out.res as {
                overall?: EngineHit[];
                results?: { proven?: boolean }[];
                stopReason?: string;
              };
              return {
                hits: Array.isArray(res.overall) ? res.overall : [],
                proven: Boolean(res.results?.length && res.results.every((r) => r.proven)),
                stopReason: res.stopReason,
              };
            } finally {
              this.releaseSlot(slot, input.bandId);
            }
          })
        );

        const dedup = new Map<string, EngineHit>();
        let allProven = true;
        let stopReason: string | undefined = 'complete';
        for (const bo of branchOutputs) {
          if (!bo.proven) allProven = false;
          if (bo.stopReason && bo.stopReason !== 'complete') stopReason = bo.stopReason;
          for (const h of bo.hits) {
            if (!h.members?.length) continue;
            const id = deckCanonicalId(h.members, h.snaps);
            const prev = dedup.get(id);
            const curVal = h.key ?? h.score?.mean ?? -Infinity;
            const prevVal = prev ? prev.key ?? prev.score?.mean ?? -Infinity : -Infinity;
            if (!prev || curVal > prevVal) dedup.set(id, h);
          }
        }
        const limitK = Math.max(1, Math.min(5, Math.floor(input.settings.k || 1)));
        const mergedHits = [...dedup.values()]
          .sort((a, b) => (b.key ?? b.score?.mean ?? 0) - (a.key ?? a.score?.mean ?? 0))
          .slice(0, limitK);

        return {
          hits: mergedHits,
          proven: allProven,
          stopReason,
          elapsedMs: Math.round(performance.now() - t0),
        };
      }

      const { request, resolvedJustMs } = this.buildEngineRequest(catalog, input, songs, false);
      callbacks.onStage?.(
        input.settings.mode === 'sections' ? '격주 구간 우선 탐색 중…' : '최적 덱 탐색 중…'
      );
      const slot = await this.acquireSlot(input.bandId, signal);
      try {
        const out = await this.callSlot(
          slot,
          { op: 'run', request, charts: loadedCharts },
          (hits) => callbacks.onPreview?.(hits),
          signal
        );
        const res = out.res as {
          overall?: EngineHit[];
          results?: { proven?: boolean; appliedJustWindowMs?: number }[];
          stopReason?: string;
        };
        const hits = Array.isArray(res.overall) ? res.overall : [];
        const proven = Boolean(res.results?.length && res.results.every((r) => r.proven));
        return {
          hits,
          proven,
          stopReason: res.stopReason,
          elapsedMs: Math.round(performance.now() - t0),
          appliedJustWindowMs: res.results?.[0]?.appliedJustWindowMs ?? (resolvedJustMs || undefined),
        };
      } finally {
        this.releaseSlot(slot, input.bandId);
      }
    }

    // ===== FULL BATTLE SIMULATION MODE (3-tier or custom opponents) =====
    return this.solveBattleRule(catalog, input, songs, loadedCharts, callbacks, signal, t0);
  }

  private async solveBattleRule(
    catalog: HaneokaCatalog,
    input: SolveRuleInput,
    songs: SongRef[],
    loadedCharts: { song: SongRef; bytes: Uint8Array; noteCount: number }[],
    callbacks: SolveRuleCallbacks,
    signal: AbortSignal | undefined,
    t0: number
  ): Promise<SolveRuleOutput> {
    const { bandId, mission, musicType, settings } = input;
    const missionCode = missionKeyToCode(mission);
    const missions: [MissionCode, MissionCode, MissionCode] = [missionCode, missionCode, missionCode];
    const luckBranches = this.getStage1LuckBranches(catalog, input);

    if (luckBranches !== null && luckBranches.length === 0) {
      return {
        hits: [],
        proven: true,
        stopReason: 'infeasible',
        elapsedMs: Math.round(performance.now() - t0),
        battleRows: [],
      };
    }

    // Step 1: Compute reference team via `run` (score mode, k=1)
    callbacks.onStage?.('1/4 기준 덱 탐색 중…');
    const { request: refReq, resolvedJustMs, effectiveBox } = this.buildEngineRequest(
      catalog,
      input,
      songs,
      true
    );
    let refHit: EngineHit | undefined;
    let branchRefPairs: { request: Record<string, unknown>; hit: EngineHit }[] = [];

    if (luckBranches === null) {
      const slot = await this.acquireSlot(bandId, signal);
      try {
        const out = await this.callSlot(
          slot,
          { op: 'run', request: refReq, charts: loadedCharts },
          (hits) => callbacks.onPreview?.(hits),
          signal
        );
        const res = out.res as { overall?: EngineHit[] };
        refHit = res.overall?.[0];
      } finally {
        this.releaseSlot(slot, bandId);
      }
    } else {
      let bestPreviewScore = -Infinity;
      const brResults = await Promise.all(
        luckBranches.map(async (br) => {
          const brSettings: RuleSettings = {
            ...input.settings,
            requiredMembers: br.requiredMembers,
            excludedMembers: br.excludedMembers,
            minMissionMembers: br.minMissionMembers,
          };
          const { request: brReq } = this.buildEngineRequest(
            catalog,
            { ...input, settings: brSettings },
            songs,
            true
          );
          const slot = await this.acquireSlot(bandId, signal);
          try {
            const out = await this.callSlot(
              slot,
              { op: 'run', request: brReq, charts: loadedCharts },
              (hits) => {
                const sc = hits[0] ? hits[0].score?.mean ?? hits[0].key : -Infinity;
                if (sc > bestPreviewScore) {
                  bestPreviewScore = sc;
                  callbacks.onPreview?.(hits);
                }
              },
              signal
            );
            const res = out.res as { overall?: EngineHit[] };
            const hit = res.overall?.[0];
            return hit ? { request: brReq, hit } : null;
          } finally {
            this.releaseSlot(slot, bandId);
          }
        })
      );
      branchRefPairs = brResults.filter(
        (x): x is { request: Record<string, unknown>; hit: EngineHit } => x !== null
      );
      let bestSc = -Infinity;
      for (const pair of branchRefPairs) {
        const sc = pair.hit.score?.mean ?? pair.hit.key;
        if (sc > bestSc) {
          bestSc = sc;
          refHit = pair.hit;
        }
      }
    }

    if (!refHit) {
      return {
        hits: [],
        proven: true,
        elapsedMs: Math.round(performance.now() - t0),
        battleRows: [],
      };
    }

    // Build opponent matchup groups (3 tiers OR custom saved teams)
    let matchupGroups: OpponentEntry[][];
    let tierNames: string[];
    if (settings.battleSource === 'custom') {
      const custom = buildCustomOpponents(
        input.box.teams,
        settings.battleCustomOpponentIds,
        effectiveBox.members,
        effectiveBox.snaps,
        effectiveBox.player,
        settings.scope === 'theoretical' ? 'max' : settings.unknownPolicy,
        settings.battleRanks
      );
      if (!custom.length) {
        throw new Error('커스텀 대전 상대를 1팀 이상 선택해 주세요 (Haneoka 저장 팀 필요).');
      }
      matchupGroups = [custom];
      tierNames = ['커스텀 상대'];
    } else {
      matchupGroups = BATTLE_TIERS.map((tier) =>
        buildTierOpponents(catalog, bandId, musicType, missions, tier)
      );
      if (matchupGroups.some((g) => g.length < 4)) {
        throw new Error('3단계 기준 상대를 구성할 카드가 부족합니다.');
      }
      tierNames = BATTLE_TIERS.map((t) => BATTLE_TIER_LABELS[t]);
    }

    // Step 2: Generate diverse candidate teams via `arenaCandidates`
    callbacks.onStage?.('2/4 대전 후보 덱 추출 중…');
    let probes: BattleCandidateTeam[] = [];
    if (luckBranches === null) {
      const slot = await this.acquireSlot(bandId, signal);
      try {
        const out = await this.callSlot(
          slot,
          {
            op: 'arenaCandidates',
            request: refReq,
            references: [
              {
                members: refHit.members,
                snaps: refHit.snaps,
                leader: refHit.members[0],
              },
            ],
            charts: loadedCharts,
          },
          undefined,
          signal
        );
        probes = (out.res as BattleCandidateTeam[]) || [];
      } finally {
        this.releaseSlot(slot, bandId);
      }
    } else {
      const probeLists = await Promise.all(
        branchRefPairs.map(async ({ request: brReq, hit: brHit }) => {
          const slot = await this.acquireSlot(bandId, signal);
          try {
            const out = await this.callSlot(
              slot,
              {
                op: 'arenaCandidates',
                request: brReq,
                references: [
                  {
                    members: brHit.members,
                    snaps: brHit.snaps,
                    leader: brHit.members[0],
                  },
                ],
                charts: loadedCharts,
              },
              undefined,
              signal
            );
            return (out.res as BattleCandidateTeam[]) || [];
          } finally {
            this.releaseSlot(slot, bandId);
          }
        })
      );
      const seen = new Set<string>();
      for (const list of probeLists) {
        for (const cand of list) {
          const id = deckCanonicalId(cand.members, cand.snaps);
          if (!seen.has(id)) {
            seen.add(id);
            probes.push(cand);
          }
        }
      }
    }
    if (!probes.length) {
      probes = [
        {
          leader: refHit.members[0],
          members: refHit.members,
          snaps: refHit.snaps,
          origin: 'reference',
          power: refHit.power,
        },
      ];
    }

    const totalSeeds = 8;
    const allWeights = getChartWeightsArray(songs, settings.chartWeights);
    const chartMap = new Map(loadedCharts.map((c) => [songKey(c.song), c]));
    const noteCountMap = new Map(loadedCharts.map((c) => [songKey(c.song), c.noteCount]));

    const runMatchupOnChart = async (
      chartEntry: { song: SongRef; bytes: Uint8Array },
      teams: BattleCandidateTeam[],
      seedsCount: number
    ): Promise<RawMatchupScene[][]> => {
      const usedKeys = new Set(teams.flatMap((t) => [...t.members, ...(t.snaps.filter(Boolean) as string[])]));
      const goal = refReq.goal as Record<string, unknown>;
      const reqPayload = {
        members: (refReq.members as { key: string }[]).filter((m) => usedKeys.has(m.key)),
        snaps: (refReq.snaps as { key: string }[]).filter((s) => usedKeys.has(s.key)),
        player: refReq.player,
        unknownPolicy: refReq.unknownPolicy,
        songs: [chartEntry.song],
        team: teams[0],
        otherTeams: teams.slice(1),
        play: { great: 0, good: 0, bad: 0, miss: 0 },
        event: null,
        challengeEventId: null,
        gekiso: {
          accuracy: goal.accuracy,
          rank: settings.battleRanks[0],
          ranks: settings.battleRanks,
          seeds: seedsCount,
          arena: { ...(goal.arena as Record<string, unknown>), objective: 'sections', opponents: undefined },
        },
        sampleMetric: 'matchups',
        matchups: matchupGroups,
        customMatchup: settings.battleSource === 'custom',
        sampleOffset: 0,
        opponentOffset: 0,
      };
      const slot = await this.acquireSlot(bandId, signal);
      try {
        const out = await this.callSlot(
          slot,
          { op: 'sectionMetrics', request: reqPayload, charts: [chartEntry] },
          undefined,
          signal
        );
        const metricRows = out.res as { matchups: RawMatchupScene[]; otherMatchups?: RawMatchupScene[][] }[];
        const first = metricRows[0];
        if (!first?.matchups) throw new Error('incomplete-matchups');
        return [first.matchups, ...(first.otherMatchups ?? [])];
      } finally {
        this.releaseSlot(slot, bandId);
      }
    };

    const maxBaseLoss = settings.battleLimit
      ? Math.max(0, Math.min(1, settings.battleLossPercent / 100))
      : undefined;

    // Step 3: Screen candidates on up to 6 representative charts if > 8 candidates
    let finalists = probes;
    const screenCache = new Map<string, RawMatchupScene[][]>();
    if (probes.length > 8) {
      const rep = pickRepresentativeCharts(songs, noteCountMap, allWeights);
      callbacks.onStage?.(`3/4 1차 선별 (${probes.length}팀 × ${rep.songs.length}곡)…`);
      const screenSeeds = Math.min(SCREEN_DRAWS, totalSeeds);
      const screenResults = await Promise.all(
        rep.songs.map(async (sg) => {
          const entry = chartMap.get(songKey(sg))!;
          const res = await runMatchupOnChart(entry, probes, screenSeeds);
          screenCache.set(songKey(sg), res);
          return res;
        })
      );
      const screenRows = aggregateBattleRows(probes, screenResults, rep.weights, tierNames, maxBaseLoss);
      finalists = selectBattleFinalists(screenRows);
    }

    // Step 4: Final simulation across ALL band EXPERT charts
    callbacks.onStage?.(`4/4 최종 시뮬레이션 (${finalists.length}팀 × ${songs.length}곡)…`);
    const finalPerChart = await Promise.all(
      songs.map(async (sg) => {
        const key = songKey(sg);
        if (totalSeeds <= SCREEN_DRAWS && screenCache.has(key)) {
          const cached = screenCache.get(key)!;
          return finalists.map((f) => cached[probes.indexOf(f)]);
        }
        const entry = chartMap.get(key)!;
        return runMatchupOnChart(entry, finalists, totalSeeds);
      })
    );

    const rows = aggregateBattleRows(finalists, finalPerChart, allWeights, tierNames, maxBaseLoss);
    const sorted = sortBattleRows(rows, settings.battleSort, settings.prioritySection);

    const top = sorted[0];
    const syntheticHits: EngineHit[] = top
      ? [
          {
            song: null,
            members: top.team.members,
            snaps: top.team.snaps,
            power: top.team.power ?? refHit.power,
            key: top.mean,
            score: { mean: top.mean },
          },
        ]
      : [refHit];

    return {
      hits: syntheticHits,
      proven: true,
      stopReason: 'complete',
      elapsedMs: Math.round(performance.now() - t0),
      battleRows: sorted,
      appliedJustWindowMs: resolvedJustMs || undefined,
    };
  }

  /**
   * Evaluates a concrete 5-member deck via official WASM `evaluateAll` (`sectionBreakdown: true`)
   * to obtain BOTH exact all-song mean total score AND real GEKISO section metrics
   * (JUST count / COMBO count / LUCK pt).
   */
  async evaluateTeamBreakdown(
    catalog: HaneokaCatalog,
    input: SolveRuleInput,
    loadedCharts: { song: SongRef; bytes: Uint8Array; noteCount: number }[],
    repCharts: { song: SongRef; bytes: Uint8Array; noteCount: number }[],
    repWeights: number[],
    members: string[],
    snaps: (string | null)[],
    knownAllSongsScore: number | undefined,
    signal?: AbortSignal
  ): Promise<{
    score: number;
    power: number;
    slotPowers?: number[];
    sectionMetric: number;
    sectionMetrics: [number, number, number];
  }> {
    const { bandId, mission, musicType, regulationId, server, settings } = input;
    const effectiveBox =
      settings.scope === 'theoretical' ? buildTheoreticalBox(catalog, server) : input.box;
    const unknownPolicy = settings.scope === 'theoretical' ? 'max' : settings.unknownPolicy;
    const missionCode = missionKeyToCode(mission);
    const missions: [MissionCode, MissionCode, MissionCode] = [missionCode, missionCode, missionCode];

    const usedMemberSet = new Set(members);
    const usedSnapSet = new Set(snaps.filter((s): s is string => s !== null));
    const reqMembers = effectiveBox.members.filter((m) => usedMemberSet.has(m.key));
    const reqSnaps = effectiveBox.snaps.filter((s) => usedSnapSet.has(s.key));
    const team = { leader: members[0], members, snaps };
    const ranks =
      settings.mode === 'battle'
        ? settings.battleRanks
        : settings.mode === 'sections'
        ? ([1, 1, 1] as [number, number, number])
        : settings.ranks;

    const arenaBase: Record<string, unknown> = {
      bandId,
      mode: 'shared',
      server,
      regulationId,
      musicType,
      missions,
    };

    const callEval = async (
      chartsSubset: { song: SongRef; bytes: Uint8Array }[],
      seeds: number,
      sectionBreakdown: boolean
    ) => {
      const reqPayload = {
        members: reqMembers,
        snaps: reqSnaps,
        player: effectiveBox.player,
        unknownPolicy,
        songs: chartsSubset.map((c) => c.song),
        team,
        play: { great: 0, good: 0, bad: 0, miss: 0 },
        event: null,
        challengeEventId: null,
        sectionBreakdown,
        gekiso: {
          accuracy: { great: 0, just: 1 },
          rank: ranks[0],
          ranks,
          seeds,
          arena: arenaBase,
        },
      };
      const slot = await this.acquireSlot(bandId, signal, 5);
      try {
        const out = await this.callSlot(
          slot,
          { op: 'evaluate', request: reqPayload, charts: chartsSubset },
          undefined,
          signal
        );
        return (out.res as {
          song: SongRef;
          power: number;
          slotPowers?: number[];
          score: { mean: number };
          sectionSummary?: { metrics?: number[] };
        }[]) || [];
      } finally {
        this.releaseSlot(slot, bandId);
      }
    };

    const allWeights = getChartWeightsArray(
      loadedCharts.map((c) => c.song),
      settings.chartWeights
    );

    const wAvg = (vals: number[], ws: number[]) => {
      let num = 0;
      let den = 0;
      for (let i = 0; i < vals.length; i++) {
        const w = ws[i] ?? 1;
        num += vals[i] * w;
        den += w;
      }
      return den > 0 ? num / den : 0;
    };

    if (mission !== 'luck') {
      // JUST / COMBO: single exact ALL-song evaluateAll returns BOTH exact score AND exact section metrics!
      const evals = await callEval(loadedCharts, 0, true);
      const score =
        knownAllSongsScore !== undefined
          ? knownAllSongsScore
          : wAvg(
              evals.map((e) => e.score?.mean ?? 0),
              allWeights
            );
      const m0 = wAvg(
        evals.map((e) => e.sectionSummary?.metrics?.[0] ?? 0),
        allWeights
      );
      const m1 = wAvg(
        evals.map((e) => e.sectionSummary?.metrics?.[1] ?? 0),
        allWeights
      );
      const m2 = wAvg(
        evals.map((e) => e.sectionSummary?.metrics?.[2] ?? 0),
        allWeights
      );
      return {
        score,
        power: evals[0]?.power ?? 0,
        slotPowers: evals[0]?.slotPowers,
        sectionMetric: (m0 + m1 + m2) / 3,
        sectionMetrics: [m0, m1, m2],
      };
    }

    // LUCK:
    // 1) Exact ALL-song DP mean score (reused directly if already computed, else fast seeds=0 call)
    // 2) Deterministic paired-RNG (seeds=32) sectionBreakdown on representative charts for real LUCK pt!
    const [allScoreEvals, luckMetricEvals] = await Promise.all([
      knownAllSongsScore !== undefined ? Promise.resolve(null) : callEval(loadedCharts, 0, false),
      callEval(repCharts, 32, true),
    ]);

    const score =
      knownAllSongsScore !== undefined
        ? knownAllSongsScore
        : wAvg(
            (allScoreEvals || []).map((e) => e.score?.mean ?? 0),
            allWeights
          );

    const m0 = wAvg(
      luckMetricEvals.map((e) => e.sectionSummary?.metrics?.[0] ?? 0),
      repWeights
    );
    const m1 = wAvg(
      luckMetricEvals.map((e) => e.sectionSummary?.metrics?.[1] ?? 0),
      repWeights
    );
    const m2 = wAvg(
      luckMetricEvals.map((e) => e.sectionSummary?.metrics?.[2] ?? 0),
      repWeights
    );
    return {
      score,
      power: luckMetricEvals[0]?.power ?? allScoreEvals?.[0]?.power ?? 0,
      slotPowers: luckMetricEvals[0]?.slotPowers ?? allScoreEvals?.[0]?.slotPowers,
      sectionMetric: (m0 + m1 + m2) / 3,
      sectionMetrics: [m0, m1, m2],
    };
  }

  /**
   * Stage-2 Automatic Hybrid GEKISO Sweep:
   * 1) Count / LUCK Plan-B (g, p) exact score sweeps (0.5~1s, proven)
   * 2) Official WASM `arenaCandidates` (15ms + fast 1-chart Pareto screen -> catches extreme snap swaps!)
   * 3) Adaptive top-down `sections` via Haneoka's `tighterLossProof` theorem:
   *    starts at `sweepSectionMaxLossPercent`, jumps straight to `actualBaseLoss - 0.2%`,
   *    skipping every mathematically redundant interval with zero timeouts!
   * All tracks stream live Pareto updates via `onPartial`.
   */
  async solveRuleSweep(
    catalog: HaneokaCatalog,
    input: SolveRuleInput,
    baseHit: EngineHit,
    callbacks: {
      onStage?: (text: string) => void;
      onPartial?: (partial: {
        baseSectionMetric: number;
        baseSectionMetrics: [number, number, number];
        sweepEntries: SweepDeckEntry[];
      }) => void;
      previousSelectedDeck?: {
        id: string;
        members: string[];
        snaps: (string | null)[];
      } | null;
    } = {},
    signal?: AbortSignal
  ): Promise<SolveSweepOutput> {
    const t0 = performance.now();
    const { bandId, mission, musicType, regulationId, server, settings } = input;
    const songs = getBandExpertSongs(catalog, bandId);
    const loadedCharts = await this.loadBandCharts(catalog, songs, signal);

    const effectiveBox =
      settings.scope === 'theoretical' ? buildTheoreticalBox(catalog, server) : input.box;
    const unknownPolicy = settings.scope === 'theoretical' ? 'max' : settings.unknownPolicy;
    const bandMembers = effectiveBox.members.filter(
      (m) => catalog.members[String(m.cardId)]?.bandId === bandId
    );
    const boxMemberMap = new Map(bandMembers.map((m) => [m.key, m]));

    const allWeights = getChartWeightsArray(songs, settings.chartWeights);
    const noteCountMap = new Map(loadedCharts.map((c) => [songKey(c.song), c.noteCount]));
    const chartMap = new Map(loadedCharts.map((c) => [songKey(c.song), c]));
    const rep = pickRepresentativeCharts(songs, noteCountMap, allWeights);
    const repCharts = rep.songs.map((sg) => chartMap.get(songKey(sg))!);
    const repSongs = repCharts.map((c) => c.song);
    // 2 balanced representative charts (25% & 75% note-count quartiles) for 3-4x faster `sections` search
    // (every discovered deck is still re-evaluated on ALL band songs / full 6-chart seeds=32!)
    const secCharts =
      repCharts.length <= 2
        ? repCharts
        : [
            repCharts[Math.floor((repCharts.length - 1) * 0.25)],
            repCharts[Math.ceil((repCharts.length - 1) * 0.75)],
          ];
    const secSongs = secCharts.map((c) => c.song);

    const countTasks = buildHybridSweepTasks({
      catalog,
      bandId,
      mission,
      baseMembers: baseHit.members,
      bandBoxMembers: bandMembers,
      settings,
    });
    const stage1LuckBranches =
      mission === 'luck' ? buildStage1LuckBranches(catalog, bandMembers, settings) : null;
    const maxLossPct = Math.max(0, Math.min(95, Number(settings.sweepSectionMaxLossPercent) || 0));

    let countDone = 0;
    let candDone = false;
    let secStatus = maxLossPct > 0 ? `구간최적 ≤${maxLossPct}% 대기` : '';

    const updateStage = () => {
      const parts: string[] = [];
      if (countTasks.length > 0) parts.push(`스윕 ${countDone}/${countTasks.length}`);
      if (!candDone) parts.push('다목적 후보');
      if (secStatus) parts.push(secStatus);
      callbacks.onStage?.(parts.length ? `2단계: ${parts.join(' · ')}…` : '2단계 마무리 중…');
    };
    updateStage();

    interface CollectedDeck {
      label: string;
      kind: SweepDeckEntry['kind'];
      intentCount?: number;
      intentLuckGP?: { g: number; p: number };
      intentSectionCap?: number;
      originRank?: number;
      members: string[];
      snaps: (string | null)[];
      power: number;
      slotPowers?: number[];
      knownAllSongsScore?: number;
      proven: boolean;
    }

    const collected: CollectedDeck[] = [
      {
        label: '기준 1위',
        kind: 'base',
        members: [...baseHit.members],
        snaps: [...baseHit.snaps],
        power: baseHit.power,
        slotPowers: baseHit.slotPowers,
        knownAllSongsScore: baseHit.score?.mean ?? baseHit.key,
        proven: true,
      },
    ];

    interface EvalSummary {
      score: number;
      power: number;
      slotPowers?: number[];
      sectionMetric: number;
      sectionMetrics: [number, number, number];
    }

    const baseId = deckCanonicalId(baseHit.members, baseHit.snaps);
    const evalMap = new Map<string, EvalSummary>();
    const evalPromises = new Map<string, Promise<EvalSummary | null>>();

    const ensureEvaluated = (deck: CollectedDeck): Promise<EvalSummary | null> => {
      const id = deckCanonicalId(deck.members, deck.snaps);
      const existing = evalPromises.get(id);
      if (existing) return existing;
      const p = this.evaluateTeamBreakdown(
        catalog,
        input,
        loadedCharts,
        repCharts,
        rep.weights,
        deck.members,
        deck.snaps,
        deck.knownAllSongsScore,
        signal
      )
        .then((ev) => {
          evalMap.set(id, ev);
          return ev;
        })
        .catch(() => null);
      evalPromises.set(id, p);
      return p;
    };

    const buildCurrentSnapshot = (): {
      baseSectionMetric: number;
      baseSectionMetrics: [number, number, number];
      sweepEntries: SweepDeckEntry[];
    } | null => {
      const baseEval = evalMap.get(baseId);
      if (!baseEval) return null;
      const rawCandidates: RawSweepCandidate[] = [];
      for (const c of collected) {
        const id = deckCanonicalId(c.members, c.snaps);
        const ev = evalMap.get(id);
        if (!ev) continue;
        const gSummary = analyzeDeckGekiso(catalog, c.members, boxMemberMap, mission, unknownPolicy);
        rawCandidates.push({
          label: c.label,
          kind: c.kind,
          intentCount: c.intentCount,
          intentLuckGP: c.intentLuckGP,
          intentSectionCap: c.intentSectionCap,
          originRank: c.originRank,
          members: c.members,
          snaps: c.snaps,
          power: ev.power || c.power,
          slotPowers: ev.slotPowers ?? c.slotPowers,
          score: ev.score,
          sectionMetric: ev.sectionMetric,
          sectionMetrics: ev.sectionMetrics,
          missionCount: gSummary.missionCount,
          luckDetail: gSummary.luckDetail,
          proven: c.proven,
        });
      }
      return {
        baseSectionMetric: baseEval.sectionMetric,
        baseSectionMetrics: baseEval.sectionMetrics,
        sweepEntries: finalizeParetoSweepEntries(baseId, rawCandidates),
      };
    };

    // Start evaluating the base deck immediately in parallel with sweep tracks
    const baseEvalPromise = ensureEvaluated(collected[0]).then(() => {
      if (signal?.aborted) return;
      const snap = buildCurrentSnapshot();
      if (snap) callbacks.onPartial?.(snap);
    });

    const recordAndStreamDeck = (deck: CollectedDeck) => {
      collected.push(deck);
      void Promise.all([baseEvalPromise, ensureEvaluated(deck)]).then(() => {
        if (signal?.aborted) return;
        const snap = buildCurrentSnapshot();
        if (snap) callbacks.onPartial?.(snap);
      });
    };

    const runOneRequest = async (
      req: Record<string, unknown>,
      chartsToUse: { song: SongRef; bytes: Uint8Array }[],
      priority: number
    ): Promise<{ hit: EngineHit | null; proven: boolean }> => {
      const slot = await this.acquireSlot(bandId, signal, priority);
      try {
        const out = await this.callSlot(
          slot,
          { op: 'run', request: req, charts: chartsToUse },
          undefined,
          signal
        );
        const res = out.res as {
          overall?: EngineHit[];
          results?: { proven?: boolean }[];
        };
        const hit = res.overall?.[0] ?? null;
        const proven = Boolean(res.results?.length && res.results.every((r) => r.proven));
        return { hit, proven };
      } finally {
        this.releaseSlot(slot, bandId);
      }
    };

    const missionCode = missionKeyToCode(mission);
    const missions: [MissionCode, MissionCode, MissionCode] = [missionCode, missionCode, missionCode];
    const missionWeight = mission === 'luck' ? 40 : mission === 'combo' ? 20 : 0;

    // ===== TRACK 1: Exact member-count / LUCK Plan-B (g, p) sweeps (priority=10) =====
    const runCountTrack = Promise.all(
      countTasks.map(async (task) => {
        if (signal?.aborted) return;
        try {
          const branchResults = await Promise.all(
            task.branches.map(async (br) => {
              if (signal?.aborted) return null;
              const brSettings: RuleSettings = {
                ...settings,
                mode: 'score',
                requiredMembers: br.requiredMembers,
                excludedMembers: br.excludedMembers,
                minMissionMembers: br.minMissionMembers,
                k: 1,
              };
              const { request } = this.buildEngineRequest(
                catalog,
                { ...input, settings: brSettings },
                songs,
                false
              );
              return runOneRequest(request, loadedCharts, 10);
            })
          );

          let bestHit: EngineHit | null = null;
          let bestScore = -Infinity;
          let allProven = true;
          for (const br of branchResults) {
            if (!br) continue;
            if (!br.proven) allProven = false;
            if (br.hit && br.hit.members?.length === 5) {
              const sc = br.hit.score?.mean ?? br.hit.key;
              if (sc > bestScore) {
                bestScore = sc;
                bestHit = br.hit;
              }
            }
          }
          if (bestHit) {
            recordAndStreamDeck({
              label: task.label,
              kind: task.kind,
              intentCount: task.countTarget,
              intentLuckGP: task.luckTarget
                ? { g: task.luckTarget.g, p: task.luckTarget.p }
                : undefined,
              members: [...bestHit.members],
              snaps: [...bestHit.snaps],
              power: bestHit.power,
              slotPowers: bestHit.slotPowers,
              knownAllSongsScore: bestScore,
              proven: allProven,
            });
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError') throw err;
        } finally {
          countDone++;
          updateStage();
        }
      })
    );

    // ===== TRACK 2: Official WASM `arenaCandidates` (15ms) + fast 1-chart Pareto screen (priority=8/9) =====
    const originLabel = (origin?: string): string => {
      switch (origin) {
        case 'mix':
          return '다목적 (비중조절)';
        case 'specialist':
          return '다목적 (격주특화)';
        case 'balanced':
          return '다목적 (밸런스)';
        case 'lineup':
        case 'leader':
          return '다목적 (편성변형)';
        case 'exchange':
        case 'nearby':
          return '다목적 (카드교체)';
        default:
          return '다목적 후보';
      }
    };

    const originRank = (origin?: string): number => {
      switch (origin) {
        case 'specialist':
          return 0;
        case 'balanced':
          return 1;
        case 'mix':
          return 2;
        case 'lineup':
        case 'leader':
          return 3;
        case 'exchange':
        case 'nearby':
          return 4;
        default:
          return 5;
      }
    };

    const runCandidatesTrack = (async () => {
      if (signal?.aborted) return;
      try {
        const refObj = { members: baseHit.members, snaps: baseHit.snaps, leader: baseHit.members[0] };
        const candRequests: Record<string, unknown>[] = [];
        if (stage1LuckBranches === null) {
          const { request } = this.buildEngineRequest(
            catalog,
            { ...input, settings: { ...settings, mode: 'score', k: 1 } },
            repSongs,
            false
          );
          candRequests.push(request);
        } else {
          // Only query branches compatible with baseHit so references match constraints cleanly
          const compat = stage1LuckBranches
            .filter(
              (br) =>
                br.requiredMembers.every((k) => baseHit.members.includes(k)) &&
                br.excludedMembers.every((k) => !baseHit.members.includes(k))
            )
            .slice(0, 2);
          for (const br of compat) {
            const brSettings: RuleSettings = {
              ...settings,
              mode: 'score',
              requiredMembers: br.requiredMembers,
              excludedMembers: br.excludedMembers,
              minMissionMembers: br.minMissionMembers,
              k: 1,
            };
            const { request } = this.buildEngineRequest(
              catalog,
              { ...input, settings: brSettings },
              repSongs,
              false
            );
            candRequests.push(request);
          }
        }

        const rawCandLists = await Promise.all(
          candRequests.map(async (req) => {
            if (signal?.aborted) return [];
            const slot = await this.acquireSlot(bandId, signal, 8);
            try {
              const out = await this.callSlot(
                slot,
                { op: 'arenaCandidates', request: req, references: [refObj], charts: repCharts },
                undefined,
                signal
              );
              return (out.res as BattleCandidateTeam[]) || [];
            } finally {
              this.releaseSlot(slot, bandId);
            }
          })
        );

        const uniqCands = new Map<string, BattleCandidateTeam>();
        for (const list of rawCandLists) {
          for (const c of list) {
            if (!c.members || c.members.length !== 5) continue;
            const id = deckCanonicalId(c.members, c.snaps);
            if (id === baseId || uniqCands.has(id)) continue;
            uniqCands.set(id, c);
          }
        }

        if (uniqCands.size === 0 || signal?.aborted) return;

        // Ultra-fast 1-chart Pareto screen so only true Pareto survivors undergo full multi-song evaluateAll
        const screenChart = repCharts[Math.floor(repCharts.length / 2)] ?? repCharts[0];
        const screenRanks = settings.ranks;
        const screened = await Promise.all(
          [...uniqCands.entries()].map(async ([id, cand]) => {
            if (signal?.aborted) return null;
            const usedM = new Set(cand.members);
            const usedS = new Set(cand.snaps.filter((s): s is string => s !== null));
            const reqPayload = {
              members: effectiveBox.members.filter((m) => usedM.has(m.key)),
              snaps: effectiveBox.snaps.filter((s) => usedS.has(s.key)),
              player: effectiveBox.player,
              unknownPolicy,
              songs: [screenChart.song],
              team: { leader: cand.members[0], members: cand.members, snaps: cand.snaps },
              play: { great: 0, good: 0, bad: 0, miss: 0 },
              event: null,
              challengeEventId: null,
              sectionBreakdown: true,
              gekiso: {
                accuracy: { great: 0, just: 1 },
                rank: screenRanks[0],
                ranks: screenRanks,
                seeds: mission === 'luck' ? 8 : 0,
                arena: { bandId, mode: 'shared', server, regulationId, musicType, missions },
              },
            };
            const slot = await this.acquireSlot(bandId, signal, 9);
            try {
              const out = await this.callSlot(
                slot,
                { op: 'evaluate', request: reqPayload, charts: [screenChart] },
                undefined,
                signal
              );
              const ev = (
                out.res as { score?: { mean?: number }; sectionSummary?: { metrics?: number[] } }[]
              )?.[0];
              const m = ev?.sectionSummary?.metrics ?? [0, 0, 0];
              const sec = (m[0] + m[1] + m[2]) / 3;
              const sc = ev?.score?.mean ?? 0;
              return { id, cand, sc, sec };
            } catch (err) {
              if ((err as Error)?.name === 'AbortError') throw err;
              return null;
            } finally {
              this.releaseSlot(slot, bandId);
            }
          })
        );

        const valid = screened
          .filter((x): x is { id: string; cand: BattleCandidateTeam; sc: number; sec: number } => x !== null)
          .sort((a, b) => b.sc - a.sc || b.sec - a.sec);

        // Keep Pareto frontier (with 1.5% tolerance on LUCK seeds=8 screening so jitter never drops a real winner)
        const secTol = mission === 'luck' ? 0.985 : 1;
        let bestSec = -Infinity;
        let streamedCount = 0;
        for (const item of valid) {
          if (item.sec > bestSec * secTol + 0.05) {
            if (item.sec > bestSec) bestSec = item.sec;
            streamedCount++;
            recordAndStreamDeck({
              label: originLabel(item.cand.origin),
              kind: 'candidates',
              originRank: originRank(item.cand.origin),
              members: [...item.cand.members],
              snaps: [...item.cand.snaps],
              power: item.cand.power ?? 0,
              knownAllSongsScore: undefined,
              proven: true,
            });
            if (streamedCount >= 12) break;
          }
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') throw err;
      } finally {
        candDone = true;
        updateStage();
      }
    })();

    // ===== TRACK 3: Adaptive top-down `sections` via `tighterLossProof` (ZERO redundant intervals!) =====
    const runAdaptiveSectionsTrack = (async () => {
      if (maxLossPct <= 0 || signal?.aborted) {
        secStatus = '';
        updateStage();
        return;
      }
      if (stage1LuckBranches !== null && stage1LuckBranches.length === 0) {
        secStatus = '';
        updateStage();
        return;
      }

      const MAX_ADAPTIVE_STEPS = 12;
      const MIN_LOSS_STOP = 0.005; // 0.5%
      const STEP_EPS = 0.002; // 0.2% strictly below proven actual base loss
      let curMaxLoss = maxLossPct / 100;

      for (let step = 0; step < MAX_ADAPTIVE_STEPS; step++) {
        if (signal?.aborted || curMaxLoss < MIN_LOSS_STOP) break;

        const capDisplay = Math.round(curMaxLoss * 1000) / 10;
        secStatus = `구간최적 ≤${capDisplay}%`;
        updateStage();

        const secPriority = Math.max(20, 100 - missionWeight - Math.round(curMaxLoss * 100));
        let winnerHit: EngineHit | null = null;
        let winnerProven = true;

        try {
          if (stage1LuckBranches === null) {
            const secSettings: RuleSettings = {
              ...settings,
              mode: 'sections',
              prioritySection: 0,
              maxBaseLossPercent: curMaxLoss * 100,
              k: 1,
              timeLimitMs: null,
            };
            const { request } = this.buildEngineRequest(
              catalog,
              { ...input, settings: secSettings },
              secSongs,
              false
            );
            if (mission === 'luck') {
              (request.goal as Record<string, unknown>).seeds = 8;
            }
            const { hit, proven } = await runOneRequest(request, secCharts, secPriority);
            if (hit && hit.members?.length === 5) {
              winnerHit = hit;
              winnerProven = proven;
              recordAndStreamDeck({
                label: `구간최적 (≤${capDisplay}%)`,
                kind: 'sections',
                intentSectionCap: capDisplay,
                members: [...hit.members],
                snaps: [...hit.snaps],
                power: hit.power,
                slotPowers: hit.slotPowers,
                knownAllSongsScore: undefined,
                proven,
              });
            }
          } else {
            const secBranchRes = await Promise.all(
              stage1LuckBranches.map(async (br) => {
                if (signal?.aborted) return null;
                const brSecSettings: RuleSettings = {
                  ...settings,
                  mode: 'sections',
                  prioritySection: 0,
                  maxBaseLossPercent: curMaxLoss * 100,
                  requiredMembers: br.requiredMembers,
                  excludedMembers: br.excludedMembers,
                  minMissionMembers: br.minMissionMembers,
                  k: 1,
                  timeLimitMs: null,
                };
                const { request } = this.buildEngineRequest(
                  catalog,
                  { ...input, settings: brSecSettings },
                  secSongs,
                  false
                );
                (request.goal as Record<string, unknown>).seeds = 8;
                return runOneRequest(request, secCharts, secPriority);
              })
            );
            const uniqueHits = new Map<string, { hit: EngineHit; proven: boolean }>();
            for (const r of secBranchRes) {
              if (!r?.hit || r.hit.members?.length !== 5) continue;
              const id = deckCanonicalId(r.hit.members, r.hit.snaps);
              const prev = uniqueHits.get(id);
              if (!prev || (r.hit.key ?? 0) > (prev.hit.key ?? 0)) {
                uniqueHits.set(id, { hit: r.hit, proven: r.proven });
              }
            }
            const topSecHits = [...uniqueHits.values()]
              .sort((a, b) => (b.hit.key ?? 0) - (a.hit.key ?? 0))
              .slice(0, 2);
            if (topSecHits.length > 0) {
              winnerHit = topSecHits[0].hit;
              winnerProven = topSecHits.every((x) => x.proven);
              for (const { hit, proven } of topSecHits) {
                recordAndStreamDeck({
                  label: `구간최적 (≤${capDisplay}%)`,
                  kind: 'sections',
                  intentSectionCap: capDisplay,
                  members: [...hit.members],
                  snaps: [...hit.snaps],
                  power: hit.power,
                  slotPowers: hit.slotPowers,
                  knownAllSongsScore: undefined,
                  proven,
                });
              }
            }
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError') throw err;
          break;
        }

        if (!winnerHit) break;
        // Exact stop: if the optimum over [0, curMaxLoss] IS the base deck, all narrower losses are proven!
        if (deckCanonicalId(winnerHit.members, winnerHit.snaps) === baseId) break;

        // Apply Haneoka's `tighterLossProof`: jump strictly below the winner's actual base score loss!
        const sp = winnerHit.sectionPerformance as
          | { baseMean?: number; referenceBaseMean?: number }
          | undefined;
        let actualBaseLoss: number;
        if (
          winnerProven &&
          sp &&
          typeof sp.referenceBaseMean === 'number' &&
          sp.referenceBaseMean > 0 &&
          typeof sp.baseMean === 'number' &&
          Number.isFinite(sp.baseMean)
        ) {
          actualBaseLoss = Math.max(0, 1 - sp.baseMean / sp.referenceBaseMean);
        } else {
          actualBaseLoss = Math.max(0, curMaxLoss - 0.05);
        }

        const nextMaxLoss = Math.min(curMaxLoss, actualBaseLoss) - STEP_EPS;
        if (nextMaxLoss < MIN_LOSS_STOP) break;
        curMaxLoss = nextMaxLoss;
      }

      secStatus = '';
      updateStage();
    })();

    await Promise.all([runCountTrack, runCandidatesTrack, runAdaptiveSectionsTrack]);

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    callbacks.onStage?.(`최종 격주 점수 정리 중…`);

    // Wait for any remaining in-flight official `evaluateAll` calls (most already finished during streaming!)
    await Promise.all([baseEvalPromise, ...evalPromises.values()]);

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    // If the user had adopted a non-base Pareto deck and it wasn't among the swept candidates,
    // evaluate it once under the CURRENT box & CURRENT attribute so dominance testing is exact!
    let previousDeckEval: PreviousDeckCurrentEval | null = null;
    const prevSel = callbacks.previousSelectedDeck;
    if (prevSel && prevSel.members.length === 5 && !signal?.aborted) {
      const existingEval = evalMap.get(prevSel.id);
      if (existingEval) {
        previousDeckEval = {
          score: existingEval.score,
          power: existingEval.power,
          sectionMetric: existingEval.sectionMetric,
          sectionMetrics: existingEval.sectionMetrics,
        };
      } else {
        const snapKeySet = new Set(effectiveBox.snaps.map((s) => s.key));
        const allMembersExist = prevSel.members.every((mk) => boxMemberMap.has(mk));
        const allSnapsExist = prevSel.snaps.every((sk) => sk === null || snapKeySet.has(sk));
        if (allMembersExist && allSnapsExist) {
          try {
            const ev = await this.evaluateTeamBreakdown(
              catalog,
              input,
              loadedCharts,
              repCharts,
              rep.weights,
              prevSel.members,
              prevSel.snaps,
              undefined,
              signal
            );
            previousDeckEval = {
              score: ev.score,
              power: ev.power,
              sectionMetric: ev.sectionMetric,
              sectionMetrics: ev.sectionMetrics,
            };
          } catch (err) {
            if ((err as Error)?.name === 'AbortError') throw err;
            previousDeckEval = null;
          }
        }
      }
    }

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    const finalSnap = buildCurrentSnapshot();

    return {
      baseSectionMetric: finalSnap?.baseSectionMetric ?? 0,
      baseSectionMetrics: finalSnap?.baseSectionMetrics ?? [0, 0, 0],
      sweepEntries: finalSnap?.sweepEntries ?? [],
      sweepElapsedMs: Math.round(performance.now() - t0),
      previousDeckEval,
    };
  }
}

export const arenaEnginePool = new ArenaEnginePool();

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
  computeBaseRankCutoffs,
  computeRankScores,
  deckCanonicalId,
  finalizeParetoSweepEntries,
  getSingleMissionRankBonusRates,
  sweepEntryId,
  type PreviousDeckCurrentEval,
  type RawSweepCandidate,
  type SweepBranchSpec,
} from '../haneoka/gekisoSweep';
import {
  getBaseJustMs,
  getJustWindowSnapCandidates,
  getSteadyJustSnapTiers,
  resolveJustWindow,
} from '../haneoka/justSnaps';
import { applyMemberFullGrowth, buildProgressionLookup, getMemberGrowthStatus } from '../haneoka/progression';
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
  DeckPrecomputedGrowth,
  EngineHit,
  GekisoRankCutoffs,
  GrowthImpactMetrics,
  HaneokaCatalog,
  JustSnapTierInfo,
  MissionCode,
  MissionKey,
  ParetoFrontierPoint,
  ParetoImprovementDetail,
  PotentialMemberAnalysis,
  RuleGrowthAnalysis,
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
  disposed: boolean;
  lastBand: BandId | null;
  activeJobId: number | null;
}

interface WaitEntry {
  priority: number;
  preferredBand: BandId | null;
  seq: number;
  resolve: (slot: WorkerSlot) => void;
  reject: (err: Error) => void;
}

function awaitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(new DOMException('Cancelled', 'AbortError'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Cancelled', 'AbortError'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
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
  rankCutoffs?: GekisoRankCutoffs;
  justSnapTiers?: JustSnapTierInfo[];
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
  private catalogBaseKey = '';
  private chartCache = new Map<string, { song: SongRef; bytes: Uint8Array; noteCount: number }>();
  private chartInFlight = new Map<string, Promise<{ song: SongRef; bytes: Uint8Array; noteCount: number }>>();
  private waitQueue: WaitEntry[] = [];
  private nextWaitSeq = 1;
  private initPromise: Promise<EngineManifest> | null = null;
  private initManifestWasm = '';
  private initGen = 0;
  private desiredWorkers: number | null = null;
  public workerCount = 0;

  hasActiveTasks(): boolean {
    return this.pending.size > 0 || this.waitQueue.length > 0 || this.workers.some((s) => s.busy);
  }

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
    const baseKey = `${catalog.identity.server}:${catalog.identity.releaseId}:${catalog.identity.sourceId}`;
    const key = `${baseKey}:w${targetWorkers}`;
    const wasmMatches = !knownManifest || this.manifest?.wasmFilename === knownManifest.wasmFilename;
    if (
      this.manifest &&
      this.workers.length === targetWorkers &&
      this.catalogReleaseKey === key &&
      wasmMatches
    ) {
      return this.manifest;
    }
    // Never tear down live workers mid-flight for the same catalog when concurrent tasks are active
    if (
      this.manifest &&
      this.workers.length > 0 &&
      this.catalogBaseKey === baseKey &&
      wasmMatches &&
      this.hasActiveTasks()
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
    const gen = ++this.initGen;
    this.catalogReleaseKey = key;
    this.catalogBaseKey = baseKey;
    this.initManifestWasm = knownManifest?.wasmFilename ?? '';
    const runKey = key;
    this.initPromise = this._init(catalog, targetWorkers, gen, onProgress, knownManifest).catch((err) => {
      if (this.initGen === gen && this.catalogReleaseKey === runKey) {
        this.initPromise = null;
        this.catalogReleaseKey = '';
        this.catalogBaseKey = '';
        this.initManifestWasm = '';
      }
      throw err;
    });
    return this.initPromise;
  }

  private async _init(
    catalog: HaneokaCatalog,
    targetWorkers: number,
    gen: number,
    onProgress?: (msg: string) => void,
    knownManifest?: EngineManifest | null
  ): Promise<EngineManifest> {
    let manifest = knownManifest ?? null;
    if (!manifest) {
      onProgress?.('Haneoka 최신 엔진 확인 중…');
      manifest = await discoverLatestEngine();
    }
    if (this.initGen !== gen) throw new DOMException('Cancelled', 'AbortError');

    if (!this.wasmModule || this.manifest?.wasmFilename !== manifest.wasmFilename) {
      onProgress?.(`엔진 바이너리 로드 중 (${manifest.modelVersion})…`);
      const bytes = await fetchWasmBytes(manifest);
      if (this.initGen !== gen) throw new DOMException('Cancelled', 'AbortError');
      this.wasmModule = await WebAssembly.compile(bytes);
    }
    if (this.initGen !== gen) throw new DOMException('Cancelled', 'AbortError');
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
      const slot: WorkerSlot = {
        index: i,
        worker,
        busy: true,
        disposed: false,
        lastBand: null,
        activeJobId: null,
      };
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
        else if (m.cancelled) p.reject(new DOMException('Cancelled', 'AbortError'));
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
        if (!slot.disposed) slot.busy = false;
      })
    );

    if (this.initGen !== gen) throw new DOMException('Cancelled', 'AbortError');
    return manifest;
  }

  private disposeWorkers() {
    for (const s of this.workers) {
      s.disposed = true;
      s.busy = false;
      s.worker.terminate();
    }
    this.workers = [];
    const pendingList = [...this.pending.values()];
    this.pending.clear();
    for (const p of pendingList) {
      p.reject(new DOMException('Cancelled', 'AbortError'));
    }
    const waiters = this.waitQueue;
    this.waitQueue = [];
    for (const w of waiters) {
      w.reject(new DOMException('Cancelled', 'AbortError'));
    }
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
    const idlePreferred = this.workers.find((s) => !s.disposed && !s.busy && s.lastBand === preferredBand);
    if (idlePreferred) {
      idlePreferred.busy = true;
      return Promise.resolve(idlePreferred);
    }
    const idleAny = this.workers.find((s) => !s.disposed && !s.busy);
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
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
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
    if (slot.disposed || !this.workers.includes(slot)) {
      slot.busy = false;
      return;
    }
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
        if (!slot.disposed) {
          slot.worker.postMessage({ op: 'cancel', jobId: id });
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            reject(new DOMException('Cancelled', 'AbortError'));
          } else {
            resolve(val as Record<string, unknown>);
          }
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          if (signal?.aborted) {
            reject(new DOMException('Cancelled', 'AbortError'));
          } else {
            reject(err);
          }
        },
        onSnapshot: onSnapshot
          ? (hits) => {
              if (!signal?.aborted) onSnapshot(hits);
            }
          : undefined,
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
            // Do not bind a single caller's AbortSignal to the shared band chart fetch:
            // aborting one rule must never poison another concurrent rule loading the same band.
            inflight = (async () => {
              const raw = await fetchChartJson(catalog, song);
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
          out[i] = await awaitWithAbort(inflight, signal);
        }
      })
    );
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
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
    signal?: AbortSignal,
    priority = 5,
    needExactRankBreakdown = false
  ): Promise<{
    score: number;
    baseScoreMean: number;
    gekisoRawSum: number;
    rankScores: [number, number, number, number];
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
    const bonusRates = getSingleMissionRankBonusRates(catalog);

    const usedMemberSet = new Set(members);
    const usedSnapSet = new Set(snaps.filter((s): s is string => s !== null));
    const reqMembers = effectiveBox.members.filter((m) => usedMemberSet.has(m.key));
    const reqSnaps = effectiveBox.snaps.filter((s) => usedSnapSet.has(s.key));
    const team = { leader: members[0], members, snaps };
    const ranks: [number, number, number] = [1, 1, 1];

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
      const slot = await this.acquireSlot(bandId, signal, priority);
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
          score: { mean: number; rangeScores?: number[] };
          sectionSummary?: { metrics?: number[]; rangeScores?: number[]; baseMean?: number };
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

    const extractRangeSum = (e: {
      score?: { rangeScores?: number[] };
      sectionSummary?: { rangeScores?: number[] };
    }) => {
      const rs = e.score?.rangeScores ?? e.sectionSummary?.rangeScores;
      return rs ? (rs[0] ?? 0) + (rs[1] ?? 0) + (rs[2] ?? 0) : 0;
    };

    if (mission !== 'luck') {
      // JUST / COMBO: single exact ALL-song evaluateAll returns exact score, section metrics, AND rangeScores!
      const evals = await callEval(loadedCharts, 0, true);
      const score =
        knownAllSongsScore !== undefined
          ? knownAllSongsScore
          : wAvg(
              evals.map((e) => e.score?.mean ?? 0),
              allWeights
            );
      const gekisoRawSum = wAvg(evals.map(extractRangeSum), allWeights);
      const { baseScoreMean, rankScores } = computeRankScores(score, gekisoRawSum, bonusRates);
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
        baseScoreMean,
        gekisoRawSum,
        rankScores,
        power: evals[0]?.power ?? 0,
        slotPowers: evals[0]?.slotPowers,
        sectionMetric: (m0 + m1 + m2) / 3,
        sectionMetrics: [m0, m1, m2],
      };
    }

    // LUCK:
    // 1) Exact ALL-song DP mean score (+ rangeScores when sectionBreakdown=true for exact rank cutoffs!)
    // 2) Deterministic paired-RNG (seeds=32) sectionBreakdown on representative charts for real LUCK pt!
    const needAllCall = knownAllSongsScore === undefined || needExactRankBreakdown;
    const [allScoreEvals, luckMetricEvals] = await Promise.all([
      needAllCall ? callEval(loadedCharts, 0, needExactRankBreakdown) : Promise.resolve(null),
      callEval(repCharts, 32, true),
    ]);

    const score =
      knownAllSongsScore !== undefined
        ? knownAllSongsScore
        : wAvg(
            (allScoreEvals || []).map((e) => e.score?.mean ?? 0),
            allWeights
          );

    let gekisoRawSum = 0;
    if (allScoreEvals && allScoreEvals.some((e) => Boolean(e.score?.rangeScores ?? e.sectionSummary?.rangeScores))) {
      gekisoRawSum = wAvg(allScoreEvals.map(extractRangeSum), allWeights);
    } else if (luckMetricEvals.length > 0) {
      const repScoreMean = wAvg(
        luckMetricEvals.map((e) => e.score?.mean ?? 0),
        repWeights
      );
      const repRangeSum = wAvg(luckMetricEvals.map(extractRangeSum), repWeights);
      gekisoRawSum = repScoreMean > 0 ? score * (repRangeSum / repScoreMean) : 0;
    }
    const { baseScoreMean, rankScores } = computeRankScores(score, gekisoRawSum, bonusRates);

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
      baseScoreMean,
      gekisoRawSum,
      rankScores,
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
        rankCutoffs?: GekisoRankCutoffs;
        justSnapTiers?: JustSnapTierInfo[];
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

    const justTiers: JustSnapTierInfo[] | undefined =
      mission === 'just'
        ? getSteadyJustSnapTiers(catalog, bandId, effectiveBox.snaps, settings)
        : undefined;
    const anchorJustTier = justTiers?.[0];
    const isMultiJustLayers = Boolean(justTiers && justTiers.length > 1);

    const excludedSnapSet = new Set(settings.excludedSnaps || []);
    const usableSnaps = settings.noSnaps
      ? []
      : excludedSnapSet.size > 0
      ? effectiveBox.snaps.filter((s) => !excludedSnapSet.has(s.key))
      : effectiveBox.snaps;
    const steadyJustPercentByKey = new Map(
      mission === 'just'
        ? getJustWindowSnapCandidates(catalog, bandId, usableSnaps, unknownPolicy)
            .filter((s) => s.isSteady)
            .map((s) => [s.key, s.bonusPercent] as const)
        : []
    );
    const meetsJustTier = (snaps: (string | null)[], requiredPercent: number): boolean => {
      if (requiredPercent <= 0) return true;
      let sum = 0;
      for (const sk of snaps) {
        if (sk) sum += steadyJustPercentByKey.get(sk) ?? 0;
      }
      return sum + 1e-6 >= requiredPercent;
    };

    const stage1LuckBranches =
      mission === 'luck' ? buildStage1LuckBranches(catalog, bandMembers, settings) : null;
    const maxLossPct = Math.max(0, Math.min(95, Number(settings.sweepSectionMaxLossPercent) || 0));

    let countDone = 0;
    let countTotal = 0;
    let candPending = 0;
    const activeSecLabels = new Map<string, string>();
    const layerRangeTag =
      isMultiJustLayers && justTiers
        ? ` (${justTiers[0].snapCount}~${justTiers[justTiers.length - 1].snapCount}장)`
        : '';

    const updateStage = () => {
      const parts: string[] = [];
      if (countTotal > 0) parts.push(`스윕 ${countDone}/${countTotal}`);
      if (candPending > 0) parts.push('다목적 후보');
      if (activeSecLabels.size > 0) {
        const firstSec = [...activeSecLabels.values()][0];
        parts.push(
          activeSecLabels.size > 1 ? `${firstSec} 외 ${activeSecLabels.size - 1}` : firstSec
        );
      }
      callbacks.onStage?.(
        parts.length ? `2단계${layerRangeTag}: ${parts.join(' · ')}…` : `2단계${layerRangeTag} 마무리 중…`
      );
    };

    interface CollectedDeck {
      label: string;
      kind: SweepDeckEntry['kind'];
      justSnapCount?: number;
      justWindowPercent?: number;
      justWindowMs?: number;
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

    const anchorBaseLabel =
      anchorJustTier && anchorJustTier.snapCount > 0 ? `${anchorJustTier.snapCount}장 기준 1위` : '기준 1위';

    const collected: CollectedDeck[] = [
      {
        label: anchorBaseLabel,
        kind: 'base',
        ...(anchorJustTier
          ? {
              justSnapCount: anchorJustTier.snapCount,
              justWindowPercent: anchorJustTier.percent,
              justWindowMs: anchorJustTier.minimumMs,
            }
          : {}),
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
      baseScoreMean: number;
      gekisoRawSum: number;
      rankScores: [number, number, number, number];
      power: number;
      slotPowers?: number[];
      sectionMetric: number;
      sectionMetrics: [number, number, number];
    }

    const baseId = deckCanonicalId(baseHit.members, baseHit.snaps);
    const needZeroRefDeck = Boolean(
      mission === 'just' && anchorJustTier && anchorJustTier.snapCount > 0
    );
    const baseJustMs = getBaseJustMs(catalog);
    let zeroRefCanonId: string | undefined = undefined;
    let zeroRefEntryId: string | undefined = undefined;
    let zeroRefDone = !needZeroRefDeck;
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
        signal,
        5,
        true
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
      rankCutoffs: GekisoRankCutoffs;
      justSnapTiers?: JustSnapTierInfo[];
    } | null => {
      const baseEval = evalMap.get(baseId);
      if (!baseEval) return null;
      if (needZeroRefDeck && !zeroRefDone) return null;
      const refEval = (zeroRefCanonId ? evalMap.get(zeroRefCanonId) : undefined) ?? baseEval;
      const rawCandidates: RawSweepCandidate[] = [];
      for (const c of collected) {
        const id = deckCanonicalId(c.members, c.snaps);
        const ev = evalMap.get(id);
        if (!ev) continue;
        const gSummary = analyzeDeckGekiso(catalog, c.members, boxMemberMap, mission, unknownPolicy);
        rawCandidates.push({
          label: c.label,
          kind: c.kind,
          ...(c.justSnapCount !== undefined ? { justSnapCount: c.justSnapCount } : {}),
          ...(c.justWindowPercent !== undefined
            ? { justWindowPercent: c.justWindowPercent }
            : {}),
          ...(c.justWindowMs !== undefined ? { justWindowMs: c.justWindowMs } : {}),
          intentCount: c.intentCount,
          intentLuckGP: c.intentLuckGP,
          intentSectionCap: c.intentSectionCap,
          originRank: c.originRank,
          members: c.members,
          snaps: c.snaps,
          power: ev.power || c.power,
          slotPowers: ev.slotPowers ?? c.slotPowers,
          score: ev.score,
          baseScoreMean: ev.baseScoreMean,
          gekisoRawSum: ev.gekisoRawSum,
          rankScores: ev.rankScores,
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
        sweepEntries: finalizeParetoSweepEntries(baseId, rawCandidates, {
          anchorSnapCount: anchorJustTier?.snapCount,
          refBaseId: zeroRefEntryId,
        }),
        rankCutoffs: computeBaseRankCutoffs(refEval.rankScores),
        ...(justTiers ? { justSnapTiers: justTiers } : {}),
      };
    };

    // Start evaluating the anchor base deck immediately in parallel with sweep tracks
    const baseEvalPromise = ensureEvaluated(collected[0]).then((ev) => {
      if (!signal?.aborted) {
        const snap = buildCurrentSnapshot();
        if (snap) callbacks.onPartial?.(snap);
      }
      return ev;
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

    const buildLayerSettings = (tier: JustSnapTierInfo | undefined): RuleSettings => {
      if (!tier) return settings;
      return {
        ...settings,
        justWindowMode: tier.snapCount > 0 && tier.percent > 0 ? 'steady' : 'off',
        justWindowUnit: 'snaps',
        justWindowSnapCount: tier.snapCount,
      };
    };

    /**
     * Runs all 3 Stage-2 tracks (Count/LUCK-GP, arenaCandidates, Adaptive Sections)
     * for a single snap-count layer (or the single non-JUST layer).
     */
    const runTracksForLayer = async (params: {
      tier?: JustSnapTierInfo;
      layerBaseHit: EngineHit;
      layerMaxLossRatio: number;
      priorityOffset: number;
    }) => {
      const { tier, layerBaseHit, layerMaxLossRatio, priorityOffset } = params;
      const layerSettings = buildLayerSettings(tier);
      const layerBaseId = deckCanonicalId(layerBaseHit.members, layerBaseHit.snaps);
      const layerKey = tier ? `s${tier.snapCount}` : 'single';
      const layerPrefix = isMultiJustLayers && tier ? `${tier.snapCount}장 ` : '';
      const layerMeta = tier
        ? {
            justSnapCount: tier.snapCount,
            justWindowPercent: tier.percent,
            justWindowMs: tier.minimumMs,
          }
        : {};

      const layerCountTasks = buildHybridSweepTasks({
        catalog,
        bandId,
        mission,
        baseMembers: layerBaseHit.members,
        bandBoxMembers: bandMembers,
        settings: layerSettings,
      });
      countTotal += layerCountTasks.length;
      candPending += 1;
      if (layerMaxLossRatio >= 0.005) {
        const capDisp = Math.round(layerMaxLossRatio * 1000) / 10;
        activeSecLabels.set(layerKey, `${layerPrefix}구간최적 ≤${capDisp}%`);
      }
      updateStage();

      // ===== TRACK 1: Exact member-count / LUCK Plan-B (g, p) sweeps =====
      const countTrack = Promise.all(
        layerCountTasks.map(async (task) => {
          if (signal?.aborted) return;
          try {
            const branchResults = await Promise.all(
              task.branches.map(async (br) => {
                if (signal?.aborted) return null;
                const brSettings: RuleSettings = {
                  ...layerSettings,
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
                return runOneRequest(request, loadedCharts, 10 + priorityOffset);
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
                ...layerMeta,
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

      // ===== TRACK 2: Official WASM `arenaCandidates` + fast 1-chart Pareto screen =====
      const candTrack = (async () => {
        if (signal?.aborted) return;
        try {
          const refObj = {
            members: layerBaseHit.members,
            snaps: layerBaseHit.snaps,
            leader: layerBaseHit.members[0],
          };
          const candRequests: Record<string, unknown>[] = [];
          if (stage1LuckBranches === null) {
            const { request } = this.buildEngineRequest(
              catalog,
              { ...input, settings: { ...layerSettings, mode: 'score', k: 1 } },
              repSongs,
              false
            );
            candRequests.push(request);
          } else {
            const compat = stage1LuckBranches
              .filter(
                (br) =>
                  br.requiredMembers.every((k) => layerBaseHit.members.includes(k)) &&
                  br.excludedMembers.every((k) => !layerBaseHit.members.includes(k))
              )
              .slice(0, 2);
            for (const br of compat) {
              const brSettings: RuleSettings = {
                ...layerSettings,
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
              const slot = await this.acquireSlot(bandId, signal, 8 + priorityOffset);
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
              if (tier && !meetsJustTier(c.snaps, tier.percent)) continue;
              const id = deckCanonicalId(c.members, c.snaps);
              if (id === layerBaseId || uniqCands.has(id)) continue;
              uniqCands.set(id, c);
            }
          }

          if (uniqCands.size === 0 || signal?.aborted) return;

          const screenChart = repCharts[Math.floor(repCharts.length / 2)] ?? repCharts[0];
          const screenRanks = layerSettings.ranks;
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
              const slot = await this.acquireSlot(bandId, signal, 9 + priorityOffset);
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
            .filter(
              (x): x is { id: string; cand: BattleCandidateTeam; sc: number; sec: number } =>
                x !== null
            )
            .sort((a, b) => b.sc - a.sc || b.sec - a.sec);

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
                ...layerMeta,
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
          candPending = Math.max(0, candPending - 1);
          updateStage();
        }
      })();

      // ===== TRACK 3: Adaptive top-down `sections` via `tighterLossProof` =====
      const sectionsTrack = (async () => {
        if (layerMaxLossRatio < 0.005 || signal?.aborted) {
          activeSecLabels.delete(layerKey);
          updateStage();
          return;
        }
        if (stage1LuckBranches !== null && stage1LuckBranches.length === 0) {
          activeSecLabels.delete(layerKey);
          updateStage();
          return;
        }

        const MAX_ADAPTIVE_STEPS = 12;
        const MIN_LOSS_STOP = 0.005; // 0.5%
        const STEP_EPS = 0.002; // 0.2% strictly below proven actual base loss
        let curMaxLoss = layerMaxLossRatio;

        for (let step = 0; step < MAX_ADAPTIVE_STEPS; step++) {
          if (signal?.aborted || curMaxLoss < MIN_LOSS_STOP) break;

          const capDisplay = Math.round(curMaxLoss * 1000) / 10;
          activeSecLabels.set(layerKey, `${layerPrefix}구간최적 ≤${capDisplay}%`);
          updateStage();

          const secPriority = Math.min(
            185,
            Math.max(20, 100 - missionWeight - Math.round(curMaxLoss * 100)) + priorityOffset
          );
          let winnerHit: EngineHit | null = null;
          let winnerProven = true;

          try {
            if (stage1LuckBranches === null) {
              const secSettings: RuleSettings = {
                ...layerSettings,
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
                  ...layerMeta,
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
                    ...layerSettings,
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
                    ...layerMeta,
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
          // Exact stop: if the optimum over [0, curMaxLoss] IS this layer's base deck, all narrower losses are proven!
          if (deckCanonicalId(winnerHit.members, winnerHit.snaps) === layerBaseId) break;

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

        activeSecLabels.delete(layerKey);
        updateStage();
      })();

      await Promise.all([countTrack, candTrack, sectionsTrack]);
    };

    // For JUST rules with >= 1 steady JUST snap, solve the 0장 (JUST +0% · ±2ms) #1 reference deck
    // first in parallel with baseEvalPromise so ALL rank cutoffs (3->2, 2->1, 3->1, 4->1) and
    // score loss % are anchored to 0장 기준 1위 (without running a 0장 Pareto sweep).
    const zeroRefPromise: Promise<EvalSummary | null> = (async () => {
      if (!needZeroRefDeck || signal?.aborted) return null;
      callbacks.onStage?.('2단계: 0장 기준 1위 탐색 중…');
      const zeroTier: JustSnapTierInfo = { snapCount: 0, percent: 0, minimumMs: baseJustMs };
      const zeroSettings = buildLayerSettings(zeroTier);
      const { request: zeroReq } = this.buildEngineRequest(
        catalog,
        { ...input, settings: { ...zeroSettings, mode: 'score', k: 1 } },
        songs,
        false
      );
      try {
        const { hit: zeroHit, proven: zeroProven } = await runOneRequest(zeroReq, loadedCharts, 2);
        if (signal?.aborted) return null;
        if (zeroHit && zeroHit.members?.length === 5) {
          const zeroDeck: CollectedDeck = {
            label: '0장 기준 1위',
            kind: 'zero-base',
            justSnapCount: 0,
            justWindowPercent: 0,
            justWindowMs: baseJustMs,
            members: [...zeroHit.members],
            snaps: [...zeroHit.snaps],
            power: zeroHit.power,
            slotPowers: zeroHit.slotPowers,
            knownAllSongsScore: zeroHit.score?.mean ?? zeroHit.key,
            proven: zeroProven,
          };
          collected.push(zeroDeck);
          zeroRefCanonId = deckCanonicalId(zeroHit.members, zeroHit.snaps);
          zeroRefEntryId = sweepEntryId(zeroRefCanonId, 0, anchorJustTier?.snapCount);
          const ev = await ensureEvaluated(zeroDeck);
          zeroRefDone = true;
          if (!signal?.aborted) {
            await baseEvalPromise;
            const snap = buildCurrentSnapshot();
            if (snap) callbacks.onPartial?.(snap);
          }
          return ev;
        }
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') throw err;
      }
      zeroRefDone = true;
      return null;
    })();

    // Wait for anchor (1장) & 0장 reference evaluations so we know the exact 0장 4->1 floor before sizing sections caps & extra JUST layers!
    const [anchorEval, zeroRefEval] = await Promise.all([baseEvalPromise, zeroRefPromise]);
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');
    const cutoffEval = zeroRefEval ?? anchorEval;
    const refFloor4 = cutoffEval?.rankScores?.[3] ?? 0;
    const anchorBaseScore = anchorEval?.score ?? (baseHit.score?.mean ?? baseHit.key);
    const anchorHeadroom =
      refFloor4 > 0 && anchorBaseScore > 0
        ? Math.max(0, 1 - refFloor4 / anchorBaseScore)
        : 1;
    const anchorMaxLossRatio =
      maxLossPct > 0 ? Math.min(maxLossPct / 100, anchorHeadroom) : 0;

    // Run anchor layer tracks immediately in parallel with extra JUST snap-count layers (2장..N장)
    const anchorTracksPromise = runTracksForLayer({
      tier: anchorJustTier,
      layerBaseHit: baseHit,
      layerMaxLossRatio: anchorMaxLossRatio,
      priorityOffset: 0,
    });

    const extraLayersPromise = (async () => {
      if (!justTiers || justTiers.length <= 1 || signal?.aborted) return;
      const spawnedTracks: Promise<void>[] = [];

      for (let i = 1; i < justTiers.length; i++) {
        if (signal?.aborted) break;
        const tier = justTiers[i];
        const tierSettings = buildLayerSettings(tier);
        const { request } = this.buildEngineRequest(
          catalog,
          { ...input, settings: { ...tierSettings, mode: 'score', k: 1 } },
          songs,
          false
        );
        const scorePriority = 12 + i * 6;
        let tierBaseHit: EngineHit | null = null;
        let tierBaseProven = true;
        try {
          const out = await runOneRequest(request, loadedCharts, scorePriority);
          tierBaseHit = out.hit;
          tierBaseProven = out.proven;
        } catch (err) {
          if ((err as Error)?.name === 'AbortError') throw err;
          break;
        }

        if (!tierBaseHit || tierBaseHit.members?.length !== 5) {
          // If n장 is infeasible, (n+1)장 is also infeasible -> stop cleanly
          break;
        }

        const tierBaseScore = tierBaseHit.score?.mean ?? tierBaseHit.key;
        const tierBaseDeck: CollectedDeck = {
          label: `${tier.snapCount}장 기준 1위`,
          kind: 'snap-base',
          justSnapCount: tier.snapCount,
          justWindowPercent: tier.percent,
          justWindowMs: tier.minimumMs,
          members: [...tierBaseHit.members],
          snaps: [...tierBaseHit.snaps],
          power: tierBaseHit.power,
          slotPowers: tierBaseHit.slotPowers,
          knownAllSongsScore: tierBaseScore,
          proven: tierBaseProven,
        };
        recordAndStreamDeck(tierBaseDeck);
        const tierEval = await ensureEvaluated(tierBaseDeck);
        if (signal?.aborted) break;

        const actualTierScore = tierEval?.score ?? tierBaseScore;
        // Cut at 0장 4->1: if n장 기준 1위 itself cannot beat 0장 even jumping 4->1,
        // keep n장 기준 1위 in excluded ('unreachable') and stop sweeping n장 and higher!
        if (refFloor4 > 0 && actualTierScore <= refFloor4) {
          break;
        }

        const remainingHeadroom =
          refFloor4 > 0 && actualTierScore > 0
            ? Math.max(0, 1 - refFloor4 / actualTierScore)
            : 1;
        const layerMaxLossRatio =
          maxLossPct > 0 ? Math.min(maxLossPct / 100, remainingHeadroom) : 0;

        spawnedTracks.push(
          runTracksForLayer({
            tier,
            layerBaseHit: tierBaseHit,
            layerMaxLossRatio,
            priorityOffset: i * 18,
          })
        );
      }

      await Promise.all(spawnedTracks);
    })();

    await Promise.all([anchorTracksPromise, extraLayersPromise]);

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
      const prevCanonId = deckCanonicalId(prevSel.members, prevSel.snaps);
      const existingEval = evalMap.get(prevCanonId);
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
      rankCutoffs: finalSnap?.rankCutoffs,
      justSnapTiers: justTiers,
      sweepElapsedMs: Math.round(performance.now() - t0),
      previousDeckEval,
    };
  }

  private buildImpactMetrics(
    baseline: { score: number; sectionMetric: number },
    upgraded: { score: number; sectionMetric: number }
  ): GrowthImpactMetrics {
    const scoreDelta = upgraded.score - baseline.score;
    const sectionDelta = upgraded.sectionMetric - baseline.sectionMetric;
    const scoreGainPercent =
      baseline.score > 0 ? Math.round((scoreDelta / baseline.score) * 10000) / 100 : 0;
    const sectionGainPercent =
      baseline.sectionMetric > 0
        ? Math.round((sectionDelta / baseline.sectionMetric) * 1000) / 10
        : 0;
    return {
      baselineScore: baseline.score,
      baselineSectionMetric: baseline.sectionMetric,
      upgradedScore: upgraded.score,
      upgradedSectionMetric: upgraded.sectionMetric,
      scoreDelta,
      scoreGainPercent,
      sectionDelta,
      sectionGainPercent,
    };
  }

  /**
   * Measures exact Total Score + GEKISO Section Metric gains when individually (and optionally jointly)
   * full-growing (특훈·레벨·라이브Sk·격주Sk MAX, keeping 각성 rank unchanged) target members in a concrete deck.
   * Used as a fast fallback when Stage-3 cache is unavailable or box was just edited inside the modal.
   */
  async evaluateDeckUpgradeImpact(
    catalog: HaneokaCatalog,
    input: SolveRuleInput,
    deck: { members: string[]; snaps: (string | null)[] },
    targetMemberKeys: string[],
    includeAllMaxed = true,
    signal?: AbortSignal,
    priority = 150
  ): Promise<DeckPrecomputedGrowth> {
    await this.ensureReady(catalog);
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    const songs = getBandExpertSongs(catalog, input.bandId);
    const loadedCharts = await this.loadBandCharts(catalog, songs, signal);
    const allWeights = getChartWeightsArray(songs, input.settings.chartWeights);
    const noteCountMap = new Map(loadedCharts.map((c) => [songKey(c.song), c.noteCount]));
    const chartMap = new Map(loadedCharts.map((c) => [songKey(c.song), c]));
    const rep = pickRepresentativeCharts(songs, noteCountMap, allWeights);
    const repCharts = rep.songs.map((sg) => chartMap.get(songKey(sg))!);

    const progression = buildProgressionLookup(catalog);
    const buildUpgradedBox = (keysToMax: Set<string>): TeamDataSnapshot => ({
      ...input.box,
      members: input.box.members.map((m) => {
        if (!keysToMax.has(m.key)) return m;
        const card = catalog.members[String(m.cardId)];
        if (!card) return m;
        return applyMemberFullGrowth(m, progression.getMemberBounds(card));
      }),
    });

    const uniqueTargets = [...new Set(targetMemberKeys)].filter((mk) => deck.members.includes(mk));
    const evalInput: SolveRuleInput = {
      ...input,
      settings: { ...input.settings, scope: 'box' },
    };

    const [baseline, perMemberEvals, allMaxedEval] = await Promise.all([
      this.evaluateTeamBreakdown(
        catalog,
        evalInput,
        loadedCharts,
        repCharts,
        rep.weights,
        deck.members,
        deck.snaps,
        undefined,
        signal,
        priority
      ),
      Promise.all(
        uniqueTargets.map(async (mk) => {
          const ev = await this.evaluateTeamBreakdown(
            catalog,
            { ...evalInput, box: buildUpgradedBox(new Set([mk])) },
            loadedCharts,
            repCharts,
            rep.weights,
            deck.members,
            deck.snaps,
            undefined,
            signal,
            priority
          );
          return [mk, ev] as const;
        })
      ),
      includeAllMaxed && uniqueTargets.length >= 2
        ? this.evaluateTeamBreakdown(
            catalog,
            { ...evalInput, box: buildUpgradedBox(new Set(uniqueTargets)) },
            loadedCharts,
            repCharts,
            rep.weights,
            deck.members,
            deck.snaps,
            undefined,
            signal,
            priority
          )
        : Promise.resolve(null),
    ]);

    const byMember: Record<string, GrowthImpactMetrics> = {};
    for (const [mk, ev] of perMemberEvals) {
      byMember[mk] = this.buildImpactMetrics(baseline, ev);
    }

    const allMaxed =
      allMaxedEval !== null
        ? this.buildImpactMetrics(baseline, allMaxedEval)
        : uniqueTargets.length === 1
        ? byMember[uniqueTargets[0]] ?? null
        : null;

    return {
      baselineScore: baseline.score,
      baselineSectionMetric: baseline.sectionMetric,
      byMember,
      allMaxed,
    };
  }

  /**
   * Stage-3 Low-Priority Member Growth & Pareto Improvement Pipeline (Method B Hybrid):
   * - Runs strictly below Stage 1 (0) and Stage 2 (5..100) using priorityBase=200+.
   * - Pass 1: Virtual Full-Growth Pareto Ceiling (`F_virtual`, 각성 rank preserved!)
   *   filters out dead-end / inferior R & SR cards and yields optimal snap/leader layouts `V_j`.
   * - Pass 2: Precomputes `perParetoDeck` (0ms main-deck switching cache!) AND evaluates each
   *   surviving candidate's exact 1-card Pareto frontier improvement (`F_C` vs `F_0`), ranked by
   *   exact 2D Pareto Hypervolume gain!
   */
  async solveRuleGrowth(
    catalog: HaneokaCatalog,
    input: SolveRuleInput,
    currentParetoEntries: SweepDeckEntry[],
    callbacks: { onStage?: (text: string) => void } = {},
    signal?: AbortSignal,
    priorityBase = 200,
    options?: {
      targetJustSnapCount?: number;
      anchorBaseRef?: { score: number; floor4: number };
    }
  ): Promise<RuleGrowthAnalysis> {
    const t0 = performance.now();
    await this.ensureReady(catalog);
    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    const { bandId, mission, musicType, regulationId, server } = input;
    const justTiers =
      mission === 'just'
        ? getSteadyJustSnapTiers(catalog, bandId, input.box.snaps, input.settings)
        : undefined;
    const targetJustSnapCount =
      mission === 'just'
        ? options?.targetJustSnapCount ??
          currentParetoEntries[0]?.justSnapCount ??
          justTiers?.[0]?.snapCount
        : undefined;
    const settings: RuleSettings =
      mission === 'just' && targetJustSnapCount !== undefined
        ? {
            ...input.settings,
            justWindowMode: targetJustSnapCount > 0 ? 'steady' : 'off',
            justWindowUnit: 'snaps',
            justWindowSnapCount: targetJustSnapCount,
          }
        : input.settings;
    const scopedCurrentPareto =
      mission === 'just' &&
      targetJustSnapCount !== undefined &&
      currentParetoEntries.some((e) => e.justSnapCount !== undefined)
        ? currentParetoEntries.filter((e) => e.justSnapCount === targetJustSnapCount)
        : currentParetoEntries;

    if (settings.scope === 'theoretical' || scopedCurrentPareto.length === 0) {
      return {
        ...(targetJustSnapCount !== undefined ? { justSnapCount: targetJustSnapCount } : {}),
        perParetoDeck: {},
        virtualCeiling: [],
        potentialMembers: [],
        scannedUnmaxedCount: 0,
        elapsedMs: 0,
      };
    }

    const progression = buildProgressionLookup(catalog);
    const excludedSet = new Set(settings.excludedMembers);
    const allBandUnmaxedSet = new Set<string>();
    for (const m of input.box.members) {
      const card = catalog.members[String(m.cardId)];
      if (!card || card.bandId !== bandId) continue;
      if (excludedSet.has(m.key)) continue;
      const gs = getMemberGrowthStatus(m, progression.getMemberBounds(card));
      if (!gs.isFullGrowth) allBandUnmaxedSet.add(m.key);
    }

    if (allBandUnmaxedSet.size === 0) {
      return {
        ...(targetJustSnapCount !== undefined ? { justSnapCount: targetJustSnapCount } : {}),
        perParetoDeck: {},
        virtualCeiling: [],
        potentialMembers: [],
        scannedUnmaxedCount: 0,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    const songs = getBandExpertSongs(catalog, bandId);
    const loadedCharts = await this.loadBandCharts(catalog, songs, signal);
    const allWeights = getChartWeightsArray(songs, settings.chartWeights);
    const noteCountMap = new Map(loadedCharts.map((c) => [songKey(c.song), c.noteCount]));
    const chartMap = new Map(loadedCharts.map((c) => [songKey(c.song), c]));
    const rep = pickRepresentativeCharts(songs, noteCountMap, allWeights);
    const repCharts = rep.songs.map((sg) => chartMap.get(songKey(sg))!);
    const repSongs = repCharts.map((c) => c.song);
    const secCharts =
      repCharts.length <= 2
        ? repCharts
        : [
            repCharts[Math.floor((repCharts.length - 1) * 0.25)],
            repCharts[Math.ceil((repCharts.length - 1) * 0.75)],
          ];
    const secSongs = secCharts.map((c) => c.song);

    const evalInput: SolveRuleInput = {
      ...input,
      settings: { ...settings, scope: 'box' },
    };
    const missionCode = missionKeyToCode(mission);
    const missions: [MissionCode, MissionCode, MissionCode] = [
      missionCode,
      missionCode,
      missionCode,
    ];

    // Ensure every current Pareto deck has a valid baseline (score, sectionMetric)
    const paretoDecks = await Promise.all(
      scopedCurrentPareto.map(async (e) => {
        if (e.sectionMetric > 0 && e.score > 0) {
          return {
            id: e.id,
            canonId: deckCanonicalId(e.members, e.snaps),
            label: e.label,
            kind: e.kind,
            members: e.members,
            snaps: e.snaps,
            score: e.score,
            rankScores: e.rankScores,
            sectionMetric: e.sectionMetric,
          };
        }
        const ev = await this.evaluateTeamBreakdown(
          catalog,
          evalInput,
          loadedCharts,
          repCharts,
          rep.weights,
          e.members,
          e.snaps,
          e.score > 0 ? e.score : undefined,
          signal,
          priorityBase + 45
        );
        return {
          id: e.id,
          canonId: deckCanonicalId(e.members, e.snaps),
          label: e.label,
          kind: e.kind,
          members: e.members,
          snaps: e.snaps,
          score: ev.score,
          rankScores: ev.rankScores,
          sectionMetric: ev.sectionMetric,
        };
      })
    );

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    const baseDeck =
      paretoDecks.find((d) => d.kind === 'base' || d.kind === 'zero-base' || d.kind === 'snap-base') ??
      paretoDecks[0];
    const currentBaseScore = options?.anchorBaseRef?.score || baseDeck.score;
    const currentBaseFloor4 = options?.anchorBaseRef?.floor4 ?? baseDeck.rankScores?.[3] ?? 0;
    const calcLossPct = (sc: number) =>
      currentBaseScore > 0
        ? Math.round(((currentBaseScore - sc) / currentBaseScore) * 10000) / 100
        : 0;

    // ===== PASS 1: Virtual Full-Growth Pareto Ceiling (각성 rank preserved!) =====
    callbacks.onStage?.('3단계: 전원 풀육성(각성 유지) 파레토 탐색 중…');

    const virtualBox: TeamDataSnapshot = {
      ...input.box,
      members: input.box.members.map((m) => {
        const card = catalog.members[String(m.cardId)];
        if (!card || card.bandId !== bandId) return m;
        return applyMemberFullGrowth(m, progression.getMemberBounds(card));
      }),
    };
    const virtualBandMembers = virtualBox.members.filter(
      (m) => catalog.members[String(m.cardId)]?.bandId === bandId
    );
    const virtualBandMap = new Map(virtualBandMembers.map((m) => [m.key, m]));
    const unknownPolicy = settings.unknownPolicy;
    const luckBranches =
      mission === 'luck'
        ? buildStage1LuckBranches(catalog, virtualBandMembers, { ...settings, scope: 'box' })
        : null;

    const runOneVirtualReq = async (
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
        return {
          hit: res.overall?.[0] ?? null,
          proven: Boolean(res.results?.length && res.results.every((r) => r.proven)),
        };
      } finally {
        this.releaseSlot(slot, bandId);
      }
    };

    const virtualScoreSettings: RuleSettings = {
      ...settings,
      scope: 'box',
      mode: 'score',
      k: 1,
      timeLimitMs: null,
    };
    const virtualInput: SolveRuleInput = {
      ...input,
      box: virtualBox,
      settings: virtualScoreSettings,
    };

    // Pass 1.1: Virtual #1 Score
    let vBaseHit: EngineHit | null = null;
    if (luckBranches === null) {
      const { request } = this.buildEngineRequest(catalog, virtualInput, songs, false);
      vBaseHit = (await runOneVirtualReq(request, loadedCharts, priorityBase)).hit;
    } else if (luckBranches.length > 0) {
      const outs = await Promise.all(
        luckBranches.map((br) => {
          const brSettings: RuleSettings = {
            ...virtualScoreSettings,
            requiredMembers: br.requiredMembers,
            excludedMembers: br.excludedMembers,
            minMissionMembers: br.minMissionMembers,
          };
          const { request } = this.buildEngineRequest(
            catalog,
            { ...virtualInput, settings: brSettings },
            songs,
            false
          );
          return runOneVirtualReq(request, loadedCharts, priorityBase);
        })
      );
      for (const o of outs) {
        if (!o.hit?.members?.length) continue;
        if (!vBaseHit || (o.hit.score?.mean ?? o.hit.key) > (vBaseHit.score?.mean ?? vBaseHit.key)) {
          vBaseHit = o.hit;
        }
      }
    }

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    let virtualParetoEntries: SweepDeckEntry[] = [];
    if (vBaseHit?.members?.length === 5) {
      interface VirtualRawDeck {
        label: string;
        kind: SweepDeckEntry['kind'];
        members: string[];
        snaps: (string | null)[];
        power: number;
        knownScore?: number;
        proven: boolean;
      }

      const vCollected: VirtualRawDeck[] = [
        {
          label: '기준 1위',
          kind: 'base',
          members: [...vBaseHit.members],
          snaps: [...vBaseHit.snaps],
          power: vBaseHit.power,
          knownScore: vBaseHit.score?.mean ?? vBaseHit.key,
          proven: true,
        },
      ];
      const vBaseId = deckCanonicalId(vBaseHit.members, vBaseHit.snaps);

      // Pass 1.2: Lightweight virtual sweep (count/LUCK-GP + arenaCandidates + up to 5 adaptive sections)
      const vCountTasks = buildHybridSweepTasks({
        catalog,
        bandId,
        mission,
        baseMembers: vBaseHit.members,
        bandBoxMembers: virtualBandMembers,
        settings: virtualScoreSettings,
      });

      const vCountTrack = Promise.all(
        vCountTasks.map(async (task) => {
          if (signal?.aborted) return;
          const brOuts = await Promise.all(
            task.branches.map((br) => {
              const brSettings: RuleSettings = {
                ...virtualScoreSettings,
                requiredMembers: br.requiredMembers,
                excludedMembers: br.excludedMembers,
                minMissionMembers: br.minMissionMembers,
              };
              const { request } = this.buildEngineRequest(
                catalog,
                { ...virtualInput, settings: brSettings },
                songs,
                false
              );
              return runOneVirtualReq(request, loadedCharts, priorityBase + 10);
            })
          );
          let bestHit: EngineHit | null = null;
          let bestScore = -Infinity;
          let allProven = true;
          for (const o of brOuts) {
            if (!o.proven) allProven = false;
            if (o.hit?.members?.length === 5) {
              const sc = o.hit.score?.mean ?? o.hit.key;
              if (sc > bestScore) {
                bestScore = sc;
                bestHit = o.hit;
              }
            }
          }
          if (bestHit) {
            vCollected.push({
              label: task.label,
              kind: task.kind,
              members: [...bestHit.members],
              snaps: [...bestHit.snaps],
              power: bestHit.power,
              knownScore: bestScore,
              proven: allProven,
            });
          }
        })
      );

      const vCandTrack = (async () => {
        if (signal?.aborted) return;
        try {
          const refObj = {
            members: vBaseHit!.members,
            snaps: vBaseHit!.snaps,
            leader: vBaseHit!.members[0],
          };
          const candReqs: Record<string, unknown>[] = [];
          if (luckBranches === null) {
            const { request } = this.buildEngineRequest(catalog, virtualInput, repSongs, false);
            candReqs.push(request);
          } else {
            const compat = luckBranches
              .filter(
                (br) =>
                  br.requiredMembers.every((k) => vBaseHit!.members.includes(k)) &&
                  br.excludedMembers.every((k) => !vBaseHit!.members.includes(k))
              )
              .slice(0, 2);
            for (const br of compat) {
              const brSettings: RuleSettings = {
                ...virtualScoreSettings,
                requiredMembers: br.requiredMembers,
                excludedMembers: br.excludedMembers,
                minMissionMembers: br.minMissionMembers,
              };
              const { request } = this.buildEngineRequest(
                catalog,
                { ...virtualInput, settings: brSettings },
                repSongs,
                false
              );
              candReqs.push(request);
            }
          }

          const rawLists = await Promise.all(
            candReqs.map(async (req) => {
              if (signal?.aborted) return [];
              const slot = await this.acquireSlot(bandId, signal, priorityBase + 5);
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

          const vTargetJustPercent =
            mission === 'just' && targetJustSnapCount
              ? justTiers?.find((t) => t.snapCount === targetJustSnapCount)?.percent ?? 0
              : 0;
          const vSteadyJustByKey = new Map(
            vTargetJustPercent > 0
              ? getJustWindowSnapCandidates(catalog, bandId, virtualBox.snaps, unknownPolicy)
                  .filter((s) => s.isSteady)
                  .map((s) => [s.key, s.bonusPercent] as const)
              : []
          );
          const uniq = new Map<string, BattleCandidateTeam>();
          for (const list of rawLists) {
            for (const c of list) {
              if (!c.members || c.members.length !== 5) continue;
              if (vTargetJustPercent > 0) {
                let sumPct = 0;
                for (const sk of c.snaps) {
                  if (sk) sumPct += vSteadyJustByKey.get(sk) ?? 0;
                }
                if (sumPct + 1e-6 < vTargetJustPercent) continue;
              }
              const id = deckCanonicalId(c.members, c.snaps);
              if (id === vBaseId || uniq.has(id)) continue;
              uniq.set(id, c);
            }
          }
          if (uniq.size === 0 || signal?.aborted) return;

          const screenChart = repCharts[Math.floor(repCharts.length / 2)] ?? repCharts[0];
          const screened = await Promise.all(
            [...uniq.values()].map(async (cand) => {
              if (signal?.aborted) return null;
              const usedM = new Set(cand.members);
              const usedS = new Set(cand.snaps.filter((s): s is string => s !== null));
              const reqPayload = {
                members: virtualBox.members.filter((m) => usedM.has(m.key)),
                snaps: virtualBox.snaps.filter((s) => usedS.has(s.key)),
                player: virtualBox.player,
                unknownPolicy,
                songs: [screenChart.song],
                team: { leader: cand.members[0], members: cand.members, snaps: cand.snaps },
                play: { great: 0, good: 0, bad: 0, miss: 0 },
                event: null,
                challengeEventId: null,
                sectionBreakdown: true,
                gekiso: {
                  accuracy: { great: 0, just: 1 },
                  rank: settings.ranks[0],
                  ranks: settings.ranks,
                  seeds: mission === 'luck' ? 8 : 0,
                  arena: { bandId, mode: 'shared', server, regulationId, musicType, missions },
                },
              };
              const slot = await this.acquireSlot(bandId, signal, priorityBase + 8);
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
                return {
                  cand,
                  sc: ev?.score?.mean ?? 0,
                  sec: (m[0] + m[1] + m[2]) / 3,
                };
              } catch (err) {
                if ((err as Error)?.name === 'AbortError') throw err;
                return null;
              } finally {
                this.releaseSlot(slot, bandId);
              }
            })
          );

          const valid = screened
            .filter((x): x is { cand: BattleCandidateTeam; sc: number; sec: number } => x !== null)
            .sort((a, b) => b.sc - a.sc || b.sec - a.sec);
          const secTol = mission === 'luck' ? 0.985 : 1;
          let bestSec = -Infinity;
          let added = 0;
          for (const item of valid) {
            if (item.sec > bestSec * secTol + 0.05) {
              if (item.sec > bestSec) bestSec = item.sec;
              vCollected.push({
                label: '다목적 후보',
                kind: 'candidates',
                members: [...item.cand.members],
                snaps: [...item.cand.snaps],
                power: item.cand.power ?? 0,
                proven: true,
              });
              added++;
              if (added >= 6) break;
            }
          }
        } catch (err) {
          if ((err as Error)?.name === 'AbortError') throw err;
        }
      })();

      const vSecTrack = (async () => {
        const maxLossPct =
          settings.sweepSectionMaxLossPercent > 0
            ? Math.min(35, settings.sweepSectionMaxLossPercent)
            : 20;
        if (maxLossPct <= 0 || signal?.aborted) return;
        if (luckBranches !== null && luckBranches.length === 0) return;

        let curMaxLoss = maxLossPct / 100;
        const MAX_STEPS = 5;
        const MIN_STOP = 0.008;
        const STEP_EPS = 0.003;

        for (let step = 0; step < MAX_STEPS; step++) {
          if (signal?.aborted || curMaxLoss < MIN_STOP) break;
          const capDisplay = Math.round(curMaxLoss * 1000) / 10;
          const secPrio = priorityBase + 20 + step * 3;
          let winnerHit: EngineHit | null = null;
          let winnerProven = true;

          try {
            if (luckBranches === null) {
              const secSettings: RuleSettings = {
                ...virtualScoreSettings,
                mode: 'sections',
                prioritySection: 0,
                maxBaseLossPercent: curMaxLoss * 100,
              };
              const { request } = this.buildEngineRequest(
                catalog,
                { ...virtualInput, settings: secSettings },
                secSongs,
                false
              );
              if (mission === 'luck') (request.goal as Record<string, unknown>).seeds = 8;
              const { hit, proven } = await runOneVirtualReq(request, secCharts, secPrio);
              if (hit?.members?.length === 5) {
                winnerHit = hit;
                winnerProven = proven;
                vCollected.push({
                  label: `구간최적 (≤${capDisplay}%)`,
                  kind: 'sections',
                  members: [...hit.members],
                  snaps: [...hit.snaps],
                  power: hit.power,
                  proven,
                });
              }
            } else {
              const brOuts = await Promise.all(
                luckBranches.map((br) => {
                  const brSecSettings: RuleSettings = {
                    ...virtualScoreSettings,
                    mode: 'sections',
                    prioritySection: 0,
                    maxBaseLossPercent: curMaxLoss * 100,
                    requiredMembers: br.requiredMembers,
                    excludedMembers: br.excludedMembers,
                    minMissionMembers: br.minMissionMembers,
                  };
                  const { request } = this.buildEngineRequest(
                    catalog,
                    { ...virtualInput, settings: brSecSettings },
                    secSongs,
                    false
                  );
                  (request.goal as Record<string, unknown>).seeds = 8;
                  return runOneVirtualReq(request, secCharts, secPrio);
                })
              );
              let bestO: { hit: EngineHit; proven: boolean } | null = null;
              for (const o of brOuts) {
                if (!o.hit?.members?.length) continue;
                if (!bestO || (o.hit.key ?? 0) > (bestO.hit.key ?? 0)) {
                  bestO = { hit: o.hit, proven: o.proven };
                }
              }
              if (bestO) {
                winnerHit = bestO.hit;
                winnerProven = bestO.proven;
                vCollected.push({
                  label: `구간최적 (≤${capDisplay}%)`,
                  kind: 'sections',
                  members: [...bestO.hit.members],
                  snaps: [...bestO.hit.snaps],
                  power: bestO.hit.power,
                  proven: bestO.proven,
                });
              }
            }
          } catch (err) {
            if ((err as Error)?.name === 'AbortError') throw err;
            break;
          }

          if (!winnerHit) break;
          if (deckCanonicalId(winnerHit.members, winnerHit.snaps) === vBaseId) break;

          const sp = winnerHit.sectionPerformance as
            | { baseMean?: number; referenceBaseMean?: number }
            | undefined;
          let actualLoss: number;
          if (
            winnerProven &&
            sp &&
            typeof sp.referenceBaseMean === 'number' &&
            sp.referenceBaseMean > 0 &&
            typeof sp.baseMean === 'number' &&
            Number.isFinite(sp.baseMean)
          ) {
            actualLoss = Math.max(0, 1 - sp.baseMean / sp.referenceBaseMean);
          } else {
            actualLoss = Math.max(0, curMaxLoss - 0.06);
          }
          curMaxLoss = Math.min(curMaxLoss, actualLoss) - STEP_EPS;
        }
      })();

      await Promise.all([vCountTrack, vCandTrack, vSecTrack]);
      if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

      // Evaluate unique virtual decks under virtualBox
      const uniqueVirtual = new Map<string, VirtualRawDeck>();
      for (const d of vCollected) {
        const id = deckCanonicalId(d.members, d.snaps);
        if (!uniqueVirtual.has(id) || d.kind === 'base') uniqueVirtual.set(id, d);
      }

      const vEvalList = await Promise.all(
        [...uniqueVirtual.entries()].map(async ([id, d]) => {
          const ev = await this.evaluateTeamBreakdown(
            catalog,
            virtualInput,
            loadedCharts,
            repCharts,
            rep.weights,
            d.members,
            d.snaps,
            d.knownScore,
            signal,
            priorityBase + 45,
            true
          );
          const gSum = analyzeDeckGekiso(catalog, d.members, virtualBandMap, mission, unknownPolicy);
          return {
            id,
            raw: {
              label: d.label,
              kind: d.kind,
              members: d.members,
              snaps: d.snaps,
              power: ev.power || d.power,
              score: ev.score,
              baseScoreMean: ev.baseScoreMean,
              gekisoRawSum: ev.gekisoRawSum,
              rankScores: ev.rankScores,
              sectionMetric: ev.sectionMetric,
              sectionMetrics: ev.sectionMetrics,
              missionCount: gSum.missionCount,
              luckDetail: gSum.luckDetail,
              proven: d.proven,
            } satisfies RawSweepCandidate,
          };
        })
      );

      virtualParetoEntries = finalizeParetoSweepEntries(
        vBaseId,
        vEvalList.map((x) => x.raw)
      ).filter((e) => e.pareto);
    }

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    const virtualCeiling: ParetoFrontierPoint[] = virtualParetoEntries
      .filter((e) => e.kind === 'base' || currentBaseFloor4 <= 0 || e.score > currentBaseFloor4)
      .map((e) => ({
        score: e.score,
        sectionMetric: e.sectionMetric,
        scoreLossPercent: calcLossPct(e.score),
        label: e.label,
      }))
      .sort((a, b) => b.score - a.score || a.sectionMetric - b.sectionMetric);

    // Candidate set (Method B compression):
    // Union of unmaxed cards in current Pareto decks AND unmaxed cards in virtual Pareto ceiling.
    const currentParetoMemberSet = new Set<string>();
    for (const d of paretoDecks) {
      for (const mk of d.members) {
        if (allBandUnmaxedSet.has(mk)) currentParetoMemberSet.add(mk);
      }
    }
    const virtualParetoMemberSet = new Set<string>();
    const virtualLeaderSet = new Set<string>();
    for (const v of virtualParetoEntries) {
      if (v.members[0]) virtualLeaderSet.add(v.members[0]);
      for (const mk of v.members) {
        if (allBandUnmaxedSet.has(mk)) virtualParetoMemberSet.add(mk);
      }
    }
    const candidateKeys = [
      ...new Set([...currentParetoMemberSet, ...virtualParetoMemberSet]),
    ];

    if (candidateKeys.length === 0) {
      return {
        ...(targetJustSnapCount !== undefined ? { justSnapCount: targetJustSnapCount } : {}),
        perParetoDeck: {},
        virtualCeiling,
        potentialMembers: [],
        scannedUnmaxedCount: allBandUnmaxedSet.size,
        elapsedMs: Math.round(performance.now() - t0),
      };
    }

    // ===== PASS 2: Precompute perParetoDeck + 1-Card Pareto Frontier Improvement =====
    callbacks.onStage?.(`3단계: 잠재력 후보 ${candidateKeys.length}명 파레토 개선도 실측 중…`);

    const buildUpgradedBox = (keysToMax: Set<string>): TeamDataSnapshot => ({
      ...input.box,
      members: input.box.members.map((m) => {
        if (!keysToMax.has(m.key)) return m;
        const card = catalog.members[String(m.cardId)];
        return card ? applyMemberFullGrowth(m, progression.getMemberBounds(card)) : m;
      }),
    });

    // Shared evaluation cache: `${upgradedMemberKey}:${deckCanonicalId}` -> eval result
    const singleEvalCache = new Map<
      string,
      Promise<{ score: number; sectionMetric: number }>
    >();
    const evalDeckWithSingleMax = (
      mk: string,
      members: string[],
      snaps: (string | null)[]
    ): Promise<{ score: number; sectionMetric: number }> => {
      const cacheKey = `${mk}:${deckCanonicalId(members, snaps)}`;
      const hit = singleEvalCache.get(cacheKey);
      if (hit) return hit;
      const p = this.evaluateTeamBreakdown(
        catalog,
        { ...evalInput, box: buildUpgradedBox(new Set([mk])) },
        loadedCharts,
        repCharts,
        rep.weights,
        members,
        snaps,
        undefined,
        signal,
        priorityBase + 50
      ).then((ev) => ({ score: ev.score, sectionMetric: ev.sectionMetric }));
      singleEvalCache.set(cacheKey, p);
      return p;
    };

    // Pass 2A: Precompute `perParetoDeck` (0ms main-deck switching!)
    const perParetoDeckEntries = await Promise.all(
      paretoDecks.map(async (d) => {
        const unmaxedInD = d.members.filter((mk) => allBandUnmaxedSet.has(mk));
        const base = { score: d.score, sectionMetric: d.sectionMetric };
        if (unmaxedInD.length === 0) {
          return [
            d.canonId,
            {
              baselineScore: d.score,
              baselineSectionMetric: d.sectionMetric,
              byMember: {},
              allMaxed: null,
            } satisfies DeckPrecomputedGrowth,
          ] as const;
        }
        const [perMemberOuts, allMaxedOut] = await Promise.all([
          Promise.all(
            unmaxedInD.map(async (mk) => {
              const ev = await evalDeckWithSingleMax(mk, d.members, d.snaps);
              return [mk, this.buildImpactMetrics(base, ev)] as const;
            })
          ),
          unmaxedInD.length >= 2
            ? this.evaluateTeamBreakdown(
                catalog,
                { ...evalInput, box: buildUpgradedBox(new Set(unmaxedInD)) },
                loadedCharts,
                repCharts,
                rep.weights,
                d.members,
                d.snaps,
                undefined,
                signal,
                priorityBase + 50
              ).then((ev) => this.buildImpactMetrics(base, ev))
            : Promise.resolve(null),
        ]);
        const byMember: Record<string, GrowthImpactMetrics> = {};
        for (const [mk, m] of perMemberOuts) byMember[mk] = m;
        return [
          d.canonId,
          {
            baselineScore: d.score,
            baselineSectionMetric: d.sectionMetric,
            byMember,
            allMaxed:
              allMaxedOut ?? (unmaxedInD.length === 1 ? byMember[unmaxedInD[0]] ?? null : null),
          } satisfies DeckPrecomputedGrowth,
        ] as const;
      })
    );

    if (signal?.aborted) throw new DOMException('Cancelled', 'AbortError');

    const perParetoDeck: Record<string, DeckPrecomputedGrowth> = {};
    for (const [did, data] of perParetoDeckEntries) perParetoDeck[did] = data;

    // Pass 2B: Exact 1-card Pareto improvement analysis (`F_C` vs `F_0`) for each candidate
    const lockedMemberSet = new Set<string>([
      ...settings.requiredMembers,
      ...(settings.leader ? [settings.leader] : []),
      ...settings.bindings.map(([mk]) => mk),
    ]);
    const realBandMap = new Map(
      input.box.members
        .filter((m) => catalog.members[String(m.cardId)]?.bandId === bandId)
        .map((m) => [m.key, m])
    );

    const satisfiesMissionMinimums = (
      members: string[],
      upgradedKey: string
    ): boolean => {
      const boxMap = new Map(realBandMap);
      const up = boxMap.get(upgradedKey);
      if (up) {
        const card = catalog.members[String(up.cardId)];
        if (card) boxMap.set(upgradedKey, applyMemberFullGrowth(up, progression.getMemberBounds(card)));
      }
      const gSum = analyzeDeckGekiso(catalog, members, boxMap, mission, unknownPolicy);
      if (mission === 'just') return gSum.missionCount >= (settings.minMissionMembers[2] || 0);
      if (mission === 'combo') return gSum.missionCount >= (settings.minMissionMembers[0] || 0);
      const g = gSum.luckDetail?.gaugeCount ?? 0;
      const p = gSum.luckDetail?.ptCount ?? 0;
      return g >= (settings.minLuckGaugeMembers || 0) && p >= (settings.minLuckPtMembers || 0);
    };

    const SCORE_EPS = 300;
    const METRIC_EPS = mission === 'luck' ? 1.0 : 0.1;
    const maxCurrentMetric = Math.max(
      1,
      ...paretoDecks.map((d) => d.sectionMetric)
    );

    // 2D staircase hypervolume over normalized (score, sectionMetric) Pareto frontier
    const computeHypervolume = (
      pts: { score: number; sectionMetric: number }[],
      rx: number,
      ry: number
    ): number => {
      if (pts.length === 0) return 0;
      const sorted = pts
        .map((p) => ({
          x: p.score / Math.max(1, currentBaseScore),
          y: p.sectionMetric / maxCurrentMetric,
        }))
        .sort((a, b) => a.x - b.x || b.y - a.y);
      let hv = 0;
      let prevX = rx;
      for (const p of sorted) {
        const dx = p.x - prevX;
        const dy = p.y - ry;
        if (dx > 0 && dy > 0) hv += dx * dy;
        if (p.x > prevX) prevX = p.x;
      }
      return hv;
    };

    const potentialAnalyses = await Promise.all(
      candidateKeys.map(async (mk): Promise<PotentialMemberAnalysis | null> => {
        const cardId = Number(mk.replace(/^m/, ''));
        const card = catalog.members[String(cardId)];
        if (!card) return null;

        interface CandidateTestCase {
          members: string[];
          snaps: (string | null)[];
          originDeck?: (typeof paretoDecks)[number];
          replacedKey: string | null;
        }

        const testMap = new Map<string, CandidateTestCase>();
        const addTestCase = (tc: CandidateTestCase) => {
          const cid = deckCanonicalId(tc.members, tc.snaps);
          const existing = testMap.get(cid);
          if (!existing || (!existing.originDeck && tc.originDeck)) {
            testMap.set(cid, tc);
          }
        };

        // 1) Test against EVERY current Pareto deck (in-place upgrade or same-character swap)
        for (const d of paretoDecks) {
          if (d.members.includes(mk)) {
            addTestCase({
              members: d.members,
              snaps: d.snaps,
              originDeck: d,
              replacedKey: null,
            });
            continue;
          }
          const replaceIdx = d.members.findIndex((dm) => {
            const dc = catalog.members[String(Number(dm.replace(/^m/, '')))];
            return dc && dc.characterId === card.characterId;
          });
          if (replaceIdx < 0) continue;
          const oldKey = d.members[replaceIdx];
          if (lockedMemberSet.has(oldKey)) continue;

          const swapped = [...d.members];
          swapped[replaceIdx] = mk;
          if (!satisfiesMissionMinimums(swapped, mk)) continue;

          addTestCase({
            members: swapped,
            snaps: d.snaps,
            originDeck: d,
            replacedKey: oldKey,
          });

          // If `mk` was Leader in virtual Pareto and leader isn't locked to another card, also test leader seat!
          if (
            replaceIdx !== 0 &&
            virtualLeaderSet.has(mk) &&
            (!settings.leader || settings.leader === mk)
          ) {
            const leaderM = [...swapped];
            const leaderS = [...d.snaps];
            [leaderM[0], leaderM[replaceIdx]] = [leaderM[replaceIdx], leaderM[0]];
            [leaderS[0], leaderS[replaceIdx]] = [leaderS[replaceIdx], leaderS[0]];
            addTestCase({
              members: leaderM,
              snaps: leaderS,
              originDeck: d,
              replacedKey: oldKey,
            });
          }
        }

        // 2) Also test up to 2 representative virtual Pareto decks containing `mk` under `boxOne`
        //    (captures optimal snap/leader reassignment in 15ms with 100% constraint compliance!)
        const virtualWithMk = virtualParetoEntries.filter((v) => v.members.includes(mk));
        if (virtualWithMk.length > 0) {
          const bestScoreV = virtualWithMk[0]; // sorted by score DESC
          const bestMetricV = virtualWithMk[virtualWithMk.length - 1];
          const pickedV =
            bestScoreV.id === bestMetricV.id ? [bestScoreV] : [bestScoreV, bestMetricV];
          for (const v of pickedV) {
            const sameCharInBase = baseDeck.members.find((dm) => {
              const dc = catalog.members[String(Number(dm.replace(/^m/, '')))];
              return dc && dc.characterId === card.characterId && dm !== mk;
            });
            addTestCase({
              members: v.members,
              snaps: v.snaps,
              originDeck: undefined,
              replacedKey: sameCharInBase ?? null,
            });
          }
        }

        // Evaluate all unique test cases in parallel (reusing Pass 2A cache!)
        const evaluated = await Promise.all(
          [...testMap.values()].map(async (tc) => {
            const ev = await evalDeckWithSingleMax(mk, tc.members, tc.snaps);
            return { tc, score: ev.score, sectionMetric: ev.sectionMetric };
          })
        );

        // Find points that strictly break past current Pareto frontier F_0
        // (and exclude points that cannot beat current Base #1 even jumping 4~5th -> 1st)
        const breaking = evaluated.filter((q) => {
          if (currentBaseFloor4 > 0 && q.score <= currentBaseFloor4) return false;
          for (const p of paretoDecks) {
            if (p.score >= q.score - SCORE_EPS && p.sectionMetric >= q.sectionMetric - METRIC_EPS) {
              return false; // dominated by (or indistinguishable from) an existing Pareto point
            }
          }
          return true;
        });

        if (breaking.length === 0) return null;

        // Merge F_0 + breaking points and compute exact non-dominated frontier F_C
        interface TaggedFrontierNode {
          score: number;
          sectionMetric: number;
          isNew: boolean;
          existingDeck?: (typeof paretoDecks)[number];
          testCase?: CandidateTestCase;
        }

        const pool: TaggedFrontierNode[] = [
          ...paretoDecks.map((d) => ({
            score: d.score,
            sectionMetric: d.sectionMetric,
            isNew: false,
            existingDeck: d,
          })),
          ...breaking.map((b) => ({
            score: b.score,
            sectionMetric: b.sectionMetric,
            isNew: true,
            testCase: b.tc,
          })),
        ];

        const F_C: TaggedFrontierNode[] = [];
        for (let i = 0; i < pool.length; i++) {
          const a = pool[i];
          let dominated = false;
          for (let j = 0; j < pool.length; j++) {
            if (i === j) continue;
            const b = pool[j];
            const geS = b.score >= a.score - 50;
            const geM = b.sectionMetric >= a.sectionMetric - 0.05;
            const gtEither = b.score > a.score + 50 || b.sectionMetric > a.sectionMetric + 0.05;
            if (geS && geM && gtEither) {
              dominated = true;
              break;
            }
            // Deduplicate near-identical points (keep new point if tied with new, else keep earlier)
            if (
              Math.abs(b.score - a.score) <= 50 &&
              Math.abs(b.sectionMetric - a.sectionMetric) <= 0.05 &&
              j < i
            ) {
              dominated = true;
              break;
            }
          }
          if (!dominated) F_C.push(a);
        }

        F_C.sort((a, b) => b.score - a.score || a.sectionMetric - b.sectionMetric);
        const survivingNew = F_C.filter((n) => n.isNew);
        if (survivingNew.length === 0) return null;

        // Classify improvements & attach origin coordinates for chart arrows
        const improvedDeckIdSet = new Set<string>();
        const improvements: ParetoImprovementDetail[] = [];
        const improvedFrontier: ParetoFrontierPoint[] = F_C.map((node) => {
          if (!node.isNew) {
            return {
              score: node.score,
              sectionMetric: node.sectionMetric,
              scoreLossPercent: calcLossPct(node.score),
              label: node.existingDeck?.label,
              originDeckId: node.existingDeck?.id,
              isNewOrImproved: false,
            };
          }

          // Check which existing F_0 decks this new point strictly dominates/upgrades
          const dominatedExisting = paretoDecks.filter(
            (p) =>
              node.score >= p.score - 50 &&
              node.sectionMetric >= p.sectionMetric - 0.05 &&
              (node.score > p.score + SCORE_EPS || node.sectionMetric > p.sectionMetric + METRIC_EPS)
          );
          for (const dp of dominatedExisting) improvedDeckIdSet.add(dp.id);

          const originD = node.testCase?.originDeck;
          const primaryTarget =
            (originD && dominatedExisting.some((d) => d.id === originD.id) ? originD : null) ??
            dominatedExisting[0] ??
            (originD &&
            node.testCase?.replacedKey === null &&
            (node.score > originD.score + SCORE_EPS ||
              node.sectionMetric > originD.sectionMetric + METRIC_EPS)
              ? originD
              : null);

          if (primaryTarget) {
            improvedDeckIdSet.add(primaryTarget.id);
            const imp = this.buildImpactMetrics(primaryTarget, node);
            improvements.push({
              kind: 'upgrade',
              targetDeckId: primaryTarget.id,
              targetLabel: primaryTarget.label,
              replacedKey: node.testCase?.replacedKey ?? null,
              score: node.score,
              sectionMetric: node.sectionMetric,
              scoreLossPercent: calcLossPct(node.score),
              scoreDelta: imp.scoreDelta,
              scoreGainPercent: imp.scoreGainPercent,
              sectionDelta: imp.sectionDelta,
              sectionGainPercent: imp.sectionGainPercent,
            });
            return {
              score: node.score,
              sectionMetric: node.sectionMetric,
              scoreLossPercent: calcLossPct(node.score),
              label: primaryTarget.label,
              originDeckId: primaryTarget.id,
              originLabel: primaryTarget.label,
              originScore: primaryTarget.score,
              originSectionMetric: primaryTarget.sectionMetric,
              replacedKey: node.testCase?.replacedKey ?? null,
              isNewOrImproved: true,
            };
          }

          // Pure new non-dominated Pareto region (e.g., opens new middle tradeoff or extends max-section end)
          const maxMetricDeck = paretoDecks.reduce((best, d) =>
            d.sectionMetric > best.sectionMetric ? d : best
          );
          let refDeck = baseDeck;
          if (node.score > baseDeck.score + SCORE_EPS) {
            refDeck = baseDeck;
          } else if (node.sectionMetric > maxMetricDeck.sectionMetric + METRIC_EPS) {
            refDeck = maxMetricDeck;
          } else {
            let bestDist = Infinity;
            for (const d of paretoDecks) {
              const ds = (node.score - d.score) / Math.max(1, currentBaseScore);
              const dm = (node.sectionMetric - d.sectionMetric) / maxCurrentMetric;
              const dist = ds * ds + dm * dm;
              if (dist < bestDist) {
                bestDist = dist;
                refDeck = d;
              }
            }
          }
          const imp = this.buildImpactMetrics(refDeck, node);
          improvements.push({
            kind: 'new-point',
            targetDeckId: refDeck.id,
            targetLabel: refDeck.label,
            replacedKey: node.testCase?.replacedKey ?? null,
            score: node.score,
            sectionMetric: node.sectionMetric,
            scoreLossPercent: calcLossPct(node.score),
            scoreDelta: imp.scoreDelta,
            scoreGainPercent: imp.scoreGainPercent,
            sectionDelta: imp.sectionDelta,
            sectionGainPercent: imp.sectionGainPercent,
          });
          return {
            score: node.score,
            sectionMetric: node.sectionMetric,
            scoreLossPercent: calcLossPct(node.score),
            label: '신규 파레토',
            replacedKey: node.testCase?.replacedKey ?? null,
            isNewOrImproved: true,
          };
        });

        // Sort improvements: upgrades first (base #1 prioritized, then largest gain), then new points
        improvements.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'upgrade' ? -1 : 1;
          const aBase = a.targetDeckId === baseDeck.id ? 1 : 0;
          const bBase = b.targetDeckId === baseDeck.id ? 1 : 0;
          if (aBase !== bBase) return bBase - aBase;
          const magA = Math.max(0, a.scoreGainPercent) + Math.max(0, a.sectionGainPercent);
          const magB = Math.max(0, b.scoreGainPercent) + Math.max(0, b.sectionGainPercent);
          return magB - magA;
        });

        // Compute exact 2D Hypervolume gain (normalized)
        const allNormPts = [...paretoDecks, ...F_C];
        const minNormX = Math.min(
          ...allNormPts.map((p) => p.score / Math.max(1, currentBaseScore))
        );
        const minNormY = Math.min(
          ...allNormPts.map((p) => p.sectionMetric / maxCurrentMetric)
        );
        const rx = Math.max(0, minNormX - 0.08);
        const ry = Math.max(0, minNormY - 0.08);
        const hv0 = computeHypervolume(paretoDecks, rx, ry);
        const hv1 = computeHypervolume(F_C, rx, ry);
        const paretoGainScore = Math.max(0, Math.round((hv1 - hv0) * 100000) / 10);

        let maxScoreDelta = 0;
        let maxScoreGainPercent = 0;
        let maxSectionDelta = 0;
        let maxSectionGainPercent = 0;
        for (const imp of improvements) {
          if (imp.scoreDelta > maxScoreDelta) {
            maxScoreDelta = imp.scoreDelta;
            maxScoreGainPercent = imp.scoreGainPercent;
          }
          if (imp.sectionDelta > maxSectionDelta) {
            maxSectionDelta = imp.sectionDelta;
            maxSectionGainPercent = imp.sectionGainPercent;
          }
        }

        const newFrontierPointCount = improvements.filter((x) => x.kind === 'new-point').length;

        return {
          memberKey: mk,
          cardId,
          inCurrentPareto: currentParetoMemberSet.has(mk),
          inVirtualPareto: virtualParetoMemberSet.has(mk),
          improvedFrontier,
          improvements,
          improvedDeckCount: improvedDeckIdSet.size,
          newFrontierPointCount,
          maxScoreDelta,
          maxScoreGainPercent,
          maxSectionDelta,
          maxSectionGainPercent,
          paretoGainScore,
        } satisfies PotentialMemberAnalysis;
      })
    );

    const potentialMembers = potentialAnalyses
      .filter((x): x is PotentialMemberAnalysis => x !== null)
      .sort(
        (a, b) =>
          b.paretoGainScore - a.paretoGainScore ||
          b.maxScoreGainPercent + b.maxSectionGainPercent - (a.maxScoreGainPercent + a.maxSectionGainPercent)
      );

    return {
      ...(targetJustSnapCount !== undefined ? { justSnapCount: targetJustSnapCount } : {}),
      perParetoDeck,
      virtualCeiling,
      potentialMembers,
      scannedUnmaxedCount: allBandUnmaxedSet.size,
      elapsedMs: Math.round(performance.now() - t0),
    };
  }
}

export const arenaEnginePool = new ArenaEnginePool();

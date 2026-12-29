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
  private waitQueue: ((slot: WorkerSlot) => void)[] = [];
  private initPromise: Promise<EngineManifest> | null = null;
  public workerCount = 0;

  async ensureReady(
    catalog: HaneokaCatalog,
    onProgress?: (msg: string) => void
  ): Promise<EngineManifest> {
    const key = `${catalog.identity.server}:${catalog.identity.releaseId}`;
    if (this.manifest && this.workers.length > 0 && this.catalogReleaseKey === key) {
      return this.manifest;
    }
    if (this.initPromise && this.catalogReleaseKey === key) {
      return this.initPromise;
    }
    this.catalogReleaseKey = key;
    this.initPromise = this._init(catalog, onProgress).catch((err) => {
      this.initPromise = null;
      this.catalogReleaseKey = '';
      throw err;
    });
    return this.initPromise;
  }

  private async _init(
    catalog: HaneokaCatalog,
    onProgress?: (msg: string) => void
  ): Promise<EngineManifest> {
    onProgress?.('Haneoka 최신 엔진 확인 중…');
    const manifest = await discoverLatestEngine();

    if (!this.wasmModule || this.manifest?.wasmFilename !== manifest.wasmFilename) {
      onProgress?.(`엔진 바이너리 로드 중 (${manifest.modelVersion})…`);
      const bytes = await fetchWasmBytes(manifest);
      this.wasmModule = await WebAssembly.compile(bytes);
    }
    this.manifest = manifest;
    this.encodedCatalog = encodeCatalogForWasm(catalog);

    // Tear down old workers if catalog changed
    this.disposeWorkers();

    const cores = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 4 : 4;
    // Cap at 15 (exact rule count) and keep responsive on low-core devices
    const targetWorkers = Math.max(2, Math.min(15, cores >= 16 ? 15 : cores >= 8 ? Math.min(12, cores) : cores));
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

  private acquireSlot(preferredBand: BandId | null, signal?: AbortSignal): Promise<WorkerSlot> {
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
      const onAbort = () => {
        const idx = this.waitQueue.indexOf(onReady);
        if (idx >= 0) this.waitQueue.splice(idx, 1);
        reject(new DOMException('Cancelled', 'AbortError'));
      };
      const onReady = (slot: WorkerSlot) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(slot);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waitQueue.push(onReady);
    });
  }

  private releaseSlot(slot: WorkerSlot, band: BandId | null) {
    slot.lastBand = band;
    const next = this.waitQueue.shift();
    if (next) {
      next(slot);
    } else {
      slot.busy = false;
    }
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

    const constraints: Record<string, unknown> = {
      requiredMembers: settings.requiredMembers,
      excludedMembers: settings.excludedMembers,
      requiredSnaps: settings.requiredSnaps,
      excludedSnaps: settings.excludedSnaps,
      leader: settings.leader,
      bindings: settings.bindings,
      noSnaps: settings.noSnaps,
      minBonusPercent: null,
      ...(settings.minMissionMembers.some((v) => v > 0)
        ? { minMissionMembers: settings.minMissionMembers }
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
      ...(settings.timeLimitMs && settings.timeLimitMs > 0 ? { timeLimitMs: settings.timeLimitMs } : {}),
    };

    return { request, resolvedJustMs: resolvedJust.minimumMs, effectiveBox };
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

    // Step 1: Compute reference team via `run` (score mode, k=1)
    callbacks.onStage?.('1/4 기준 덱 탐색 중…');
    const { request: refReq, resolvedJustMs, effectiveBox } = this.buildEngineRequest(
      catalog,
      input,
      songs,
      true
    );
    let refHit: EngineHit | undefined;
    {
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
    {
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
}

export const arenaEnginePool = new ArenaEnginePool();

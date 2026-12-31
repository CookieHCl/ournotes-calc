import type {
  BandId,
  BoxMember,
  BoxSnap,
  ChangeReason,
  DeckDiff,
  DeckSnapshot,
  EngineHit,
  BattleRow,
  MissionCode,
  MissionKey,
  PlayerBonuses,
  RuleId,
  RuleSettings,
} from '../types';
import { BAND_IDS, MISSION_ORDER } from '../types';

export function makeRuleId(bandId: BandId, mission: MissionKey): RuleId {
  return `${bandId}:${mission}`;
}

export function missionKeyToCode(mission: MissionKey): MissionCode {
  if (mission === 'combo') return 1;
  if (mission === 'luck') return 2;
  return 3;
}

export const DEFAULT_SWEEP_MAX_LOSS_BY_MISSION: Record<MissionKey, number> = {
  just: 25,
  combo: 25,
  luck: 25,
};

export function getDefaultSweepMaxLossPercent(mission: MissionKey): number {
  return DEFAULT_SWEEP_MAX_LOSS_BY_MISSION[mission];
}

export function normalizeSweepMaxLossPercent(raw: unknown, fallback: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Math.round(Number(raw) * 10) / 10;
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.max(0.5, Math.min(95, n));
}

function isLegacyDefaultLossArray(arr: number[]): boolean {
  const s = arr.join(',');
  return (
    s === '3,10,20,35' ||
    s === '5,10,15,20,25,30,35' ||
    s === '5,10,15,20' ||
    s === '5,10,15'
  );
}

export function createDefaultRuleSettings(mission: MissionKey): RuleSettings {
  return {
    mode: 'score',
    ranks: [1, 1, 1],
    prioritySection: 0,
    maxBaseLossPercent: 3,
    battleSource: 'tiers',
    battleLimit: false,
    battleLossPercent: 3,
    battleSort: 'mean',
    battleCustomOpponentIds: [],
    battleRanks: [1, 1, 1],
    justWindowMode: mission === 'just' ? 'steady' : 'off',
    justWindowUnit: 'snaps',
    justWindowSnapCount: mission === 'just' ? 1 : 0,
    justWindowPercent: 0,
    justWindowMs: 0,
    justCoveragePercent: 0,
    justDurationSeconds: 0,
    justContinuousSeconds: 0,
    minComboBonus: 1,
    minMissionMembers: [0, 0, 0],
    minLuckGaugeMembers: 0,
    minLuckPtMembers: 0,
    skillRoles: null,
    playMode: 'ap',
    greatPercent: 0,
    missEvery: 0,
    justPercent: 100,
    samplingMode: 'auto',
    seeds: 0,
    scope: 'box',
    leader: null,
    requiredMembers: [],
    excludedMembers: [],
    requiredSnaps: [],
    excludedSnaps: [],
    bindings: [],
    noSnaps: false,
    unknownPolicy: 'min',
    timeLimitMs: null,
    k: 1,
    chartWeights: {},
    autoSweep: true,
    sweepSectionMaxLossPercent: getDefaultSweepMaxLossPercent(mission),
  };
}

export function createAllDefaultRuleSettings(): Record<RuleId, RuleSettings> {
  const out = {} as Record<RuleId, RuleSettings>;
  for (const bandId of BAND_IDS) {
    for (const m of MISSION_ORDER) {
      out[makeRuleId(bandId, m.key)] = createDefaultRuleSettings(m.key);
    }
  }
  return out;
}

export function normalizeRuleSettings(
  mission: MissionKey,
  raw: Partial<RuleSettings> | undefined
): RuleSettings {
  const base = createDefaultRuleSettings(mission);
  if (!raw || typeof raw !== 'object') return base;
  const rawMinArr: [number, number, number] =
    Array.isArray(raw.minMissionMembers) && raw.minMissionMembers.length === 3
      ? [
          Math.max(0, Math.min(5, Math.floor(Number(raw.minMissionMembers[0]) || 0))),
          Math.max(0, Math.min(5, Math.floor(Number(raw.minMissionMembers[1]) || 0))),
          Math.max(0, Math.min(5, Math.floor(Number(raw.minMissionMembers[2]) || 0))),
        ]
      : [0, 0, 0];

  // Keep only the active mission's member count; migrate legacy LUCK count -> minLuckGaugeMembers
  const normalizedMinMission: [number, number, number] =
    mission === 'combo'
      ? [rawMinArr[0], 0, 0]
      : mission === 'just'
      ? [0, 0, rawMinArr[2]]
      : [0, 0, 0];

  const minLuckGaugeMembers =
    mission === 'luck'
      ? Math.max(
          0,
          Math.min(
            5,
            Math.floor(
              Number(
                raw.minLuckGaugeMembers !== undefined ? raw.minLuckGaugeMembers : rawMinArr[1]
              ) || 0
            )
          )
        )
      : 0;
  const minLuckPtMembers =
    mission === 'luck'
      ? Math.max(0, Math.min(5, Math.floor(Number(raw.minLuckPtMembers) || 0)))
      : 0;

  return {
    ...base,
    ...raw,
    // Passively locked to Haneoka Score-Max [1,1,1] + All Perfect + Auto sampling + No timeout
    // and steady JUST snap-count layered Pareto (1장 anchor -> 1..N장 auto sweep)
    mode: 'score',
    ranks: [1, 1, 1],
    playMode: 'ap',
    greatPercent: 0,
    missEvery: 0,
    justPercent: 100,
    samplingMode: 'auto',
    seeds: 0,
    timeLimitMs: null,
    battleRanks: [1, 1, 1],
    justWindowMode: mission === 'just' ? 'steady' : 'off',
    justWindowUnit: 'snaps',
    justWindowSnapCount: mission === 'just' ? 1 : 0,
    justWindowPercent: 0,
    justWindowMs: 0,
    justCoveragePercent: 0,
    justDurationSeconds: 0,
    justContinuousSeconds: 0,
    minComboBonus: 1,
    minMissionMembers: normalizedMinMission,
    minLuckGaugeMembers,
    minLuckPtMembers,
    requiredMembers: Array.isArray(raw.requiredMembers) ? [...raw.requiredMembers] : [],
    excludedMembers: Array.isArray(raw.excludedMembers) ? [...raw.excludedMembers] : [],
    requiredSnaps: Array.isArray(raw.requiredSnaps) ? [...raw.requiredSnaps] : [],
    excludedSnaps: Array.isArray(raw.excludedSnaps) ? [...raw.excludedSnaps] : [],
    bindings: Array.isArray(raw.bindings) ? raw.bindings.map(([a, b]) => [a, b]) : [],
    battleCustomOpponentIds: Array.isArray(raw.battleCustomOpponentIds) ? [...raw.battleCustomOpponentIds] : [],
    chartWeights: raw.chartWeights && typeof raw.chartWeights === 'object' ? { ...raw.chartWeights } : {},
    autoSweep: typeof raw.autoSweep === 'boolean' ? raw.autoSweep : base.autoSweep,
    sweepSectionMaxLossPercent: (() => {
      if (raw.sweepSectionMaxLossPercent !== undefined) {
        return normalizeSweepMaxLossPercent(
          raw.sweepSectionMaxLossPercent,
          base.sweepSectionMaxLossPercent
        );
      }
      if (Array.isArray(raw.sweepSectionLossPercents)) {
        const cleaned = raw.sweepSectionLossPercents
          .map((v) => Math.round(Number(v) * 10) / 10)
          .filter((v) => Number.isFinite(v) && v > 0 && v <= 95)
          .sort((a, b) => a - b);
        if (cleaned.length === 0) return 0;
        if (isLegacyDefaultLossArray(cleaned)) return base.sweepSectionMaxLossPercent;
        return normalizeSweepMaxLossPercent(
          cleaned[cleaned.length - 1],
          base.sweepSectionMaxLossPercent
        );
      }
      return base.sweepSectionMaxLossPercent;
    })(),
    sweepSectionLossPercents: undefined,
  };
}

/**
 * Deterministic fast FNV-1a 64-bit hex hash for cache signatures.
 */
export function stableHash(value: unknown): string {
  const str = JSON.stringify(value);
  let h1 = 0xdeadbeef ^ str.length;
  let h2 = 0x41c6ce57 ^ str.length;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
}

/**
 * Computes a rule-scoped input hash so editing a MyGO card only invalidates MyGO's 3 rules!
 */
export function computeRuleInputHash(params: {
  server: string;
  releaseId: string;
  engineVersion: string;
  bandId: BandId;
  mission: MissionKey;
  musicType: number;
  settings: RuleSettings;
  bandMembers: BoxMember[];
  snaps: BoxSnap[];
  player: PlayerBonuses;
  resolvedJustMs: number;
  justSnapTiersSig?: string;
  customOpponentSig: unknown;
}): string {
  return stableHash({
    v: params.mission === 'just' ? 3 : 2,
    s: params.server,
    r: params.releaseId,
    e: params.engineVersion,
    b: params.bandId,
    m: params.mission,
    mt: params.musicType,
    cfg: params.settings,
    jm: Math.round(params.resolvedJustMs * 1000) / 1000,
    ...(params.justSnapTiersSig !== undefined ? { jt: params.justSnapTiersSig } : {}),
    bm: params.bandMembers,
    sn: params.snaps,
    pl: params.player,
    op: params.customOpponentSig,
  });
}

export function extractDeckSnapshot(
  hits: EngineHit[],
  battleRows?: BattleRow[],
  battleSort: RuleSettings['battleSort'] = 'mean'
): DeckSnapshot | null {
  if (battleRows && battleRows.length > 0) {
    const top = battleRows[0];
    return {
      leader: top.team.leader,
      members: [...top.team.members],
      snaps: [...top.team.snaps],
      score: top.mean,
      power: top.team.power ?? hits[0]?.power ?? 0,
      battleMeta: {
        mean: top.mean,
        first: top.first,
        gap: top.gap,
        sweep: top.sweep,
        sort: battleSort,
      },
    };
  }
  const hit = hits[0];
  if (!hit || !hit.members?.length) return null;
  return {
    leader: hit.members[0],
    members: [...hit.members],
    snaps: [...hit.snaps],
    score: hit.score?.mean ?? hit.key,
    power: hit.power,
  };
}

/**
 * Compares previous best deck vs new best deck for changed-deck highlighting.
 */
export function computeDeckDiff(
  previous: DeckSnapshot | null,
  next: DeckSnapshot | null,
  reason: ChangeReason
): DeckDiff | null {
  if (!previous || !next) return null;

  const leaderChanged = previous.leader !== next.leader;

  // Compare physical seat-by-seat (slot 0 = center leader, slots 1..4 = left1, left2, right1, right2)
  const memberChanges: { slot: number; prev: string | null; next: string }[] = [];
  const snapChanges: { slot: number; prev: string | null; next: string | null }[] = [];

  for (let i = 0; i < next.members.length; i++) {
    const nextM = next.members[i];
    const nextS = next.snaps[i] ?? null;
    const prevM = previous.members[i] ?? null;
    const prevS = previous.snaps[i] ?? null;

    if (prevM !== nextM) {
      memberChanges.push({ slot: i, prev: prevM, next: nextM });
    }
    if (prevS !== nextS) {
      snapChanges.push({ slot: i, prev: prevS, next: nextS });
    }
  }

  const changed = leaderChanged || memberChanges.length > 0 || snapChanges.length > 0;

  if (!changed) return null;

  return {
    changed: true,
    leaderChanged,
    memberChanges,
    snapChanges,
    scoreDelta: next.score - previous.score,
    powerDelta: next.power - previous.power,
    reason,
    previous,
    detectedAt: Date.now(),
    acknowledged: false,
  };
}

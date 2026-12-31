export type ServerId = 'intl' | 'jp';
export type MissionCode = 1 | 2 | 3; // 1=COMBO, 2=LUCK, 3=JUST
export type MissionKey = 'just' | 'combo' | 'luck';
export type BandId = 1 | 2 | 3 | 4 | 5;
export type RuleId = `${BandId}:${MissionKey}`;

export const BAND_IDS: BandId[] = [1, 2, 3, 4, 5];
export const MISSION_ORDER: { key: MissionKey; code: MissionCode; label: string; color: string }[] = [
  { key: 'just', code: 3, label: 'JUST', color: '#f59e0b' },
  { key: 'combo', code: 1, label: 'COMBO', color: '#38bdf8' },
  { key: 'luck', code: 2, label: 'LUCK', color: '#a855f7' },
];

export const MUSIC_TYPE_META: Record<number, { label: string; short: string; color: string }> = {
  99: { label: 'ALL (전속성)', short: 'ALL', color: '#e2e8f0' },
  1: { label: 'RED (레드)', short: 'RED', color: '#ef4444' },
  2: { label: 'BLUE (블루)', short: 'BLUE', color: '#3b82f6' },
  3: { label: 'GREEN (그린)', short: 'GREEN', color: '#22c55e' },
  4: { label: 'YELLOW (옐로우)', short: 'YELLOW', color: '#eab308' },
  5: { label: 'PURPLE (퍼플)', short: 'PURPLE', color: '#a855f7' },
};

// Matches Haneoka's canonical rarity order: R(2) < SR(3) < EX(10) < BD(20) < SSR(4)
export const RARITY_META: Record<
  number,
  { label: string; rank: number; color: string; bg: string; border: string }
> = {
  4: {
    label: 'SSR',
    rank: 5,
    color: '#fbbf24',
    bg: 'rgba(251, 191, 36, 0.14)',
    border: 'rgba(251, 191, 36, 0.42)',
  },
  20: {
    label: 'BD',
    rank: 4,
    color: '#f472b6',
    bg: 'rgba(244, 114, 182, 0.14)',
    border: 'rgba(244, 114, 182, 0.42)',
  },
  10: {
    label: 'EX',
    rank: 3,
    color: '#2dd4bf',
    bg: 'rgba(45, 212, 191, 0.14)',
    border: 'rgba(45, 212, 191, 0.42)',
  },
  3: {
    label: 'SR',
    rank: 2,
    color: '#c084fc',
    bg: 'rgba(192, 132, 252, 0.14)',
    border: 'rgba(192, 132, 252, 0.42)',
  },
  2: {
    label: 'R',
    rank: 1,
    color: '#cbd5e1',
    bg: 'rgba(148, 163, 184, 0.14)',
    border: 'rgba(148, 163, 184, 0.35)',
  },
};

export function getRarityRank(rarity: number | null | undefined): number {
  if (typeof rarity !== 'number') return 0;
  return RARITY_META[rarity]?.rank ?? 0;
}

export function getRarityLabel(rarity: number | null | undefined): string {
  if (typeof rarity !== 'number') return '—';
  return RARITY_META[rarity]?.label ?? `★${rarity}`;
}

// ===== Haneoka Box / Team Data Types =====
export interface BoxMember {
  key: string; // e.g. "m53"
  cardId: number;
  level: number | null;
  awake: number | null;
  rank: number | null;
  liveSkillLevel: number | null;
  gekisoSkillLevel: number | null;
}

export interface BoxSnap {
  key: string; // e.g. "s54"
  cardId: number;
  level: number | null;
  rank: number | null;
}

export interface PlayerBonuses {
  characterRanks: Record<string, number>;
  characterTotalRank: number | null;
  bandItems: Record<string, number>;
  vipRank: number | null;
  characterMemory: Record<string, number>;
  musicMemory: Record<string, number>;
}

export interface SavedTeam {
  id: string;
  name: string;
  members: number[];
  snaps: (number | null)[];
  leader: number | null;
}

export interface TeamDataSnapshot {
  server: ServerId;
  revision: number;
  members: BoxMember[];
  snaps: BoxSnap[];
  player: PlayerBonuses;
  teams: SavedTeam[];
  fetchedAt: number;
}

export interface BoxChangeEntry {
  key: string;
  value: string | number | boolean | null;
}

// ===== Per-Rule Arena Settings (100% Haneoka Arena Parity + Snap-Count JUST UX) =====
export type ArenaObjectiveMode = 'score' | 'sections' | 'battle';
export type JustWindowMode = 'off' | 'partial' | 'steady';
export type JustWindowUnit = 'snaps' | 'percent' | 'ms';
export type BattleSource = 'tiers' | 'custom';
export type BattleSort = 'mean' | 'wins' | 'safe' | 'swing';

export interface SkillRoleConstraint {
  mission: MissionCode;
  category: string;
  minCount: number;
}

export interface RuleSettings {
  // Primary mode: Total Score vs GEKISO Sections vs Battle Simulation
  mode: ArenaObjectiveMode;

  // Score mode settings
  ranks: [number, number, number]; // default [1, 1, 1]

  // Sections mode settings
  prioritySection: 0 | 1 | 2 | 3; // 0 = all three sections
  maxBaseLossPercent: number; // default 3

  // Battle simulation settings
  battleSource: BattleSource; // 'tiers' | 'custom'
  battleLimit: boolean; // limit base score loss
  battleLossPercent: number; // default 3
  battleSort: BattleSort; // 'mean' | 'wins' | 'safe' | 'swing'
  battleCustomOpponentIds: string[]; // up to 4 saved team IDs (or custom)
  battleRanks: [number, number, number]; // reference team assumed ranks, default [1, 1, 1]

  // Team requirements
  // JUST window (enhanced with 'snaps' unit!)
  justWindowMode: JustWindowMode;
  justWindowUnit: JustWindowUnit;
  justWindowSnapCount: number; // 0..5 (auto-computed to +% using owned snaps + band bonus)
  justWindowPercent: number; // +%
  justWindowMs: number; // ±ms
  justCoveragePercent: number; // 0..100 for partial
  justDurationSeconds: number; // >=0 for partial
  justContinuousSeconds: number; // >=0 for partial

  // COMBO minimum opening bonus
  minComboBonus: number; // default 1 (1 = unlimited)

  // GEKISO skill members minimum [COMBO, LUCK(legacy), JUST]
  minMissionMembers: [number, number, number];
  // LUCK-specific minimum members (excludes 11003 LIFE-bonus gauge from count, keeps in search!)
  minLuckGaugeMembers: number; // 11001 gauge UP minimum
  minLuckPtMembers: number; // 11002 direct LUCK pt minimum

  // Advanced skill roles (optional raw Haneoka skillRoles)
  skillRoles: Record<string, unknown> | null;

  // Play judgements
  playMode: 'ap' | 'custom';
  greatPercent: number; // 0..40
  missEvery: number; // 0 = none
  justPercent: number; // 0..100 (default 100)

  // Random sampling (LUCK / sections / battle)
  samplingMode: 'auto' | 'manual';
  seeds: number; // manual sample count (0 = exact DP for score)

  // Card constraints
  scope: 'box' | 'theoretical';
  leader: string | null; // e.g. "m53"
  requiredMembers: string[];
  excludedMembers: string[];
  requiredSnaps: string[];
  excludedSnaps: string[];
  bindings: [string, string | null][]; // [memberKey, snapKey | null]
  noSnaps: boolean;

  // Search engine options
  unknownPolicy: 'max' | 'min';
  timeLimitMs: number | null; // default null (proven) or ms
  k: number; // default 1 (fast exact proof), user can pick 1..5
  chartWeights: Record<string, number>; // optional per-chart weight override

  // Stage-2 automatic hybrid gekiso sweep (count/LUCK B-plan + arenaCandidates + adaptive tighterLossProof sections -> Pareto)
  autoSweep: boolean; // default true
  sweepSectionMaxLossPercent: number; // default JUST=25, COMBO=25, LUCK=25 (0 = skip sections)
  /** @deprecated Legacy multi-cap array kept optional for automatic migration */
  sweepSectionLossPercents?: number[];
}

// ===== Engine Result & Diff Types =====
export interface SongRef {
  songId: number;
  difficulty: number;
}

export interface GekisoHitScore {
  mean: number;
  min?: number;
  max?: number;
  orders?: number[];
}

export interface EngineHit {
  song: SongRef | null;
  members: string[]; // index 0 = leader
  snaps: (string | null)[];
  power: number;
  slotPowers?: number[];
  key: number;
  score?: GekisoHitScore | null;
  comboBonus?: number | null;
  justWindow?: {
    steadyMs?: number;
    minMs?: number;
    maxMs?: number;
    coverage?: number;
  } | null;
  sectionSummary?: unknown;
  sectionPerformance?: unknown;
  gekiso?: unknown;
  aggregate?: {
    kind: string;
    songs: SongRef[];
  };
}

export interface BattleSceneStats {
  tier: string;
  mean: number;
  baseMean: number;
  wins: [number, number, number];
  metrics: [number, number, number];
  leaderLoss: number;
  allWin: number;
}

export interface BattleRow {
  team: {
    leader: string;
    members: string[];
    snaps: (string | null)[];
    origin?: string;
    power?: number;
  };
  key: string;
  index: number;
  scenes: BattleSceneStats[];
  wins: [number, number, number];
  mean: number;
  swing: number;
  denied: number;
  base: number;
  first: number;
  sweep: number;
  gap: number;
}

export type ChangeReason = 'settings' | 'sync' | 'box-edit' | 'attribute' | 'initial';

export interface DeckSnapshot {
  leader: string;
  members: string[];
  snaps: (string | null)[];
  score: number;
  power: number;
  battleMeta?: {
    mean: number;
    first: number;
    gap: number;
    sweep: number;
    sort: BattleSort;
  };
}

export interface DeckDiff {
  changed: boolean;
  leaderChanged: boolean;
  memberChanges: { slot: number; prev: string | null; next: string }[];
  snapChanges: { slot: number; prev: string | null; next: string | null }[];
  scoreDelta: number;
  powerDelta: number;
  reason: ChangeReason;
  previous: DeckSnapshot;
  detectedAt: number;
  acknowledged: boolean;
}

export interface SweepLuckDetail {
  gaugeCount: number; // 11001 gauge UP count
  ptCount: number; // 11002 direct LUCK pt count
  lifeGaugeCount: number; // 11003 LIFE bonus gauge (NOT counted as LUCK!)
  powerIndex: number; // G * M contribution estimate
}

export type RankReversalTier = 'base' | '3to2' | '2to1' | '3to1' | '4to1' | 'impossible';

export interface GekisoRankCutoffs {
  /** Absolute total-score loss % thresholds relative to Base #1 deck */
  loss3to2: number;
  loss2to1: number;
  loss3to1: number;
  loss4to1: number;
  /** Corresponding absolute score thresholds for xMode='score' */
  score3to2: number;
  score2to1: number;
  score3to1: number;
  score4to1: number;
}

export interface JustSnapTierInfo {
  snapCount: number; // 0 (fallback when 0 steady snaps owned or noSnaps) or 1..5
  percent: number; // e.g. 0, 300, 600, 800
  minimumMs: number; // e.g. 2, 8, 14, 18
}

export interface SweepDeckEntry {
  id: string;
  label: string;
  sources: string[];
  kind: 'base' | 'zero-base' | 'snap-base' | 'count' | 'luck-gp' | 'sections' | 'candidates';
  /** JUST steady snap-count layer metadata (present on JUST rules) */
  justSnapCount?: number;
  justWindowPercent?: number;
  justWindowMs?: number;
  /** Structured intent metadata from the highest-priority merged source */
  intentCount?: number;
  intentLuckGP?: { g: number; p: number };
  intentSectionCap?: number;
  members: string[]; // slot 0 = leader
  snaps: (string | null)[];
  power: number;
  slotPowers?: number[];
  score: number;
  scoreDelta: number;
  scoreLossPercent: number;
  /** Non-bonus raw live score mean (so score(rank) = baseScoreMean + bonusRate(rank) * gekisoRawSum) */
  baseScoreMean?: number;
  /** Sum of 1st+2nd+3rd GEKISO section raw scores (before ranking bonus multiplier) */
  gekisoRawSum?: number;
  /** Uniform all-section total scores for [1st, 2nd, 3rd, 4th/5th] */
  rankScores?: [number, number, number, number];
  /** Easiest uniform rank-reversal condition vs Base #1 deck */
  rankTier?: RankReversalTier;
  /** Reason this deck was excluded from Pareto (only set when pareto === false) */
  nonParetoReason?: 'dominated' | 'unreachable';
  sectionMetric: number; // real WASM section metric average (JUST count / COMBO / LUCK pt)
  sectionMetrics?: [number, number, number];
  sectionMetricGainPercent: number;
  missionCount: number; // JUST/COMBO count; for LUCK = gaugeCount + ptCount (excludes 11003)
  luckDetail?: SweepLuckDetail;
  proven: boolean;
  pareto: boolean;
}

export interface DeckSelectionIntent {
  kind: 'snap-base' | 'count' | 'luck-gp' | 'sections' | 'candidates';
  justSnapCount?: number;
  targetCount?: number;
  targetLuckGP?: { g: number; p: number };
  /** Actual scoreLossPercent accepted at adoption time (used for sections ceiling & drift check) */
  targetLossPercent: number;
}

export type DeckSelectionResolutionStatus =
  | 'manual'
  | 'kept'
  | 'intent-matched'
  | 'upgraded'
  | 'fallback-base';

export interface DeckSelectionResolution {
  status: DeckSelectionResolutionStatus;
  note: string;
  previousDeckId?: string;
  previousDeckStillOnPareto?: boolean;
  previousDeckEval?: {
    score: number;
    sectionMetric: number;
    scoreLossPercent: number;
  };
  dominatorIds?: string[];
  baseIsDominator?: boolean;
  needsReview?: boolean;
  resolvedAt: number;
}

export interface DeckSelection {
  deckId: string; // anchor: deckCanonicalId(members, snaps); JUST n>anchor: s{n}:{canonId}
  label: string;
  kind: 'snap-base' | 'count' | 'luck-gp' | 'sections' | 'candidates';
  intent: DeckSelectionIntent;
  snapshot: DeckSnapshot & {
    justSnapCount?: number;
    justWindowPercent?: number;
    justWindowMs?: number;
    sectionMetric?: number;
    sectionMetrics?: [number, number, number];
    scoreLossPercent?: number;
    sectionMetricGainPercent?: number;
    missionCount?: number;
    luckDetail?: SweepLuckDetail;
    slotPowers?: number[];
  };
  selectedAt: number;
  resolution?: DeckSelectionResolution;
}

export interface GrowthImpactMetrics {
  baselineScore: number;
  baselineSectionMetric: number;
  upgradedScore: number;
  upgradedSectionMetric: number;
  scoreDelta: number;
  scoreGainPercent: number;
  sectionDelta: number;
  sectionGainPercent: number;
}

export interface ParetoFrontierPoint {
  score: number;
  sectionMetric: number;
  /** Score loss % relative to current rule's base #1 score (negative = exceeds current base!) */
  scoreLossPercent: number;
  label?: string;
  originDeckId?: string;
  originLabel?: string;
  originScore?: number;
  originSectionMetric?: number;
  replacedKey?: string | null;
  isNewOrImproved?: boolean;
}

export interface ParetoImprovementDetail {
  kind: 'upgrade' | 'new-point';
  targetDeckId?: string;
  targetLabel?: string;
  replacedKey?: string | null;
  score: number;
  sectionMetric: number;
  scoreLossPercent: number;
  scoreDelta: number;
  scoreGainPercent: number;
  sectionDelta: number;
  sectionGainPercent: number;
}

export interface PotentialMemberAnalysis {
  memberKey: string;
  cardId: number;
  inCurrentPareto: boolean;
  inVirtualPareto: boolean;
  improvedFrontier: ParetoFrontierPoint[];
  improvements: ParetoImprovementDetail[];
  improvedDeckCount: number;
  newFrontierPointCount: number;
  maxScoreDelta: number;
  maxScoreGainPercent: number;
  maxSectionDelta: number;
  maxSectionGainPercent: number;
  paretoGainScore: number;
}

export interface DeckPrecomputedGrowth {
  baselineScore: number;
  baselineSectionMetric: number;
  byMember: Record<string, GrowthImpactMetrics>;
  allMaxed: GrowthImpactMetrics | null;
}

export interface RuleGrowthAnalysis {
  /** JUST snap-count layer this Stage-3 analysis was evaluated under (undefined for non-JUST / legacy) */
  justSnapCount?: number;
  perParetoDeck: Record<string, DeckPrecomputedGrowth>;
  virtualCeiling: ParetoFrontierPoint[];
  potentialMembers: PotentialMemberAnalysis[];
  scannedUnmaxedCount: number;
  elapsedMs: number;
}

export interface RuleResult {
  ruleId: RuleId;
  bandId: BandId;
  mission: MissionKey;
  musicType: number;
  inputHash: string;
  engineVersion: string;
  releaseId: string;
  status: 'idle' | 'queued' | 'running' | 'done' | 'error';
  stageText?: string;
  proven: boolean;
  stopReason?: string;
  elapsedMs: number;
  hits: EngineHit[];
  battleRows?: BattleRow[];
  appliedJustWindowMs?: number;
  /** Steady JUST snap-count tiers explored for this rule (1장..N장, or 0장 fallback) */
  justSnapTiers?: JustSnapTierInfo[];
  baseSectionMetric?: number;
  baseSectionMetrics?: [number, number, number];
  sweepStatus?: 'idle' | 'running' | 'done' | 'error';
  sweepStageText?: string;
  sweepEntries?: SweepDeckEntry[];
  sweepElapsedMs?: number;
  /** Absolute rank-reversal cutoff lines derived from Base #1 deck */
  rankCutoffs?: GekisoRankCutoffs;
  /** Stage-3 low-priority member growth & Pareto improvement potential analysis */
  growthStatus?: 'idle' | 'running' | 'done' | 'error';
  growthStageText?: string;
  growthAnalysis?: RuleGrowthAnalysis;
  /** Optional non-base Pareto deck adopted as the active main deck (null/undefined = base #1) */
  selectedDeck?: DeckSelection | null;
  /** Timestamp of latest manual adoption / revert (used for cloud sync merge) */
  selectedDeckUpdatedAt?: number;
  /** Resolution info from latest recalculation (persists even when transitioned back to base #1) */
  selectionResolution?: DeckSelectionResolution | null;
  computedAt: number;
  error?: string;
  diff?: DeckDiff | null;
}

// ===== Haneoka Catalog Subset Types =====
export interface CatalogMember {
  id: number;
  characterId: number;
  bandId: number;
  rarity: number;
  attribute: number;
  name: string[];
  image: string;
  statMax: { performance: number; technique: number; visual: number };
  levelGroup: number;
  trainingGroup: number;
  awakeningGroup: number;
  levelLimits?: Record<string, number>;
  leaderSkillId: number;
  liveSkillId: number;
  gekisoSkillId: number;
  bestMusicTagIds?: number[];
}

export interface CatalogSnap {
  id: number;
  characterIds: number[];
  bandIds?: number[];
  rarity: number;
  attribute: number;
  name: string[];
  characterDescription?: string[];
  image: string;
  statMax: { performance: number; technique: number; visual: number };
  levelGroup: number;
  awakeningGroup: number;
  supportSkillIds: number[];
  gekisoSupportSkillIds: number[];
}

export interface CatalogBand {
  bandId: number;
  bandName: string[];
  color: string;
  icon: string;
  logo: string;
}

export interface CatalogSong {
  musicId: number;
  bandId: number;
  bandIds?: number[];
  musicType: number;
  title?: string[];
  name?: string[];
  bestMusicTagIds?: number[];
  liveScoreRankGroup?: number;
  difficulty: {
    difficulty: number;
    scoreId: number;
    playLevel: number;
    displayLevel?: string;
    noteCount: number;
    file: string;
  }[];
  gekisou?: unknown;
}

export interface ArenaRegulation {
  id: number;
  leagueId: number;
  musicType: number;
  missions: [number, number, number];
  startAt: number;
  endAt: number;
}

export interface ArenaCatalog {
  identity: { server: string };
  timeZone: string;
  seasons: { id: number; startAt: number; endAt: number }[];
  leagues: { id: number; bandId: number; startAt: number }[];
  regulations: ArenaRegulation[];
}

export interface HaneokaCatalog {
  schema: string;
  identity: { server: string; releaseId: string; sourceId: string };
  arena: Record<string, ArenaCatalog>;
  bands: Record<string, CatalogBand>;
  characters: Record<
    string,
    {
      characterId?: number;
      id?: number;
      bandId: number;
      characterName?: string[];
      name?: string[];
      displayOrder?: number;
      faceImage?: string;
      thumbnailImage?: string;
      colorCode?: string;
      [k: string]: unknown;
    }
  >;
  members: Record<string, CatalogMember>;
  snapshots: Record<string, CatalogSnap>;
  songs: Record<string, CatalogSong>;
  bandItems: Record<
    string,
    { bandItemId: number; bandId: number; displayOrder?: number; name?: string[]; effects: unknown[] }
  >;
  events: Record<string, unknown>;
  skills: {
    leader?: Record<string, { effects: unknown[]; categories?: unknown[] }>;
    live?: Record<string, { effects: unknown[]; categories?: unknown[] }>;
    gekiso?: Record<string, { gekisouMissionType?: number; categories?: unknown[]; effects: unknown[] }>;
    support?: Record<string, { effects: unknown[] }>;
    gekisoSupport?: Record<string, { gekisouMissionType?: number; categories?: unknown[]; effects: unknown[] }>;
  };
  skillReference: {
    conditionSets: { group: number; conditionIds: number[] }[];
    conditions: {
      id: number;
      conditionType: number;
      conditionTargetIDs: number[];
      conditionValues: number[];
      isPositive: boolean;
    }[];
    cumulativeConditions: unknown[];
    targets: {
      id: number;
      bandID?: number;
      bandId?: number;
      cardType?: number;
      characterID?: number;
      characterId?: number;
      tagID?: number;
      tagId?: number;
      gekisouMissionType?: number;
      liveMusicType?: number;
      liveSkillCategories?: number[];
      gekisouSkillCategories?: number[];
      name?: string[];
    }[];
    effectSettings: { id: number; skillEffectType: number; phase: number; name: string[] }[];
  };
  progression: {
    characterRanks: unknown[];
    characterTotalRanks: unknown[];
    memberCardLevels: unknown[];
    supportCardLevels: unknown[];
    memberCardRanks: {
      group: number;
      rank: number;
      leaderSkillLevel: number;
      musicTypeBonusRate: number;
      musicTagBonusRate: number;
      performanceRate: number;
      technicRate: number;
      visualRate: number;
    }[];
    supportCardRanks: {
      group: number;
      rank: number;
      limitLevel: number;
      cardTypeLinkBonusRate: number;
      supportSkill01Level: number;
      supportSkill02Level: number;
      gekisouSupportSkill01Level: number;
      gekisouSupportSkill02Level: number;
    }[];
    memberCardLevelLimits: { rarity: number; awakeCount: number; limitLevel: number }[];
    memberCardAwake: { group: number; awakeCount: number; performanceValue?: number; technicValue?: number; visualValue?: number; [k: string]: unknown }[];
  };
  liveTools: {
    judgementTiming: {
      assistLevel: number;
      noteJudgementType: number;
      noteSimulateJudgement: number;
      beforeMs: number;
      afterMs: number;
    }[];
    gekisouRankingScoreBonuses?: {
      id?: number;
      missionPattern?: number;
      count?: number;
      rank?: number;
      scoreBonusPercent?: number;
      raw?: Record<string, unknown>;
    }[];
    [k: string]: unknown;
  };
  runtimeRules: unknown;
  [k: string]: unknown;
}

import type { BoxMember, CatalogMember, CatalogSnap, HaneokaCatalog } from '../types';

export type MemberGrowthField = 'awake' | 'level' | 'liveSkillLevel' | 'gekisoSkillLevel';

export interface MemberGrowthFieldStatus {
  field: MemberGrowthField;
  label: string;
  current: number | null;
  max: number;
  isMax: boolean;
}

export interface MemberGrowthStatus {
  /** True when 특훈(awake) + 레벨(level) + 라이브Sk + 격주Sk are all MAX (각성 rank excluded!) */
  isFullGrowth: boolean;
  fields: MemberGrowthFieldStatus[];
  incompleteFields: MemberGrowthFieldStatus[];
  maxValues: {
    awake: number;
    level: number;
    liveSkillLevel: number;
    gekisoSkillLevel: number;
  };
}

/**
 * Evaluates a member card's growth status under the canonical full-growth rule:
 * 특훈(awake) + 레벨(level) + 라이브 스킬 + 격주 스킬 = MAX (각성 rank excluded).
 */
export function getMemberGrowthStatus(
  owned: BoxMember,
  bounds: MemberProgressionBounds
): MemberGrowthStatus {
  const maxValues = {
    awake: bounds.maxAwake,
    level: bounds.maxLevelAtMaxAwake,
    liveSkillLevel: bounds.maxLiveSkill,
    gekisoSkillLevel: bounds.maxGekisoSkill,
  };
  const fields: MemberGrowthFieldStatus[] = [
    {
      field: 'awake',
      label: '특훈',
      current: owned.awake,
      max: maxValues.awake,
      isMax: owned.awake === maxValues.awake,
    },
    {
      field: 'level',
      label: '레벨',
      current: owned.level,
      max: maxValues.level,
      isMax: owned.level === maxValues.level,
    },
    {
      field: 'liveSkillLevel',
      label: '라이브Sk',
      current: owned.liveSkillLevel,
      max: maxValues.liveSkillLevel,
      isMax: owned.liveSkillLevel === maxValues.liveSkillLevel,
    },
    {
      field: 'gekisoSkillLevel',
      label: '격주Sk',
      current: owned.gekisoSkillLevel,
      max: maxValues.gekisoSkillLevel,
      isMax: owned.gekisoSkillLevel === maxValues.gekisoSkillLevel,
    },
  ];
  const incompleteFields = fields.filter((f) => !f.isMax);
  return {
    isFullGrowth: incompleteFields.length === 0,
    fields,
    incompleteFields,
    maxValues,
  };
}

/**
 * Returns a copy of `owned` with 특훈·레벨·라이브Sk·격주Sk set to MAX,
 * explicitly preserving current 각성(rank).
 */
export function applyMemberFullGrowth(
  owned: BoxMember,
  bounds: MemberProgressionBounds
): BoxMember {
  return {
    ...owned,
    awake: bounds.maxAwake,
    level: bounds.maxLevelAtMaxAwake,
    liveSkillLevel: bounds.maxLiveSkill,
    gekisoSkillLevel: bounds.maxGekisoSkill,
  };
}

export interface MemberProgressionBounds {
  minAwake: number;
  maxAwake: number;
  minRank: number;
  maxRank: number;
  maxLiveSkill: number;
  maxGekisoSkill: number;
  maxLevelAtMaxAwake: number;
  getLevelMaxForAwake: (awake: number | null) => number;
}

export interface SnapProgressionBounds {
  minRank: number;
  maxRank: number;
  maxLevelAtMaxRank: number;
  getLevelMaxForRank: (rank: number | null) => number;
}

export interface CatalogProgressionLookup {
  getMemberBounds: (card: CatalogMember) => MemberProgressionBounds;
  getSnapBounds: (card: CatalogSnap) => SnapProgressionBounds;
  getBandItemMaxLevel: (bandItemId: number) => number | null;
  maxCharacterRank: number;
  getMemberMissionType: (card: CatalogMember) => number;
  getSnapMissionTypes: (card: CatalogSnap) => number[];
  getSnapBandIds: (card: CatalogSnap) => number[];
}

function extractMaxEffectLevel(effects: unknown[] | undefined): number {
  if (!effects || !effects.length) return 0;
  let mx = 0;
  for (const e of effects) {
    const lv = Array.isArray(e)
      ? Number(e[1] ?? 0)
      : Number(
          (e as { level?: number; raw?: { _level?: number } }).level ??
            (e as { raw?: { _level?: number } }).raw?._level ??
            0
        );
    if (Number.isFinite(lv) && lv > mx) mx = lv;
  }
  return mx;
}

/**
 * Builds memoizable O(1) progression & metadata lookup tables from Haneoka catalog.
 * Ensures MAX buttons and level caps match Haneoka's exact master tables:
 * - Member max level depends on current 특훈 (awake)
 * - Snap max level depends on current 각성 (rank)
 * - Skill & band item max levels come from their effect tables
 */
export function buildProgressionLookup(catalog: HaneokaCatalog): CatalogProgressionLookup {
  // Member awake counts per trainingGroup
  const awakeCountsByGroup = new Map<number, number[]>();
  for (const row of catalog.progression?.memberCardAwake || []) {
    const g = Number(row.group);
    const v = Number(row.awakeCount);
    if (!Number.isFinite(g) || !Number.isFinite(v)) continue;
    const arr = awakeCountsByGroup.get(g) ?? [];
    arr.push(v);
    awakeCountsByGroup.set(g, arr);
  }

  // Member level limits per (rarity, awakeCount)
  const memberLimitByRarity = new Map<number, Map<number, number>>();
  for (const row of catalog.progression?.memberCardLevelLimits || []) {
    const r = Number(row.rarity);
    const a = Number(row.awakeCount);
    const lim = Number(row.limitLevel);
    if (!Number.isFinite(r) || !Number.isFinite(a) || !Number.isFinite(lim)) continue;
    let map = memberLimitByRarity.get(r);
    if (!map) {
      map = new Map<number, number>();
      memberLimitByRarity.set(r, map);
    }
    map.set(a, lim);
  }

  // Member ranks per awakeningGroup
  const memberRanksByGroup = new Map<number, number[]>();
  for (const row of catalog.progression?.memberCardRanks || []) {
    const g = Number(row.group);
    const rk = Number(row.rank);
    if (!Number.isFinite(g) || !Number.isFinite(rk)) continue;
    const arr = memberRanksByGroup.get(g) ?? [];
    arr.push(rk);
    memberRanksByGroup.set(g, arr);
  }

  // Snap ranks & level limits per awakeningGroup
  const snapRanksByGroup = new Map<number, Map<number, number>>();
  for (const row of catalog.progression?.supportCardRanks || []) {
    const g = Number(row.group);
    const rk = Number(row.rank);
    const lim = Number(row.limitLevel);
    if (!Number.isFinite(g) || !Number.isFinite(rk)) continue;
    let map = snapRanksByGroup.get(g);
    if (!map) {
      map = new Map<number, number>();
      snapRanksByGroup.set(g, map);
    }
    if (Number.isFinite(lim) && lim > 0) {
      map.set(rk, lim);
    } else if (!map.has(rk)) {
      map.set(rk, 40);
    }
  }

  // Band item max levels from effects
  const bandItemMaxMap = new Map<number, number>();
  for (const bi of Object.values(catalog.bandItems || {})) {
    const mx = extractMaxEffectLevel(bi.effects);
    if (mx > 0) bandItemMaxMap.set(bi.bandItemId, mx);
  }

  // Character rank max from progression table
  let maxCharacterRank = 0;
  for (const raw of catalog.progression?.characterRanks || []) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const inner = r.raw && typeof r.raw === 'object' ? (r.raw as Record<string, unknown>) : r;
    const val = Number(
      r.rank ?? r.characterRank ?? r.level ?? inner._rank ?? inner._characterRank ?? 0
    );
    if (Number.isFinite(val) && val > maxCharacterRank) maxCharacterRank = val;
  }
  if (maxCharacterRank <= 0) maxCharacterRank = 200;

  // Character -> Band mapping for Snap band filtering
  const charBandMap = new Map<number, number>();
  for (const [k, ch] of Object.entries(catalog.characters || {})) {
    const cid = Number(ch.characterId ?? ch.id ?? k);
    if (Number.isFinite(cid) && Number.isFinite(ch.bandId)) {
      charBandMap.set(cid, Number(ch.bandId));
    }
  }

  const memberBoundsCache = new Map<number, MemberProgressionBounds>();
  const snapBoundsCache = new Map<number, SnapProgressionBounds>();

  const getMemberBounds = (card: CatalogMember): MemberProgressionBounds => {
    const cached = memberBoundsCache.get(card.id);
    if (cached) return cached;

    const cardLevelMap = new Map<number, number>();
    if (card.levelLimits) {
      for (const [k, v] of Object.entries(card.levelLimits)) {
        const ak = Number(k);
        const lv = Number(v);
        if (Number.isFinite(ak) && Number.isFinite(lv) && lv > 0) {
          cardLevelMap.set(ak, lv);
        }
      }
    }
    const rarityLevelMap = memberLimitByRarity.get(card.rarity);
    const effectiveLevelMap = cardLevelMap.size > 0 ? cardLevelMap : rarityLevelMap;

    const groupAwakes = awakeCountsByGroup.get(card.trainingGroup) ?? [];
    const limitAwakes = effectiveLevelMap ? [...effectiveLevelMap.keys()] : [];
    const allAwakes = [...new Set([...groupAwakes, ...limitAwakes])];

    const minAwake = allAwakes.length ? Math.min(...allAwakes) : 1;
    const maxAwake = groupAwakes.length
      ? Math.max(...groupAwakes)
      : allAwakes.length
      ? Math.max(...allAwakes)
      : 5;

    const ranks = memberRanksByGroup.get(card.awakeningGroup) ?? [];
    const minRank = ranks.length ? Math.min(...ranks) : 1;
    const maxRank = ranks.length ? Math.max(...ranks) : 5;

    const maxLiveSkill = extractMaxEffectLevel(catalog.skills?.live?.[String(card.liveSkillId)]?.effects) || 5;
    const maxGekisoSkill = extractMaxEffectLevel(catalog.skills?.gekiso?.[String(card.gekisoSkillId)]?.effects) || 5;

    const sortedLimits = effectiveLevelMap
      ? [...effectiveLevelMap.entries()].sort((a, b) => a[0] - b[0])
      : [];

    const lookupLevelLimit = (awakeVal: number): number => {
      const direct = cardLevelMap.get(awakeVal) ?? rarityLevelMap?.get(awakeVal);
      if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return direct;
      if (sortedLimits.length) {
        let chosen = sortedLimits[0][1];
        for (const [ak, lv] of sortedLimits) {
          if (ak <= awakeVal) chosen = lv;
        }
        return chosen;
      }
      return 60;
    };

    const maxLevelAtMaxAwake = lookupLevelLimit(maxAwake);
    const getLevelMaxForAwake = (awake: number | null): number => {
      const effAwake = awake ?? minAwake;
      return lookupLevelLimit(effAwake);
    };

    const bounds: MemberProgressionBounds = {
      minAwake,
      maxAwake,
      minRank,
      maxRank,
      maxLiveSkill,
      maxGekisoSkill,
      maxLevelAtMaxAwake,
      getLevelMaxForAwake,
    };
    memberBoundsCache.set(card.id, bounds);
    return bounds;
  };

  const getSnapBounds = (card: CatalogSnap): SnapProgressionBounds => {
    const cached = snapBoundsCache.get(card.id);
    if (cached) return cached;

    const rankLimitMap = snapRanksByGroup.get(card.awakeningGroup);
    const rankEntries = rankLimitMap ? [...rankLimitMap.entries()].sort((a, b) => a[0] - b[0]) : [];
    const minRank = rankEntries.length ? rankEntries[0][0] : 1;
    const maxRank = rankEntries.length ? rankEntries[rankEntries.length - 1][0] : 5;

    const lookupLevelLimit = (rankVal: number): number => {
      const direct = rankLimitMap?.get(rankVal);
      if (typeof direct === 'number' && Number.isFinite(direct) && direct > 0) return direct;
      if (rankEntries.length) {
        let chosen = rankEntries[0][1];
        for (const [rk, lv] of rankEntries) {
          if (rk <= rankVal) chosen = lv;
        }
        return chosen;
      }
      return 40;
    };

    const maxLevelAtMaxRank = lookupLevelLimit(maxRank);
    const getLevelMaxForRank = (rank: number | null): number => {
      const effRank = rank ?? minRank;
      return lookupLevelLimit(effRank);
    };

    const bounds: SnapProgressionBounds = {
      minRank,
      maxRank,
      maxLevelAtMaxRank,
      getLevelMaxForRank,
    };
    snapBoundsCache.set(card.id, bounds);
    return bounds;
  };

  const getMemberMissionType = (card: CatalogMember): number => {
    const gsk = catalog.skills?.gekiso?.[String(card.gekisoSkillId)];
    return Number(gsk?.gekisouMissionType ?? 0);
  };

  const getSnapMissionTypes = (card: CatalogSnap): number[] => {
    const set = new Set<number>();
    for (const skId of card.gekisoSupportSkillIds || []) {
      const sk = catalog.skills?.gekisoSupport?.[String(skId)];
      const mt = Number(sk?.gekisouMissionType ?? 0);
      if (mt > 0) set.add(mt);
    }
    return [...set];
  };

  const getSnapBandIds = (card: CatalogSnap): number[] => {
    const set = new Set<number>();
    for (const b of card.bandIds || []) {
      if (Number(b) > 0) set.add(Number(b));
    }
    for (const cid of card.characterIds || []) {
      const b = charBandMap.get(Number(cid));
      if (b && b > 0) set.add(b);
    }
    return [...set];
  };

  return {
    getMemberBounds,
    getSnapBounds,
    getBandItemMaxLevel: (bandItemId: number) => bandItemMaxMap.get(bandItemId) ?? null,
    maxCharacterRank,
    getMemberMissionType,
    getSnapMissionTypes,
    getSnapBandIds,
  };
}

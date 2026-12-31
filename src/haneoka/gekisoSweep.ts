import type {
  BandId,
  BoxMember,
  CatalogMember,
  DeckSelection,
  DeckSelectionIntent,
  DeckSelectionResolution,
  GekisoRankCutoffs,
  HaneokaCatalog,
  MissionKey,
  RankReversalTier,
  RuleSettings,
  SweepDeckEntry,
  SweepLuckDetail,
} from '../types';
import { pickLocalized } from './api';
import { missionKeyToCode } from './defaults';

export type LuckSkillRole = 'none' | 'gauge' | 'pt' | 'lifeGauge';

export interface RuleMissionCaps {
  /** Distinct eligible characters matching this rule's active mission under current card constraints */
  eligibleCharCount: number;
  /** Max selectable minimum member count (0..5) respecting locked non-mission slots */
  maxCount: number;
  eligibleCharNames: string[];
  /** LUCK-specific detailed caps (11003 LIFE-bonus excluded from count!) */
  luck?: {
    availableGaugeChars: number;
    availablePtChars: number;
    availableLifeGaugeChars: number;
    /** Max selectable gauge UP (11001) count given current minLuckPtMembers */
    maxGauge: number;
    /** Max selectable pt direct (11002) count given current minLuckGaugeMembers */
    maxPt: number;
    /** Max simultaneous (g + p) achievable across distinct characters */
    maxCombinedGP: number;
    gaugeCharNames: string[];
    ptCharNames: string[];
    lifeGaugeCharNames: string[];
  };
}

export interface MemberGekisoInfo {
  key: string;
  cardId: number;
  characterId: number;
  rarity: number;
  missionType: number; // 1=COMBO, 2=LUCK, 3=JUST, 4=ALL
  effectiveLevel: number;
  maxLevel: number;
  luckRole: LuckSkillRole;
  /** Effective gauge rate added (e.g. 3.0 for +300% Lv.5 steady; uptime-weighted for Lv.1..4) */
  luckGaugeRate: number;
  /** Direct LUCK pt per Critical (e.g. 40, 50 for 11002) */
  luckPtValue: number;
}

export interface DeckGekisoSummary {
  missionCount: number;
  luckDetail?: SweepLuckDetail;
}

export interface SweepBranchSpec {
  requiredMembers: string[];
  excludedMembers: string[];
  minMissionMembers: [number, number, number];
}

export interface SweepTaskSpec {
  id: string;
  label: string;
  kind: 'count' | 'luck-gp';
  /** One or more exact WASM constraint branches (best score across branches wins) */
  branches: SweepBranchSpec[];
  /** Target member count for JUST/COMBO count sweeps */
  countTarget?: number;
  /** Expected LUCK (g, p) metadata for display */
  luckTarget?: { g: number; p: number; maxPowerIndex: number };
}

interface RawEffectLike {
  level?: number;
  skillEffectType?: number;
  effectType?: number;
  effectValue?: number;
  activationTimeSecond?: number;
  skillTriggerType?: number;
  triggerType?: number;
  raw?: Record<string, unknown>;
}

function readEffectFields(raw: unknown): {
  level: number;
  effectType: number;
  effectValue: number;
  activationTimeSecond: number;
  triggerType: number;
} {
  if (Array.isArray(raw)) {
    return {
      level: Number(raw[1] ?? 1),
      triggerType: Number(raw[2] ?? 1),
      effectType: Number(raw[5] ?? 0),
      effectValue: Number(raw[6] ?? 0),
      activationTimeSecond: Number(raw[7] ?? 0),
    };
  }
  const o = (raw && typeof raw === 'object' ? raw : {}) as RawEffectLike;
  const r = (o.raw && typeof o.raw === 'object' ? o.raw : {}) as Record<string, unknown>;
  return {
    level: Number(o.level ?? r._level ?? 1),
    effectType: Number(o.skillEffectType ?? o.effectType ?? r._skillEffectType ?? 0),
    effectValue: Number(o.effectValue ?? r._effectValue ?? 0),
    activationTimeSecond: Number(o.activationTimeSecond ?? r._activationTimeSecond ?? 0),
    triggerType: Number(o.skillTriggerType ?? o.triggerType ?? r._skillTriggerType ?? 1),
  };
}

/**
 * Classifies a member card's GEKISO skill including exact LUCK sub-role:
 * - 'pt'        (11002): LUCK pt direct gain on Critical (multiplicative with gauge!)
 * - 'gauge'     (11001): LUCK trigger gauge gain UP (+100%/+200%/+300%)
 * - 'lifeGauge' (11003): LIFE-bonus start-of-section gauge chance (excluded from LUCK count, NOT from search)
 */
export function analyzeMemberGekisoSkill(
  catalog: HaneokaCatalog,
  boxMember: BoxMember,
  unknownPolicy: 'max' | 'min'
): MemberGekisoInfo | null {
  const card: CatalogMember | undefined = catalog.members[String(boxMember.cardId)];
  if (!card) return null;

  const gsk = catalog.skills?.gekiso?.[String(card.gekisoSkillId)];
  const missionType = Number(gsk?.gekisouMissionType ?? 0);
  const effects = (gsk?.effects || []).map(readEffectFields);
  const maxLevel = effects.reduce((mx, e) => (e.level > mx ? e.level : mx), 1);
  const effectiveLevel = Math.max(
    1,
    Math.min(maxLevel, boxMember.gekisoSkillLevel ?? (unknownPolicy === 'max' ? maxLevel : 1))
  );
  const lvEffects = effects.filter((e) => e.level === effectiveLevel);

  let luckRole: LuckSkillRole = 'none';
  let luckGaugeRate = 0;
  let luckPtValue = 0;

  if (missionType === 2 || missionType === 4) {
    const ptEffs = lvEffects.filter((e) => e.effectType === 11002);
    const gaugeEffs = lvEffects.filter((e) => e.effectType === 11001);
    const lifeGaugeEffs = lvEffects.filter((e) => e.effectType === 11003);

    if (ptEffs.length > 0) {
      luckRole = 'pt';
      luckPtValue = ptEffs.reduce((sum, e) => sum + Math.max(0, e.effectValue), 0);
    } else if (gaugeEffs.length > 0) {
      luckRole = 'gauge';
      for (const e of gaugeEffs) {
        const baseRate = Math.max(0, e.effectValue) / 10000;
        // Lv.5 triggerType === 2 is passive/all-section (uptime = 1.0).
        // Lv.1..4 timed effects (2..6s) scale roughly with activationTimeSecond / 15 (calibrated on WASM data).
        const uptime =
          e.triggerType === 2 ? 1 : Math.min(1, Math.max(0.12, e.activationTimeSecond / 15));
        luckGaugeRate += baseRate * uptime;
      }
    } else if (lifeGaugeEffs.length > 0) {
      // LIFE-bonus instant gauge chance: explicitly NOT counted as a LUCK member!
      luckRole = 'lifeGauge';
    } else if (missionType === 2) {
      // Future unknown LUCK effect type fallback
      luckRole = 'gauge';
      luckGaugeRate = 1;
    }
  }

  return {
    key: boxMember.key,
    cardId: boxMember.cardId,
    characterId: card.characterId,
    rarity: card.rarity,
    missionType,
    effectiveLevel,
    maxLevel,
    luckRole,
    luckGaugeRate,
    luckPtValue,
  };
}

/**
 * Computes a deck's effective GEKISO count & LUCK contribution breakdown.
 * For LUCK, LIFE-bonus gauge (11003) is tracked separately in `lifeGaugeCount` and excluded from `missionCount`.
 */
export function analyzeDeckGekiso(
  catalog: HaneokaCatalog,
  memberKeys: string[],
  boxMemberMap: Map<string, BoxMember>,
  mission: MissionKey,
  unknownPolicy: 'max' | 'min'
): DeckGekisoSummary {
  const missionCode = missionKeyToCode(mission);
  let matchCount = 0;
  let gaugeCount = 0;
  let ptCount = 0;
  let lifeGaugeCount = 0;
  let totalGaugeRate = 0;
  let totalPtValue = 0;

  for (const mk of memberKeys) {
    const bm = boxMemberMap.get(mk);
    if (!bm) continue;
    const info = analyzeMemberGekisoSkill(catalog, bm, unknownPolicy);
    if (!info) continue;

    if (mission === 'luck') {
      if (info.luckRole === 'gauge') {
        gaugeCount++;
        totalGaugeRate += info.luckGaugeRate;
      } else if (info.luckRole === 'pt') {
        ptCount++;
        totalPtValue += info.luckPtValue;
      } else if (info.luckRole === 'lifeGauge') {
        lifeGaugeCount++;
      }
    } else if (info.missionType === missionCode || info.missionType === 4) {
      matchCount++;
    }
  }

  if (mission === 'luck') {
    const powerIndex = (1 + totalGaugeRate) * (1 + totalPtValue / 16);
    return {
      missionCount: gaugeCount + ptCount,
      luckDetail: {
        gaugeCount,
        ptCount,
        lifeGaugeCount,
        powerIndex: Math.round(powerIndex * 100) / 100,
      },
    };
  }

  return { missionCount: matchCount };
}

function chooseDistinctCharSubsets<T extends { characterId: number }>(
  items: T[],
  k: number,
  mustInclude: T[],
  forbiddenCharIds: Set<number>,
  maxResults = 24
): T[][] {
  if (mustInclude.length > k) return [];
  const usedChars = new Set<number>(forbiddenCharIds);
  for (const item of mustInclude) {
    if (usedChars.has(item.characterId)) return [];
    usedChars.add(item.characterId);
  }
  const need = k - mustInclude.length;
  if (need === 0) return [mustInclude.slice()];

  // Group remaining items by characterId (preserve multiple cards per char unless combinatorially large)
  const byChar = new Map<number, T[]>();
  for (const item of items) {
    if (usedChars.has(item.characterId)) continue;
    const arr = byChar.get(item.characterId) ?? [];
    arr.push(item);
    byChar.set(item.characterId, arr);
  }
  const groups = [...byChar.values()];
  if (groups.length < need) return [];

  const out: T[][] = [];
  const cur: T[] = [...mustInclude];

  const dfs = (groupIdx: number, left: number) => {
    if (out.length >= maxResults) return;
    if (left === 0) {
      out.push(cur.slice());
      return;
    }
    if (groups.length - groupIdx < left) return;

    // Option 1: pick one card from groups[groupIdx]
    for (const card of groups[groupIdx]) {
      cur.push(card);
      dfs(groupIdx + 1, left - 1);
      cur.pop();
      if (out.length >= maxResults) return;
    }
    // Option 2: skip groups[groupIdx]
    dfs(groupIdx + 1, left);
  };

  dfs(0, need);
  return out;
}

interface FilteredBandContext {
  unknownPolicy: 'max' | 'min';
  boxMap: Map<string, BoxMember>;
  fixedKeySet: Set<string>;
  fixedCharToKey: Map<number, string>;
  availableInfos: MemberGekisoInfo[];
}

function buildFilteredBandContext(
  catalog: HaneokaCatalog,
  bandBoxMembers: BoxMember[],
  settings: RuleSettings
): FilteredBandContext {
  const unknownPolicy = settings.scope === 'theoretical' ? 'max' : settings.unknownPolicy;
  const boxMap = new Map(bandBoxMembers.map((m) => [m.key, m]));
  const excludedSet = new Set(settings.excludedMembers);

  const fixedKeySet = new Set<string>();
  if (settings.leader) fixedKeySet.add(settings.leader);
  for (const mk of settings.requiredMembers) fixedKeySet.add(mk);
  for (const [mk] of settings.bindings) fixedKeySet.add(mk);

  const fixedCharToKey = new Map<number, string>();
  for (const fk of fixedKeySet) {
    const bm = boxMap.get(fk);
    const card = bm ? catalog.members[String(bm.cardId)] : undefined;
    if (card) fixedCharToKey.set(card.characterId, fk);
  }

  const availableInfos: MemberGekisoInfo[] = [];
  for (const bm of bandBoxMembers) {
    if (excludedSet.has(bm.key)) continue;
    const info = analyzeMemberGekisoSkill(catalog, bm, unknownPolicy);
    if (!info) continue;
    const lockedKey = fixedCharToKey.get(info.characterId);
    if (lockedKey && lockedKey !== info.key) continue;
    availableInfos.push(info);
  }

  return { unknownPolicy, boxMap, fixedKeySet, fixedCharToKey, availableInfos };
}

function charDisplayName(catalog: HaneokaCatalog, charId: number): string {
  const ch = catalog.characters?.[String(charId)];
  return pickLocalized(ch?.characterName ?? ch?.name, `#${charId}`);
}

/**
 * Computes exact, real-time selectable maximum member caps for the active rule's mission
 * under current card constraints (scope, leader, requiredMembers, excludedMembers, bindings).
 *
 * - JUST / COMBO: counts distinct available characters with that mission skill.
 * - LUCK: separates gauge UP (11001) and direct pt (11002), excluding LIFE-bonus gauge (11003)
 *   from counts while accounting for overlapping characters (e.g. a character having both 11001 & 11002).
 */
export function computeRuleMissionCaps(
  catalog: HaneokaCatalog,
  mission: MissionKey,
  bandBoxMembers: BoxMember[],
  settings: RuleSettings
): RuleMissionCaps {
  const { unknownPolicy, boxMap, fixedKeySet, fixedCharToKey, availableInfos } =
    buildFilteredBandContext(catalog, bandBoxMembers, settings);
  const missionCode = missionKeyToCode(mission);

  if (mission === 'just' || mission === 'combo') {
    const fixedNonMissionChars = [...fixedCharToKey.entries()].filter(([, fk]) => {
      const bm = boxMap.get(fk);
      if (!bm) return false;
      const info = analyzeMemberGekisoSkill(catalog, bm, unknownPolicy);
      return !(info && (info.missionType === missionCode || info.missionType === 4));
    }).length;

    const charIds = [
      ...new Set(
        availableInfos
          .filter((i) => i.missionType === missionCode || i.missionType === 4)
          .map((i) => i.characterId)
      ),
    ].sort((a, b) => a - b);

    const maxCount = Math.max(0, Math.min(5 - fixedNonMissionChars, charIds.length));
    return {
      eligibleCharCount: charIds.length,
      maxCount,
      eligibleCharNames: charIds.map((cid) => charDisplayName(catalog, cid)),
    };
  }

  // LUCK caps (11001 gauge vs 11002 pt; 11003 lifeGauge NOT counted!)
  const gCards = availableInfos.filter((i) => i.luckRole === 'gauge');
  const pCards = availableInfos.filter((i) => i.luckRole === 'pt');
  const cCards = availableInfos.filter((i) => i.luckRole === 'lifeGauge');

  const gCharIds = [...new Set(gCards.map((i) => i.characterId))].sort((a, b) => a - b);
  const pCharIds = [...new Set(pCards.map((i) => i.characterId))].sort((a, b) => a - b);
  const cCharIds = [...new Set(cCards.map((i) => i.characterId))].sort((a, b) => a - b);

  const fixedGCharSet = new Set(gCards.filter((i) => fixedKeySet.has(i.key)).map((i) => i.characterId));
  const fixedPCharSet = new Set(pCards.filter((i) => fixedKeySet.has(i.key)).map((i) => i.characterId));
  const fixedCCharSet = new Set(cCards.filter((i) => fixedKeySet.has(i.key)).map((i) => i.characterId));
  const luckKeySet = new Set([...gCards, ...pCards, ...cCards].map((i) => i.key));
  const fixedOtherCharIds = new Set(
    [...fixedCharToKey.entries()].filter(([, fk]) => !luckKeySet.has(fk)).map(([cid]) => cid)
  );

  const gCharSet = new Set(gCharIds);
  const pCharSet = new Set(pCharIds);
  const allGPChars = [...new Set([...gCharIds, ...pCharIds])];
  const maxSlotsForGP = Math.max(0, 5 - fixedOtherCharIds.size - fixedCCharSet.size);

  const feasiblePairs: [number, number][] = [];
  const enumGP = (idx: number, g: number, p: number) => {
    if (g + p > maxSlotsForGP) return;
    if (idx === allGPChars.length) {
      feasiblePairs.push([g, p]);
      return;
    }
    const cid = allGPChars[idx];
    if (fixedCCharSet.has(cid) || fixedOtherCharIds.has(cid)) {
      enumGP(idx + 1, g, p);
      return;
    }
    if (fixedGCharSet.has(cid)) {
      enumGP(idx + 1, g + 1, p);
      return;
    }
    if (fixedPCharSet.has(cid)) {
      enumGP(idx + 1, g, p + 1);
      return;
    }
    if (pCharSet.has(cid)) enumGP(idx + 1, g, p + 1);
    if (gCharSet.has(cid)) enumGP(idx + 1, g + 1, p);
    enumGP(idx + 1, g, p);
  };
  enumGP(0, 0, 0);

  const curG = Math.max(0, settings.minLuckGaugeMembers || 0);
  const curP = Math.max(0, settings.minLuckPtMembers || 0);

  let maxCombinedGP = 0;
  let maxGauge = 0;
  let maxPt = 0;
  for (const [g, p] of feasiblePairs) {
    if (g + p > maxCombinedGP) maxCombinedGP = g + p;
    if (p >= curP && g > maxGauge) maxGauge = g;
    if (g >= curG && p > maxPt) maxPt = p;
  }

  return {
    eligibleCharCount: allGPChars.length,
    maxCount: maxCombinedGP,
    eligibleCharNames: allGPChars.map((cid) => charDisplayName(catalog, cid)),
    luck: {
      availableGaugeChars: gCharIds.length,
      availablePtChars: pCharIds.length,
      availableLifeGaugeChars: cCharIds.length,
      maxGauge,
      maxPt,
      maxCombinedGP,
      gaugeCharNames: gCharIds.map((cid) => charDisplayName(catalog, cid)),
      ptCharNames: pCharIds.map((cid) => charDisplayName(catalog, cid)),
      lifeGaugeCharNames: cCharIds.map((cid) => charDisplayName(catalog, cid)),
    },
  };
}

/**
 * Clamps `minMissionMembers` (JUST/COMBO) or `minLuckGaugeMembers` / `minLuckPtMembers` (LUCK)
 * so they never exceed what is actually feasible under the current box & card constraints.
 * Also zeros out non-active mission entries in `minMissionMembers`.
 */
export function clampRuleMissionSettings(
  catalog: HaneokaCatalog,
  mission: MissionKey,
  bandBoxMembers: BoxMember[],
  settings: RuleSettings
): RuleSettings {
  if (mission === 'just' || mission === 'combo') {
    const caps = computeRuleMissionCaps(catalog, mission, bandBoxMembers, settings);
    const idx = mission === 'combo' ? 0 : 2;
    const rawVal = Math.max(0, Math.floor(settings.minMissionMembers[idx] || 0));
    const clampedVal = Math.min(rawVal, caps.maxCount);
    const nextMin: [number, number, number] =
      mission === 'combo' ? [clampedVal, 0, 0] : [0, 0, clampedVal];
    const same =
      settings.minMissionMembers[0] === nextMin[0] &&
      settings.minMissionMembers[1] === nextMin[1] &&
      settings.minMissionMembers[2] === nextMin[2] &&
      settings.minLuckGaugeMembers === 0 &&
      settings.minLuckPtMembers === 0;
    if (same) return settings;
    return {
      ...settings,
      minMissionMembers: nextMin,
      minLuckGaugeMembers: 0,
      minLuckPtMembers: 0,
    };
  }

  // LUCK: clamp pt against overall max achievable pt, then clamp gauge against max gauge given clamped pt
  const baseCaps = computeRuleMissionCaps(catalog, 'luck', bandBoxMembers, {
    ...settings,
    minLuckGaugeMembers: 0,
    minLuckPtMembers: 0,
  });
  const overallMaxPt = baseCaps.luck?.maxPt ?? 0;
  const clampedP = Math.min(Math.max(0, Math.floor(settings.minLuckPtMembers || 0)), overallMaxPt);
  const capsWithP = computeRuleMissionCaps(catalog, 'luck', bandBoxMembers, {
    ...settings,
    minLuckGaugeMembers: 0,
    minLuckPtMembers: clampedP,
  });
  const maxGForP = capsWithP.luck?.maxGauge ?? 0;
  const clampedG = Math.min(Math.max(0, Math.floor(settings.minLuckGaugeMembers || 0)), maxGForP);
  const same =
    settings.minMissionMembers[0] === 0 &&
    settings.minMissionMembers[1] === 0 &&
    settings.minMissionMembers[2] === 0 &&
    settings.minLuckGaugeMembers === clampedG &&
    settings.minLuckPtMembers === clampedP;
  if (same) return settings;
  return {
    ...settings,
    minMissionMembers: [0, 0, 0],
    minLuckGaugeMembers: clampedG,
    minLuckPtMembers: clampedP,
  };
}

/**
 * Builds exact WASM constraint branches for Stage-1 LUCK minimum member requirements:
 * `gauge (11001) >= minLuckGaugeMembers` AND `pt (11002) >= minLuckPtMembers`,
 * with `LIFE-bonus gauge (11003)` NOT counted toward either yet still allowed in remaining slots!
 *
 * Returns `null` when both minimums are 0 (or already satisfied by locked cards, no branching needed).
 * Returns `[]` when the requested minimums are infeasible with the current box/constraints.
 */
export function buildStage1LuckBranches(
  catalog: HaneokaCatalog,
  bandBoxMembers: BoxMember[],
  settings: RuleSettings
): SweepBranchSpec[] | null {
  const gMin = Math.max(0, Math.floor(settings.minLuckGaugeMembers || 0));
  const pMin = Math.max(0, Math.floor(settings.minLuckPtMembers || 0));
  if (gMin === 0 && pMin === 0) return null;

  const { fixedKeySet, fixedCharToKey, availableInfos } = buildFilteredBandContext(
    catalog,
    bandBoxMembers,
    settings
  );

  const gCards = availableInfos.filter((i) => i.luckRole === 'gauge');
  const pCards = availableInfos.filter((i) => i.luckRole === 'pt');
  const cCards = availableInfos.filter((i) => i.luckRole === 'lifeGauge');

  const fixedG = gCards.filter((i) => fixedKeySet.has(i.key));
  const fixedP = pCards.filter((i) => fixedKeySet.has(i.key));
  const fixedC = cCards.filter((i) => fixedKeySet.has(i.key));
  const luckKeySet = new Set([...gCards, ...pCards, ...cCards].map((i) => i.key));
  const fixedOtherCharIds = new Set(
    [...fixedCharToKey.entries()].filter(([, fk]) => !luckKeySet.has(fk)).map(([cid]) => cid)
  );
  const fixedGCharSet = new Set(fixedG.map((i) => i.characterId));
  const fixedCCharSet = new Set(fixedC.map((i) => i.characterId));

  const pCardPool = pCards.slice().sort((a, b) => b.luckPtValue - a.luckPtValue || b.rarity - a.rarity);
  const cCardPool = cCards.slice().sort((a, b) => b.rarity - a.rarity || b.effectiveLevel - a.effectiveLevel);

  // Fast path: only pt >= pMin required (no gauge minimum) -> simply require pMin distinct pt cards!
  if (gMin === 0 && pMin > 0) {
    if (fixedCharToKey.size > 5) return [];
    if (fixedP.length >= pMin) return null;
    if (pMin + fixedOtherCharIds.size + fixedGCharSet.size + fixedCCharSet.size > 5) return [];
    const forbiddenForP = new Set([...fixedOtherCharIds, ...fixedGCharSet, ...fixedCCharSet]);
    const pSubsets = chooseDistinctCharSubsets(pCardPool, pMin, fixedP, forbiddenForP, 16);
    return pSubsets.map((sP) => ({
      requiredMembers: [...new Set([...settings.requiredMembers, ...sP.map((x) => x.key)])],
      excludedMembers: [...settings.excludedMembers],
      minMissionMembers: [0, 0, 0],
    }));
  }

  // General path: gMin > 0 (and pMin >= 0).
  // Fix exact subset S_P (size p >= pMin) and S_C (size c >= fixedC.length), exclude P\S_P and C\S_C,
  // and set minMissionMembers[1] = effGMin + p + c so WASM guarantees >= gMin gauge cards without counting C!
  const effGMin = Math.max(gMin, fixedGCharSet.size);
  const allPKeys = pCards.map((i) => i.key);
  const allCKeys = cCards.map((i) => i.key);
  const forbiddenForP = new Set([...fixedOtherCharIds, ...fixedGCharSet, ...fixedCCharSet]);
  const maxPChars = new Set(pCardPool.map((i) => i.characterId)).size;
  const maxCChars = new Set(cCardPool.map((i) => i.characterId)).size;
  const maxP = Math.min(maxPChars, 5 - effGMin - fixedOtherCharIds.size - fixedC.length);
  const startP = Math.max(pMin, fixedP.length);
  const branches: SweepBranchSpec[] = [];

  for (let p = startP; p <= maxP; p++) {
    const pSubsets = chooseDistinctCharSubsets(pCardPool, p, fixedP, forbiddenForP, 12);
    for (const sP of pSubsets) {
      const pKeySet = new Set(sP.map((x) => x.key));
      const pCharSet = new Set(sP.map((x) => x.characterId));
      const forbiddenForC = new Set([...fixedOtherCharIds, ...pCharSet, ...fixedGCharSet]);
      const maxC = Math.min(maxCChars, 5 - effGMin - p - fixedOtherCharIds.size);

      for (let c = fixedC.length; c <= maxC; c++) {
        const cSubsets = chooseDistinctCharSubsets(cCardPool, c, fixedC, forbiddenForC, 8);
        for (const sC of cSubsets) {
          const cKeySet = new Set(sC.map((x) => x.key));
          const usedByPC = new Set([...pCharSet, ...sC.map((x) => x.characterId), ...fixedOtherCharIds]);
          const availGChars = new Set(
            gCards.filter((gc) => !usedByPC.has(gc.characterId)).map((gc) => gc.characterId)
          );
          if (availGChars.size < effGMin) continue;

          const reqSet = new Set<string>([
            ...settings.requiredMembers,
            ...sP.map((x) => x.key),
            ...sC.map((x) => x.key),
          ]);
          const exclSet = new Set<string>(settings.excludedMembers);
          for (const pk of allPKeys) {
            if (!pKeySet.has(pk)) exclSet.add(pk);
          }
          for (const ck of allCKeys) {
            if (!cKeySet.has(ck)) exclSet.add(ck);
          }
          let conflict = false;
          for (const rk of reqSet) {
            if (exclSet.has(rk)) {
              conflict = true;
              break;
            }
          }
          if (conflict) continue;

          const totalLuckMin = effGMin + p + c;
          if (totalLuckMin > 5) continue;

          branches.push({
            requiredMembers: [...reqSet],
            excludedMembers: [...exclSet],
            minMissionMembers: [0, totalLuckMin, 0],
          });
        }
      }
    }
  }

  return branches;
}

/**
 * Generates Stage-2 hybrid sweep tasks for a rule:
 * - JUST / COMBO: member count sweep (k0+1 .. maxPossibleK) + sections(-3%, -10%, -20%, -35%...)
 * - LUCK (Plan B): ALL feasible (g, p) pairs with maxPowerIndex > basePowerIndex
 *   (including e.g. 1+1 even when starting from 3+0!), with LIFE-bonus gauge (11003)
 *   allowed in search but excluded from LUCK count via exact (g + p + c) branching,
 *   PLUS sections(-3%, -10%, -20%, -35%...).
 */
export function buildHybridSweepTasks(params: {
  catalog: HaneokaCatalog;
  bandId: BandId;
  mission: MissionKey;
  baseMembers: string[];
  bandBoxMembers: BoxMember[];
  settings: RuleSettings;
}): SweepTaskSpec[] {
  const { catalog, mission, baseMembers, bandBoxMembers, settings } = params;
  const missionCode = missionKeyToCode(mission);
  const missionIdx = mission === 'combo' ? 0 : mission === 'luck' ? 1 : 2;
  const tasks: SweepTaskSpec[] = [];

  const { unknownPolicy, boxMap, fixedKeySet, fixedCharToKey, availableInfos } =
    buildFilteredBandContext(catalog, bandBoxMembers, settings);

  const baseSummary = analyzeDeckGekiso(catalog, baseMembers, boxMap, mission, unknownPolicy);
  const baseMinArr: [number, number, number] =
    mission === 'combo'
      ? [settings.minMissionMembers[0] || 0, 0, 0]
      : mission === 'just'
      ? [0, 0, settings.minMissionMembers[2] || 0]
      : [0, 0, 0];
  const otherMinSum = 0;

  if (mission === 'just' || mission === 'combo') {
    const k0 = baseSummary.missionCount;
    const fixedNonMissionChars = [...fixedCharToKey.entries()].filter(([, fk]) => {
      const bm = boxMap.get(fk);
      if (!bm) return false;
      const info = analyzeMemberGekisoSkill(catalog, bm, unknownPolicy);
      return !(info && (info.missionType === missionCode || info.missionType === 4));
    }).length;

    const missionCharIds = new Set(
      availableInfos
        .filter((i) => i.missionType === missionCode || i.missionType === 4)
        .map((i) => i.characterId)
    );
    const maxK = Math.min(5 - fixedNonMissionChars, 5 - otherMinSum, missionCharIds.size);
    const startK = Math.max(k0 + 1, baseMinArr[missionIdx] + 1);
    const tag = mission === 'just' ? 'JUST' : 'COMBO';

    for (let k = startK; k <= maxK; k++) {
      const nextMin = [...baseMinArr] as [number, number, number];
      nextMin[missionIdx] = k;
      tasks.push({
        id: `count:${k}`,
        label: `${tag} ${k}명`,
        kind: 'count',
        countTarget: k,
        branches: [
          {
            requiredMembers: [...settings.requiredMembers],
            excludedMembers: [...settings.excludedMembers],
            minMissionMembers: nextMin,
          },
        ],
      });
    }
  } else {
    // ===== LUCK PLAN B =====
    // Separate owned available LUCK cards into gauge (11001), pt (11002), lifeGauge (11003 - excluded from count!)
    const gCards = availableInfos.filter((i) => i.luckRole === 'gauge');
    const pCards = availableInfos.filter((i) => i.luckRole === 'pt');
    const cCards = availableInfos.filter((i) => i.luckRole === 'lifeGauge');

    const fixedG = gCards.filter((i) => fixedKeySet.has(i.key));
    const fixedP = pCards.filter((i) => fixedKeySet.has(i.key));
    const fixedC = cCards.filter((i) => fixedKeySet.has(i.key));

    const luckKeySet = new Set([...gCards, ...pCards, ...cCards].map((i) => i.key));
    const fixedOtherChars = [...fixedCharToKey.entries()].filter(([, fk]) => !luckKeySet.has(fk)).length;
    const fixedOtherCharIds = new Set(
      [...fixedCharToKey.entries()].filter(([, fk]) => !luckKeySet.has(fk)).map(([cid]) => cid)
    );

    // Best gauge rate & pt value per character (for exact max achievable powerIndex per (g, p))
    const bestGByChar = new Map<number, number>();
    for (const i of gCards) {
      bestGByChar.set(i.characterId, Math.max(bestGByChar.get(i.characterId) ?? 0, i.luckGaugeRate));
    }
    const bestPByChar = new Map<number, number>();
    for (const i of pCards) {
      bestPByChar.set(i.characterId, Math.max(bestPByChar.get(i.characterId) ?? 0, i.luckPtValue));
    }

    const allGPChars = [...new Set([...bestGByChar.keys(), ...bestPByChar.keys()])];
    const fixedGCharSet = new Set(fixedG.map((i) => i.characterId));
    const fixedPCharSet = new Set(fixedP.map((i) => i.characterId));
    const fixedCCharSet = new Set(fixedC.map((i) => i.characterId));

    // Exact brute-force over <=5 characters in the band to find max achievable powerIndex for every feasible (g, p)
    const maxPowerByGP = new Map<string, { g: number; p: number; maxPowerIndex: number }>();
    const maxSlotsForGP = Math.max(0, 5 - fixedOtherChars - fixedC.length - otherMinSum);

    const enumChars = (idx: number, g: number, p: number, sumG: number, sumP: number) => {
      if (g + p > maxSlotsForGP) return;
      if (idx === allGPChars.length) {
        if (g + p === 0) return;
        const key = `${g}+${p}`;
        const pw = (1 + sumG) * (1 + sumP / 16);
        const prev = maxPowerByGP.get(key);
        if (!prev || pw > prev.maxPowerIndex) {
          maxPowerByGP.set(key, { g, p, maxPowerIndex: pw });
        }
        return;
      }
      const cid = allGPChars[idx];
      if (fixedCCharSet.has(cid) || fixedOtherCharIds.has(cid)) {
        enumChars(idx + 1, g, p, sumG, sumP);
        return;
      }
      if (fixedGCharSet.has(cid)) {
        enumChars(idx + 1, g + 1, p, sumG + (bestGByChar.get(cid) ?? 0), sumP);
        return;
      }
      if (fixedPCharSet.has(cid)) {
        enumChars(idx + 1, g, p + 1, sumG, sumP + (bestPByChar.get(cid) ?? 0));
        return;
      }
      // 1) Assign to P if available
      if (bestPByChar.has(cid)) {
        enumChars(idx + 1, g, p + 1, sumG, sumP + bestPByChar.get(cid)!);
      }
      // 2) Assign to G if available
      if (bestGByChar.has(cid)) {
        enumChars(idx + 1, g + 1, p, sumG + bestGByChar.get(cid)!, sumP);
      }
      // 3) Leave out of G/P
      enumChars(idx + 1, g, p, sumG, sumP);
    };
    enumChars(0, 0, 0, 0, 0);

    const baseL0 = baseSummary.luckDetail?.powerIndex ?? 1;
    const baseG0 = baseSummary.luckDetail?.gaugeCount ?? 0;
    const baseP0 = baseSummary.luckDetail?.ptCount ?? 0;
    const gMin = Math.max(0, Math.floor(settings.minLuckGaugeMembers || 0));
    const pMin = Math.max(0, Math.floor(settings.minLuckPtMembers || 0));

    // Sort candidate (g, p) pairs by maxPowerIndex ascending
    const gpCandidates = [...maxPowerByGP.values()]
      .filter((item) => {
        if (item.g < gMin || item.p < pMin) return false;
        // Skip the exact same (g, p) as base (objective='score' on same (g,p) returns base; sections handles upgrades)
        if (item.g === baseG0 && item.p === baseP0) return false;
        return item.maxPowerIndex > baseL0 + 0.05;
      })
      .sort((a, b) => a.maxPowerIndex - b.maxPowerIndex || a.g + a.p - (b.g + b.p));

    // For branching, keep cards sorted by strength
    const pCardPool = pCards.slice().sort((a, b) => b.luckPtValue - a.luckPtValue || b.rarity - a.rarity);
    const cCardPool = cCards.slice().sort((a, b) => b.rarity - a.rarity || b.effectiveLevel - a.effectiveLevel);
    const allPKeys = pCards.map((i) => i.key);
    const allCKeys = cCards.map((i) => i.key);
    const forbiddenForP = new Set([...fixedOtherCharIds, ...fixedGCharSet, ...fixedCCharSet]);

    for (const { g, p, maxPowerIndex } of gpCandidates) {
      const pSubsets = chooseDistinctCharSubsets(pCardPool, p, fixedP, forbiddenForP, 12);
      const branches: SweepBranchSpec[] = [];

      for (const sP of pSubsets) {
        const pKeySet = new Set(sP.map((x) => x.key));
        const pCharSet = new Set(sP.map((x) => x.characterId));
        const forbiddenForC = new Set([...fixedOtherCharIds, ...pCharSet, ...fixedGCharSet]);

        const maxC = Math.min(
          new Set(cCardPool.map((x) => x.characterId)).size,
          5 - g - p - fixedOtherChars - otherMinSum
        );

        for (let c = fixedC.length; c <= maxC; c++) {
          const cSubsets = chooseDistinctCharSubsets(cCardPool, c, fixedC, forbiddenForC, 8);
          for (const sC of cSubsets) {
            const cKeySet = new Set(sC.map((x) => x.key));
            const usedByPC = new Set([...pCharSet, ...sC.map((x) => x.characterId), ...fixedOtherCharIds]);

            // Ensure >= g distinct gauge-UP characters remain available
            const availGChars = new Set(
              gCards.filter((gc) => !usedByPC.has(gc.characterId)).map((gc) => gc.characterId)
            );
            if (availGChars.size < g) continue;

            const reqSet = new Set<string>([
              ...settings.requiredMembers,
              ...sP.map((x) => x.key),
              ...sC.map((x) => x.key),
            ]);
            const exclSet = new Set<string>(settings.excludedMembers);
            for (const pk of allPKeys) {
              if (!pKeySet.has(pk)) exclSet.add(pk);
            }
            for (const ck of allCKeys) {
              if (!cKeySet.has(ck)) exclSet.add(ck);
            }

            // Guarantee no conflict between required and excluded
            let conflict = false;
            for (const rk of reqSet) {
              if (exclSet.has(rk)) {
                conflict = true;
                break;
              }
            }
            if (conflict) continue;

            const nextMin = [...baseMinArr] as [number, number, number];
            const totalLuckMin = g + p + c;
            if (totalLuckMin + otherMinSum > 5) continue;
            nextMin[1] = Math.max(nextMin[1], totalLuckMin);

            branches.push({
              requiredMembers: [...reqSet],
              excludedMembers: [...exclSet],
              minMissionMembers: nextMin,
            });
          }
        }
      }

      if (branches.length > 0) {
        const gpLabel =
          p === 0
            ? `LUCK 게이지 ${g}명 (${g}+0)`
            : g === 0
            ? `LUCK pt ${p}명 (0+${p})`
            : `LUCK ${g}+${p} (게이지${g}·pt${p})`;
        tasks.push({
          id: `luck-gp:${g}+${p}`,
          label: gpLabel,
          kind: 'luck-gp',
          branches,
          luckTarget: { g, p, maxPowerIndex },
        });
      }
    }
  }

  return tasks;
}

export const DEFAULT_SINGLE_MISSION_RANK_BONUS_RATES: [number, number, number, number] = [
  2.5, 1.9, 1.6, 1.0,
];

export const RANK_TIER_META: Record<
  Exclude<RankReversalTier, 'base'>,
  {
    label: string;
    short: string;
    tooltip: string;
    color: string;
    bg: string;
    border: string;
  }
> = {
  '3to2': {
    label: '3→2 역전',
    short: '3→2',
    tooltip: '기준 1위 덱이 3위, 이 덱이 2위일 때부터 실제 총점 역전 (2→1·3→1·4→1 포함)',
    color: '#4ade80',
    bg: 'rgba(34, 197, 94, 0.14)',
    border: 'rgba(34, 197, 94, 0.42)',
  },
  '2to1': {
    label: '2→1 역전',
    short: '2→1',
    tooltip: '기준 1위 덱이 2위, 이 덱이 1위일 때 실제 총점 역전 (3→1·4→1 포함)',
    color: '#38bdf8',
    bg: 'rgba(56, 189, 248, 0.14)',
    border: 'rgba(56, 189, 248, 0.42)',
  },
  '3to1': {
    label: '3→1 역전',
    short: '3→1',
    tooltip: '기준 1위 덱이 3위, 이 덱이 1위일 때 실제 총점 역전 (4→1 포함)',
    color: '#fbbf24',
    bg: 'rgba(245, 158, 11, 0.14)',
    border: 'rgba(245, 158, 11, 0.42)',
  },
  '4to1': {
    label: '4→1 역전',
    short: '4→1',
    tooltip: '기준 1위 덱이 4~5위, 이 덱이 1위일 때만 실제 총점 역전',
    color: '#fb923c',
    bg: 'rgba(251, 146, 60, 0.14)',
    border: 'rgba(251, 146, 60, 0.42)',
  },
  impossible: {
    label: '역전 불가',
    short: '불가',
    tooltip: '기준 1위 덱이 4~5위, 이 덱이 1위를 해도 실제 총점 역전 불가 (파레토 제외)',
    color: '#fb7185',
    bg: 'rgba(244, 63, 94, 0.13)',
    border: 'rgba(244, 63, 94, 0.38)',
  },
};

/**
 * Extracts official single-mission (missionPattern=1) GEKISO ranking bonus multipliers
 * for [1st, 2nd, 3rd, 4th/5th] from catalog.liveTools.gekisouRankingScoreBonuses.
 */
export function getSingleMissionRankBonusRates(
  catalog: HaneokaCatalog
): [number, number, number, number] {
  const rows = catalog.liveTools?.gekisouRankingScoreBonuses;
  if (!Array.isArray(rows) || rows.length === 0) {
    return [...DEFAULT_SINGLE_MISSION_RANK_BONUS_RATES];
  }
  const byRank = new Map<number, number>();
  for (const row of rows) {
    const raw = (row.raw && typeof row.raw === 'object' ? row.raw : {}) as Record<string, unknown>;
    const pattern = Number(row.missionPattern ?? raw._missionPattern ?? 0);
    if (pattern !== 1) continue;
    const rank = Number(row.rank ?? raw._rank ?? 0);
    const pct = Number(row.scoreBonusPercent ?? raw._scoreBonusPercent ?? NaN);
    if (rank >= 1 && rank <= 4 && Number.isFinite(pct) && !byRank.has(rank)) {
      byRank.set(rank, pct / 100);
    }
  }
  return [
    byRank.get(1) ?? DEFAULT_SINGLE_MISSION_RANK_BONUS_RATES[0],
    byRank.get(2) ?? DEFAULT_SINGLE_MISSION_RANK_BONUS_RATES[1],
    byRank.get(3) ?? DEFAULT_SINGLE_MISSION_RANK_BONUS_RATES[2],
    byRank.get(4) ?? DEFAULT_SINGLE_MISSION_RANK_BONUS_RATES[3],
  ];
}

/**
 * Computes exact uniform all-section total scores for [1st, 2nd, 3rd, 4th/5th]
 * from [1,1,1] score and sum of 3 GEKISO section raw scores (zero extra WASM calls).
 */
export function computeRankScores(
  score111: number,
  gekisoRawSum: number,
  bonusRates: [number, number, number, number] = DEFAULT_SINGLE_MISSION_RANK_BONUS_RATES
): { baseScoreMean: number; rankScores: [number, number, number, number] } {
  const g = Math.max(0, Number.isFinite(gekisoRawSum) ? gekisoRawSum : 0);
  const baseScoreMean = score111 - bonusRates[0] * g;
  return {
    baseScoreMean,
    rankScores: [
      score111,
      baseScoreMean + bonusRates[1] * g,
      baseScoreMean + bonusRates[2] * g,
      baseScoreMean + bonusRates[3] * g,
    ],
  };
}

/**
 * Computes absolute rank-reversal cutoff lines relative to the Base #1 deck.
 * - 3->2: Base at 3rd vs Candidate at 2nd  -> loss% = (B2 - B3) / B2 * 100
 * - 2->1: Base at 2nd vs Candidate at 1st  -> loss% = (B1 - B2) / B1 * 100
 * - 3->1: Base at 3rd vs Candidate at 1st  -> loss% = (B1 - B3) / B1 * 100
 * - 4->1: Base at 4~5th vs Candidate at 1st -> loss% = (B1 - B4) / B1 * 100
 */
export function computeBaseRankCutoffs(
  baseRankScores: [number, number, number, number]
): GekisoRankCutoffs {
  const [b1, b2, b3, b4] = baseRankScores;
  const round1 = (v: number) => Math.round(Math.max(0, v) * 10) / 10;
  return {
    loss3to2: b2 > 0 ? round1(((b2 - b3) / b2) * 100) : 0,
    loss2to1: b1 > 0 ? round1(((b1 - b2) / b1) * 100) : 0,
    loss3to1: b1 > 0 ? round1(((b1 - b3) / b1) * 100) : 0,
    loss4to1: b1 > 0 ? round1(((b1 - b4) / b1) * 100) : 0,
    score3to2: b2 > 0 ? (b1 * b3) / b2 : b3,
    score2to1: b2,
    score3to1: b3,
    score4to1: b4,
  };
}

/**
 * Classifies the easiest uniform rank-reversal condition under which `entryRankScores`
 * beats the Base #1 deck's `baseRankScores`.
 */
export function classifyRankReversalTier(
  entryRankScores: [number, number, number, number],
  baseRankScores: [number, number, number, number]
): Exclude<RankReversalTier, 'base'> {
  const [d1, d2] = entryRankScores;
  const [, b2, b3, b4] = baseRankScores;
  if (d2 > b3 && d1 > b2) return '3to2';
  if (d1 > b2) return '2to1';
  if (d1 > b3) return '3to1';
  if (d1 > b4) return '4to1';
  return 'impossible';
}

export function resolveRuleRankCutoffs(result: {
  rankCutoffs?: GekisoRankCutoffs;
  sweepEntries?: SweepDeckEntry[];
}): GekisoRankCutoffs | null {
  if (result.rankCutoffs) return result.rankCutoffs;
  const ref =
    result.sweepEntries?.find((e) => e.kind === 'zero-base') ??
    result.sweepEntries?.find((e) => e.kind === 'base');
  if (ref?.rankScores) return computeBaseRankCutoffs(ref.rankScores);
  return null;
}

export interface RawSweepCandidate {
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
  score: number;
  baseScoreMean?: number;
  gekisoRawSum?: number;
  rankScores?: [number, number, number, number];
  sectionMetric: number;
  sectionMetrics?: [number, number, number];
  missionCount: number;
  luckDetail?: SweepLuckDetail;
  proven: boolean;
}

export function sweepEntryId(
  canonId: string,
  snapCount?: number,
  anchorSnapCount?: number
): string {
  if (snapCount === undefined || anchorSnapCount === undefined || snapCount === anchorSnapCount) {
    return canonId;
  }
  return `s${snapCount}:${canonId}`;
}

export function deckCanonicalId(members: string[], snaps: (string | null)[]): string {
  if (members.length <= 1) return JSON.stringify([members, snaps]);
  const leaderPair: [string, string | null] = [members[0], snaps[0] ?? null];
  const restPairs = members
    .slice(1)
    .map((m, idx) => [m, snaps[idx + 1] ?? null] as [string, string | null])
    .sort((a, b) => {
      if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
      const sa = a[1] ?? '';
      const sb = b[1] ?? '';
      return sa < sb ? -1 : sa > sb ? 1 : 0;
    });
  return JSON.stringify([leaderPair, restPairs]);
}

function candidateKindPriority(k: SweepDeckEntry['kind']): number {
  if (k === 'base' || k === 'zero-base' || k === 'snap-base') return 0;
  if (k === 'count' || k === 'luck-gp') return 1;
  if (k === 'sections') return 2;
  return 3;
}

/**
 * Deterministic comparator for merging identical decks from multiple Stage-2 tracks.
 * Strict priority order:
 * 1. base (기준 1위)
 * 2. count / luck-gp (인원수 조건 — exact match / tighter count preferred)
 * 3. sections (구간최적 조건 — tighter loss % cap preferred)
 * 4. candidates (다목적 후보 — deterministic origin order)
 * Returns < 0 if `a` has strictly higher priority than `b`.
 */
function compareCandidatePriority(a: RawSweepCandidate, b: RawSweepCandidate): number {
  const pa = candidateKindPriority(a.kind);
  const pb = candidateKindPriority(b.kind);
  if (pa !== pb) return pa - pb;

  if (a.kind === 'count' && b.kind === 'count') {
    const aExact = a.intentCount !== undefined && a.intentCount === a.missionCount ? 0 : 1;
    const bExact = b.intentCount !== undefined && b.intentCount === b.missionCount ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    const ak = a.intentCount ?? 0;
    const bk = b.intentCount ?? 0;
    if (ak !== bk) return bk - ak; // higher (tighter) k wins
  } else if (a.kind === 'luck-gp' && b.kind === 'luck-gp') {
    const aExact =
      a.intentLuckGP &&
      a.luckDetail &&
      a.intentLuckGP.g === a.luckDetail.gaugeCount &&
      a.intentLuckGP.p === a.luckDetail.ptCount
        ? 0
        : 1;
    const bExact =
      b.intentLuckGP &&
      b.luckDetail &&
      b.intentLuckGP.g === b.luckDetail.gaugeCount &&
      b.intentLuckGP.p === b.luckDetail.ptCount
        ? 0
        : 1;
    if (aExact !== bExact) return aExact - bExact;
    const aSum = (a.intentLuckGP?.g ?? 0) + (a.intentLuckGP?.p ?? 0);
    const bSum = (b.intentLuckGP?.g ?? 0) + (b.intentLuckGP?.p ?? 0);
    if (aSum !== bSum) return bSum - aSum;
    const ap = a.intentLuckGP?.p ?? 0;
    const bp = b.intentLuckGP?.p ?? 0;
    if (ap !== bp) return bp - ap;
  } else if (a.kind === 'sections' && b.kind === 'sections') {
    const ac = a.intentSectionCap ?? Infinity;
    const bc = b.intentSectionCap ?? Infinity;
    if (ac !== bc) return ac - bc; // tighter (smaller) cap wins
  } else if (a.kind === 'candidates' && b.kind === 'candidates') {
    const ar = a.originRank ?? 99;
    const br = b.originRank ?? 99;
    if (ar !== br) return ar - br;
  }

  return a.label.localeCompare(b.label, 'ko');
}

/**
 * Deduplicates candidate decks with deterministic 1->2->3->4 priority merging,
 * computes deltas & rank cutoffs relative to `refBaseId` (0장 기준 1위 for JUST, or global base),
 * and marks the exact (Total Score, Real Section Metric) Pareto frontier per snap-count layer.
 */
export function finalizeParetoSweepEntries(
  baseId: string,
  candidates: RawSweepCandidate[],
  options?: { anchorSnapCount?: number; refBaseId?: string }
): SweepDeckEntry[] {
  if (!candidates.length) return [];

  const hasLayers = candidates.some((c) => c.justSnapCount !== undefined);
  const anchorSnapCount = hasLayers
    ? options?.anchorSnapCount ??
      Math.min(
        ...candidates
          .filter((c) => c.justSnapCount !== undefined)
          .map((c) => c.justSnapCount!)
      )
    : undefined;

  const merged = new Map<
    string,
    {
      entry: RawSweepCandidate;
      sourceMap: Map<string, RawSweepCandidate>;
    }
  >();

  for (const c of candidates) {
    const canonId = deckCanonicalId(c.members, c.snaps);
    const id = sweepEntryId(canonId, c.justSnapCount, anchorSnapCount);
    const existing = merged.get(id);
    if (!existing) {
      const sourceMap = new Map<string, RawSweepCandidate>();
      sourceMap.set(c.label, c);
      merged.set(id, { entry: { ...c }, sourceMap });
    } else {
      const prevSrc = existing.sourceMap.get(c.label);
      if (!prevSrc || compareCandidatePriority(c, prevSrc) < 0) {
        existing.sourceMap.set(c.label, c);
      }
      if (compareCandidatePriority(c, existing.entry) < 0) {
        existing.entry.kind = c.kind;
        existing.entry.label = c.label;
        existing.entry.intentCount = c.intentCount;
        existing.entry.intentLuckGP = c.intentLuckGP;
        existing.entry.intentSectionCap = c.intentSectionCap;
        existing.entry.originRank = c.originRank;
      }
      if (c.proven) existing.entry.proven = true;
      if (c.score > existing.entry.score) {
        existing.entry.score = c.score;
        if (c.rankScores) {
          existing.entry.baseScoreMean = c.baseScoreMean;
          existing.entry.gekisoRawSum = c.gekisoRawSum;
          existing.entry.rankScores = c.rankScores;
        }
      } else if (!existing.entry.rankScores && c.rankScores) {
        existing.entry.baseScoreMean = c.baseScoreMean;
        existing.entry.gekisoRawSum = c.gekisoRawSum;
        existing.entry.rankScores = c.rankScores;
      }
      if (c.sectionMetric > existing.entry.sectionMetric) {
        existing.entry.sectionMetric = c.sectionMetric;
        existing.entry.sectionMetrics = c.sectionMetrics;
      }
    }
  }

  const effectiveRefId =
    options?.refBaseId && merged.has(options.refBaseId) ? options.refBaseId : baseId;
  const refRecord = merged.get(effectiveRefId) ?? merged.get(baseId) ?? [...merged.values()][0];
  const refScore = refRecord.entry.score;
  const refMetric = refRecord.entry.sectionMetric;
  const refRankScores = refRecord.entry.rankScores;
  const baseDisplayLabel =
    anchorSnapCount !== undefined && anchorSnapCount > 0 ? `${anchorSnapCount}장 기준 1위` : '기준 1위';

  const entries: SweepDeckEntry[] = [...merged.entries()].map(([id, { entry, sourceMap }]) => {
    const scoreDelta = entry.score - refScore;
    const scoreLossPercent =
      refScore > 0 ? Math.round(((refScore - entry.score) / refScore) * 10000) / 100 : 0;
    const sectionMetricGainPercent =
      refMetric > 0 ? Math.round(((entry.sectionMetric - refMetric) / refMetric) * 1000) / 10 : 0;
    const sortedSources = [...sourceMap.values()]
      .sort(compareCandidatePriority)
      .map((s) =>
        s.kind === 'zero-base'
          ? '0장 기준 1위'
          : s.kind === 'base'
          ? baseDisplayLabel
          : s.label
      );
    const uniqueSources = [...new Set(sortedSources)];
    const rankTier: RankReversalTier | undefined =
      id === effectiveRefId
        ? 'base'
        : entry.rankScores && refRankScores
        ? classifyRankReversalTier(entry.rankScores, refRankScores)
        : undefined;

    return {
      id,
      label:
        entry.kind === 'zero-base'
          ? '0장 기준 1위'
          : entry.kind === 'base'
          ? baseDisplayLabel
          : entry.label,
      sources: uniqueSources,
      kind: entry.kind,
      ...(entry.justSnapCount !== undefined ? { justSnapCount: entry.justSnapCount } : {}),
      ...(entry.justWindowPercent !== undefined
        ? { justWindowPercent: entry.justWindowPercent }
        : {}),
      ...(entry.justWindowMs !== undefined ? { justWindowMs: entry.justWindowMs } : {}),
      intentCount: entry.kind === 'count' ? entry.intentCount ?? entry.missionCount : undefined,
      intentLuckGP:
        entry.kind === 'luck-gp'
          ? entry.intentLuckGP ??
            (entry.luckDetail
              ? { g: entry.luckDetail.gaugeCount, p: entry.luckDetail.ptCount }
              : undefined)
          : undefined,
      intentSectionCap: entry.kind === 'sections' ? entry.intentSectionCap : undefined,
      members: entry.members,
      snaps: entry.snaps,
      power: entry.power,
      slotPowers: entry.slotPowers,
      score: entry.score,
      scoreDelta,
      scoreLossPercent,
      baseScoreMean: entry.baseScoreMean,
      gekisoRawSum: entry.gekisoRawSum,
      rankScores: entry.rankScores,
      rankTier,
      sectionMetric: entry.sectionMetric,
      sectionMetrics: entry.sectionMetrics,
      sectionMetricGainPercent,
      missionCount: entry.missionCount,
      luckDetail: entry.luckDetail,
      proven: entry.proven,
      pareto: true,
    };
  });

  // Pareto dominance (scoped per snap-count layer!) + Global reference (0장 for JUST, else base) 4->1 reachability test:
  // 1) Reference base deck (0장) and default anchor base deck (1장) are always kept on their respective frontiers.
  // 2) Within each snap-count layer, any deck strictly dominated in (score, sectionMetric) is 'dominated'.
  // 3) Any other deck that cannot beat Reference Base #1 even jumping 4~5th -> 1st ('impossible') is
  //    excluded from Pareto ('unreachable'), treated identically to dominated candidates.
  const SCORE_EPS = 1;
  const METRIC_EPS = 0.05;

  const byLayer = new Map<number, SweepDeckEntry[]>();
  for (const e of entries) {
    const lk = e.justSnapCount ?? -1;
    const arr = byLayer.get(lk) ?? [];
    arr.push(e);
    byLayer.set(lk, arr);
  }

  for (const [, layerEntries] of byLayer.entries()) {
    const layerBase =
      layerEntries.find(
        (e) => e.id === baseId || e.kind === 'zero-base' || e.kind === 'snap-base'
      ) ?? null;
    for (const b of layerEntries) {
      if (b.id === effectiveRefId || b.id === baseId) {
        b.pareto = true;
        continue;
      }
      if (
        layerBase &&
        layerBase.id !== b.id &&
        b.sectionMetric <= layerBase.sectionMetric + METRIC_EPS &&
        b.score <= layerBase.score + SCORE_EPS
      ) {
        b.pareto = false;
        b.nonParetoReason = 'dominated';
        continue;
      }
      for (const a of layerEntries) {
        if (a.id === b.id) continue;
        const geScore = a.score >= b.score - SCORE_EPS;
        const geMetric = a.sectionMetric >= b.sectionMetric - METRIC_EPS;
        const gtEither = a.score > b.score + SCORE_EPS || a.sectionMetric > b.sectionMetric + METRIC_EPS;
        if (geScore && geMetric && gtEither) {
          b.pareto = false;
          b.nonParetoReason = 'dominated';
          break;
        }
      }
      if (b.pareto && b.rankTier === 'impossible') {
        b.pareto = false;
        b.nonParetoReason = 'unreachable';
      }
    }
  }

  entries.sort((a, b) => {
    if (a.pareto !== b.pareto) return a.pareto ? -1 : 1;
    const sa = a.justSnapCount ?? 0;
    const sb = b.justSnapCount ?? 0;
    if (sa !== sb) return sa - sb;
    if (a.pareto) {
      // Frontier: highest score (layer base) at top -> descending score / ascending sectionMetric staircase
      return b.score - a.score || a.sectionMetric - b.sectionMetric;
    }
    // Non-Pareto: unreachable & dominated sorted by score DESC
    return b.score - a.score || b.sectionMetric - a.sectionMetric;
  });

  return entries;
}

// ===== Pareto Deck Adoption & Post-Recalculation Resolution =====

export function buildIntentFromSweepEntry(entry: SweepDeckEntry): DeckSelectionIntent {
  const loss = Math.max(0, Number.isFinite(entry.scoreLossPercent) ? entry.scoreLossPercent : 0);
  const snapExtra =
    entry.justSnapCount !== undefined ? { justSnapCount: entry.justSnapCount } : {};
  if (entry.kind === 'zero-base' || entry.kind === 'snap-base') {
    return {
      kind: 'snap-base',
      ...snapExtra,
      targetLossPercent: loss,
    };
  }
  if (entry.kind === 'count') {
    return {
      kind: 'count',
      ...snapExtra,
      targetCount: entry.intentCount ?? entry.missionCount,
      targetLossPercent: loss,
    };
  }
  if (entry.kind === 'luck-gp') {
    const gp =
      entry.intentLuckGP ??
      (entry.luckDetail
        ? { g: entry.luckDetail.gaugeCount, p: entry.luckDetail.ptCount }
        : { g: 0, p: 0 });
    return {
      kind: 'luck-gp',
      targetLuckGP: { g: gp.g, p: gp.p },
      targetLossPercent: loss,
    };
  }
  if (entry.kind === 'sections') {
    return {
      kind: 'sections',
      ...snapExtra,
      targetLossPercent: loss,
    };
  }
  return {
    kind: 'candidates',
    ...snapExtra,
    targetLossPercent: loss,
  };
}

export function formatSelectionIntent(intent: DeckSelectionIntent, mission: MissionKey): string {
  const tag = mission === 'just' ? 'JUST' : mission === 'combo' ? 'COMBO' : 'LUCK';
  const snapPrefix =
    mission === 'just' && intent.justSnapCount !== undefined ? `${intent.justSnapCount}장 · ` : '';
  if (intent.kind === 'snap-base') {
    return `${intent.justSnapCount ?? '?'}장 기준 1위`;
  }
  if (intent.kind === 'count') {
    return `${snapPrefix}${tag} ${intent.targetCount ?? 0}명`;
  }
  if (intent.kind === 'luck-gp' && intent.targetLuckGP) {
    const { g, p } = intent.targetLuckGP;
    if (p === 0) return `LUCK 게이지 ${g}명`;
    if (g === 0) return `LUCK pt ${p}명`;
    return `LUCK ${g}+${p}`;
  }
  if (intent.kind === 'sections') {
    return `${snapPrefix}구간최적 ≤${intent.targetLossPercent.toFixed(1)}%`;
  }
  return `${snapPrefix}다목적 후보`;
}

export function buildDeckSelectionFromEntry(
  entry: SweepDeckEntry,
  options?: {
    overrideIntent?: DeckSelectionIntent;
    resolution?: DeckSelectionResolution;
    selectedAt?: number;
  }
): DeckSelection {
  const kind: DeckSelection['kind'] =
    entry.kind === 'base'
      ? 'candidates'
      : entry.kind === 'zero-base'
      ? 'snap-base'
      : entry.kind;
  const intent = options?.overrideIntent ?? buildIntentFromSweepEntry(entry);
  const displayLabel =
    entry.justSnapCount !== undefined &&
    entry.kind !== 'zero-base' &&
    entry.kind !== 'snap-base' &&
    entry.kind !== 'base' &&
    !entry.label.includes('장')
      ? `${entry.justSnapCount}장 · ${entry.label}`
      : entry.label;
  return {
    deckId: entry.id,
    label: displayLabel,
    kind,
    intent,
    snapshot: {
      leader: entry.members[0],
      members: [...entry.members],
      snaps: [...entry.snaps],
      score: entry.score,
      power: entry.power,
      ...(entry.justSnapCount !== undefined ? { justSnapCount: entry.justSnapCount } : {}),
      ...(entry.justWindowPercent !== undefined
        ? { justWindowPercent: entry.justWindowPercent }
        : {}),
      ...(entry.justWindowMs !== undefined ? { justWindowMs: entry.justWindowMs } : {}),
      sectionMetric: entry.sectionMetric,
      sectionMetrics: entry.sectionMetrics ? [...entry.sectionMetrics] : undefined,
      scoreLossPercent: entry.scoreLossPercent,
      sectionMetricGainPercent: entry.sectionMetricGainPercent,
      missionCount: entry.missionCount,
      luckDetail: entry.luckDetail ? { ...entry.luckDetail } : undefined,
      slotPowers: entry.slotPowers ? [...entry.slotPowers] : undefined,
    },
    selectedAt: options?.selectedAt ?? Date.now(),
    resolution: options?.resolution,
  };
}

export interface PreviousDeckCurrentEval {
  score: number;
  power: number;
  sectionMetric: number;
  sectionMetrics?: [number, number, number];
}

export interface ResolveSelectionParams {
  mission: MissionKey;
  previousSelection: DeckSelection;
  sweepEntries: SweepDeckEntry[];
  previousDeckEval?: PreviousDeckCurrentEval | null;
}

export interface ResolveSelectionOutput {
  /** null means base (#1) is now active */
  nextSelection: DeckSelection | null;
  /** The resolved active entry from sweepEntries */
  activeEntry: SweepDeckEntry | null;
  /** Resolution metadata (stored on RuleResult.selectionResolution and nextSelection.resolution) */
  resolution: DeckSelectionResolution;
}

function sortByScoreDesc(list: SweepDeckEntry[]): SweepDeckEntry[] {
  return [...list].sort((a, b) => b.score - a.score || b.sectionMetric - a.sectionMetric);
}

function findIntentMatchesOnPareto(
  paretoEntries: SweepDeckEntry[],
  layerBaseEntry: SweepDeckEntry | null,
  intent: DeckSelectionIntent
): SweepDeckEntry[] {
  if (intent.kind === 'snap-base') {
    const exact = paretoEntries.filter(
      (e) => e.kind === 'zero-base' || e.kind === 'snap-base' || e.kind === 'base'
    );
    if (exact.length > 0) return sortByScoreDesc(exact);
    return layerBaseEntry ? [layerBaseEntry] : [];
  }

  if (intent.kind === 'count') {
    const k = intent.targetCount ?? 0;
    if (k <= 0) return [];
    const exact = paretoEntries.filter(
      (e) => e.kind === 'count' && (e.intentCount ?? e.missionCount) === k
    );
    if (exact.length > 0) return sortByScoreDesc(exact);
    // If the layer's base #1 itself already satisfies >= k mission members, count:k sweep is skipped because base IS the max-score >=k deck
    if (layerBaseEntry && layerBaseEntry.missionCount >= k) return [layerBaseEntry];
    return [];
  }

  if (intent.kind === 'luck-gp' && intent.targetLuckGP) {
    const { g, p } = intent.targetLuckGP;
    const exact = paretoEntries.filter((e) => {
      if (e.kind !== 'luck-gp') return false;
      const eg = e.intentLuckGP?.g ?? e.luckDetail?.gaugeCount;
      const ep = e.intentLuckGP?.p ?? e.luckDetail?.ptCount;
      return eg === g && ep === p;
    });
    if (exact.length > 0) return sortByScoreDesc(exact);
    if (
      layerBaseEntry?.luckDetail &&
      layerBaseEntry.luckDetail.gaugeCount >= g &&
      layerBaseEntry.luckDetail.ptCount >= p
    ) {
      return [layerBaseEntry];
    }
    return [];
  }

  if (intent.kind === 'sections') {
    const maxLoss = Math.max(0, intent.targetLossPercent) + 0.5;
    const withinCap = paretoEntries.filter(
      (e) =>
        e.kind !== 'base' &&
        e.kind !== 'zero-base' &&
        e.kind !== 'snap-base' &&
        e.scoreLossPercent <= maxLoss
    );
    if (withinCap.length > 0) {
      // Sections intent ("구간최적 <= L%"): highest sectionMetric within cap, tie-break by highest score
      const best = [...withinCap].sort(
        (a, b) => b.sectionMetric - a.sectionMetric || b.score - a.score
      )[0];
      return [best];
    }
    return [];
  }

  // 'candidates' has no explicit constraint intent -> falls through to dominators -> base
  return [];
}

/**
 * Resolves a previously adopted non-base Pareto deck against a freshly computed Pareto frontier.
 *
 * Unified rules:
 * - For layered JUST selections (`intent.justSnapCount !== undefined`), scopes Rule 0 & Intent Match
 *   to that snap-count layer and Dominators to `>= targetSnapCount` so we never silently downgrade
 *   the player's JUST snap count!
 * - Rule 0 (Unchanged): Previous deck still sits on the new Pareto frontier with no intent conflict -> keep quietly.
 * - Otherwise, single 3-step ladder (highest score within each tier):
 *   1. Intent match (snap-base / count / luck-gp / sections ceiling)
 *   2. Strict dominators of previous deck (evaluated under current box & attribute) -> highest score
 *   3. Fallback -> layer base (if present) or global base #1 with review prompt
 */
export function resolveSelectionAfterSweep(
  params: ResolveSelectionParams
): ResolveSelectionOutput {
  const { mission, previousSelection, sweepEntries, previousDeckEval } = params;
  const now = Date.now();
  const SCORE_EPS = 1;
  const METRIC_EPS = 0.05;

  const paretoEntries = sweepEntries.filter((e) => e.pareto);
  const baseEntry = paretoEntries.find((e) => e.kind === 'base') ?? paretoEntries[0] ?? null;
  const refBaseEntry = paretoEntries.find((e) => e.kind === 'zero-base') ?? baseEntry;

  if (!baseEntry) {
    return {
      nextSelection: null,
      activeEntry: null,
      resolution: {
        status: 'fallback-base',
        note: '파레토 결과 없음 · 기준 1위 적용',
        previousDeckId: previousSelection.deckId,
        resolvedAt: now,
      },
    };
  }

  const intent = previousSelection.intent;
  const hasLayers = sweepEntries.some((e) => e.justSnapCount !== undefined);
  const targetSnapCount =
    mission === 'just' && hasLayers
      ? intent.justSnapCount ?? previousSelection.snapshot.justSnapCount
      : undefined;

  const scopedSweepEntries =
    targetSnapCount !== undefined
      ? sweepEntries.filter((e) => e.justSnapCount === targetSnapCount)
      : sweepEntries;
  const scopedParetoEntries =
    targetSnapCount !== undefined
      ? paretoEntries.filter((e) => e.justSnapCount === targetSnapCount)
      : paretoEntries;
  const scopedBaseEntry =
    scopedParetoEntries.find(
      (e) => e.kind === 'base' || e.kind === 'zero-base' || e.kind === 'snap-base'
    ) ??
    scopedParetoEntries[0] ??
    null;

  const prevCanonId = deckCanonicalId(
    previousSelection.snapshot.members,
    previousSelection.snapshot.snaps
  );

  // Apples-to-apples evaluation of D_old under the NEW box & NEW attribute
  const existingInSweep =
    scopedSweepEntries.find((e) => e.id === previousSelection.deckId) ??
    scopedSweepEntries.find((e) => deckCanonicalId(e.members, e.snaps) === prevCanonId) ??
    sweepEntries.find((e) => deckCanonicalId(e.members, e.snaps) === prevCanonId) ??
    null;
  const refScoreForLoss = refBaseEntry?.score ?? baseEntry.score;
  const prevEval = existingInSweep
    ? {
        score: existingInSweep.score,
        sectionMetric: existingInSweep.sectionMetric,
        scoreLossPercent: existingInSweep.scoreLossPercent,
      }
    : previousDeckEval
    ? {
        score: previousDeckEval.score,
        sectionMetric: previousDeckEval.sectionMetric,
        scoreLossPercent:
          refScoreForLoss > 0
            ? Math.round(((refScoreForLoss - previousDeckEval.score) / refScoreForLoss) * 10000) /
              100
            : 0,
      }
    : null;

  const exactOnPareto =
    scopedParetoEntries.find((e) => e.id === previousSelection.deckId) ??
    scopedParetoEntries.find((e) => deckCanonicalId(e.members, e.snaps) === prevCanonId) ??
    null;
  const intentLabel = formatSelectionIntent(intent, mission);

  // Strict dominators over D_old under current box & attribute, sorted by score DESC
  // When targeting a specific JUST snap count, only consider decks with >= targetSnapCount!
  const dominatorPool =
    targetSnapCount !== undefined
      ? paretoEntries.filter((e) => (e.justSnapCount ?? 0) >= targetSnapCount)
      : paretoEntries;

  const dominators = prevEval
    ? sortByScoreDesc(
        dominatorPool.filter(
          (e) =>
            e.id !== previousSelection.deckId &&
            e.id !== exactOnPareto?.id &&
            e.score >= prevEval.score - SCORE_EPS &&
            e.sectionMetric >= prevEval.sectionMetric - METRIC_EPS &&
            (e.score > prevEval.score + SCORE_EPS || e.sectionMetric > prevEval.sectionMetric + METRIC_EPS)
        )
      )
    : [];
  const dominatorIds = dominators.map((e) => e.id);
  const baseIsDominator = dominators.some((e) => e.kind === 'base');

  const intentMatches = findIntentMatchesOnPareto(scopedParetoEntries, scopedBaseEntry, intent);

  // ===== RULE 0: Previous deck still on Pareto with no intent conflict =====
  if (exactOnPareto) {
    if (exactOnPareto.kind === 'base') {
      const resolution: DeckSelectionResolution = {
        status: 'kept',
        note: '채택 덱이 새 기준 1위로 승격됨',
        previousDeckId: previousSelection.deckId,
        previousDeckStillOnPareto: true,
        previousDeckEval: prevEval ?? undefined,
        resolvedAt: now,
      };
      return {
        nextSelection: null,
        activeEntry: exactOnPareto,
        resolution,
      };
    }

    let hasIntentConflict = false;
    if (intent.kind === 'snap-base' || intent.kind === 'count' || intent.kind === 'luck-gp') {
      hasIntentConflict = intentMatches.length > 0 && intentMatches[0].id !== exactOnPareto.id;
    } else if (intent.kind === 'sections') {
      hasIntentConflict = exactOnPareto.scoreLossPercent > intent.targetLossPercent + 1.0;
    } else {
      hasIntentConflict = exactOnPareto.scoreLossPercent > intent.targetLossPercent + 5.0;
    }

    if (!hasIntentConflict) {
      const resolution: DeckSelectionResolution = {
        status: 'kept',
        note: '채택 덱 유지됨',
        previousDeckId: previousSelection.deckId,
        previousDeckStillOnPareto: true,
        previousDeckEval: prevEval ?? undefined,
        resolvedAt: now,
      };
      // Preserve stable saved intent (e.g. don't drift sections ceiling downward when D_old improves)
      const preservedIntent =
        exactOnPareto.kind === intent.kind ? intent : buildIntentFromSweepEntry(exactOnPareto);
      const nextSelection = buildDeckSelectionFromEntry(exactOnPareto, {
        overrideIntent: preservedIntent,
        resolution,
        selectedAt: previousSelection.selectedAt,
      });
      return {
        nextSelection,
        activeEntry: exactOnPareto,
        resolution,
      };
    }
  }

  // ===== STEP 1: Intent match (highest score within intent) =====
  if (intentMatches.length > 0) {
    const chosen = intentMatches[0];
    const chosenIsDominator = dominatorIds.includes(chosen.id);
    const metricDropped = Boolean(
      prevEval && chosen.sectionMetric < prevEval.sectionMetric - METRIC_EPS
    );

    let note: string;
    if (chosen.kind === 'base') {
      note = baseIsDominator
        ? `기준 1위가 의도(${intentLabel}) 충족 · 상위 호환`
        : `기준 1위가 기존 의도(${intentLabel}) 충족`;
    } else if (exactOnPareto) {
      note = `의도(${intentLabel}) 추적 · 기존 덱도 파레토 잔존`;
    } else if (dominators.length >= 2 && chosenIsDominator) {
      note = `의도(${intentLabel}) 일치 · 상위 호환 ${dominators.length}개 중 채택`;
    } else if (chosenIsDominator) {
      note = `의도(${intentLabel}) 업그레이드`;
    } else {
      note = `의도(${intentLabel}) 추적`;
    }

    const resolution: DeckSelectionResolution = {
      status: 'intent-matched',
      note,
      previousDeckId: previousSelection.deckId,
      previousDeckStillOnPareto: Boolean(exactOnPareto),
      previousDeckEval: prevEval ?? undefined,
      dominatorIds: dominatorIds.length ? dominatorIds : undefined,
      baseIsDominator: baseIsDominator || undefined,
      needsReview: Boolean(exactOnPareto || metricDropped),
      resolvedAt: now,
    };

    if (chosen.kind === 'base') {
      return {
        nextSelection: null,
        activeEntry: chosen,
        resolution,
      };
    }

    const nextIntent =
      chosen.kind === intent.kind && intent.kind === 'sections'
        ? intent
        : buildIntentFromSweepEntry(chosen);

    return {
      nextSelection: buildDeckSelectionFromEntry(chosen, {
        overrideIntent: nextIntent,
        resolution,
      }),
      activeEntry: chosen,
      resolution,
    };
  }

  // ===== STEP 2: Strict dominators -> highest total score =====
  if (dominators.length > 0) {
    const chosen = dominators[0];
    const note =
      chosen.kind === 'base'
        ? dominators.length >= 2
          ? `상위 호환 ${dominators.length}개 중 최고 총점 (기준 1위)`
          : '기준 1위가 기존 채택 덱보다 상위 호환'
        : dominators.length >= 2
        ? `상위 호환 ${dominators.length}개 중 최고 총점`
        : '기존 채택 덱보다 명백한 업그레이드';

    const resolution: DeckSelectionResolution = {
      status: 'upgraded',
      note,
      previousDeckId: previousSelection.deckId,
      previousDeckStillOnPareto: Boolean(exactOnPareto),
      previousDeckEval: prevEval ?? undefined,
      dominatorIds,
      baseIsDominator: baseIsDominator || undefined,
      needsReview: dominators.length >= 2,
      resolvedAt: now,
    };

    if (chosen.kind === 'base') {
      return {
        nextSelection: null,
        activeEntry: chosen,
        resolution,
      };
    }

    return {
      nextSelection: buildDeckSelectionFromEntry(chosen, { resolution }),
      activeEntry: chosen,
      resolution,
    };
  }

  // ===== STEP 3: Fallback -> layer base (if still viable) or global base #1 =====
  if (targetSnapCount !== undefined && scopedBaseEntry && scopedBaseEntry.kind !== 'base') {
    const resolution: DeckSelectionResolution = {
      status: 'fallback-base',
      note: `${targetSnapCount}장 파레토 변동 · ${targetSnapCount}장 기준 1위로 이동 (재선택 권장)`,
      previousDeckId: previousSelection.deckId,
      previousDeckStillOnPareto: Boolean(exactOnPareto),
      previousDeckEval: prevEval ?? undefined,
      needsReview: true,
      resolvedAt: now,
    };
    return {
      nextSelection: buildDeckSelectionFromEntry(scopedBaseEntry, { resolution }),
      activeEntry: scopedBaseEntry,
      resolution,
    };
  }

  const hasAlternatives = paretoEntries.length > 1;
  const fallbackNote =
    targetSnapCount !== undefined && scopedParetoEntries.length === 0
      ? `${targetSnapCount}장 레이어 역전 불가/없음 · 기준 1위로 복귀`
      : hasAlternatives
      ? '파레토 변동 · 기준 1위로 복귀 (재선택 권장)'
      : '파레토 대안 없음 · 기준 1위로 복귀';

  const resolution: DeckSelectionResolution = {
    status: 'fallback-base',
    note: fallbackNote,
    previousDeckId: previousSelection.deckId,
    previousDeckStillOnPareto: Boolean(exactOnPareto),
    previousDeckEval: prevEval ?? undefined,
    needsReview: true,
    resolvedAt: now,
  };

  return {
    nextSelection: null,
    activeEntry: baseEntry,
    resolution,
  };
}

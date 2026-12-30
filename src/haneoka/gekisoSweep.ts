import type {
  BandId,
  BoxMember,
  CatalogMember,
  HaneokaCatalog,
  MissionKey,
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

export interface RawSweepCandidate {
  label: string;
  kind: SweepDeckEntry['kind'];
  members: string[];
  snaps: (string | null)[];
  power: number;
  slotPowers?: number[];
  score: number;
  sectionMetric: number;
  sectionMetrics?: [number, number, number];
  missionCount: number;
  luckDetail?: SweepLuckDetail;
  proven: boolean;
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

/**
 * Deduplicates candidate decks, merges source labels, computes deltas relative to base,
 * and marks the exact (Total Score, Real Section Metric) Pareto frontier.
 */
export function finalizeParetoSweepEntries(
  baseId: string,
  candidates: RawSweepCandidate[]
): SweepDeckEntry[] {
  if (!candidates.length) return [];

  const merged = new Map<
    string,
    {
      entry: RawSweepCandidate;
      sources: string[];
    }
  >();

  for (const c of candidates) {
    const id = deckCanonicalId(c.members, c.snaps);
    const existing = merged.get(id);
    if (!existing) {
      merged.set(id, { entry: { ...c }, sources: [c.label] });
    } else {
      if (!existing.sources.includes(c.label)) existing.sources.push(c.label);
      const kindPriority = (k: SweepDeckEntry['kind']) =>
        k === 'base' ? 0 : k === 'count' || k === 'luck-gp' ? 1 : k === 'sections' ? 2 : 3;
      if (kindPriority(c.kind) < kindPriority(existing.entry.kind)) {
        existing.entry.kind = c.kind;
        existing.entry.label = c.label;
      }
      if (c.proven) existing.entry.proven = true;
      if (c.score > existing.entry.score) existing.entry.score = c.score;
      if (c.sectionMetric > existing.entry.sectionMetric) {
        existing.entry.sectionMetric = c.sectionMetric;
        existing.entry.sectionMetrics = c.sectionMetrics;
      }
    }
  }

  const baseRecord = merged.get(baseId) ?? [...merged.values()][0];
  const baseScore = baseRecord.entry.score;
  const baseMetric = baseRecord.entry.sectionMetric;

  const entries: SweepDeckEntry[] = [...merged.entries()].map(([id, { entry, sources }]) => {
    const scoreDelta = entry.score - baseScore;
    const scoreLossPercent =
      baseScore > 0 ? Math.round(((baseScore - entry.score) / baseScore) * 10000) / 100 : 0;
    const sectionMetricGainPercent =
      baseMetric > 0 ? Math.round(((entry.sectionMetric - baseMetric) / baseMetric) * 1000) / 10 : 0;
    return {
      id,
      label: entry.kind === 'base' ? '기준 1위' : entry.label,
      sources,
      kind: entry.kind,
      members: entry.members,
      snaps: entry.snaps,
      power: entry.power,
      slotPowers: entry.slotPowers,
      score: entry.score,
      scoreDelta,
      scoreLossPercent,
      sectionMetric: entry.sectionMetric,
      sectionMetrics: entry.sectionMetrics,
      sectionMetricGainPercent,
      missionCount: entry.missionCount,
      luckDetail: entry.luckDetail,
      proven: entry.proven,
      pareto: true,
    };
  });

  // Pareto dominance test in (score, sectionMetric):
  // Base deck is always kept on the frontier as the anchor.
  // Any non-base deck with neither higher sectionMetric nor higher score than base, OR
  // strictly dominated by another deck on BOTH axes, is marked pareto = false.
  const SCORE_EPS = 1;
  const METRIC_EPS = 0.05;

  for (const b of entries) {
    if (b.id === baseId) {
      b.pareto = true;
      continue;
    }
    if (b.sectionMetric <= baseMetric + METRIC_EPS && b.score <= baseScore + SCORE_EPS) {
      b.pareto = false;
      continue;
    }
    for (const a of entries) {
      if (a.id === b.id) continue;
      const geScore = a.score >= b.score - SCORE_EPS;
      const geMetric = a.sectionMetric >= b.sectionMetric - METRIC_EPS;
      const gtEither = a.score > b.score + SCORE_EPS || a.sectionMetric > b.sectionMetric + METRIC_EPS;
      if (geScore && geMetric && gtEither) {
        b.pareto = false;
        break;
      }
    }
  }

  entries.sort((a, b) => {
    if (a.pareto !== b.pareto) return a.pareto ? -1 : 1;
    if (a.pareto) {
      // Frontier: highest score (base) at top -> descending score / ascending sectionMetric staircase
      return b.score - a.score || a.sectionMetric - b.sectionMetric;
    }
    return b.sectionMetric - a.sectionMetric || b.score - a.score;
  });

  return entries;
}

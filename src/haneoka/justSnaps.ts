import type {
  BandId,
  BoxSnap,
  HaneokaCatalog,
  JustSnapTierInfo,
  JustWindowMode,
  RuleSettings,
} from '../types';
import { getRarityRank } from '../types';
import { pickLocalized } from './api';

export interface JustSnapCandidate {
  cardId: number;
  key: string;
  name: string;
  rarity: number;
  image: string;
  rank: number;
  maxRank: number;
  isSteady: boolean; // rank 5 -> triggerType 2 (passive all-song)
  durationSec: number; // 0 when steady, else 2..5
  bonusPercent: number; // e.g. 300, 200, 100 for THIS band
  hasBandBonus: boolean;
}

export interface ResolvedJustWindow {
  baseMs: number;
  percent: number;
  minimumMs: number;
  eligibleSnaps: JustSnapCandidate[];
  selectedSnaps: JustSnapCandidate[];
  allJustSnapsCount: number;
  steadyJustSnapsCount: number;
}

/**
 * Base JUST tap timing window from Haneoka liveTools (normally ±2 ms).
 */
export function getBaseJustMs(catalog: HaneokaCatalog | null): number {
  if (!catalog?.liveTools?.judgementTiming) return 2;
  const row = catalog.liveTools.judgementTiming.find(
    (r) =>
      Number(r.noteJudgementType) === 1 &&
      Number(r.noteSimulateJudgement) === 6 &&
      Number(r.assistLevel) === 0
  );
  if (!row) return 2;
  return Math.min(Number(row.beforeMs), Number(row.afterMs));
}

function getTargetBandId(catalog: HaneokaCatalog, targetId: number): number | null {
  const t = catalog.skillReference?.targets?.find((x) => Number(x.id) === targetId);
  if (!t) return null;
  const b = Number(t.bandID ?? t.bandId ?? 0);
  return b > 0 ? b : null;
}

function getMaxSnapRank(catalog: HaneokaCatalog, awakeningGroup: number): number {
  let mx = 1;
  for (const r of catalog.progression?.supportCardRanks || []) {
    if (Number(r.group) === awakeningGroup && Number(r.rank) > mx) {
      mx = Number(r.rank);
    }
  }
  return mx;
}

function getGekisoSupportSkillLevel(
  catalog: HaneokaCatalog,
  awakeningGroup: number,
  rank: number,
  slotIndex: number
): number {
  const row = (catalog.progression?.supportCardRanks || []).find(
    (r) => Number(r.group) === awakeningGroup && Number(r.rank) === rank
  );
  if (!row) return Math.max(1, Math.min(5, rank));
  return slotIndex === 0 ? Number(row.gekisouSupportSkill01Level ?? rank) : Number(row.gekisouSupportSkill02Level ?? rank);
}

/**
 * Inspects user's owned snaps (or all snaps in theoretical scope) and computes
 * each JUST-judgment-widening snap's exact +% bonus for `bandId`.
 *
 * Rules confirmed from Haneoka game data (skillEffectType === 4004):
 * - Band-matching bonus applies automatically (SSR +300% / +200%, SR +200% / +100%).
 * - Rank 5 (skill Lv.5) has triggerType === 2 (steady / passive all-song).
 * - Rank 1..4 (skill Lv.1..4) has triggerType === 1 (timed 2..5s -> partial mode only).
 */
export function getJustWindowSnapCandidates(
  catalog: HaneokaCatalog,
  bandId: BandId,
  snaps: BoxSnap[],
  unknownPolicy: 'max' | 'min' = 'max'
): JustSnapCandidate[] {
  const condMap = new Map(
    (catalog.skillReference?.conditions || []).map((c) => [Number(c.id), c])
  );
  const csetMap = new Map<number, number[]>();
  for (const cs of catalog.skillReference?.conditionSets || []) {
    const g = Number(cs.group);
    const prev = csetMap.get(g) ?? [];
    prev.push(...(cs.conditionIds || []).map(Number));
    csetMap.set(g, prev);
  }

  const out: JustSnapCandidate[] = [];

  for (const owned of snaps) {
    const card = catalog.snapshots[String(owned.cardId)];
    if (!card) continue;
    const maxRank = getMaxSnapRank(catalog, card.awakeningGroup);
    const effectiveRank = owned.rank ?? (unknownPolicy === 'max' ? maxRank : 1);

    let bestPercent = 0;
    let isSteady = false;
    let durationSec = 0;
    let hasBandBonus = false;

    const skillIds = card.gekisoSupportSkillIds || [];
    for (let slot = 0; slot < skillIds.length; slot++) {
      const skId = skillIds[slot];
      if (!skId) continue;
      const sk = catalog.skills?.gekisoSupport?.[String(skId)];
      if (!sk?.effects?.length) continue;

      const skLevel = getGekisoSupportSkillLevel(catalog, card.awakeningGroup, effectiveRank, slot);
      for (const rawEff of sk.effects) {
        const e = rawEff as Record<string, unknown>;
        const et = Number(e.skillEffectType ?? e.effectType ?? 0);
        const lv = Number(e.level ?? 1);
        if (et !== 4004 || lv !== skLevel) continue;

        const cg = Number(e.skillConditionGroup ?? e.conditionGroup ?? 0);
        const triggerType = Number(e.skillTriggerType ?? e.triggerType ?? 1);
        const activeSec = Number(e.activationTimeSecond ?? 0);
        const pct = Number(e.effectValue ?? 0) / 100; // 10000 -> 100%, 30000 -> 300%

        // Evaluate band condition (conditionType === 5000: equipped member belongs to target band)
        let matches = true;
        let positiveBandMatch = false;
        if (cg > 0) {
          const cids = csetMap.get(cg) ?? [];
          for (const cid of cids) {
            const c = condMap.get(cid);
            if (!c) continue;
            if (Number(c.conditionType) === 5000) {
              const targetBands = (c.conditionTargetIDs || [])
                .map((tid) => getTargetBandId(catalog, Number(tid)))
                .filter((x): x is number => x !== null);
              const inBand = targetBands.includes(bandId);
              if (Boolean(c.isPositive) !== inBand) {
                matches = false;
                break;
              }
              if (c.isPositive && inBand) positiveBandMatch = true;
            }
          }
        }

        if (matches && pct > bestPercent) {
          bestPercent = pct;
          isSteady = triggerType === 2;
          durationSec = activeSec;
          hasBandBonus = positiveBandMatch;
        }
      }
    }

    if (bestPercent > 0) {
      out.push({
        cardId: card.id,
        key: owned.key,
        name: pickLocalized(card.name, `Snap #${card.id}`),
        rarity: card.rarity,
        image: card.image,
        rank: effectiveRank,
        maxRank,
        isSteady,
        durationSec,
        bonusPercent: bestPercent,
        hasBandBonus,
      });
    }
  }

  out.sort(
    (a, b) =>
      b.bonusPercent - a.bonusPercent ||
      Number(b.isSteady) - Number(a.isSteady) ||
      getRarityRank(b.rarity) - getRarityRank(a.rarity) ||
      a.cardId - b.cardId
  );
  return out;
}

export function formatJustMs(ms: number): string {
  const rounded = Math.round(ms * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatJustTierWindow(percent: number, ms: number): string {
  return `+${Math.round(percent)}% · ±${formatJustMs(ms)}ms`;
}

export function formatJustTierLabel(tier: {
  snapCount: number;
  percent: number;
  minimumMs: number;
}): string {
  return `${tier.snapCount}장 (${formatJustTierWindow(tier.percent, tier.minimumMs)})`;
}

/**
 * Returns the passive steady (Rank 5) JUST snap-count tiers for a band:
 * - When >= 1 steady JUST snap is available (respecting `noSnaps` & `excludedSnaps`):
 *   `1장 .. min(5, steadyCount)장` (1장 is the Stage-1 anchor & 4->1 cutoff base).
 * - When 0 steady JUST snaps are available: `[0장]` fallback so the rule still solves cleanly.
 */
export function getSteadyJustSnapTiers(
  catalog: HaneokaCatalog | null,
  bandId: BandId,
  snaps: BoxSnap[],
  settings: Pick<RuleSettings, 'unknownPolicy' | 'scope' | 'noSnaps' | 'excludedSnaps'>
): JustSnapTierInfo[] {
  const baseMs = getBaseJustMs(catalog);
  if (!catalog || settings.noSnaps) {
    return [{ snapCount: 0, percent: 0, minimumMs: baseMs }];
  }
  const excludedSet = new Set(settings.excludedSnaps || []);
  const usableSnaps = excludedSet.size > 0 ? snaps.filter((s) => !excludedSet.has(s.key)) : snaps;
  const unknownPolicy = settings.scope === 'theoretical' ? 'max' : settings.unknownPolicy;
  const steadyCandidates = getJustWindowSnapCandidates(
    catalog,
    bandId,
    usableSnaps,
    unknownPolicy
  ).filter((s) => s.isSteady);

  const maxCount = Math.min(5, steadyCandidates.length);
  if (maxCount === 0) {
    return [{ snapCount: 0, percent: 0, minimumMs: baseMs }];
  }

  const tiers: JustSnapTierInfo[] = [];
  let sumPercent = 0;
  for (let cnt = 1; cnt <= maxCount; cnt++) {
    sumPercent += steadyCandidates[cnt - 1].bonusPercent;
    tiers.push({
      snapCount: cnt,
      percent: sumPercent,
      minimumMs: baseMs * (1 + sumPercent / 100),
    });
  }
  return tiers;
}

/**
 * Resolves a rule's JUST window setting (snaps / percent / ms) into exact +% and ±ms
 * for Haneoka's engine request AND live UI display.
 */
export function resolveJustWindow(
  catalog: HaneokaCatalog | null,
  bandId: BandId,
  settings: RuleSettings,
  snaps: BoxSnap[]
): ResolvedJustWindow {
  const baseMs = getBaseJustMs(catalog);
  const excludedSet = new Set(settings.excludedSnaps || []);
  const usableSnaps = settings.noSnaps
    ? []
    : excludedSet.size > 0
    ? snaps.filter((s) => !excludedSet.has(s.key))
    : snaps;
  const unknownPolicy = settings.scope === 'theoretical' ? 'max' : settings.unknownPolicy;
  const allCandidates = catalog
    ? getJustWindowSnapCandidates(catalog, bandId, usableSnaps, unknownPolicy)
    : [];
  const steadyCandidates = allCandidates.filter((s) => s.isSteady);

  // Per user specification:
  // - steady mode: ONLY Rank 5 (passive steady) snaps count
  // - partial mode: ALL owned JUST-window snaps count
  const mode: JustWindowMode = settings.justWindowMode;
  const eligibleSnaps = mode === 'steady' ? steadyCandidates : allCandidates;

  if (mode === 'off') {
    return {
      baseMs,
      percent: 0,
      minimumMs: 0,
      eligibleSnaps,
      selectedSnaps: [],
      allJustSnapsCount: allCandidates.length,
      steadyJustSnapsCount: steadyCandidates.length,
    };
  }

  if (settings.justWindowUnit === 'snaps') {
    const count = Math.max(0, Math.min(5, Math.floor(settings.justWindowSnapCount)));
    const selectedSnaps = eligibleSnaps.slice(0, count);
    const percent = selectedSnaps.reduce((sum, s) => sum + s.bonusPercent, 0);
    const minimumMs = percent > 0 ? baseMs * (1 + percent / 100) : 0;
    return {
      baseMs,
      percent,
      minimumMs,
      eligibleSnaps,
      selectedSnaps,
      allJustSnapsCount: allCandidates.length,
      steadyJustSnapsCount: steadyCandidates.length,
    };
  }

  if (settings.justWindowUnit === 'percent') {
    const percent = Math.max(0, Number(settings.justWindowPercent) || 0);
    const minimumMs = percent > 0 ? baseMs * (1 + percent / 100) : 0;
    return {
      baseMs,
      percent,
      minimumMs,
      eligibleSnaps,
      selectedSnaps: [],
      allJustSnapsCount: allCandidates.length,
      steadyJustSnapsCount: steadyCandidates.length,
    };
  }

  const minimumMs = Math.max(0, Number(settings.justWindowMs) || 0);
  const percent = minimumMs > baseMs ? Math.round(((minimumMs / baseMs) - 1) * 100 * 100) / 100 : 0;
  return {
    baseMs,
    percent,
    minimumMs,
    eligibleSnaps,
    selectedSnaps: [],
    allJustSnapsCount: allCandidates.length,
    steadyJustSnapsCount: steadyCandidates.length,
  };
}

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Crown,
  LineChart,
  Loader2,
  RefreshCw,
  Sparkles,
  TrendingUp,
} from 'lucide-react';
import { arenaEnginePool } from '../engine/enginePool';
import { haneokaAssetUrl, pickLocalized } from '../haneoka/api';
import { deckCanonicalId, resolveRuleRankCutoffs } from '../haneoka/gekisoSweep';
import {
  buildProgressionLookup,
  getMemberGrowthStatus,
  type MemberGrowthStatus,
} from '../haneoka/progression';
import type {
  BandId,
  BoxMember,
  CatalogMember,
  DeckPrecomputedGrowth,
  GrowthImpactMetrics,
  HaneokaCatalog,
  MissionKey,
  ParetoImprovementDetail,
  PotentialMemberAnalysis,
  RuleResult,
  RuleSettings,
  ServerId,
  SweepDeckEntry,
  TeamDataSnapshot,
} from '../types';
import {
  MISSION_ORDER,
  MUSIC_TYPE_META,
  RARITY_META,
  getRarityLabel,
} from '../types';
import { DISPLAY_SLOT_ORDER } from './DeckStrip';
import { ParetoChart, type ParetoOverlayPreview } from './ParetoChart';

const MISSION_TAG_META: Record<number, { label: string; color: string }> = {
  3: { label: 'JUST', color: '#f59e0b' },
  1: { label: 'COMBO', color: '#38bdf8' },
  2: { label: 'LUCK', color: '#a855f7' },
  4: { label: 'ALL', color: '#4ade80' },
};

const fmtNum = (n: number | undefined) =>
  typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString('ko-KR') : '—';

const fmtSignedNum = (n: number) => {
  const r = Math.round(n);
  if (r === 0) return '±0';
  return `${r > 0 ? '+' : ''}${r.toLocaleString('ko-KR')}`;
};

const fmtShortScoreDelta = (n: number) => {
  const abs = Math.abs(n);
  const sign = n >= 0 ? '+' : '-';
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000) return `${sign}${Math.round(abs / 1_000)}k`;
  return `${sign}${Math.round(abs)}`;
};

const fmtSectionMetric = (mission: MissionKey, n: number | undefined) => {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  if (mission === 'luck') return `${Math.round(n).toLocaleString('ko-KR')}pt`;
  return n >= 1000 ? Math.round(n).toLocaleString('ko-KR') : n.toFixed(1);
};

const fmtSignedSectionDelta = (mission: MissionKey, delta: number) => {
  if (mission === 'luck') {
    const r = Math.round(delta);
    if (r === 0) return '±0pt';
    return `${r > 0 ? '+' : ''}${r.toLocaleString('ko-KR')}pt`;
  }
  const r = Math.round(delta * 10) / 10;
  if (Math.abs(r) < 0.05) return '±0';
  return `${r > 0 ? '+' : ''}${r.toFixed(1)}`;
};

interface UnmaxedMemberInfo {
  owned: BoxMember;
  card: CatalogMember;
  growth: MemberGrowthStatus;
  charName: string;
  missionType: number;
}

interface MemberGrowthPanelProps {
  catalog: HaneokaCatalog;
  server: ServerId;
  box: TeamDataSnapshot;
  hasUserBox: boolean;
  regulationId: number | null;
  result: RuleResult;
  settings: RuleSettings;
  activeMembers: string[];
  activeSnaps: (string | null)[];
  sweepEntries: SweepDeckEntry[];
  adoptedId: string | null;
  dominatorIds: string[];
  previousDeckId: string | null;
  activeJustSnapCount?: number;
  anchorSnapCount?: number;
  baseScoreForLoss?: number;
  zeroBaseEntry?: SweepDeckEntry | null;
  paretoXMode: 'loss' | 'score';
  onParetoXModeChange: (m: 'loss' | 'score') => void;
  showCeiling: boolean;
  onShowCeilingChange: (v: boolean) => void;
  onAdoptDeck: (entry: SweepDeckEntry) => void;
  onRunStage3: (targetJustSnapCount?: number) => void;
  onFullGrowthMember: (
    cardId: number,
    bandId: BandId,
    vals: { awake: number; level: number; liveSkillLevel: number; gekisoSkillLevel: number }
  ) => void;
  onRecalculate: () => void;
}

export const MemberGrowthPanel: React.FC<MemberGrowthPanelProps> = ({
  catalog,
  server,
  box,
  hasUserBox,
  regulationId,
  result,
  settings,
  activeMembers,
  activeSnaps,
  sweepEntries,
  adoptedId,
  dominatorIds,
  previousDeckId,
  activeJustSnapCount,
  anchorSnapCount,
  baseScoreForLoss,
  zeroBaseEntry = null,
  paretoXMode,
  onParetoXModeChange,
  showCeiling,
  onShowCeilingChange,
  onAdoptDeck,
  onRunStage3,
  onFullGrowthMember,
  onRecalculate,
}) => {
  const bandId = result.bandId;
  const mission = result.mission;
  const band = catalog.bands[String(bandId)];
  const bandName = band ? pickLocalized(band.bandName, `Band ${bandId}`) : `Band ${bandId}`;
  const missionMeta = MISSION_ORDER.find((m) => m.key === mission)!;
  const musicTypeMeta = MUSIC_TYPE_META[result.musicType] ?? MUSIC_TYPE_META[99];

  const progression = useMemo(() => buildProgressionLookup(catalog), [catalog]);

  const ownedByKey = useMemo(() => {
    const map = new Map<string, BoxMember>();
    for (const m of box.members) map.set(m.key, m);
    return map;
  }, [box.members]);

  const bandBoxSig = useMemo(() => {
    return box.members
      .filter((m) => catalog.members[String(m.cardId)]?.bandId === bandId)
      .map(
        (m) =>
          `${m.cardId}:${m.awake ?? ''}:${m.level ?? ''}:${m.rank ?? ''}:${m.liveSkillLevel ?? ''}:${m.gekisoSkillLevel ?? ''}`
      )
      .sort()
      .join('|');
  }, [box.members, catalog.members, bandId]);

  const buildUnmaxedInfo = useMemo(() => {
    return (mk: string): UnmaxedMemberInfo | null => {
      const owned = ownedByKey.get(mk);
      if (!owned) return null;
      const card = catalog.members[String(owned.cardId)];
      if (!card) return null;
      const bounds = progression.getMemberBounds(card);
      const growth = getMemberGrowthStatus(owned, bounds);
      if (growth.isFullGrowth) return null;
      const ch = catalog.characters[String(card.characterId)];
      const charName = pickLocalized(ch?.characterName ?? ch?.name, `#${card.characterId}`);
      return {
        owned,
        card,
        growth,
        charName,
        missionType: progression.getMemberMissionType(card),
      };
    };
  }, [ownedByKey, catalog.members, catalog.characters, progression]);

  // Section 1: Active main deck unmaxed members (max 5)
  const mainUnmaxed = useMemo(() => {
    const out: { slot: number; info: UnmaxedMemberInfo }[] = [];
    for (const slot of DISPLAY_SLOT_ORDER) {
      if (slot >= activeMembers.length) continue;
      const info = buildUnmaxedInfo(activeMembers[slot]);
      if (info) out.push({ slot, info });
    }
    return out;
  }, [activeMembers, buildUnmaxedInfo]);

  const activeMemberSet = useMemo(() => new Set(activeMembers), [activeMembers]);
  const activeDeckId = useMemo(
    () => deckCanonicalId(activeMembers, activeSnaps),
    [activeMembers, activeSnaps]
  );

  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const confirmTimerRef = useRef<number | null>(null);
  const [appliedCount, setAppliedCount] = useState(0);
  const [showAllPotential, setShowAllPotential] = useState(false);

  // Chart interaction & explicit sort states (0px scroll switching inside Tab 2!)
  const [hoveredSweepId, setHoveredSweepId] = useState<string | null>(null);
  const [selectedSweepId, setSelectedSweepId] = useState<string | null>(null);
  const [selectedMemberKey, setSelectedMemberKey] = useState<string | null>(null);
  const [userClearedSelection, setUserClearedSelection] = useState(false);
  const [sortMode, setSortMode] = useState<'overall' | 'score' | 'section'>('overall');

  // Live fallback impact for Section 1 ONLY when Stage-3 cache doesn't cover activeDeckId or box changed in modal
  const [fallbackMainImpact, setFallbackMainImpact] = useState<DeckPrecomputedGrowth | null>(null);
  const [fallbackMainLoading, setFallbackMainLoading] = useState(false);

  useEffect(() => {
    return () => {
      if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    };
  }, []);

  const hasLayeredJust =
    mission === 'just' && sweepEntries.some((e) => e.justSnapCount !== undefined);
  const targetSnapCount = hasLayeredJust ? activeJustSnapCount ?? anchorSnapCount : undefined;

  useEffect(() => {
    setHoveredSweepId(null);
    setSelectedSweepId(null);
  }, [targetSnapCount]);

  const rawGrowthAnalysis = result.growthAnalysis;
  const growthAnalysis =
    !hasLayeredJust ||
    targetSnapCount === undefined ||
    rawGrowthAnalysis?.justSnapCount === targetSnapCount
      ? rawGrowthAnalysis
      : undefined;

  const cachedMainImpact: DeckPrecomputedGrowth | null = useMemo(() => {
    if (appliedCount > 0 || !growthAnalysis) return null;
    const hit = growthAnalysis.perParetoDeck[activeDeckId];
    if (!hit) return null;
    const allCovered = mainUnmaxed.every((x) => Boolean(hit.byMember[x.info.owned.key]));
    return allCovered ? hit : null;
  }, [appliedCount, growthAnalysis, activeDeckId, mainUnmaxed]);

  const canEvaluate =
    hasUserBox &&
    settings.scope !== 'theoretical' &&
    result.status === 'done' &&
    activeMembers.length === 5;

  useEffect(() => {
    if (!canEvaluate || mainUnmaxed.length === 0 || cachedMainImpact) {
      setFallbackMainImpact(null);
      setFallbackMainLoading(false);
      return;
    }
    const ac = new AbortController();
    setFallbackMainLoading(true);
    arenaEnginePool
      .evaluateDeckUpgradeImpact(
        catalog,
        {
          ruleId: result.ruleId,
          bandId,
          mission,
          musicType: result.musicType,
          regulationId,
          server,
          settings,
          box,
        },
        { members: activeMembers, snaps: activeSnaps },
        mainUnmaxed.map((x) => x.info.owned.key),
        true,
        ac.signal,
        150
      )
      .then((res) => {
        if (!ac.signal.aborted) {
          setFallbackMainImpact(res);
          setFallbackMainLoading(false);
        }
      })
      .catch((err) => {
        if (!ac.signal.aborted) {
          console.warn('[MemberGrowthPanel] fallback main eval failed:', err);
          setFallbackMainLoading(false);
        }
      });
    return () => ac.abort();
  }, [
    canEvaluate,
    cachedMainImpact,
    catalog,
    result.ruleId,
    result.musicType,
    bandId,
    mission,
    regulationId,
    server,
    settings,
    bandBoxSig,
    activeDeckId,
    mainUnmaxed.length,
  ]); // eslint-disable-line react-hooks/exhaustive-deps

  const activeMainImpact = cachedMainImpact ?? fallbackMainImpact;
  const activeMainImpactLoading = !cachedMainImpact && fallbackMainLoading;

  // All valid unmaxed potential members (for quick pill bar & chart comparison)
  const allPotentialList = useMemo(() => {
    if (!growthAnalysis) return [];
    const list: { analysis: PotentialMemberAnalysis; info: UnmaxedMemberInfo; inMain: boolean }[] = [];
    for (const p of growthAnalysis.potentialMembers) {
      const info = buildUnmaxedInfo(p.memberKey);
      if (!info) continue;
      list.push({ analysis: p, info, inMain: activeMemberSet.has(p.memberKey) });
    }
    return list;
  }, [growthAnalysis, buildUnmaxedInfo, activeMemberSet]);

  const potentialByKey = useMemo(() => {
    const m = new Map<string, (typeof allPotentialList)[number]>();
    for (const item of allPotentialList) m.set(item.analysis.memberKey, item);
    return m;
  }, [allPotentialList]);

  // Sorted Section 1: Current Main Deck unmaxed members
  const sortedMainUnmaxed = useMemo(() => {
    if (!activeMainImpact) return mainUnmaxed;
    return [...mainUnmaxed].sort((a, b) => {
      const ia = activeMainImpact.byMember[a.info.owned.key];
      const ib = activeMainImpact.byMember[b.info.owned.key];
      if (!ia && !ib) return a.slot === 0 ? -1 : b.slot === 0 ? 1 : 0;
      if (!ia) return 1;
      if (!ib) return -1;
      if (sortMode === 'score') {
        return ib.scoreDelta - ia.scoreDelta || ib.sectionDelta - ia.sectionDelta;
      }
      if (sortMode === 'section') {
        return ib.sectionDelta - ia.sectionDelta || ib.scoreDelta - ia.scoreDelta;
      }
      const scoreA =
        Math.max(0, ia.scoreGainPercent) + Math.max(0, ia.sectionGainPercent) * 1.2;
      const scoreB =
        Math.max(0, ib.scoreGainPercent) + Math.max(0, ib.sectionGainPercent) * 1.2;
      return scoreB - scoreA || (a.slot === 0 ? -1 : b.slot === 0 ? 1 : 0);
    });
  }, [mainUnmaxed, activeMainImpact, sortMode]);

  // Sorted Section 2: External potential members (not in active main deck)
  const externalPotentialList = useMemo(() => {
    const ext = allPotentialList.filter((item) => !item.inMain);
    return [...ext].sort((a, b) => {
      if (sortMode === 'score') {
        return (
          b.analysis.maxScoreDelta - a.analysis.maxScoreDelta ||
          b.analysis.paretoGainScore - a.analysis.paretoGainScore
        );
      }
      if (sortMode === 'section') {
        return (
          b.analysis.maxSectionDelta - a.analysis.maxSectionDelta ||
          b.analysis.paretoGainScore - a.analysis.paretoGainScore
        );
      }
      return (
        b.analysis.paretoGainScore - a.analysis.paretoGainScore ||
        b.analysis.maxScoreDelta - a.analysis.maxScoreDelta
      );
    });
  }, [allPotentialList, sortMode]);

  // Pill bar order: Main Deck group FIRST (matching Section 1 sort), then Potential group (matching Section 2 sort)
  const mainPotentialPills = useMemo(() => {
    const out: { analysis: PotentialMemberAnalysis; info: UnmaxedMemberInfo; inMain: boolean }[] = [];
    for (const { info } of sortedMainUnmaxed) {
      const pot = potentialByKey.get(info.owned.key);
      if (pot) out.push(pot);
    }
    return out;
  }, [sortedMainUnmaxed, potentialByKey]);

  const orderedAllPills = useMemo(
    () => [...mainPotentialPills, ...externalPotentialList],
    [mainPotentialPills, externalPotentialList]
  );

  // Auto-select top pill (Main Deck prioritized first, then top Potential!) unless user cleared
  useEffect(() => {
    if (selectedMemberKey && !potentialByKey.has(selectedMemberKey)) {
      setSelectedMemberKey(null);
    }
    if (!selectedMemberKey && !userClearedSelection && orderedAllPills.length > 0) {
      setSelectedMemberKey(orderedAllPills[0].analysis.memberKey);
    }
  }, [selectedMemberKey, userClearedSelection, orderedAllPills, potentialByKey]);

  const mainTotalImpact: GrowthImpactMetrics | null = useMemo(() => {
    if (!activeMainImpact) return null;
    if (activeMainImpact.allMaxed) return activeMainImpact.allMaxed;
    if (mainUnmaxed.length === 1) {
      return activeMainImpact.byMember[mainUnmaxed[0].info.owned.key] ?? null;
    }
    return null;
  }, [activeMainImpact, mainUnmaxed]);

  const cardNameByKey = useMemo(() => {
    return (mk: string | null | undefined) => {
      if (!mk) return '';
      const id = Number(mk.replace(/^m/, ''));
      const c = catalog.members[String(id)];
      return c ? pickLocalized(c.name, mk) : mk;
    };
  }, [catalog.members]);

  const selectedPotentialItem = selectedMemberKey
    ? potentialByKey.get(selectedMemberKey) ?? null
    : null;

  const overlayPreview: ParetoOverlayPreview | null = useMemo(() => {
    if (!selectedPotentialItem) return null;
    const { analysis, info } = selectedPotentialItem;
    const replacedByDeckId: Record<string, string | null> = {};
    for (const imp of analysis.improvements) {
      if (imp.targetDeckId) replacedByDeckId[imp.targetDeckId] = imp.replacedKey ?? null;
    }
    return {
      memberKey: analysis.memberKey,
      title: pickLocalized(info.card.name, info.owned.key),
      points: analysis.improvedFrontier,
      resolveCardName: cardNameByKey,
      replacedByDeckId,
    };
  }, [selectedPotentialItem, cardNameByKey]);

  const handleSelectMemberForCompare = (mk: string) => {
    setSelectedMemberKey((prev) => {
      if (prev === mk) {
        setUserClearedSelection(true);
        return null;
      }
      setUserClearedSelection(false);
      return mk;
    });
  };

  const handleClearMemberCompare = () => {
    setUserClearedSelection(true);
    setSelectedMemberKey(null);
  };

  const requestConfirm = (key: string) => {
    setConfirmKey(key);
    if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    confirmTimerRef.current = window.setTimeout(() => {
      setConfirmKey((prev) => (prev === key ? null : prev));
    }, 4500);
  };

  const applyFullGrowth = (info: UnmaxedMemberInfo) => {
    setConfirmKey(null);
    if (confirmTimerRef.current) window.clearTimeout(confirmTimerRef.current);
    onFullGrowthMember(info.card.id, bandId, info.growth.maxValues);
    setAppliedCount((c) => c + 1);
  };

  const renderCardHeaderMeta = (info: UnmaxedMemberInfo, extraBadges?: React.ReactNode) => {
    const { owned, card, charName, missionType } = info;
    const attrMeta = MUSIC_TYPE_META[card.attribute];
    const rarityMeta = RARITY_META[card.rarity];
    const cardMissionMeta = MISSION_TAG_META[missionType];
    const attrMatchesRule = result.musicType !== 99 && card.attribute === result.musicType;
    return (
      <div className="growth-row__title-line">
        <span className="growth-row__name" title={pickLocalized(card.name, owned.key)}>
          {pickLocalized(card.name, owned.key)}
        </span>
        {attrMeta && (
          <span
            className={`attr-mini-dot ${attrMatchesRule ? 'attr-mini-dot--match' : ''}`}
            style={{ background: attrMeta.color }}
            title={`${attrMeta.label}${attrMatchesRule ? ' (현재 규칙 속성 일치)' : ''}`}
          />
        )}
        <span
          className="box-rarity-tag tabular"
          style={
            rarityMeta
              ? {
                  color: rarityMeta.color,
                  background: rarityMeta.bg,
                  borderColor: rarityMeta.border,
                }
              : undefined
          }
        >
          {getRarityLabel(card.rarity)}
        </span>
        {cardMissionMeta && (
          <span className="box-mission-tag" style={{ color: cardMissionMeta.color }}>
            {cardMissionMeta.label}
          </span>
        )}
        <span className="growth-row__char">{charName}</span>
        <span
          className="rule-chip tabular"
          title="각성(돌파)은 풀육성 기준에서 제외되며 현재 값 유지"
        >
          각성 {owned.rank ?? '?'}
        </span>
        {extraBadges}
      </div>
    );
  };

  const renderGrowthGaps = (growth: MemberGrowthStatus) => {
    const completedLabels = growth.fields.filter((f) => f.isMax).map((f) => f.label);
    return (
      <div className="growth-row__gaps tabular">
        {growth.incompleteFields.map((f) => (
          <span
            key={f.field}
            className={`growth-gap-chip ${
              f.field === 'gekisoSkillLevel' ? 'growth-gap-chip--gekiso' : ''
            }`}
          >
            {f.label} <strong>{f.current === null ? '미입력' : f.current}</strong>/{f.max}
          </span>
        ))}
        {completedLabels.length > 0 && (
          <span className="growth-done-note">
            <Check size={10} /> {completedLabels.join('·')} MAX
          </span>
        )}
      </div>
    );
  };

  // Compact delta tag for quick pill bar (respecting active sort mode!)
  const getPillHighlight = (analysis: PotentialMemberAnalysis, inMain: boolean) => {
    const mainImp = inMain ? activeMainImpact?.byMember[analysis.memberKey] : null;
    const scoreVal = mainImp ? mainImp.scoreDelta : analysis.maxScoreDelta;
    const secVal = mainImp ? mainImp.sectionDelta : analysis.maxSectionDelta;
    const scorePct = mainImp ? mainImp.scoreGainPercent : analysis.maxScoreGainPercent;
    const secPct = mainImp ? mainImp.sectionGainPercent : analysis.maxSectionGainPercent;
    const secMeaningful = secVal >= (mission === 'luck' ? 1 : 0.1);
    const scoreMeaningful = scoreVal >= 300;

    if (sortMode === 'score' && scoreMeaningful) {
      return { text: fmtShortScoreDelta(scoreVal), color: '#4ade80' };
    }
    if (sortMode === 'section' && secMeaningful) {
      return {
        text: `${missionMeta.label}${fmtSignedSectionDelta(mission, secVal)}`,
        color: missionMeta.color,
      };
    }
    if (secMeaningful && (!scoreMeaningful || secPct >= scorePct)) {
      return {
        text: `${missionMeta.label}${fmtSignedSectionDelta(mission, secVal)}`,
        color: missionMeta.color,
      };
    }
    if (scoreMeaningful) {
      return { text: fmtShortScoreDelta(scoreVal), color: '#4ade80' };
    }
    return { text: '신규', color: '#7dd3fc' };
  };

  const renderBeforeAfterRow = (imp: ParetoImprovementDetail, idx: number) => {
    const isUpgrade = imp.kind === 'upgrade';
    const beforeScore = isUpgrade ? imp.score - imp.scoreDelta : null;
    const beforeSec = isUpgrade ? imp.sectionMetric - imp.sectionDelta : null;
    const scoreSig = Math.abs(imp.scoreDelta) >= 300;
    const secSig = Math.abs(imp.sectionDelta) >= (mission === 'luck' ? 1 : 0.1);
    const repName = imp.replacedKey ? cardNameByKey(imp.replacedKey) : '';

    return (
      <tr key={idx}>
        <td>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className={`badge ${isUpgrade ? 'badge--info' : 'badge--ok'}`}>
              {isUpgrade ? imp.targetLabel || '파레토 덱' : '+ 신규 파레토'}
            </span>
            {repName && (
              <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                ← {repName} 대체
              </span>
            )}
          </div>
        </td>
        <td className="tabular">
          {isUpgrade && beforeScore !== null ? (
            <div className="growth-ba-cell">
              <span className="growth-ba-before">{fmtNum(beforeScore)}</span>
              <span className="growth-ba-arrow">→</span>
              <strong className="growth-ba-after">{fmtNum(imp.score)}</strong>
              <span
                className={
                  scoreSig
                    ? imp.scoreDelta > 0
                      ? 'rule-card__delta--pos'
                      : 'rule-card__delta--neg'
                    : 'growth-muted-delta'
                }
              >
                ({scoreSig ? fmtSignedNum(imp.scoreDelta) : '±0'}
                {scoreSig && Math.abs(imp.scoreGainPercent) >= 0.05
                  ? ` / ${imp.scoreGainPercent > 0 ? '+' : ''}${imp.scoreGainPercent.toFixed(1)}%`
                  : ''}
                )
              </span>
            </div>
          ) : (
            <div className="growth-ba-cell">
              <strong className="growth-ba-after">{fmtNum(imp.score)}</strong>
              <span
                className={
                  imp.scoreLossPercent <= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'
                }
              >
                (기준 대비{' '}
                {imp.scoreLossPercent <= 0
                  ? `+${Math.abs(imp.scoreLossPercent).toFixed(1)}%`
                  : `-${imp.scoreLossPercent.toFixed(1)}%`}
                )
              </span>
            </div>
          )}
        </td>
        <td className="tabular">
          {isUpgrade && beforeSec !== null ? (
            <div className="growth-ba-cell">
              <span className="growth-ba-before">{fmtSectionMetric(mission, beforeSec)}</span>
              <span className="growth-ba-arrow">→</span>
              <strong style={{ color: missionMeta.color }}>
                {fmtSectionMetric(mission, imp.sectionMetric)}
              </strong>
              <span
                className={
                  secSig
                    ? imp.sectionDelta > 0
                      ? 'rule-card__delta--pos'
                      : 'rule-card__delta--neg'
                    : 'growth-muted-delta'
                }
              >
                ({secSig ? fmtSignedSectionDelta(mission, imp.sectionDelta) : '±0'}
                {secSig && Math.abs(imp.sectionGainPercent) >= 0.1
                  ? ` / ${imp.sectionGainPercent > 0 ? '+' : ''}${imp.sectionGainPercent.toFixed(1)}%`
                  : ''}
                )
              </span>
            </div>
          ) : (
            <div className="growth-ba-cell">
              <strong style={{ color: missionMeta.color }}>
                {fmtSectionMetric(mission, imp.sectionMetric)}
              </strong>
              {secSig && (
                <span className={imp.sectionDelta > 0 ? 'rule-card__delta--pos' : 'growth-muted-delta'}>
                  ({imp.targetLabel} 대비 {fmtSignedSectionDelta(mission, imp.sectionDelta)})
                </span>
              )}
            </div>
          )}
        </td>
      </tr>
    );
  };

  const visiblePotential = showAllPotential
    ? externalPotentialList
    : externalPotentialList.slice(0, 5);

  const stage2Running = result.sweepStatus === 'running';
  const stage3Running = result.growthStatus === 'running';
  const stage3Done = result.growthStatus === 'done' && Boolean(growthAnalysis);
  const rankCutoffs = useMemo(() => resolveRuleRankCutoffs(result), [result]);

  const chartSweepEntries = useMemo(() => {
    if (!hasLayeredJust || targetSnapCount === undefined) return sweepEntries;
    const filtered = sweepEntries.filter((e) => e.justSnapCount === targetSnapCount);
    return filtered.length > 0 ? filtered : sweepEntries;
  }, [hasLayeredJust, targetSnapCount, sweepEntries]);
  const showCompareWorkspace = chartSweepEntries.length > 0 && (stage3Done || stage3Running);

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {!hasUserBox ? (
        <div className="settings-section growth-panel">
          <div className="growth-empty-note">
            Haneoka 토큰을 연동하거나 내 카드함에 보유 카드를 입력하면 미육성 멤버 추천과 파레토 개선 비교를 확인할 수 있습니다.
          </div>
        </div>
      ) : settings.scope === 'theoretical' ? (
        <div className="settings-section growth-panel">
          <div className="growth-empty-note">
            이 규칙은 현재 <strong>이론상 풀육성</strong> 범위로 계산 중이라 실제 보유 카드 기준 육성 추천이 비활성화됩니다.
          </div>
        </div>
      ) : (
        <>
          {appliedCount > 0 && (
            <div className="growth-applied-banner">
              <span>
                카드함에 <strong>{appliedCount}건</strong> 풀육성 반영됨 (각성 유지 · Haneoka 자동 동기화). 바뀐 스펙으로 최적 덱과 3단계 파레토 분석을 다시 계산할 수 있습니다.
              </span>
              <button type="button" className="btn btn--primary btn--xs" onClick={onRecalculate}>
                <RefreshCw size={11} /> 이 규칙 다시 계산
              </button>
            </div>
          )}

          {/* ===== Integrated Pareto Comparison Chart + Quick Avatar Pill Bar + Before/After Table ===== */}
          {showCompareWorkspace && (
            <div className="settings-section growth-compare-card">
              <div className="settings-section__title">
                <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <LineChart size={15} color="#fb7185" />
                  <span>
                    육성 시 파레토 변화 비교
                    {targetSnapCount !== undefined ? ` (${targetSnapCount}장 기준)` : ''}
                  </span>
                  <span className="rule-chip">각성 제외 · ◆(개선) / □(전원 풀육성) 호버로 수치 확인</span>
                </span>
                <span className="growth-panel__ctx">
                  <span className="attr-mini-dot" style={{ background: musicTypeMeta.color }} />
                  <span>
                    {bandName} · <strong style={{ color: missionMeta.color }}>{missionMeta.label}</strong>
                    {targetSnapCount !== undefined ? ` ${targetSnapCount}장` : ''} · {musicTypeMeta.short}
                  </span>
                </span>
              </div>

              <ParetoChart
                entries={chartSweepEntries}
                mission={mission}
                missionLabel={missionMeta.label}
                missionColor={missionMeta.color}
                hoveredId={hoveredSweepId}
                selectedId={selectedSweepId}
                adoptedId={adoptedId}
                dominatorIds={dominatorIds}
                previousDeckId={previousDeckId}
                xMode={paretoXMode}
                onXModeChange={onParetoXModeChange}
                showCeiling={showCeiling}
                onShowCeilingChange={onShowCeilingChange}
                ceilingPoints={growthAnalysis?.virtualCeiling}
                rankCutoffs={rankCutoffs}
                anchorSnapCount={anchorSnapCount}
                baseScoreForLoss={baseScoreForLoss}
                referenceBaseEntry={
                  targetSnapCount !== undefined && targetSnapCount > 0 ? zeroBaseEntry : null
                }
                overlayPreview={overlayPreview}
                onClearOverlay={() => {
                  setUserClearedSelection(true);
                  setSelectedMemberKey(null);
                }}
                onHover={setHoveredSweepId}
                onSelect={setSelectedSweepId}
                onAdopt={onAdoptDeck}
              />

              {/* Quick Member Comparison Bar (Grouped: Main Deck FIRST -> Potential Members; card names shown!) */}
              {stage3Done && orderedAllPills.length > 0 && (
                <div className="growth-pill-bar">
                  <button
                    type="button"
                    className={`growth-pill ${!selectedMemberKey ? 'growth-pill--active' : ''}`}
                    onClick={handleClearMemberCompare}
                    title="개별 멤버 비교 오버레이 해제 (전원 풀육성 체크박스는 독립 유지)"
                  >
                    비교 안 함
                  </button>

                  {mainPotentialPills.length > 0 && (
                    <div className="growth-pill-group">
                      <span className="growth-pill-group__label">메인 덱</span>
                      {mainPotentialPills.map(({ analysis, info }) => {
                        const isSelected = selectedMemberKey === analysis.memberKey;
                        const hl = getPillHighlight(analysis, true);
                        const cardTitle = pickLocalized(info.card.name, info.owned.key);
                        const attrMeta = MUSIC_TYPE_META[info.card.attribute];
                        return (
                          <button
                            key={analysis.memberKey}
                            type="button"
                            className={`growth-pill growth-pill--member ${
                              isSelected ? 'growth-pill--active' : ''
                            }`}
                            onClick={() => handleSelectMemberForCompare(analysis.memberKey)}
                            title={`[메인 덱] ${cardTitle} (${info.charName} · ${getRarityLabel(info.card.rarity)}) 1명 풀육성 비교`}
                          >
                            <img
                              className="growth-pill__avatar"
                              src={haneokaAssetUrl(info.card.image)}
                              alt=""
                            />
                            {attrMeta && (
                              <span
                                className="attr-mini-dot"
                                style={{ background: attrMeta.color, width: 6, height: 6 }}
                              />
                            )}
                            <span className="growth-pill__name">{cardTitle}</span>
                            <span className="growth-pill__tag tabular" style={{ color: hl.color }}>
                              {hl.text}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {externalPotentialList.length > 0 && (
                    <div className="growth-pill-group">
                      <span className="growth-pill-group__label growth-pill-group__label--pot">
                        잠재력
                      </span>
                      {externalPotentialList.map(({ analysis, info }) => {
                        const isSelected = selectedMemberKey === analysis.memberKey;
                        const hl = getPillHighlight(analysis, false);
                        const cardTitle = pickLocalized(info.card.name, info.owned.key);
                        const attrMeta = MUSIC_TYPE_META[info.card.attribute];
                        return (
                          <button
                            key={analysis.memberKey}
                            type="button"
                            className={`growth-pill growth-pill--member ${
                              isSelected ? 'growth-pill--active' : ''
                            }`}
                            onClick={() => handleSelectMemberForCompare(analysis.memberKey)}
                            title={`[잠재력] ${cardTitle} (${info.charName} · ${getRarityLabel(info.card.rarity)}) 1명 풀육성 비교`}
                          >
                            <img
                              className="growth-pill__avatar"
                              src={haneokaAssetUrl(info.card.image)}
                              alt=""
                            />
                            {attrMeta && (
                              <span
                                className="attr-mini-dot"
                                style={{ background: attrMeta.color, width: 6, height: 6 }}
                              />
                            )}
                            <span className="growth-pill__name">{cardTitle}</span>
                            <span className="growth-pill__tag tabular" style={{ color: hl.color }}>
                              {hl.text}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Before -> After Pareto Table for Selected Member */}
              {selectedPotentialItem && (
                <div className="growth-ba-box">
                  <div className="growth-ba-box__head">
                    <div className="growth-ba-box__who">
                      <img
                        className="growth-ba-box__thumb"
                        src={haneokaAssetUrl(selectedPotentialItem.info.card.image)}
                        alt=""
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 13, color: '#f8fafc' }}>
                            {pickLocalized(
                              selectedPotentialItem.info.card.name,
                              selectedPotentialItem.info.owned.key
                            )}
                          </strong>
                          <span style={{ fontSize: 11.5, color: 'var(--text-dim)' }}>
                            1명 풀육성 시 파레토 변화 ({selectedPotentialItem.analysis.improvements.length}곳)
                          </span>
                        </div>
                        <div style={{ marginTop: 3 }}>
                          {renderGrowthGaps(selectedPotentialItem.info.growth)}
                        </div>
                      </div>
                    </div>

                    <button
                      type="button"
                      className={`btn btn--xs ${
                        confirmKey === `ba:${selectedPotentialItem.info.owned.key}` ? 'btn--amber' : ''
                      }`}
                      onClick={
                        confirmKey === `ba:${selectedPotentialItem.info.owned.key}`
                          ? () => applyFullGrowth(selectedPotentialItem.info)
                          : () => requestConfirm(`ba:${selectedPotentialItem.info.owned.key}`)
                      }
                    >
                      {confirmKey === `ba:${selectedPotentialItem.info.owned.key}` ? (
                        <>
                          <Check size={11} /> 적용 확인
                        </>
                      ) : (
                        <>
                          <Sparkles size={11} /> 풀육성 반영
                        </>
                      )}
                    </button>
                  </div>

                  <div style={{ overflowX: 'auto' }}>
                    <table className="data-table growth-ba-table">
                      <thead>
                        <tr>
                          <th>대상 파레토 덱</th>
                          <th>총점 (현재 → 풀육성)</th>
                          <th>{missionMeta.label} (현재 → 풀육성)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {selectedPotentialItem.analysis.improvements.map((imp, idx) =>
                          renderBeforeAfterRow(imp, idx)
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ===== Section 1 & 2: Member Growth List ===== */}
          <div className="settings-section growth-panel">
            <div className="settings-section__title">
              <span style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                <TrendingUp size={15} color="#4ade80" />
                <span>육성 추천 목록 (각성 제외 · 클릭해 위 차트 비교)</span>
                {stage3Running && (
                  <span className="badge badge--info">
                    <Loader2 size={10} className="spin" /> {result.growthStageText || '3단계 분석 중…'}
                  </span>
                )}
                {stage3Done && growthAnalysis && (
                  <span className="badge badge--muted tabular">
                    3단계 {(growthAnalysis.elapsedMs / 1000).toFixed(1)}s
                  </span>
                )}
              </span>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <div className="seg-group" style={{ padding: 2 }} title="메인 덱 목록, 잠재력 목록, 위 비교 바에 동시 적용">
                  {(
                    [
                      ['overall', '종합 개선순'],
                      ['score', '총점 상승순'],
                      ['section', `${missionMeta.label} 상승순`],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`seg-btn ${sortMode === key ? 'seg-btn--active' : ''}`}
                      style={{ padding: '3px 8px', fontSize: 11 }}
                      onClick={() => setSortMode(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>

                {!stage3Running && (
                  <button
                    type="button"
                    className={`btn btn--xs ${stage3Done ? '' : 'btn--primary'}`}
                    disabled={result.status !== 'done' || stage2Running}
                    title={
                      stage2Running
                        ? '2단계 파레토 탐색 완료 후 3단계 분석이 자동 시작됩니다'
                        : undefined
                    }
                    onClick={() => onRunStage3(targetSnapCount)}
                  >
                    <RefreshCw size={11} />{' '}
                    {stage2Running
                      ? '2단계 완료 대기 중'
                      : stage3Done
                      ? targetSnapCount !== undefined
                        ? `${targetSnapCount}장 3단계 재분석`
                        : '3단계 재분석'
                      : '3단계 지금 분석'}
                  </button>
                )}
              </div>
            </div>

            {/* Section 1: Current Main Deck Unmaxed (0ms cache reuse!) */}
            <div className="growth-group">
              <div className="growth-group__head">
                <div className="growth-group__title">
                  <span>현재 메인 덱 미육성</span>
                  <span
                    className={`badge ${
                      mainUnmaxed.length > 0 ? 'badge--changed' : 'badge--ok'
                    } tabular`}
                  >
                    {mainUnmaxed.length > 0
                      ? `${mainUnmaxed.length} / ${activeMembers.length}명`
                      : '전원 풀육성'}
                  </span>
                </div>

                {mainUnmaxed.length > 0 && (
                  <div className="growth-group__summary tabular">
                    {activeMainImpactLoading ? (
                      <span className="growth-impact-loading">
                        <Loader2 size={12} className="spin" /> 예상 상승폭 측정 중…
                      </span>
                    ) : mainTotalImpact ? (
                      <span>
                        전원 풀육성 시: 총점{' '}
                        <strong style={{ color: '#f8fafc' }}>
                          {fmtNum(mainTotalImpact.upgradedScore)}
                        </strong>{' '}
                        <span
                          className={
                            mainTotalImpact.scoreDelta >= 50
                              ? 'rule-card__delta--pos'
                              : 'growth-muted-delta'
                          }
                        >
                          (
                          {mainTotalImpact.scoreDelta >= 50
                            ? fmtSignedNum(mainTotalImpact.scoreDelta)
                            : '±0'}
                          )
                        </span>
                        {' · '}
                        {missionMeta.label}{' '}
                        <strong style={{ color: missionMeta.color }}>
                          {fmtSectionMetric(mission, mainTotalImpact.upgradedSectionMetric)}
                        </strong>{' '}
                        <span
                          style={{
                            color:
                              mainTotalImpact.sectionDelta >= (mission === 'luck' ? 0.5 : 0.05)
                                ? '#4ade80'
                                : 'var(--text-muted)',
                          }}
                        >
                          (
                          {mainTotalImpact.sectionDelta >= (mission === 'luck' ? 0.5 : 0.05)
                            ? `${fmtSignedSectionDelta(mission, mainTotalImpact.sectionDelta)} / +${mainTotalImpact.sectionGainPercent.toFixed(1)}%`
                            : '±0'}
                          )
                        </span>
                      </span>
                    ) : null}
                  </div>
                )}
              </div>

              {mainUnmaxed.length === 0 ? (
                <div className="growth-all-done">
                  <Check size={14} /> 현재 메인 덱 5명 모두 풀육성(특훈·레벨·스킬 MAX) 완료 상태입니다.
                </div>
              ) : (
                <div className="growth-list">
                  {sortedMainUnmaxed.map(({ slot, info }) => {
                    const imp = activeMainImpact?.byMember[info.owned.key] ?? null;
                    const hasPot = potentialByKey.has(info.owned.key);
                    const isSelected = selectedMemberKey === info.owned.key;
                    const scoreMeaningful = imp ? Math.abs(imp.scoreDelta) >= 50 : false;
                    const sectionMeaningful = imp
                      ? Math.abs(imp.sectionDelta) >= (mission === 'luck' ? 0.5 : 0.05)
                      : false;
                    const confirming = confirmKey === `main:${info.owned.key}`;

                    return (
                      <div
                        key={info.owned.key}
                        className={`growth-row ${hasPot ? 'growth-row--clickable' : ''} ${
                          isSelected ? 'growth-row--overlay-active' : ''
                        }`}
                        onClick={
                          hasPot ? () => handleSelectMemberForCompare(info.owned.key) : undefined
                        }
                      >
                        <div className="growth-row__main">
                          <img
                            className="growth-row__thumb"
                            src={haneokaAssetUrl(info.card.image)}
                            alt={pickLocalized(info.card.name, info.owned.key)}
                            loading="lazy"
                          />
                          <div className="growth-row__body">
                            {renderCardHeaderMeta(
                              info,
                              slot === 0 ? (
                                <span className="badge badge--changed">
                                  <Crown size={10} /> 리더
                                </span>
                              ) : undefined
                            )}
                            {renderGrowthGaps(info.growth)}
                          </div>
                        </div>

                        <div className="growth-row__right">
                          <div className="growth-row__impact tabular">
                            {activeMainImpactLoading ? (
                              <span className="growth-impact-loading">
                                <Loader2 size={12} className="spin" /> 측정…
                              </span>
                            ) : imp ? (
                              <>
                                <div
                                  className={`growth-impact-pill ${
                                    scoreMeaningful
                                      ? imp.scoreDelta > 0
                                        ? 'growth-impact-pill--pos'
                                        : 'growth-impact-pill--neg'
                                      : 'growth-impact-pill--flat'
                                  }`}
                                >
                                  <span className="growth-impact-pill__k">총점</span>
                                  <span className="growth-impact-pill__v">
                                    {scoreMeaningful ? fmtSignedNum(imp.scoreDelta) : '±0'}
                                    {scoreMeaningful && Math.abs(imp.scoreGainPercent) >= 0.05 && (
                                      <small>
                                        {' '}
                                        ({imp.scoreGainPercent > 0 ? '+' : ''}
                                        {imp.scoreGainPercent.toFixed(1)}%)
                                      </small>
                                    )}
                                  </span>
                                </div>
                                <div
                                  className={`growth-impact-pill ${
                                    sectionMeaningful
                                      ? imp.sectionDelta > 0
                                        ? 'growth-impact-pill--gekiso'
                                        : 'growth-impact-pill--neg'
                                      : 'growth-impact-pill--flat'
                                  }`}
                                  style={
                                    sectionMeaningful && imp.sectionDelta > 0
                                      ? {
                                          borderColor: `${missionMeta.color}66`,
                                          color: missionMeta.color,
                                        }
                                      : undefined
                                  }
                                >
                                  <span className="growth-impact-pill__k">{missionMeta.label}</span>
                                  <span className="growth-impact-pill__v">
                                    {sectionMeaningful
                                      ? fmtSignedSectionDelta(mission, imp.sectionDelta)
                                      : '±0'}
                                    {sectionMeaningful && Math.abs(imp.sectionGainPercent) >= 0.1 && (
                                      <small>
                                        {' '}
                                        ({imp.sectionGainPercent > 0 ? '+' : ''}
                                        {imp.sectionGainPercent.toFixed(1)}%)
                                      </small>
                                    )}
                                  </span>
                                </div>
                              </>
                            ) : null}
                          </div>

                          <button
                            type="button"
                            className={`btn btn--xs ${confirming ? 'btn--amber' : ''}`}
                            onClick={(ev) => {
                              ev.stopPropagation();
                              if (confirming) applyFullGrowth(info);
                              else requestConfirm(`main:${info.owned.key}`);
                            }}
                            title="각성은 유지하고 특훈·레벨·라이브Sk·격주Sk만 MAX로 카드함에 반영"
                          >
                            {confirming ? (
                              <>
                                <Check size={11} /> 적용 확인
                              </>
                            ) : (
                              <>
                                <Sparkles size={11} /> 풀육성 반영
                              </>
                            )}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Section 2: Unified External Potential Members (compact 1-line summary; click to inspect above!) */}
            <div className="growth-potential-box">
              <div className="growth-potential-box__head">
                <div className="growth-potential-box__info">
                  <span className="growth-group__title">
                    <Sparkles size={13} color="#a855f7" />
                    <span>파레토 개선 잠재력 멤버 (메인 덱 외)</span>
                    {stage3Done && (
                      <span
                        className={`badge ${
                          externalPotentialList.length > 0 ? 'badge--changed' : 'badge--ok'
                        } tabular`}
                      >
                        {externalPotentialList.length > 0
                          ? `${externalPotentialList.length}명`
                          : '없음'}
                      </span>
                    )}
                  </span>
                  <span className="growth-potential-box__desc">
                    행을 클릭하면 위 비교 차트와 Before→After 표가 즉시 전환됩니다.
                  </span>
                </div>
              </div>

              {stage3Running ? (
                <div className="growth-stage3-running">
                  <Loader2 size={14} className="spin" />
                  <span>
                    {result.growthStageText ||
                      '1·2단계 우선 처리 후 백그라운드 워커에서 3단계 잠재력 분석을 진행 중입니다…'}
                  </span>
                </div>
              ) : !stage3Done ? (
                <div className="growth-empty-note">
                  이전 계산 결과에 3단계 분석이 없습니다. 상단 <strong>[3단계 지금 분석]</strong>을 누르거나 규칙을 다시 계산하면 자동 생성됩니다.
                </div>
              ) : externalPotentialList.length === 0 ? (
                <div className="growth-all-done tabular">
                  <Check size={14} /> 메인 덱 외 보유 미육성 카드 중 풀육성(각성 유지)으로 이 규칙의 파레토를 개선하는 멤버가 없습니다.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div className="growth-list">
                    {visiblePotential.map(({ analysis, info }) => {
                      const isSelected = selectedMemberKey === analysis.memberKey;
                      const confirming = confirmKey === `pot:${info.owned.key}`;
                      const cardTitle = pickLocalized(info.card.name, info.owned.key);
                      const scoreSig = analysis.maxScoreDelta >= 300;
                      const secSig = analysis.maxSectionDelta >= (mission === 'luck' ? 1 : 0.1);
                      const totalAffected =
                        analysis.improvedDeckCount + analysis.newFrontierPointCount;

                      return (
                        <div
                          key={info.owned.key}
                          className={`growth-row growth-row--clickable ${
                            isSelected ? 'growth-row--overlay-active' : ''
                          }`}
                          onClick={() => handleSelectMemberForCompare(analysis.memberKey)}
                        >
                          <div className="growth-row__main">
                            <img
                              className="growth-row__thumb"
                              src={haneokaAssetUrl(info.card.image)}
                              alt={cardTitle}
                              loading="lazy"
                            />
                            <div className="growth-row__body">
                              {renderCardHeaderMeta(
                                info,
                                analysis.inCurrentPareto ? (
                                  <span className="badge badge--info">파레토 편성 중</span>
                                ) : (
                                  <span className="badge badge--potential">신규 진입</span>
                                )
                              )}
                              {renderGrowthGaps(info.growth)}
                            </div>
                          </div>

                          <div className="growth-row__right">
                            <div className="growth-summary-line tabular">
                              <span className="rule-chip">
                                파레토 {Math.max(1, totalAffected)}곳
                                {analysis.newFrontierPointCount > 0
                                  ? ` (신규 +${analysis.newFrontierPointCount})`
                                  : ''}
                              </span>
                              {scoreSig && (
                                <span className="rule-card__delta--pos">
                                  최대 총점 {fmtSignedNum(analysis.maxScoreDelta)}
                                </span>
                              )}
                              {secSig && (
                                <span style={{ color: missionMeta.color, fontWeight: 700 }}>
                                  최대 {missionMeta.label}{' '}
                                  {fmtSignedSectionDelta(mission, analysis.maxSectionDelta)}
                                </span>
                              )}
                            </div>

                            <span
                              className={`badge ${isSelected ? 'badge--ok' : 'badge--muted'}`}
                              style={{ flexShrink: 0 }}
                            >
                              {isSelected ? '비교 중' : '비교'}
                            </span>

                            <button
                              type="button"
                              className={`btn btn--xs ${confirming ? 'btn--amber' : ''}`}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                if (confirming) applyFullGrowth(info);
                                else requestConfirm(`pot:${info.owned.key}`);
                              }}
                              title="각성은 유지하고 특훈·레벨·라이브Sk·격주Sk만 MAX로 카드함에 반영"
                            >
                              {confirming ? (
                                <>
                                  <Check size={11} /> 적용 확인
                                </>
                              ) : (
                                <>
                                  <Sparkles size={11} /> 풀육성 반영
                                </>
                              )}
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {externalPotentialList.length > 5 && (
                    <div className="growth-potential-box__foot tabular">
                      <span>
                        미육성 {growthAnalysis?.scannedUnmaxedCount ?? 0}장 중 파레토 개선{' '}
                        {externalPotentialList.length}명 엄선
                      </span>
                      <button
                        type="button"
                        className="btn btn--xs"
                        onClick={() => setShowAllPotential((v) => !v)}
                      >
                        {showAllPotential
                          ? '상위 5명만 보기'
                          : `나머지 ${externalPotentialList.length - 5}명 더 보기`}
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
};

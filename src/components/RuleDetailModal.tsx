import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Crown, Info, Layers, Loader2, Pin, RotateCcw, Square, TrendingUp, X } from 'lucide-react';
import { haneokaAssetUrl, pickLocalized } from '../haneoka/api';
import { computeDeckDiff } from '../haneoka/defaults';
import {
  RANK_TIER_META,
  deckCanonicalId,
  formatSelectionIntent,
  resolveRuleRankCutoffs,
} from '../haneoka/gekisoSweep';
import {
  formatJustTierWindow,
  getBaseJustMs,
  getSteadyJustSnapTiers,
} from '../haneoka/justSnaps';
import { buildProgressionLookup, getMemberGrowthStatus } from '../haneoka/progression';
import type {
  BandId,
  ChangeReason,
  DeckSnapshot,
  HaneokaCatalog,
  JustSnapTierInfo,
  MissionKey,
  RuleResult,
  RuleSettings,
  ServerId,
  SweepDeckEntry,
  TeamDataSnapshot,
} from '../types';
import { MISSION_ORDER } from '../types';
import { DeckStrip, DISPLAY_SLOT_ORDER } from './DeckStrip';
import { MemberGrowthPanel } from './MemberGrowthPanel';
import { ParetoChart, getJustLayerColor } from './ParetoChart';

const SEAT_LABELS: Record<number, string> = {
  1: '좌 1',
  2: '좌 2',
  0: '리더 (중앙)',
  3: '우 1',
  4: '우 2',
};

interface RuleDetailModalProps {
  catalog: HaneokaCatalog;
  server: ServerId;
  box: TeamDataSnapshot;
  hasUserBox: boolean;
  regulationId: number | null;
  result: RuleResult;
  settings: RuleSettings;
  onClose: () => void;
  onAcknowledgeDiff: () => void;
  onAdoptDeck: (entry: SweepDeckEntry) => void;
  onRevertToBase: () => void;
  onFullGrowthMember: (
    cardId: number,
    bandId: BandId,
    vals: { awake: number; level: number; liveSkillLevel: number; gekisoSkillLevel: number }
  ) => void;
  onRunStage3: (targetJustSnapCount?: number) => void;
  onOpenSettings: () => void;
  onStopRule?: () => void;
  onRecalculate: () => void;
}

const REASON_LABELS: Record<ChangeReason, string> = {
  settings: '세부 조건 변경',
  sync: 'Haneoka 동기화',
  'box-edit': '카드 직접 수정',
  attribute: '규칙 속성 변경',
  initial: '최초 계산',
};

const fmtNum = (n: number | undefined) =>
  typeof n === 'number' && Number.isFinite(n) ? Math.round(n).toLocaleString('ko-KR') : '—';

const fmtSectionMetric = (mission: MissionKey, n: number | undefined) => {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  if (mission === 'luck') return `${Math.round(n).toLocaleString('ko-KR')}pt`;
  return n >= 1000 ? Math.round(n).toLocaleString('ko-KR') : n.toFixed(1);
};

function cardName(catalog: HaneokaCatalog, key: string | null): string {
  if (!key) return '없음';
  const id = Number(key.replace(/^[ms]/, ''));
  if (key.startsWith('m')) {
    const c = catalog.members[String(id)];
    return c ? pickLocalized(c.name, key) : key;
  }
  const s = catalog.snapshots[String(id)];
  return s ? pickLocalized(s.name, key) : key;
}

export const RuleDetailModal: React.FC<RuleDetailModalProps> = ({
  catalog,
  server,
  box,
  hasUserBox,
  regulationId,
  result,
  settings,
  onClose,
  onAcknowledgeDiff,
  onAdoptDeck,
  onRevertToBase,
  onFullGrowthMember,
  onRunStage3,
  onOpenSettings,
  onStopRule,
  onRecalculate,
}) => {
  const isRuleActive =
    result.status === 'running' ||
    result.status === 'queued' ||
    result.sweepStatus === 'running' ||
    result.growthStatus === 'running';
  const band = catalog.bands[String(result.bandId)];
  const bandName = band ? pickLocalized(band.bandName, `Band ${result.bandId}`) : `Band ${result.bandId}`;
  const missionMeta = MISSION_ORDER.find((m) => m.key === result.mission)!;
  const topHit = result.hits[0];
  const baseJustMs = getBaseJustMs(catalog);
  const diff = result.diff;
  const sweepEntries = result.sweepEntries ?? [];
  const zeroBaseEntry = sweepEntries.find((e) => e.kind === 'zero-base') ?? null;
  const layerSweepEntries = useMemo(
    () => sweepEntries.filter((e) => e.kind !== 'zero-base'),
    [sweepEntries]
  );
  const paretoEntries = layerSweepEntries.filter((e) => e.pareto);
  const excludedEntries = layerSweepEntries.filter((e) => !e.pareto);
  const rankCutoffs = useMemo(() => resolveRuleRankCutoffs(result), [result]);
  const baseEntry = paretoEntries.find((e) => e.kind === 'base') ?? paretoEntries[0];
  const refBaseEntry = zeroBaseEntry ?? baseEntry;
  const activeSel = result.selectedDeck ?? null;
  const activeSweepEntry = activeSel
    ? sweepEntries.find((e) => e.id === activeSel.deckId) ?? null
    : baseEntry ?? null;
  const adoptedId = activeSel ? activeSel.deckId : baseEntry?.id ?? null;

  const justSnapTiers: JustSnapTierInfo[] = useMemo(() => {
    if (result.mission !== 'just') return [];
    if (result.justSnapTiers?.length) return result.justSnapTiers;
    const byCount = new Map<number, JustSnapTierInfo>();
    for (const e of layerSweepEntries) {
      if (e.justSnapCount === undefined || byCount.has(e.justSnapCount)) continue;
      byCount.set(e.justSnapCount, {
        snapCount: e.justSnapCount,
        percent: e.justWindowPercent ?? 0,
        minimumMs: e.justWindowMs ?? baseJustMs,
      });
    }
    if (byCount.size > 0) {
      return [...byCount.values()].sort((a, b) => a.snapCount - b.snapCount);
    }
    return getSteadyJustSnapTiers(catalog, result.bandId, box.snaps, settings);
  }, [result.mission, result.justSnapTiers, result.bandId, layerSweepEntries, baseJustMs, catalog, box.snaps, settings]);

  const anchorSnapCount = result.mission === 'just' ? justSnapTiers[0]?.snapCount : undefined;
  const hasLayeredJust =
    result.mission === 'just' && sweepEntries.some((e) => e.justSnapCount !== undefined);
  const hasMultiSnapLayers =
    result.mission === 'just' &&
    justSnapTiers.length > 1 &&
    layerSweepEntries.some((e) => e.justSnapCount !== undefined);

  const [activeSnapLayer, setActiveSnapLayer] = useState<'all' | number>('all');
  const effectiveSnapLayer: 'all' | number =
    hasMultiSnapLayers &&
    (activeSnapLayer === 'all' || justSnapTiers.some((t) => t.snapCount === activeSnapLayer))
      ? activeSnapLayer
      : 'all';
  const isMultiOverlayMode = hasMultiSnapLayers && effectiveSnapLayer === 'all';

  const visibleSweepEntries = useMemo(() => {
    if (!hasMultiSnapLayers || effectiveSnapLayer === 'all') return layerSweepEntries;
    return layerSweepEntries.filter((e) => e.justSnapCount === effectiveSnapLayer);
  }, [hasMultiSnapLayers, effectiveSnapLayer, layerSweepEntries]);

  const visibleParetoEntries = useMemo(
    () => visibleSweepEntries.filter((e) => e.pareto),
    [visibleSweepEntries]
  );
  const visibleExcludedEntries = useMemo(
    () => visibleSweepEntries.filter((e) => !e.pareto),
    [visibleSweepEntries]
  );
  const visibleUnreachableCount = visibleExcludedEntries.filter(
    (e) => e.nonParetoReason === 'unreachable'
  ).length;
  const visibleDominatedCount = visibleExcludedEntries.length - visibleUnreachableCount;

  const earliestLayerByCanonId = useMemo(() => {
    const map = new Map<string, number>();
    if (!hasMultiSnapLayers && !zeroBaseEntry) return map;
    if (zeroBaseEntry) {
      map.set(deckCanonicalId(zeroBaseEntry.members, zeroBaseEntry.snaps), 0);
    }
    for (const e of paretoEntries) {
      if (e.justSnapCount === undefined) continue;
      const cid = deckCanonicalId(e.members, e.snaps);
      const prev = map.get(cid);
      if (prev === undefined || e.justSnapCount < prev) {
        map.set(cid, e.justSnapCount);
      }
    }
    return map;
  }, [hasMultiSnapLayers, zeroBaseEntry, paretoEntries]);

  const activeJustTierDisplay = useMemo(() => {
    if (result.mission !== 'just') return null;
    const sc =
      activeSweepEntry?.justSnapCount ??
      activeSel?.snapshot.justSnapCount ??
      activeSel?.intent.justSnapCount ??
      justSnapTiers[0]?.snapCount;
    const pct = activeSweepEntry?.justWindowPercent ?? activeSel?.snapshot.justWindowPercent;
    const ms = activeSweepEntry?.justWindowMs ?? activeSel?.snapshot.justWindowMs;
    if (sc !== undefined && pct !== undefined && ms !== undefined) {
      return { snapCount: sc, percent: pct, minimumMs: ms };
    }
    if (sc !== undefined) {
      const hit = justSnapTiers.find((t) => t.snapCount === sc);
      if (hit) return hit;
    }
    if (justSnapTiers[0]) return justSnapTiers[0];
    if (result.appliedJustWindowMs) {
      return {
        snapCount: 1,
        percent: Math.round((result.appliedJustWindowMs / baseJustMs - 1) * 100),
        minimumMs: result.appliedJustWindowMs,
      };
    }
    return null;
  }, [
    result.mission,
    result.appliedJustWindowMs,
    activeSweepEntry,
    activeSel,
    justSnapTiers,
    baseJustMs,
  ]);
  const selRes = result.selectionResolution ?? null;
  const dominatorIds = selRes?.dominatorIds ?? [];
  const dominatorSet = new Set(dominatorIds);
  const prevDeckId = selRes?.previousDeckId ?? null;
  const prevDeckStillOnPareto = Boolean(selRes?.previousDeckStillOnPareto);

  const activeMembers =
    activeSweepEntry?.members ?? activeSel?.snapshot.members ?? topHit?.members ?? [];
  const activeSnaps =
    activeSweepEntry?.snaps ?? activeSel?.snapshot.snaps ?? topHit?.snaps ?? [];
  const activeScore =
    activeSweepEntry?.score ??
    activeSel?.snapshot.score ??
    (topHit ? topHit.score?.mean ?? topHit.key : undefined);
  const activePower = activeSweepEntry?.power ?? activeSel?.snapshot.power ?? topHit?.power;
  const activeSlotPowers =
    activeSweepEntry?.slotPowers ?? activeSel?.snapshot.slotPowers ?? topHit?.slotPowers;
  const activeSectionMetric =
    activeSweepEntry?.sectionMetric ??
    activeSel?.snapshot.sectionMetric ??
    result.baseSectionMetric;
  const activeLossPct =
    activeSweepEntry?.scoreLossPercent ?? activeSel?.snapshot.scoreLossPercent;

  const refBaseSnapshot: DeckSnapshot | null = refBaseEntry
    ? {
        leader: refBaseEntry.members[0],
        members: refBaseEntry.members,
        snaps: refBaseEntry.snaps,
        score: refBaseEntry.score,
        power: refBaseEntry.power,
      }
    : null;

  const [hoveredSweepId, setHoveredSweepId] = useState<string | null>(null);
  const [selectedSweepId, setSelectedSweepId] = useState<string | null>(null);
  const [paretoXMode, setParetoXMode] = useState<'loss' | 'score'>('loss');
  const [showCeiling, setShowCeiling] = useState(false);
  const [activeTab, setActiveTab] = useState<'pareto' | 'growth'>('pareto');
  const [scrollRequest, setScrollRequest] = useState<{ id: string; seq: number } | null>(null);
  const sweepRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dominatedDetailsRef = useRef<HTMLDetailsElement | null>(null);

  const mainDeckSnapCount: number | undefined =
    result.mission === 'just'
      ? activeSweepEntry?.justSnapCount ??
        activeSel?.snapshot.justSnapCount ??
        activeSel?.intent.justSnapCount ??
        baseEntry?.justSnapCount ??
        justSnapTiers[0]?.snapCount
      : undefined;

  const [expandedSnapLayers, setExpandedSnapLayers] = useState<Set<number>>(() =>
    mainDeckSnapCount !== undefined ? new Set([mainDeckSnapCount]) : new Set()
  );
  const userTouchedLayersRef = useRef(false);
  const prevRuleIdRef = useRef(result.ruleId);

  useEffect(() => {
    if (prevRuleIdRef.current !== result.ruleId) {
      prevRuleIdRef.current = result.ruleId;
      userTouchedLayersRef.current = false;
      setExpandedSnapLayers(
        mainDeckSnapCount !== undefined ? new Set([mainDeckSnapCount]) : new Set()
      );
      return;
    }
    if (!userTouchedLayersRef.current && mainDeckSnapCount !== undefined) {
      setExpandedSnapLayers((prev) =>
        prev.size === 1 && prev.has(mainDeckSnapCount) ? prev : new Set([mainDeckSnapCount])
      );
    }
  }, [result.ruleId, mainDeckSnapCount]);

  const toggleSnapLayerExpanded = (snapCount: number) => {
    userTouchedLayersRef.current = true;
    setExpandedSnapLayers((prev) => {
      const next = new Set(prev);
      if (next.has(snapCount)) next.delete(snapCount);
      else next.add(snapCount);
      return next;
    });
  };

  useEffect(() => {
    if (!scrollRequest) return;
    const raf = window.requestAnimationFrame(() => {
      const el = sweepRowRefs.current.get(scrollRequest.id);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [scrollRequest]);

  const progression = useMemo(() => buildProgressionLookup(catalog), [catalog]);
  const ownedByKey = useMemo(
    () => new Map(box.members.map((m) => [m.key, m])),
    [box.members]
  );

  const mainUnmaxedCount = useMemo(() => {
    if (!hasUserBox || settings.scope === 'theoretical') return 0;
    return activeMembers.reduce((cnt, mk) => {
      const owned = ownedByKey.get(mk);
      const card = owned ? catalog.members[String(owned.cardId)] : undefined;
      if (!owned || !card) return cnt;
      return getMemberGrowthStatus(owned, progression.getMemberBounds(card)).isFullGrowth
        ? cnt
        : cnt + 1;
    }, 0);
  }, [hasUserBox, settings.scope, activeMembers, ownedByKey, catalog.members, progression]);

  const externalPotentialCount = useMemo(() => {
    if (!hasUserBox || settings.scope === 'theoretical' || !result.growthAnalysis) return 0;
    const expectedSnap = activeJustTierDisplay?.snapCount;
    if (
      hasLayeredJust &&
      expectedSnap !== undefined &&
      result.growthAnalysis.justSnapCount !== expectedSnap
    ) {
      return 0;
    }
    const activeSet = new Set(activeMembers);
    return result.growthAnalysis.potentialMembers.filter((p) => {
      if (activeSet.has(p.memberKey)) return false;
      const owned = ownedByKey.get(p.memberKey);
      const card = owned ? catalog.members[String(owned.cardId)] : undefined;
      if (!owned || !card) return false;
      return !getMemberGrowthStatus(owned, progression.getMemberBounds(card)).isFullGrowth;
    }).length;
  }, [
    hasUserBox,
    settings.scope,
    result.growthAnalysis,
    hasLayeredJust,
    activeJustTierDisplay?.snapCount,
    activeMembers,
    ownedByKey,
    catalog.members,
    progression,
  ]);

  const hasParetoTab = Boolean(
    result.status === 'done' &&
      (result.sweepStatus === 'running' || paretoEntries.length > 0 || result.hits.length > 1)
  );
  const effectiveTab: 'pareto' | 'growth' = hasParetoTab ? activeTab : 'growth';

  const handleSelectSweepEntry = (id: string) => {
    const entry = sweepEntries.find((e) => e.id === id);
    if (entry && !entry.pareto && dominatedDetailsRef.current) {
      dominatedDetailsRef.current.open = true;
    } else if (entry && isMultiOverlayMode) {
      const targetSnap = entry.kind === 'zero-base' ? 0 : entry.justSnapCount;
      if (targetSnap !== undefined) {
        userTouchedLayersRef.current = true;
        setExpandedSnapLayers((prev) => {
          if (prev.has(targetSnap)) return prev;
          const next = new Set(prev);
          next.add(targetSnap);
          return next;
        });
      }
    }
    setSelectedSweepId(id);
    setScrollRequest((prev) => ({ id, seq: (prev?.seq ?? 0) + 1 }));
  };

  const renderDisclosureTriangle = (isOpen: boolean) => (
    <svg
      className={`just-layer-caret ${isOpen ? 'just-layer-caret--open' : ''}`}
      width="10"
      height="10"
      viewBox="0 0 10 10"
      aria-hidden="true"
    >
      <polygon points="2.5,1.5 8.5,5 2.5,8.5" fill="currentColor" />
    </svg>
  );

  const renderSweepCard = (entry: SweepDeckEntry, idx: number, showDiffVsBase: boolean) => {
    const isBase = entry.kind === 'base';
    const isZeroBase = entry.kind === 'zero-base';
    const isSnapBase = entry.kind === 'snap-base';
    const isRefBase = isZeroBase || (!zeroBaseEntry && isBase);
    const isAdopted = Boolean(entry.pareto && entry.id === adoptedId);
    const isDominator = Boolean(entry.pareto && dominatorSet.has(entry.id));
    const isPrevDeck = Boolean(prevDeckId && entry.id === prevDeckId && prevDeckStillOnPareto);
    const isHighlighted = hoveredSweepId === entry.id || selectedSweepId === entry.id;
    const canonId =
      hasMultiSnapLayers || Boolean(zeroBaseEntry)
        ? deckCanonicalId(entry.members, entry.snaps)
        : '';
    const earliestLayer =
      (hasMultiSnapLayers || Boolean(zeroBaseEntry)) && entry.justSnapCount !== undefined
        ? earliestLayerByCanonId.get(canonId)
        : undefined;
    const sameAsEarlierLayer =
      earliestLayer !== undefined &&
      entry.justSnapCount !== undefined &&
      earliestLayer < entry.justSnapCount;
    const vsBaseDiff =
      showDiffVsBase && !isRefBase && refBaseSnapshot
        ? computeDeckDiff(
            refBaseSnapshot,
            {
              leader: entry.members[0],
              members: entry.members,
              snaps: entry.snaps,
              score: entry.score,
              power: entry.power,
            },
            'settings'
          )
        : null;
    const extraSources = entry.sources.filter((s) => s !== entry.label);
    const layerColor =
      entry.justSnapCount !== undefined ? getJustLayerColor(entry.justSnapCount) : undefined;
    const showRankTierBadge =
      !isRefBase &&
      entry.rankTier &&
      entry.rankTier !== 'base' &&
      entry.scoreLossPercent > 0.05;

    return (
      <div
        key={entry.id}
        ref={(el) => {
          if (el) sweepRowRefs.current.set(entry.id, el);
          else sweepRowRefs.current.delete(entry.id);
        }}
        onMouseEnter={() => setHoveredSweepId(entry.id)}
        onMouseLeave={() => setHoveredSweepId((prev) => (prev === entry.id ? null : prev))}
        className={`sweep-row ${isBase || isZeroBase ? 'sweep-row--base' : ''} ${
          !entry.pareto ? 'sweep-row--dominated' : ''
        } ${isAdopted ? 'sweep-row--adopted' : ''} ${
          isHighlighted ? 'sweep-row--active' : ''
        }`}
      >
        <div className="sweep-row__info">
          <div className="sweep-row__badges">
            {(hasMultiSnapLayers || Boolean(zeroBaseEntry)) &&
              entry.justSnapCount !== undefined &&
              layerColor && (
                <span
                  className="badge tabular"
                  style={{
                    color: layerColor,
                    borderColor: `${layerColor}66`,
                    background: `${layerColor}1a`,
                    fontWeight: 700,
                  }}
                  title={
                    entry.justWindowPercent !== undefined && entry.justWindowMs !== undefined
                      ? `${entry.justSnapCount}장 (${formatJustTierWindow(entry.justWindowPercent, entry.justWindowMs)})`
                      : `${entry.justSnapCount}장`
                  }
                >
                  {entry.justSnapCount}장
                </span>
              )}
            <span
              className={`badge ${
                isBase || isZeroBase || isSnapBase
                  ? 'badge--changed'
                  : entry.kind === 'sections'
                  ? 'badge--ok'
                  : entry.kind === 'candidates'
                  ? 'badge--muted'
                  : 'badge--info'
              }`}
              style={entry.kind === 'candidates' ? { color: '#d8b4fe', borderColor: 'rgba(192,132,252,0.35)' } : undefined}
            >
              {isBase || isZeroBase || isSnapBase ? entry.label : `#${idx + 1} ${entry.label}`}
            </span>
            {sameAsEarlierLayer && (
              <span className="rule-chip" title={`${earliestLayer}장 최적 덱과 완전히 동일한 편성`}>
                {earliestLayer}장 덱과 동일
              </span>
            )}
            {showRankTierBadge && entry.rankTier && entry.rankTier !== 'base' && (() => {
              const tierMeta = RANK_TIER_META[entry.rankTier];
              return (
                <span
                  className="badge badge--rank-tier tabular"
                  style={{
                    color: tierMeta.color,
                    background: tierMeta.bg,
                    borderColor: tierMeta.border,
                  }}
                  title={tierMeta.tooltip}
                >
                  {tierMeta.label}
                </span>
              );
            })()}
            {!entry.pareto && entry.nonParetoReason === 'dominated' && entry.rankTier !== 'impossible' && (
              <span className="badge badge--muted">완전 지배</span>
            )}
            {isAdopted && (
              <span className="badge badge--adopted">
                <Pin size={10} /> 메인 사용 중
              </span>
            )}
            {isDominator && <span className="badge badge--ok">기존 덱 상위 호환</span>}
            {isPrevDeck && !isAdopted && (
              <span className="badge badge--changed">이전 채택 덱</span>
            )}
            {!entry.proven && <span className="badge badge--muted">미증명</span>}
            {extraSources.map((src) => (
              <span key={src} className="rule-chip">
                +{src}
              </span>
            ))}
            {entry.pareto && !isAdopted && (
              <button
                type="button"
                className={`btn btn--xs ${isBase ? '' : 'btn--primary'}`}
                style={{ marginLeft: 'auto' }}
                onClick={(ev) => {
                  ev.stopPropagation();
                  onAdoptDeck(entry);
                }}
              >
                {isBase ? (
                  <>
                    <RotateCcw size={11} /> {zeroBaseEntry ? '1장 기준 1위로 복귀' : '기준 1위로 복귀'}
                  </>
                ) : (
                  <>
                    <Pin size={11} /> 메인으로 채택
                  </>
                )}
              </button>
            )}
          </div>

          <div className="sweep-row__metrics tabular">
            <div>
              <div className="sweep-row__metric-label">평균 총점</div>
              <div className="sweep-row__metric-val">
                {fmtNum(entry.score)}
                {!isRefBase && (
                  <span
                    className={entry.scoreDelta >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}
                    style={{ fontSize: 11.5, marginLeft: 6 }}
                  >
                    {entry.scoreDelta >= 0 ? '+' : ''}
                    {fmtNum(entry.scoreDelta)} ({entry.scoreLossPercent > 0 ? `-${entry.scoreLossPercent.toFixed(1)}%` : `+${Math.abs(entry.scoreLossPercent).toFixed(1)}%`})
                  </span>
                )}
              </div>
            </div>

            <div>
              <div className="sweep-row__metric-label">실제 {missionMeta.label} 구간 점수</div>
              <div className="sweep-row__metric-val" style={{ color: missionMeta.color }}>
                {fmtSectionMetric(result.mission, entry.sectionMetric)}
                {!isRefBase && (
                  <span
                    className={entry.sectionMetricGainPercent >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}
                    style={{ fontSize: 11.5, marginLeft: 6 }}
                  >
                    ({entry.sectionMetricGainPercent >= 0 ? '+' : ''}
                    {entry.sectionMetricGainPercent.toFixed(1)}%)
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="sweep-row__sub tabular">
            <span>종합력 {fmtNum(entry.power)}</span>
            {entry.sectionMetrics && (
              <span>
                1·2·3구간 [{entry.sectionMetrics.map((v) => fmtSectionMetric(result.mission, v)).join(' / ')}]
              </span>
            )}
            {result.mission === 'luck' && entry.luckDetail ? (
              <span>
                게이지 {entry.luckDetail.gaugeCount} · pt직접 {entry.luckDetail.ptCount}
                {entry.luckDetail.lifeGaugeCount > 0
                  ? ` · LIFE보너스(미포함) ${entry.luckDetail.lifeGaugeCount}`
                  : ''}
              </span>
            ) : (
              <span>{missionMeta.label} 멤버 {entry.missionCount}명</span>
            )}
          </div>
        </div>

        <div className="sweep-row__deck">
          <DeckStrip
            catalog={catalog}
            members={entry.members}
            snaps={entry.snaps}
            diff={vsBaseDiff}
            highlightDiff={Boolean(vsBaseDiff)}
          />
        </div>
      </div>
    );
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel modal-panel--wide" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-title">
            {band?.icon && <img src={haneokaAssetUrl(band.icon)} alt="" className="band-icon" />}
            <span>{bandName}</span>
            <span className="badge badge--info" style={{ color: missionMeta.color }}>
              {missionMeta.label}
            </span>
            {activeSel && (
              <span className="badge badge--adopted">
                <Pin size={10} /> 채택: {activeSel.label}
              </span>
            )}
            {result.proven && <span className="badge badge--ok">최적 증명</span>}
            {diff?.changed && !diff.acknowledged && (
              <span className="badge badge--changed">
                덱 변경됨 ({REASON_LABELS[diff.reason]})
              </span>
            )}
            {(!diff?.changed || diff.acknowledged) && selRes?.needsReview && (
              <span className="badge badge--changed">파레토 확인 권장</span>
            )}
          </div>
          <button className="btn btn--icon" onClick={onClose} aria-label="닫기">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {/* Post-Recalculation Pareto Resolution Notice */}
          {selRes && selRes.status !== 'manual' && selRes.status !== 'kept' && (
            <div
              className="settings-section"
              style={{
                borderColor: selRes.needsReview
                  ? 'rgba(245, 158, 11, 0.5)'
                  : 'rgba(45, 212, 191, 0.45)',
                background: selRes.needsReview
                  ? 'rgba(245, 158, 11, 0.08)'
                  : 'rgba(45, 212, 191, 0.07)',
              }}
            >
              <div className="settings-section__title">
                <span
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    color: selRes.needsReview ? '#fcd34d' : '#5eead4',
                  }}
                >
                  <Info size={14} />
                  파레토 채택 덱 추적 결과: {selRes.note}
                </span>
                {selRes.needsReview && (!diff?.changed || diff.acknowledged) && (
                  <button className="btn btn--amber btn--xs" onClick={onAcknowledgeDiff}>
                    <Check size={12} /> 확인 완료
                  </button>
                )}
              </div>
              <div
                className="tabular"
                style={{ fontSize: 12, color: 'var(--text-dim)', display: 'flex', flexWrap: 'wrap', gap: 10 }}
              >
                {selRes.previousDeckEval && (
                  <span>
                    이전 채택 덱 현재 실측: 총점{' '}
                    <strong style={{ color: '#e2e8f0' }}>{fmtNum(selRes.previousDeckEval.score)}</strong>
                    {selRes.previousDeckEval.scoreLossPercent > 0.05
                      ? ` (-${selRes.previousDeckEval.scoreLossPercent.toFixed(1)}%)`
                      : ''}{' '}
                    · {missionMeta.label}{' '}
                    <strong style={{ color: missionMeta.color }}>
                      {fmtSectionMetric(result.mission, selRes.previousDeckEval.sectionMetric)}
                    </strong>
                  </span>
                )}
                {selRes.baseIsDominator && (
                  <span className="badge badge--ok">기준 1위도 기존 채택 덱보다 상위 호환</span>
                )}
                {selRes.previousDeckStillOnPareto && (
                  <span className="badge badge--changed">
                    기존 채택 덱이 아래 파레토에 남아있음 (원하면 1클릭 복귀)
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Diff Comparison Section */}
          {diff?.changed && (
            <div className="settings-section" style={{ borderColor: 'rgba(245, 158, 11, 0.5)' }}>
              <div className="settings-section__title">
                <span style={{ color: '#fcd34d' }}>
                  변경 내역 비교 (현재 메인 덱 기준) · 사유: {REASON_LABELS[diff.reason]}
                </span>
                {!diff.acknowledged && (
                  <button className="btn btn--amber btn--xs" onClick={onAcknowledgeDiff}>
                    <Check size={13} />
                    변경 확인 완료 (하이라이트 해제)
                  </button>
                )}
              </div>
              <div className="diff-compare">
                <div className="settings-section" style={{ background: 'var(--bg-inset)' }}>
                  <div className="field-label">
                    <span>이전 메인 덱</span>
                    <span className="tabular">{fmtNum(diff.previous.score)}점</span>
                  </div>
                  <DeckStrip
                    catalog={catalog}
                    members={diff.previous.members}
                    snaps={diff.previous.snaps}
                    highlightDiff={false}
                  />
                </div>
                <div className="settings-section" style={{ background: 'var(--bg-inset)', borderColor: 'rgba(245, 158, 11, 0.4)' }}>
                  <div className="field-label">
                    <span style={{ color: '#fde68a' }}>
                      새 메인 덱{activeSel ? ` (${activeSel.label})` : ' (기준 1위)'}
                    </span>
                    <span className="tabular">
                      {fmtNum(activeScore)}점{' '}
                      <strong className={diff.scoreDelta >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}>
                        ({diff.scoreDelta >= 0 ? '+' : ''}
                        {fmtNum(diff.scoreDelta)})
                      </strong>
                    </span>
                  </div>
                  {activeMembers.length > 0 && (
                    <DeckStrip
                      catalog={catalog}
                      members={activeMembers}
                      snaps={activeSnaps}
                      diff={diff}
                      highlightDiff
                    />
                  )}
                </div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 12 }}>
                {diff.leaderChanged && (
                  <span className="badge badge--changed">
                    리더 변경: {cardName(catalog, diff.previous.leader)} → {cardName(catalog, activeMembers[0] ?? null)}
                  </span>
                )}
                {diff.memberChanges.map((mc) => (
                  <span className="rule-chip rule-chip--accent" key={`m-${mc.slot}`}>
                    {SEAT_LABELS[mc.slot] ?? `슬롯 ${mc.slot + 1}`} 멤버: {cardName(catalog, mc.prev)} → {cardName(catalog, mc.next)}
                  </span>
                ))}
                {diff.snapChanges.map((sc) => (
                  <span className="rule-chip" key={`s-${sc.slot}`}>
                    {SEAT_LABELS[sc.slot] ?? `슬롯 ${sc.slot + 1}`} 스냅: {cardName(catalog, sc.prev)} → {cardName(catalog, sc.next)}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Active Main Deck Detailed Breakdown */}
          {activeMembers.length > 0 ? (
            <div
              className="settings-section"
              style={activeSel ? { borderColor: 'rgba(45, 212, 191, 0.45)' } : undefined}
            >
              <div className="settings-section__title">
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <span>
                    {activeSel
                      ? `현재 메인 편성 상세 (채택: ${activeSel.label})`
                      : '추천 1위 편성 상세'}
                  </span>
                  {activeSel && (
                    <>
                      <span className="rule-chip" style={{ color: '#5eead4', borderColor: 'rgba(45,212,191,0.35)' }}>
                        추적 의도: {formatSelectionIntent(activeSel.intent, result.mission)}
                      </span>
                      <button
                        type="button"
                        className="btn btn--xs"
                        onClick={onRevertToBase}
                      >
                        <RotateCcw size={11} /> {zeroBaseEntry ? '1장 기준 1위로 복귀' : '기준 1위로 복귀'}
                      </button>
                    </>
                  )}
                </span>
                <span className="tabular" style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                  평균 점수 {fmtNum(activeScore)}
                  {activeSel && typeof activeLossPct === 'number' && activeLossPct > 0.05
                    ? ` (-${activeLossPct.toFixed(1)}%)`
                    : ''}{' '}
                  · 종합력 {fmtNum(activePower)}
                  {activeSectionMetric !== undefined && activeSectionMetric > 0
                    ? ` · ${missionMeta.label} ${fmtSectionMetric(result.mission, activeSectionMetric)}`
                    : ''}{' '}
                  · 계산 {(result.elapsedMs / 1000).toFixed(2)}s
                  {activeJustTierDisplay
                    ? ` · JUST ${activeJustTierDisplay.snapCount}장 (${formatJustTierWindow(
                        activeJustTierDisplay.percent,
                        activeJustTierDisplay.minimumMs
                      )})`
                    : ''}
                </span>
              </div>

              <div className="box-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))' }}>
                {DISPLAY_SLOT_ORDER.filter((idx) => idx < activeMembers.length).map((idx) => {
                  const mKey = activeMembers[idx];
                  const mId = Number(mKey.replace(/^m/, ''));
                  const mCard = catalog.members[String(mId)];
                  const sKey = activeSnaps[idx] ?? null;
                  const sId = sKey ? Number(sKey.replace(/^s/, '')) : null;
                  const sCard = sId !== null ? catalog.snapshots[String(sId)] : undefined;
                  const slotPower = activeSlotPowers?.[idx];

                  return (
                    <div
                      key={`${idx}-${mKey}`}
                      className="box-card-item"
                      style={idx === 0 ? { borderColor: 'rgba(251, 191, 36, 0.55)' } : undefined}
                    >
                      <div className="box-card-item__head">
                        {mCard?.image && (
                          <img className="box-card-item__img" src={haneokaAssetUrl(mCard.image)} alt="" />
                        )}
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 11, color: idx === 0 ? '#fbbf24' : 'var(--text-dim)', fontWeight: 700, display: 'flex', alignItems: 'center', gap: 4 }}>
                            {idx === 0 && <Crown size={12} />}
                            {SEAT_LABELS[idx] ?? `슬롯 ${idx + 1}`}
                          </div>
                          <div style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {mCard ? pickLocalized(mCard.name, mKey) : mKey}
                          </div>
                          {slotPower !== undefined && (
                            <div className="tabular" style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                              종합력 {fmtNum(slotPower)}
                            </div>
                          )}
                        </div>
                      </div>
                      <div
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          paddingTop: 6,
                          borderTop: '1px solid var(--border)',
                          fontSize: 11.5,
                        }}
                      >
                        {sCard?.image && (
                          <img
                            src={haneokaAssetUrl(sCard.image)}
                            alt=""
                            style={{ width: 34, height: 22, objectFit: 'cover', borderRadius: 4 }}
                          />
                        )}
                        <span style={{ color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {sCard ? pickLocalized(sCard.name, sKey ?? '') : '스냅 없음'}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="empty-rule-body">조건을 만족하는 편성이 없습니다.</div>
          )}

          {/* 2-Tab Navigation: Pareto Deck Comparison vs Growth & Pareto Improvement Comparison */}
          {result.status === 'done' && activeMembers.length > 0 && hasParetoTab && (
            <div className="modal-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === 'pareto'}
                className={`modal-tab ${effectiveTab === 'pareto' ? 'modal-tab--active' : ''}`}
                onClick={() => setActiveTab('pareto')}
              >
                <Layers size={14} />
                <span>격주 파레토 덱 비교</span>
                {result.sweepStatus === 'running' ? (
                  <span className="badge badge--info">
                    <Loader2 size={10} className="spin" /> 2단계
                  </span>
                ) : paretoEntries.length > 0 ? (
                  <span className="badge badge--muted tabular">{paretoEntries.length}덱</span>
                ) : null}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={effectiveTab === 'growth'}
                className={`modal-tab ${effectiveTab === 'growth' ? 'modal-tab--active' : ''}`}
                onClick={() => setActiveTab('growth')}
              >
                <TrendingUp size={14} color={effectiveTab === 'growth' ? '#4ade80' : undefined} />
                <span>육성 추천 & 파레토 비교</span>
                {mainUnmaxedCount > 0 && (
                  <span className="badge badge--growth tabular">메인 {mainUnmaxedCount}</span>
                )}
                {result.growthStatus === 'running' ? (
                  <span className="badge badge--info">
                    <Loader2 size={10} className="spin" /> 3단계
                  </span>
                ) : externalPotentialCount > 0 ? (
                  <span className="badge badge--potential tabular">
                    잠재력 +{externalPotentialCount}
                  </span>
                ) : null}
              </button>
            </div>
          )}

          {/* TAB 1: Stage-2 Hybrid Pareto Tradeoff Staircase (+ Battle / Top-K) */}
          {effectiveTab === 'pareto' &&
            result.status === 'done' &&
            (result.sweepStatus === 'running' || paretoEntries.length > 0) && (
            <div className="settings-section" style={{ borderColor: 'rgba(56, 189, 248, 0.35)' }}>
              <div className="settings-section__title">
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Layers size={15} color="#38bdf8" />
                  격주 단계별 파레토 비교 (총점 vs 실제 {missionMeta.label} 점수)
                </span>
                <span className="tabular" style={{ fontSize: 11.5, color: 'var(--text-dim)' }}>
                  {result.sweepStatus === 'running' ? (
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, color: '#7dd3fc' }}>
                      <Loader2 size={12} className="spin" /> {result.sweepStageText || '2단계 탐색 중…'}
                    </span>
                  ) : (
                    <>
                      파레토 {paretoEntries.length}덱
                      {excludedEntries.length > 0 ? ` · 제외 후보 ${excludedEntries.length}덱` : ''}
                      {result.sweepElapsedMs ? ` · 2단계 ${(result.sweepElapsedMs / 1000).toFixed(1)}s` : ''}
                    </>
                  )}
                </span>
              </div>

              <div style={{ fontSize: 11.5, color: 'var(--text-dim)', lineHeight: 1.5 }}>
                {result.mission === 'luck'
                  ? '기준 1위 덱 대비 LUCK 기여도가 높은 (게이지+pt) 조합(B안 · LIFE보너스 11003 카운트 제외), 다목적 후보, 구간최적 결과를 실측해 파레토 최적 덱만 정리했습니다. 기준 1위 대비 4→1 역전이 불가능한 덱은 지배 후보와 동일하게 파레토에서 제외됩니다.'
                  : zeroBaseEntry
                  ? `0장(JUST +0% · ±${baseJustMs}ms) 1위 덱을 별도 기준점으로 삼아 모든 절대선(3→2·2→1·3→1·4→1)과 총점 손실 %를 계산합니다. 파레토 탐색은 상시(풀돌) JUST 스냅 ${
                      justSnapTiers.length > 1
                        ? `${justSnapTiers[0].snapCount}~${justSnapTiers[justSnapTiers.length - 1].snapCount}장`
                        : `${justSnapTiers[0]?.snapCount ?? 1}장`
                    }에 대해 수행하며, 0장 1위 대비 4→1 역전 불가 덱은 파레토에서 제외합니다.`
                  : hasMultiSnapLayers
                  ? `상시(풀돌) JUST 스냅 ${justSnapTiers[0].snapCount}~${justSnapTiers[justSnapTiers.length - 1].snapCount}장 각각에 대해 독립된 파레토를 산출해 비교합니다. 모든 장수는 ${anchorSnapCount ?? 1}장 기준 1위 대비 4→1 역전 불가 덱을 파레토에서 제외합니다.`
                  : `기준 1위 덱에서 ${missionMeta.label} 인원 스윕, 다목적 후보, 구간최적 결과를 실측해 파레토 최적 덱만 정리했습니다. 기준 1위 대비 4→1 역전이 불가능한 덱은 지배 후보와 동일하게 파레토에서 제외됩니다.`}
              </div>

              {hasMultiSnapLayers && (
                <div className="just-layer-bar tabular">
                  <button
                    type="button"
                    className={`just-layer-chip ${effectiveSnapLayer === 'all' ? 'just-layer-chip--active' : ''}`}
                    onClick={() => setActiveSnapLayer('all')}
                  >
                    <span>전체 겹쳐보기</span>
                    <span className="just-layer-chip__count">{paretoEntries.length}덱</span>
                  </button>
                  {justSnapTiers.map((tier) => {
                    const tierColor = getJustLayerColor(tier.snapCount);
                    const tierParetoCnt = paretoEntries.filter(
                      (e) => e.justSnapCount === tier.snapCount
                    ).length;
                    const tierExclCnt = excludedEntries.filter(
                      (e) => e.justSnapCount === tier.snapCount
                    ).length;
                    const isUnreachableLayer =
                      result.sweepStatus === 'done' && tierParetoCnt === 0 && tierExclCnt > 0;
                    const hasAdoptedInTier = Boolean(
                      activeSweepEntry?.justSnapCount === tier.snapCount ||
                        (activeSel === null && baseEntry?.justSnapCount === tier.snapCount)
                    );
                    const isSelectedTier = effectiveSnapLayer === tier.snapCount;
                    return (
                      <button
                        key={tier.snapCount}
                        type="button"
                        className={`just-layer-chip ${
                          isSelectedTier ? 'just-layer-chip--active' : ''
                        } ${isUnreachableLayer ? 'just-layer-chip--unreachable' : ''}`}
                        style={
                          isSelectedTier
                            ? {
                                borderColor: tierColor,
                                background: `${tierColor}22`,
                              }
                            : undefined
                        }
                        onClick={() => setActiveSnapLayer(tier.snapCount)}
                      >
                        <span className="pareto-dot" style={{ background: tierColor }} />
                        <span>{tier.snapCount}장</span>
                        <span className="just-layer-chip__window">
                          ({formatJustTierWindow(tier.percent, tier.minimumMs)})
                        </span>
                        {hasAdoptedInTier && <Pin size={10} color="#2dd4bf" />}
                        <span
                          className="just-layer-chip__count"
                          style={
                            isUnreachableLayer
                              ? { color: '#fda4af', background: 'rgba(244, 63, 94, 0.16)' }
                              : undefined
                          }
                        >
                          {tierParetoCnt > 0
                            ? `${tierParetoCnt}덱`
                            : isUnreachableLayer
                            ? '역전불가'
                            : result.sweepStatus === 'running'
                            ? '…'
                            : '0덱'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {(visibleSweepEntries.length > 0 || zeroBaseEntry) && (
                <ParetoChart
                  entries={visibleSweepEntries}
                  mission={result.mission}
                  missionLabel={missionMeta.label}
                  missionColor={missionMeta.color}
                  hoveredId={hoveredSweepId}
                  selectedId={selectedSweepId}
                  adoptedId={adoptedId}
                  dominatorIds={dominatorIds}
                  previousDeckId={prevDeckStillOnPareto ? prevDeckId : null}
                  xMode={paretoXMode}
                  onXModeChange={setParetoXMode}
                  showCeiling={showCeiling}
                  onShowCeilingChange={setShowCeiling}
                  ceilingPoints={
                    !hasMultiSnapLayers
                      ? !zeroBaseEntry ||
                        result.growthAnalysis?.justSnapCount === (anchorSnapCount ?? 1)
                        ? result.growthAnalysis?.virtualCeiling
                        : undefined
                      : effectiveSnapLayer !== 'all' &&
                        result.growthAnalysis?.justSnapCount === effectiveSnapLayer
                      ? result.growthAnalysis?.virtualCeiling
                      : undefined
                  }
                  rankCutoffs={rankCutoffs}
                  multiLayerMode={hasMultiSnapLayers && effectiveSnapLayer === 'all'}
                  justSnapTiers={justSnapTiers}
                  anchorSnapCount={anchorSnapCount}
                  baseScoreForLoss={refBaseEntry?.score}
                  referenceBaseEntry={zeroBaseEntry}
                  onHover={setHoveredSweepId}
                  onSelect={handleSelectSweepEntry}
                  onAdopt={onAdoptDeck}
                />
              )}

              {zeroBaseEntry &&
                (isMultiOverlayMode ? (
                  (() => {
                    const isZeroExpanded = expandedSnapLayers.has(0);
                    const isZeroAdopted = zeroBaseEntry.id === adoptedId;
                    return (
                      <div className="just-zero-ref-box just-zero-ref-box--collapsible">
                        <button
                          type="button"
                          className="just-zero-ref-box__head just-zero-ref-box__head--toggle tabular"
                          aria-expanded={isZeroExpanded}
                          onClick={() => toggleSnapLayerExpanded(0)}
                        >
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            {renderDisclosureTriangle(isZeroExpanded)}
                            <span
                              className="pareto-dot"
                              style={{ background: '#f8fafc', border: '2px solid #fbbf24', width: 9, height: 9 }}
                            />
                            <strong style={{ color: '#fde68a' }}>0장 기준 1위 덱</strong>
                            <span style={{ color: 'var(--text-dim)', fontSize: 11.5 }}>
                              {formatJustTierWindow(
                                zeroBaseEntry.justWindowPercent ?? 0,
                                zeroBaseEntry.justWindowMs ?? baseJustMs
                              )}
                            </span>
                            <span className="badge badge--changed">절대선 기준 (0%)</span>
                            {isZeroAdopted && (
                              <span className="badge badge--adopted">
                                <Pin size={10} /> 메인 사용 중
                              </span>
                            )}
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            3→2 · 2→1 · 3→1 · 4→1 절대선 기준점 (별도 표시 · 채택 가능)
                          </span>
                        </button>
                        {isZeroExpanded && (
                          <div className="just-zero-ref-box__body">
                            {renderSweepCard(zeroBaseEntry, 0, false)}
                          </div>
                        )}
                      </div>
                    );
                  })()
                ) : (
                  <div className="just-zero-ref-box">
                    <div className="just-zero-ref-box__head tabular">
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                        <span
                          className="pareto-dot"
                          style={{ background: '#f8fafc', border: '2px solid #fbbf24', width: 9, height: 9 }}
                        />
                        <strong style={{ color: '#fde68a' }}>0장 기준 1위 덱</strong>
                        <span style={{ color: 'var(--text-dim)', fontSize: 11.5 }}>
                          {formatJustTierWindow(
                            zeroBaseEntry.justWindowPercent ?? 0,
                            zeroBaseEntry.justWindowMs ?? baseJustMs
                          )}
                        </span>
                        <span className="badge badge--changed">절대선 기준 (0%)</span>
                      </span>
                      <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        3→2 · 2→1 · 3→1 · 4→1 절대선 기준점 (별도 표시 · 채택 가능)
                      </span>
                    </div>
                    {renderSweepCard(zeroBaseEntry, 0, false)}
                  </div>
                ))}

              {isMultiOverlayMode ? (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  {justSnapTiers.map((tier) => {
                    const tierPareto = visibleParetoEntries.filter(
                      (e) => e.justSnapCount === tier.snapCount
                    );
                    if (tierPareto.length === 0) return null;
                    const tierColor = getJustLayerColor(tier.snapCount);
                    const isExpanded = expandedSnapLayers.has(tier.snapCount);
                    const hasAdoptedInTier = tierPareto.some((e) => e.id === adoptedId);
                    return (
                      <div key={tier.snapCount} className="just-layer-group">
                        <button
                          type="button"
                          className="just-layer-group__head just-layer-group__head--toggle tabular"
                          style={{ borderLeftColor: tierColor }}
                          aria-expanded={isExpanded}
                          onClick={() => toggleSnapLayerExpanded(tier.snapCount)}
                        >
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            {renderDisclosureTriangle(isExpanded)}
                            <span className="pareto-dot" style={{ background: tierColor }} />
                            <strong style={{ color: '#f8fafc' }}>{tier.snapCount}장</strong>
                            <span style={{ color: 'var(--text-dim)', fontSize: 11.5 }}>
                              {formatJustTierWindow(tier.percent, tier.minimumMs)}
                            </span>
                            {tier.snapCount === anchorSnapCount && (
                              <span className="badge badge--info">기본 메인 레이어</span>
                            )}
                            {hasAdoptedInTier && (
                              <span className="badge badge--adopted">
                                <Pin size={10} /> 메인 사용 중
                              </span>
                            )}
                          </span>
                          <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            파레토 {tierPareto.length}덱
                          </span>
                        </button>
                        {isExpanded && (
                          <div className="sweep-list">
                            {tierPareto.map((entry, idx) => renderSweepCard(entry, idx, true))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              ) : visibleParetoEntries.length > 0 ? (
                <div className="sweep-list">
                  {visibleParetoEntries.map((entry, idx) => renderSweepCard(entry, idx, true))}
                </div>
              ) : hasMultiSnapLayers && effectiveSnapLayer !== 'all' ? (
                <div className="empty-rule-body" style={{ padding: '14px 12px' }}>
                  <span>
                    {effectiveSnapLayer}장은 {zeroBaseEntry ? '0장' : `${anchorSnapCount ?? 1}장`} 기준 1위 대비 4→1 역전이 불가능하거나 탐색 가능한 덱이 없습니다.
                    {visibleExcludedEntries.length > 0
                      ? ' 아래 제외 후보에서 해당 장수 기준 1위 점수를 확인할 수 있습니다.'
                      : ''}
                  </span>
                </div>
              ) : null}

              {visibleExcludedEntries.length > 0 && (
                <details ref={dominatedDetailsRef} style={{ marginTop: 4 }}>
                  <summary style={{ fontSize: 12, color: 'var(--text-dim)', cursor: 'pointer' }}>
                    {visibleUnreachableCount > 0 && visibleDominatedCount > 0
                      ? `파레토 제외 후보 ${visibleExcludedEntries.length}개 보기 (4→1 역전 불가 ${visibleUnreachableCount} · 완전 지배 ${visibleDominatedCount})`
                      : visibleUnreachableCount > 0
                      ? `4→1 역전 불가 후보 ${visibleUnreachableCount}개 보기 (${
                          zeroBaseEntry ? '0장 ' : anchorSnapCount ? `${anchorSnapCount}장 ` : ''
                        }기준 1위 4~5위 대비 1위 역전 불가)`
                      : `완전 지배된 후보 ${visibleDominatedCount}개 보기 (총점·${missionMeta.label} 점수 모두 상위 덱에 밀림)`}
                  </summary>
                  <div className="sweep-list" style={{ marginTop: 10 }}>
                    {visibleExcludedEntries.map((entry, idx) => renderSweepCard(entry, idx, true))}
                  </div>
                </details>
              )}
            </div>
          )}

          {/* Top-K Alternative Hits (when k > 1) */}
          {effectiveTab === 'pareto' && result.hits.length > 1 && (
            <div className="settings-section">
              <div className="settings-section__title">
                <span>후보 순위 (Top {result.hits.length})</span>
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {result.hits.slice(1).map((h, i) => (
                  <div
                    key={i}
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '120px 1fr',
                      gap: 12,
                      alignItems: 'center',
                      padding: 10,
                      borderRadius: 8,
                      background: 'var(--bg-inset)',
                    }}
                  >
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 700 }}>#{i + 2}</div>
                      <div className="tabular" style={{ fontSize: 13 }}>
                        {fmtNum(h.score?.mean ?? h.key)}
                      </div>
                      <div className="tabular" style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                        종합력 {fmtNum(h.power)}
                      </div>
                    </div>
                    <DeckStrip catalog={catalog} members={h.members} snaps={h.snaps} highlightDiff={false} />
                  </div>
                ))}
              </div>
            </div>
          )}
          {/* TAB 2: Member Growth & Pareto Improvement Comparison */}
          {effectiveTab === 'growth' && result.status === 'done' && activeMembers.length > 0 && (
            <MemberGrowthPanel
              catalog={catalog}
              server={server}
              box={box}
              hasUserBox={hasUserBox}
              regulationId={regulationId}
              result={result}
              settings={settings}
              activeMembers={activeMembers}
              activeSnaps={activeSnaps}
              sweepEntries={sweepEntries}
              adoptedId={adoptedId}
              dominatorIds={dominatorIds}
              previousDeckId={prevDeckStillOnPareto ? prevDeckId : null}
              activeJustSnapCount={activeJustTierDisplay?.snapCount}
              anchorSnapCount={anchorSnapCount}
              baseScoreForLoss={refBaseEntry?.score}
              zeroBaseEntry={zeroBaseEntry}
              paretoXMode={paretoXMode}
              onParetoXModeChange={setParetoXMode}
              showCeiling={showCeiling}
              onShowCeilingChange={setShowCeiling}
              onAdoptDeck={onAdoptDeck}
              onRunStage3={onRunStage3}
              onFullGrowthMember={onFullGrowthMember}
              onRecalculate={onRecalculate}
            />
          )}
        </div>

        <div className="modal-foot">
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button className="btn btn--sm" onClick={onOpenSettings}>
              세부 규칙 설정
            </button>
            {isRuleActive && onStopRule && (
              <button
                className="btn btn--danger btn--sm"
                title="진행 중인 다른 규칙은 유지하고 이 규칙 계산만 중단합니다"
                onClick={onStopRule}
              >
                <Square size={12} /> 이 규칙 중단
              </button>
            )}
            <button
              className="btn btn--primary btn--sm"
              title={
                isRuleActive
                  ? '진행 중인 다른 규칙은 유지하고, 이 규칙의 기존 계산을 취소한 뒤 1단계부터 다시 계산합니다'
                  : '진행 중인 다른 규칙을 유지하고 이 규칙을 대기열에 추가해 계산합니다'
              }
              onClick={onRecalculate}
            >
              {isRuleActive ? '처음부터 다시 계산' : '이 규칙 다시 계산'}
            </button>
          </div>
          <button className="btn btn--sm" onClick={onClose}>
            닫기
          </button>
        </div>
      </div>
    </div>
  );
};

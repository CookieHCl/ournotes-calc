import React, { useMemo, useRef, useState } from 'react';
import { Check, Crown, Info, Layers, Loader2, Pin, RotateCcw, Swords, TrendingUp, X } from 'lucide-react';
import { haneokaAssetUrl, pickLocalized } from '../haneoka/api';
import { computeDeckDiff } from '../haneoka/defaults';
import { formatSelectionIntent } from '../haneoka/gekisoSweep';
import { getBaseJustMs } from '../haneoka/justSnaps';
import { buildProgressionLookup, getMemberGrowthStatus } from '../haneoka/progression';
import type {
  BandId,
  ChangeReason,
  DeckSnapshot,
  HaneokaCatalog,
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
import { ParetoChart } from './ParetoChart';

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
  onRunStage3: () => void;
  onOpenSettings: () => void;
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

const fmtPct = (n: number) => `${(n * 100).toFixed(1)}%`;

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
  onRecalculate,
}) => {
  const band = catalog.bands[String(result.bandId)];
  const bandName = band ? pickLocalized(band.bandName, `Band ${result.bandId}`) : `Band ${result.bandId}`;
  const missionMeta = MISSION_ORDER.find((m) => m.key === result.mission)!;
  const topHit = result.hits[0];
  const baseJustMs = getBaseJustMs(catalog);
  const diff = result.diff;
  const sweepEntries = result.sweepEntries ?? [];
  const paretoEntries = sweepEntries.filter((e) => e.pareto);
  const dominatedEntries = sweepEntries.filter((e) => !e.pareto);
  const baseEntry = paretoEntries.find((e) => e.kind === 'base') ?? paretoEntries[0];
  const activeSel = result.selectedDeck ?? null;
  const activeSweepEntry = activeSel
    ? sweepEntries.find((e) => e.id === activeSel.deckId) ?? null
    : baseEntry ?? null;
  const adoptedId = activeSel ? activeSel.deckId : baseEntry?.id ?? null;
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

  const baseSnapshot: DeckSnapshot | null = baseEntry
    ? {
        leader: baseEntry.members[0],
        members: baseEntry.members,
        snaps: baseEntry.snaps,
        score: baseEntry.score,
        power: baseEntry.power,
      }
    : null;

  const [hoveredSweepId, setHoveredSweepId] = useState<string | null>(null);
  const [selectedSweepId, setSelectedSweepId] = useState<string | null>(null);
  const [paretoXMode, setParetoXMode] = useState<'loss' | 'score'>('loss');
  const [showCeiling, setShowCeiling] = useState(false);
  const [activeTab, setActiveTab] = useState<'pareto' | 'growth'>('pareto');
  const sweepRowRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const dominatedDetailsRef = useRef<HTMLDetailsElement | null>(null);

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
    activeMembers,
    ownedByKey,
    catalog.members,
    progression,
  ]);

  const hasParetoTab = Boolean(
    result.status === 'done' &&
      (result.sweepStatus === 'running' ||
        paretoEntries.length > 0 ||
        (settings.mode === 'battle' && result.battleRows && result.battleRows.length > 0) ||
        result.hits.length > 1)
  );
  const effectiveTab: 'pareto' | 'growth' = hasParetoTab ? activeTab : 'growth';

  const handleSelectSweepEntry = (id: string) => {
    const entry = sweepEntries.find((e) => e.id === id);
    if (entry && !entry.pareto && dominatedDetailsRef.current) {
      dominatedDetailsRef.current.open = true;
    }
    setSelectedSweepId(id);
    window.requestAnimationFrame(() => {
      const el = sweepRowRefs.current.get(id);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };

  const renderSweepCard = (entry: SweepDeckEntry, idx: number, showDiffVsBase: boolean) => {
    const isBase = entry.kind === 'base';
    const isAdopted = Boolean(entry.pareto && entry.id === adoptedId);
    const isDominator = Boolean(entry.pareto && dominatorSet.has(entry.id));
    const isPrevDeck = Boolean(prevDeckId && entry.id === prevDeckId && prevDeckStillOnPareto);
    const isHighlighted = hoveredSweepId === entry.id || selectedSweepId === entry.id;
    const vsBaseDiff =
      showDiffVsBase && !isBase && baseSnapshot
        ? computeDeckDiff(
            baseSnapshot,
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

    return (
      <div
        key={entry.id}
        ref={(el) => {
          if (el) sweepRowRefs.current.set(entry.id, el);
          else sweepRowRefs.current.delete(entry.id);
        }}
        onMouseEnter={() => setHoveredSweepId(entry.id)}
        onMouseLeave={() => setHoveredSweepId((prev) => (prev === entry.id ? null : prev))}
        className={`sweep-row ${isBase ? 'sweep-row--base' : ''} ${
          !entry.pareto ? 'sweep-row--dominated' : ''
        } ${isAdopted ? 'sweep-row--adopted' : ''} ${
          isHighlighted ? 'sweep-row--active' : ''
        }`}
      >
        <div className="sweep-row__info">
          <div className="sweep-row__badges">
            <span
              className={`badge ${
                isBase
                  ? 'badge--changed'
                  : entry.kind === 'sections'
                  ? 'badge--ok'
                  : entry.kind === 'candidates'
                  ? 'badge--muted'
                  : 'badge--info'
              }`}
              style={entry.kind === 'candidates' ? { color: '#d8b4fe', borderColor: 'rgba(192,132,252,0.35)' } : undefined}
            >
              {isBase ? '기준 1위' : `#${idx + 1} ${entry.label}`}
            </span>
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
                    <RotateCcw size={11} /> 기준 1위로 복귀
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
                {!isBase && (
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
                {!isBase && (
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
                        <RotateCcw size={11} /> 기준 1위로 복귀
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
                  {result.appliedJustWindowMs
                    ? ` · JUST ±${result.appliedJustWindowMs.toFixed(1)}ms (+${Math.round(
                        (result.appliedJustWindowMs / baseJustMs - 1) * 100
                      )}%)`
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
                      {dominatedEntries.length > 0 ? ` · 지배 후보 ${dominatedEntries.length}덱` : ''}
                      {result.sweepElapsedMs ? ` · 2단계 ${(result.sweepElapsedMs / 1000).toFixed(1)}s` : ''}
                    </>
                  )}
                </span>
              </div>

              <div style={{ fontSize: 11.5, color: 'var(--text-dim)', lineHeight: 1.5 }}>
                {result.mission === 'luck'
                  ? '기준 덱 대비 LUCK 기여도가 높은 모든 (게이지+pt) 조합(B안 · LIFE보너스 11003 카운트 제외), 다목적 후보(arenaCandidates), 그리고 최대 손실부터 실제 손실 아래로 자동 점프(tighterLossProof)하는 구간최적 결과를 공식 엔진으로 실측해 파레토 최적 덱만 정리했습니다.'
                  : `기준 덱에서 ${missionMeta.label} 인원 +1명~최대명수 스윕, 다목적 후보(arenaCandidates), 그리고 최대 손실부터 실제 손실 아래로 자동 점프(tighterLossProof)하는 구간최적 결과를 공식 엔진으로 실측해 파레토 최적 덱만 정리했습니다.`}
              </div>

              {sweepEntries.length > 0 && (
                <ParetoChart
                  entries={sweepEntries}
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
                  ceilingPoints={result.growthAnalysis?.virtualCeiling}
                  onHover={setHoveredSweepId}
                  onSelect={handleSelectSweepEntry}
                  onAdopt={onAdoptDeck}
                />
              )}

              {paretoEntries.length > 0 && (
                <div className="sweep-list">
                  {paretoEntries.map((entry, idx) => renderSweepCard(entry, idx, true))}
                </div>
              )}

              {dominatedEntries.length > 0 && (
                <details ref={dominatedDetailsRef} style={{ marginTop: 4 }}>
                  <summary style={{ fontSize: 12, color: 'var(--text-dim)', cursor: 'pointer' }}>
                    완전 지배된 후보 {dominatedEntries.length}개 보기 (총점·{missionMeta.label} 점수 모두 상위 덱에 밀림)
                  </summary>
                  <div className="sweep-list" style={{ marginTop: 10 }}>
                    {dominatedEntries.map((entry, idx) => renderSweepCard(entry, idx, true))}
                  </div>
                </details>
              )}
            </div>
          )}

          {/* Battle Simulation Matchup Table */}
          {effectiveTab === 'pareto' &&
            settings.mode === 'battle' &&
            result.battleRows &&
            result.battleRows.length > 0 && (
            <div className="settings-section">
              <div className="settings-section__title">
                <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <Swords size={15} /> 대전 시뮬레이션 결과 (상위 {result.battleRows.length}팀)
                </span>
                <span className="badge badge--info">
                  정렬: {settings.battleSort === 'mean' ? '평균 점수' : settings.battleSort === 'wins' ? '구간 1위' : settings.battleSort === 'safe' ? '안정(최소 격차)' : '점수 스윙'}
                </span>
              </div>
              <div style={{ overflowX: 'auto' }}>
                <table className="data-table tabular">
                  <thead>
                    <tr>
                      <th>순위</th>
                      <th>리더</th>
                      <th>평균 점수</th>
                      <th>최대 격차(안정)</th>
                      <th>평균 1위 구간</th>
                      <th>3구간 완승률</th>
                      {result.battleRows[0].scenes.map((sc) => (
                        <th key={sc.tier}>{sc.tier}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {result.battleRows.map((row, idx) => (
                      <tr key={row.key} style={idx === 0 ? { background: 'rgba(56, 189, 248, 0.08)' } : undefined}>
                        <td>#{idx + 1}</td>
                        <td style={{ fontFamily: 'var(--font-sans)' }}>{cardName(catalog, row.team.leader)}</td>
                        <td>{fmtNum(row.mean)}</td>
                        <td>{row.gap > 0 ? `-${fmtNum(row.gap)}` : '0'}</td>
                        <td>{row.first.toFixed(2)} / 3</td>
                        <td>{fmtPct(row.sweep)}</td>
                        {row.scenes.map((sc) => (
                          <td key={sc.tier}>
                            <div>{fmtNum(sc.mean)}</div>
                            <div style={{ fontSize: 10, color: 'var(--text-dim)' }}>
                              {sc.wins.map((w) => `${Math.round(w * 100)}%`).join('/')}
                            </div>
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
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
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn--sm" onClick={onOpenSettings}>
              세부 규칙 설정
            </button>
            <button className="btn btn--primary btn--sm" onClick={onRecalculate}>
              이 규칙 다시 계산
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

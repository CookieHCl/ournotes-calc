import React, { useId, useMemo, useState } from 'react';
import { Check, Pin, RotateCcw } from 'lucide-react';
import type { MissionKey, SweepDeckEntry } from '../types';

interface ParetoChartProps {
  entries: SweepDeckEntry[];
  mission: MissionKey;
  missionLabel: string;
  missionColor: string;
  hoveredId: string | null;
  selectedId: string | null;
  adoptedId: string | null;
  dominatorIds?: string[];
  previousDeckId?: string | null;
  onHover: (id: string | null) => void;
  onSelect: (id: string) => void;
  onAdopt: (entry: SweepDeckEntry) => void;
}

const fmtInt = (n: number) => Math.round(n).toLocaleString('ko-KR');

const fmtScoreShort = (n: number) => {
  if (Math.abs(n) >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (Math.abs(n) >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
};

const fmtMetric = (mission: MissionKey, n: number) => {
  if (!Number.isFinite(n)) return '—';
  if (mission === 'luck') return `${Math.round(n).toLocaleString('ko-KR')}pt`;
  return n >= 1000 ? Math.round(n).toLocaleString('ko-KR') : n.toFixed(1);
};

function kindColor(entry: SweepDeckEntry): string {
  if (!entry.pareto) return 'rgba(148, 163, 184, 0.5)';
  if (entry.kind === 'base') return '#f59e0b';
  if (entry.kind === 'sections') return '#4ade80';
  if (entry.kind === 'candidates') return '#c084fc';
  return '#38bdf8';
}

export const ParetoChart: React.FC<ParetoChartProps> = ({
  entries,
  mission,
  missionLabel,
  missionColor,
  hoveredId,
  selectedId,
  adoptedId,
  dominatorIds,
  previousDeckId,
  onHover,
  onSelect,
  onAdopt,
}) => {
  const gradId = useId();
  const [xMode, setXMode] = useState<'loss' | 'score'>('loss');
  const [showDominated, setShowDominated] = useState(true);
  const dominatorSet = useMemo(() => new Set(dominatorIds ?? []), [dominatorIds]);

  const paretoEntries = useMemo(() => entries.filter((e) => e.pareto), [entries]);
  const dominatedEntries = useMemo(() => entries.filter((e) => !e.pareto), [entries]);
  const paretoIndexMap = useMemo(() => {
    const m = new Map<string, number>();
    paretoEntries.forEach((e, i) => m.set(e.id, i + 1));
    return m;
  }, [paretoEntries]);

  const visibleEntries = useMemo(
    () => (showDominated ? entries : paretoEntries),
    [showDominated, entries, paretoEntries]
  );

  // SVG layout dimensions
  const W = 720;
  const H = 250;
  const padL = 64;
  const padR = 26;
  const padT = 22;
  const padB = 38;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const {
    xToPx,
    yToPx,
    xTicks,
    yTicks,
    frontierPath,
    areaPath,
    baseY,
    labelOffsets,
  } = useMemo(() => {
    const xs = visibleEntries.map((e) => (xMode === 'loss' ? e.scoreLossPercent : e.score));
    const ys = visibleEntries.map((e) => e.sectionMetric);

    let minX = xs.length ? Math.min(...xs) : 0;
    let maxX = xs.length ? Math.max(...xs) : 10;
    let minY = ys.length ? Math.min(...ys) : 0;
    let maxY = ys.length ? Math.max(...ys) : 100;

    if (xMode === 'loss') {
      minX = Math.min(0, minX);
      if (maxX - minX < 2) maxX = minX + 10;
      const xPad = (maxX - minX) * 0.08;
      minX = Math.min(0, minX - (minX < 0 ? xPad : 0));
      maxX = maxX + xPad;
    } else {
      const spanX = Math.max(1, maxX - minX);
      const xPad = spanX < 1000 ? Math.max(1000, maxX * 0.05) : spanX * 0.08;
      minX = Math.max(0, minX - xPad);
      maxX = maxX + xPad;
    }

    const spanY = maxY - minY;
    const yPad = spanY < 1 ? Math.max(10, maxY * 0.15) : spanY * 0.14;
    minY = Math.max(0, minY - yPad);
    maxY = maxY + yPad;

    const mapX = (v: number) => padL + ((v - minX) / Math.max(1e-9, maxX - minX)) * plotW;
    const mapY = (v: number) => padT + plotH - ((v - minY) / Math.max(1e-9, maxY - minY)) * plotH;

    const xTickCount = 5;
    const xTickArr = Array.from({ length: xTickCount }, (_, i) => {
      const val = minX + ((maxX - minX) * i) / (xTickCount - 1);
      return { val, px: mapX(val) };
    });

    const yTickCount = 4;
    const yTickArr = Array.from({ length: yTickCount }, (_, i) => {
      const val = minY + ((maxY - minY) * i) / (yTickCount - 1);
      return { val, py: mapY(val) };
    });

    const sortedFrontier = [...paretoEntries].sort((a, b) =>
      xMode === 'loss' ? a.scoreLossPercent - b.scoreLossPercent : a.score - b.score
    );
    const pts = sortedFrontier.map((e) => ({
      id: e.id,
      x: mapX(xMode === 'loss' ? e.scoreLossPercent : e.score),
      y: mapY(e.sectionMetric),
    }));

    const lineD = pts.length >= 2 ? pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ') : '';
    const areaD =
      pts.length >= 2
        ? `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`
        : '';

    const base = paretoEntries.find((e) => e.kind === 'base');
    const bY = base ? mapY(base.sectionMetric) : null;

    // Simple collision avoidance for #1, #2... labels on Pareto points
    const offsets = new Map<string, { dx: number; dy: number; anchor: 'start' | 'middle' | 'end' }>();
    const placed: { x: number; y: number }[] = [];
    for (const p of pts) {
      let dy = -11;
      let dx = 0;
      let anchor: 'start' | 'middle' | 'end' = 'middle';
      if (p.x < padL + 22) {
        dx = 6;
        anchor = 'start';
      } else if (p.x > padL + plotW - 22) {
        dx = -6;
        anchor = 'end';
      }
      if (p.y < padT + 20) dy = 16;
      // Nudge vertically if colliding with an already placed label
      for (const prev of placed) {
        if (Math.abs(prev.x - (p.x + dx)) < 26 && Math.abs(prev.y - (p.y + dy)) < 14) {
          dy = dy < 0 ? 16 : -13;
        }
      }
      placed.push({ x: p.x + dx, y: p.y + dy });
      offsets.set(p.id, { dx, dy, anchor });
    }

    return {
      xToPx: mapX,
      yToPx: mapY,
      xTicks: xTickArr,
      yTicks: yTickArr,
      frontierPath: lineD,
      areaPath: areaD,
      baseY: bY,
      labelOffsets: offsets,
    };
  }, [visibleEntries, paretoEntries, xMode, plotW, plotH]);

  const activeEntry = useMemo(() => {
    if (hoveredId) {
      const hit = entries.find((e) => e.id === hoveredId);
      if (hit) return hit;
    }
    if (selectedId) {
      const hit = entries.find((e) => e.id === selectedId);
      if (hit) return hit;
    }
    if (adoptedId) {
      const hit = entries.find((e) => e.id === adoptedId);
      if (hit) return hit;
    }
    return paretoEntries[paretoEntries.length - 1] ?? paretoEntries[0] ?? null;
  }, [hoveredId, selectedId, adoptedId, entries, paretoEntries]);

  if (!entries.length) return null;

  const activePx = activeEntry
    ? {
        x: xToPx(xMode === 'loss' ? activeEntry.scoreLossPercent : activeEntry.score),
        y: yToPx(activeEntry.sectionMetric),
      }
    : null;

  return (
    <div className="pareto-chart-card">
      <div className="pareto-chart-head">
        <div className="pareto-chart-legend">
          <span className="pareto-legend-item">
            <span className="pareto-dot" style={{ background: '#f59e0b' }} /> 기준 1위
          </span>
          <span className="pareto-legend-item">
            <span className="pareto-dot" style={{ background: '#38bdf8' }} /> 명수/B안 스윕
          </span>
          <span className="pareto-legend-item">
            <span className="pareto-dot" style={{ background: '#4ade80' }} /> 구간최적
          </span>
          <span className="pareto-legend-item">
            <span className="pareto-dot" style={{ background: '#c084fc' }} /> 다목적 후보
          </span>
          {adoptedId && (
            <span className="pareto-legend-item">
              <span
                className="pareto-dot"
                style={{
                  background: 'transparent',
                  border: '2px solid #2dd4bf',
                  width: 9,
                  height: 9,
                }}
              />{' '}
              메인 채택
            </span>
          )}
          {dominatedEntries.length > 0 && (
            <label className="pareto-legend-item" style={{ cursor: 'pointer', userSelect: 'none' }}>
              <input
                type="checkbox"
                checked={showDominated}
                onChange={(e) => setShowDominated(e.target.checked)}
                style={{ margin: 0 }}
              />
              <span className="pareto-dot" style={{ background: 'rgba(148, 163, 184, 0.5)' }} />
              지배 후보 ({dominatedEntries.length})
            </label>
          )}
        </div>

        <div className="seg-group" style={{ padding: 2 }}>
          <button
            type="button"
            className={`seg-btn ${xMode === 'loss' ? 'seg-btn--active' : ''}`}
            style={{ padding: '3px 8px', fontSize: 11 }}
            onClick={() => setXMode('loss')}
          >
            총점 손실 %
          </button>
          <button
            type="button"
            className={`seg-btn ${xMode === 'score' ? 'seg-btn--active' : ''}`}
            style={{ padding: '3px 8px', fontSize: 11 }}
            onClick={() => setXMode('score')}
          >
            평균 총점
          </button>
        </div>
      </div>

      <svg
        className="pareto-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${missionLabel} 파레토 트레이드오프 그래프`}
        onMouseLeave={() => onHover(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={missionColor} stopOpacity="0.22" />
            <stop offset="100%" stopColor={missionColor} stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {/* Horizontal grid lines + Y labels */}
        {yTicks.map((t, i) => (
          <g key={`y-${i}`}>
            <line
              x1={padL}
              y1={t.py}
              x2={padL + plotW}
              y2={t.py}
              stroke="rgba(148, 163, 184, 0.14)"
              strokeWidth={1}
            />
            <text
              x={padL - 8}
              y={t.py + 3.5}
              textAnchor="end"
              fill="#94a3b8"
              fontSize="10.5"
              className="tabular"
            >
              {mission === 'luck' ? `${Math.round(t.val).toLocaleString('ko-KR')}` : t.val >= 1000 ? Math.round(t.val) : t.val.toFixed(0)}
            </text>
          </g>
        ))}

        {/* Vertical grid lines + X labels */}
        {xTicks.map((t, i) => (
          <g key={`x-${i}`}>
            <line
              x1={t.px}
              y1={padT}
              x2={t.px}
              y2={padT + plotH}
              stroke="rgba(148, 163, 184, 0.1)"
              strokeWidth={1}
            />
            <text
              x={t.px}
              y={padT + plotH + 16}
              textAnchor="middle"
              fill="#94a3b8"
              fontSize="10.5"
              className="tabular"
            >
              {xMode === 'loss'
                ? t.val <= 0.05 && t.val >= -0.05
                  ? '0%'
                  : t.val > 0
                  ? `-${t.val.toFixed(t.val >= 10 ? 0 : 1)}%`
                  : `+${Math.abs(t.val).toFixed(1)}%`
                : fmtScoreShort(t.val)}
            </text>
          </g>
        ))}

        {/* Axis titles */}
        <text
          x={padL + plotW / 2}
          y={H - 5}
          textAnchor="middle"
          fill="#64748b"
          fontSize="10.5"
          fontWeight={600}
        >
          {xMode === 'loss'
            ? '총점 손실 (← 기준 최고 총점 · 오른쪽일수록 총점 희생 ↑)'
            : '평균 총점 (오른쪽일수록 총점 ↑)'}
        </text>
        <text
          x={14}
          y={padT + plotH / 2}
          textAnchor="middle"
          fill={missionColor}
          fontSize="10.5"
          fontWeight={700}
          transform={`rotate(-90 14 ${padT + plotH / 2})`}
        >
          실제 {missionLabel} {mission === 'luck' ? '(pt)' : '점수'}
        </text>

        {/* Baseline horizontal dashed guide at 기준 1위 metric */}
        {baseY !== null && (
          <line
            x1={padL}
            y1={baseY}
            x2={padL + plotW}
            y2={baseY}
            stroke="rgba(245, 158, 11, 0.35)"
            strokeDasharray="4 4"
            strokeWidth={1}
          />
        )}

        {/* Pareto frontier area + curve */}
        {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
        {frontierPath && (
          <path
            d={frontierPath}
            fill="none"
            stroke={missionColor}
            strokeWidth={2.2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}

        {/* Hover crosshairs */}
        {hoveredId && activePx && (
          <g pointerEvents="none">
            <line
              x1={activePx.x}
              y1={padT}
              x2={activePx.x}
              y2={padT + plotH}
              stroke="rgba(248, 250, 252, 0.3)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
            <line
              x1={padL}
              y1={activePx.y}
              x2={padL + plotW}
              y2={activePx.y}
              stroke="rgba(248, 250, 252, 0.3)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
          </g>
        )}

        {/* Dominated points (rendered underneath Pareto points) */}
        {showDominated &&
          dominatedEntries.map((e) => {
            const cx = xToPx(xMode === 'loss' ? e.scoreLossPercent : e.score);
            const cy = yToPx(e.sectionMetric);
            const isActive = hoveredId === e.id;
            return (
              <g
                key={e.id}
                style={{ cursor: 'pointer' }}
                onMouseEnter={() => onHover(e.id)}
                onClick={() => onSelect(e.id)}
              >
                <circle cx={cx} cy={cy} r={11} fill="transparent" />
                <circle
                  cx={cx}
                  cy={cy}
                  r={isActive ? 5.5 : 3.8}
                  fill={isActive ? '#cbd5e1' : 'rgba(148, 163, 184, 0.45)'}
                  stroke={isActive ? '#f8fafc' : 'rgba(15, 23, 42, 0.7)'}
                  strokeWidth={isActive ? 1.8 : 1}
                />
              </g>
            );
          })}

        {/* Pareto frontier points + rank labels */}
        {paretoEntries.map((e) => {
          const cx = xToPx(xMode === 'loss' ? e.scoreLossPercent : e.score);
          const cy = yToPx(e.sectionMetric);
          const isBase = e.kind === 'base';
          const isAdopted = e.id === adoptedId;
          const isDominator = dominatorSet.has(e.id);
          const isPrevDeck = Boolean(previousDeckId && e.id === previousDeckId);
          const isActive = hoveredId === e.id || selectedId === e.id;
          const color = kindColor(e);
          const rankNum = paretoIndexMap.get(e.id) ?? 0;
          const off = labelOffsets.get(e.id) ?? { dx: 0, dy: -11, anchor: 'middle' as const };
          return (
            <g
              key={e.id}
              style={{ cursor: 'pointer' }}
              onMouseEnter={() => onHover(e.id)}
              onClick={() => onSelect(e.id)}
            >
              <circle cx={cx} cy={cy} r={14} fill="transparent" />
              {isAdopted && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={isBase ? 11.5 : 10.2}
                  fill="rgba(45, 212, 191, 0.16)"
                  stroke="#2dd4bf"
                  strokeWidth={2}
                />
              )}
              {!isAdopted && isDominator && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={isBase ? 10.5 : 9}
                  fill="none"
                  stroke="#4ade80"
                  strokeDasharray="2.5 2"
                  strokeWidth={1.4}
                />
              )}
              {!isAdopted && isPrevDeck && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={9.5}
                  fill="none"
                  stroke="#f59e0b"
                  strokeDasharray="2.5 2"
                  strokeWidth={1.5}
                />
              )}
              {isActive && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={isBase ? 13 : 11.5}
                  fill={color}
                  fillOpacity={0.2}
                  stroke={color}
                  strokeWidth={1.2}
                />
              )}
              <circle
                cx={cx}
                cy={cy}
                r={isBase ? (isActive ? 7.5 : 6.5) : isActive ? 6.5 : 5.2}
                fill={color}
                stroke="#0b0e14"
                strokeWidth={1.8}
              />
              <text
                x={cx + off.dx}
                y={cy + off.dy}
                textAnchor={off.anchor}
                fill={isAdopted ? '#5eead4' : isActive ? '#ffffff' : isBase ? '#fde68a' : '#e2e8f0'}
                fontSize={isActive || isAdopted ? '11' : '10'}
                fontWeight={700}
                className="tabular"
                pointerEvents="none"
              >
                {isBase ? '기준' : `#${rankNum}`}
                {isAdopted ? ' ★' : ''}
              </text>
            </g>
          );
        })}
      </svg>

      {/* Fixed Inspector Bar (zero clipping, shows exact hovered or top Pareto deck) */}
      {activeEntry && (
        <div className="pareto-inspector tabular">
          <div className="pareto-inspector__main">
            <span
              className="pareto-dot"
              style={{ background: kindColor(activeEntry), width: 9, height: 9 }}
            />
            <strong style={{ color: '#f8fafc' }}>
              {activeEntry.kind === 'base'
                ? '기준 1위'
                : activeEntry.pareto
                ? `#${paretoIndexMap.get(activeEntry.id)} ${activeEntry.label}`
                : `[지배됨] ${activeEntry.label}`}
            </strong>
            <span style={{ color: 'var(--text-dim)' }}>
              총점 <strong style={{ color: '#f1f5f9' }}>{fmtInt(activeEntry.score)}</strong>
              {activeEntry.kind !== 'base' && (
                <span
                  className={
                    activeEntry.scoreDelta >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'
                  }
                  style={{ marginLeft: 4 }}
                >
                  (
                  {activeEntry.scoreLossPercent > 0
                    ? `-${activeEntry.scoreLossPercent.toFixed(1)}%`
                    : `+${Math.abs(activeEntry.scoreLossPercent).toFixed(1)}%`}
                  )
                </span>
              )}
            </span>
            <span style={{ color: 'var(--text-dim)' }}>
              {missionLabel}{' '}
              <strong style={{ color: missionColor }}>
                {fmtMetric(mission, activeEntry.sectionMetric)}
              </strong>
              {activeEntry.kind !== 'base' && (
                <span
                  className={
                    activeEntry.sectionMetricGainPercent >= 0
                      ? 'rule-card__delta--pos'
                      : 'rule-card__delta--neg'
                  }
                  style={{ marginLeft: 4 }}
                >
                  ({activeEntry.sectionMetricGainPercent >= 0 ? '+' : ''}
                  {activeEntry.sectionMetricGainPercent.toFixed(1)}%)
                </span>
              )}
            </span>
            {mission === 'luck' && activeEntry.luckDetail ? (
              <span style={{ color: 'var(--text-muted)' }}>
                게이지 {activeEntry.luckDetail.gaugeCount} · pt직접 {activeEntry.luckDetail.ptCount}
              </span>
            ) : (
              <span style={{ color: 'var(--text-muted)' }}>
                {missionLabel} {activeEntry.missionCount}명
              </span>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {activeEntry.pareto ? (
              activeEntry.id === adoptedId ? (
                <span className="badge badge--adopted">
                  <Check size={10} /> 메인 사용 중
                </span>
              ) : (
                <button
                  type="button"
                  className={`btn btn--xs ${activeEntry.kind === 'base' ? '' : 'btn--primary'}`}
                  onClick={() => onAdopt(activeEntry)}
                >
                  {activeEntry.kind === 'base' ? (
                    <>
                      <RotateCcw size={11} /> 기준 1위로 복귀
                    </>
                  ) : (
                    <>
                      <Pin size={11} /> 메인으로 채택
                    </>
                  )}
                </button>
              )
            ) : (
              <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                지배 후보 (파레토 덱만 채택 가능)
              </span>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

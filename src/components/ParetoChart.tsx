import React, { useId, useMemo, useState } from 'react';
import { Check, Pin, RotateCcw, Sparkles, X } from 'lucide-react';
import { RANK_TIER_META } from '../haneoka/gekisoSweep';
import { formatJustTierWindow } from '../haneoka/justSnaps';
import type {
  GekisoRankCutoffs,
  JustSnapTierInfo,
  MissionKey,
  ParetoFrontierPoint,
  SweepDeckEntry,
} from '../types';

export const JUST_LAYER_COLORS: Record<number, string> = {
  0: '#e2e8f0',
  1: '#f59e0b',
  2: '#38bdf8',
  3: '#4ade80',
  4: '#c084fc',
  5: '#fb7185',
};

export function getJustLayerColor(snapCount: number | undefined): string {
  if (snapCount === undefined) return '#f59e0b';
  return JUST_LAYER_COLORS[snapCount] ?? '#38bdf8';
}

export interface ParetoOverlayPreview {
  memberKey: string;
  title: string;
  points: ParetoFrontierPoint[];
  /** Optional resolver for replaced card key -> localized name */
  resolveCardName?: (key: string | null | undefined) => string;
  /** Optional fallback lookup for replacedKey by originDeckId (for older cached results) */
  replacedByDeckId?: Record<string, string | null>;
}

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
  xMode?: 'loss' | 'score';
  onXModeChange?: (mode: 'loss' | 'score') => void;
  showCeiling?: boolean;
  onShowCeilingChange?: (show: boolean) => void;
  ceilingPoints?: ParetoFrontierPoint[];
  rankCutoffs?: GekisoRankCutoffs | null;
  multiLayerMode?: boolean;
  justSnapTiers?: JustSnapTierInfo[];
  anchorSnapCount?: number;
  baseScoreForLoss?: number;
  /** Optional separate 0장 JUST 0% benchmark deck rendered as an unconnected 0% reference marker */
  referenceBaseEntry?: SweepDeckEntry | null;
  overlayPreview?: ParetoOverlayPreview | null;
  onClearOverlay?: () => void;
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

const fmtSignedInt = (n: number) => {
  const r = Math.round(n);
  if (r === 0) return '±0';
  return `${r > 0 ? '+' : ''}${r.toLocaleString('ko-KR')}`;
};

const fmtSignedMetric = (mission: MissionKey, delta: number) => {
  if (mission === 'luck') {
    const r = Math.round(delta);
    if (r === 0) return '±0pt';
    return `${r > 0 ? '+' : ''}${r.toLocaleString('ko-KR')}pt`;
  }
  const r = Math.round(delta * 10) / 10;
  if (Math.abs(r) < 0.05) return '±0';
  return `${r > 0 ? '+' : ''}${r.toFixed(1)}`;
};

function kindColor(entry: SweepDeckEntry, multiLayerMode = false): string {
  if (!entry.pareto) return 'rgba(148, 163, 184, 0.5)';
  if (entry.kind === 'zero-base') return '#f8fafc';
  if (multiLayerMode && entry.justSnapCount !== undefined) {
    return getJustLayerColor(entry.justSnapCount);
  }
  if (entry.kind === 'base' || entry.kind === 'snap-base') return '#f59e0b';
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
  xMode: controlledXMode,
  onXModeChange,
  showCeiling: controlledShowCeiling,
  onShowCeilingChange,
  ceilingPoints,
  rankCutoffs,
  multiLayerMode = false,
  justSnapTiers,
  anchorSnapCount,
  baseScoreForLoss: propBaseScoreForLoss,
  referenceBaseEntry = null,
  overlayPreview,
  onClearOverlay,
  onHover,
  onSelect,
  onAdopt,
}) => {
  const gradId = useId();
  const arrowMarkerId = useId();
  const [internalXMode, setInternalXMode] = useState<'loss' | 'score'>('loss');
  const xMode = controlledXMode ?? internalXMode;
  const setXMode = (m: 'loss' | 'score') => {
    setInternalXMode(m);
    onXModeChange?.(m);
  };
  const [showDominated, setShowDominated] = useState(false);
  const [internalShowCeiling, setInternalShowCeiling] = useState(false);
  const showCeiling = controlledShowCeiling ?? internalShowCeiling;
  const setShowCeiling = (v: boolean) => {
    setInternalShowCeiling(v);
    onShowCeilingChange?.(v);
  };
  const [hoveredSpecial, setHoveredSpecial] = useState<
    { kind: 'overlay'; idx: number } | { kind: 'ceiling'; idx: number } | null
  >(null);
  const dominatorSet = useMemo(() => new Set(dominatorIds ?? []), [dominatorIds]);
  const hasCeiling = Boolean(ceilingPoints && ceilingPoints.length > 0);

  const paretoEntries = useMemo(() => entries.filter((e) => e.pareto), [entries]);
  const dominatedEntries = useMemo(() => entries.filter((e) => !e.pareto), [entries]);
  const paretoIndexMap = useMemo(() => {
    const m = new Map<string, number>();
    if (multiLayerMode) {
      const counts = new Map<number, number>();
      for (const e of paretoEntries) {
        const lk = e.justSnapCount ?? 0;
        const next = (counts.get(lk) ?? 0) + 1;
        counts.set(lk, next);
        m.set(e.id, next);
      }
    } else {
      paretoEntries.forEach((e, i) => m.set(e.id, i + 1));
    }
    return m;
  }, [paretoEntries, multiLayerMode]);

  const singleLayerColor = useMemo(() => {
    if (multiLayerMode || mission !== 'just') return missionColor;
    const sc = paretoEntries[0]?.justSnapCount ?? entries[0]?.justSnapCount;
    return sc !== undefined ? getJustLayerColor(sc) : missionColor;
  }, [multiLayerMode, mission, missionColor, paretoEntries, entries]);

  const legendLayers = useMemo(() => {
    if (!multiLayerMode) return [];
    const presentCounts = new Set(paretoEntries.map((e) => e.justSnapCount).filter((x): x is number => x !== undefined));
    if (justSnapTiers?.length) {
      return justSnapTiers.filter((t) => presentCounts.has(t.snapCount));
    }
    const byCount = new Map<number, JustSnapTierInfo>();
    for (const e of paretoEntries) {
      if (e.justSnapCount === undefined || byCount.has(e.justSnapCount)) continue;
      byCount.set(e.justSnapCount, {
        snapCount: e.justSnapCount,
        percent: e.justWindowPercent ?? 0,
        minimumMs: e.justWindowMs ?? 2,
      });
    }
    return [...byCount.values()].sort((a, b) => a.snapCount - b.snapCount);
  }, [multiLayerMode, paretoEntries, justSnapTiers]);

  const hasZeroRef = Boolean(
    referenceBaseEntry || entries.some((e) => e.kind === 'zero-base')
  );

  const visibleEntries = useMemo(
    () => (showDominated ? entries : paretoEntries),
    [showDominated, entries, paretoEntries]
  );

  // SVG layout dimensions
  const W = 720;
  const H = 258;
  const padL = 64;
  const padR = 26;
  const padT = 28;
  const padB = 38;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const {
    xToPx,
    yToPx,
    xTicks,
    yTicks,
    cutoffLinesPx,
    unreachableShadePx,
    frontierCurves,
    areaPath,
    ceilingPath,
    overlayPath,
    overlayPointsPx,
    ceilingPointsPx,
    changedCeilingCount,
    baseY,
    labelOffsets,
  } = useMemo(() => {
    const baseScoreForLoss =
      propBaseScoreForLoss ??
      referenceBaseEntry?.score ??
      paretoEntries.find((e) => e.kind === 'zero-base' || e.kind === 'base')?.score ??
      paretoEntries[0]?.score ??
      0;
    const toLoss = (sc: number) =>
      baseScoreForLoss > 0
        ? Math.round(((baseScoreForLoss - sc) / baseScoreForLoss) * 10000) / 100
        : 0;

    // Client-side diff of `ceilingPoints` vs current `paretoEntries` (0ms, zero extra WASM calls!):
    // Keep only truly improved/new ceiling points marked `isChanged = true`, and merge with current
    // Pareto so the full-growth curve is guaranteed monotonic >= current Pareto.
    const SCORE_EPS = 300;
    const METRIC_EPS = mission === 'luck' ? 1.0 : 0.1;

    interface ResolvedCeilingNode {
      p: ParetoFrontierPoint;
      isChanged: boolean;
      originLabel?: string;
      originScore?: number;
      originSectionMetric?: number;
    }

    const resolvedCeilingNodes: ResolvedCeilingNode[] = [];
    if (ceilingPoints?.length) {
      const breaking = ceilingPoints.filter((cp) => {
        for (const e of paretoEntries) {
          if (e.score >= cp.score - SCORE_EPS && e.sectionMetric >= cp.sectionMetric - METRIC_EPS) {
            return false;
          }
        }
        return true;
      });

      if (breaking.length > 0) {
        type PoolNode = {
          score: number;
          sectionMetric: number;
          scoreLossPercent: number;
          label?: string;
          isChanged: boolean;
        };
        const pool: PoolNode[] = [
          ...paretoEntries.map((e) => ({
            score: e.score,
            sectionMetric: e.sectionMetric,
            scoreLossPercent: e.scoreLossPercent,
            label: e.label,
            isChanged: false,
          })),
          ...breaking.map((b) => ({
            score: b.score,
            sectionMetric: b.sectionMetric,
            scoreLossPercent: b.scoreLossPercent,
            label: b.label,
            isChanged: true,
          })),
        ];

        for (let i = 0; i < pool.length; i++) {
          const a = pool[i];
          let dominated = false;
          for (let j = 0; j < pool.length; j++) {
            if (i === j) continue;
            const b = pool[j];
            const geS = b.score >= a.score - 50;
            const geM = b.sectionMetric >= a.sectionMetric - 0.05;
            const gtEither = b.score > a.score + 50 || b.sectionMetric > a.sectionMetric + 0.05;
            if (geS && geM && gtEither) {
              dominated = true;
              break;
            }
            if (
              Math.abs(b.score - a.score) <= 50 &&
              Math.abs(b.sectionMetric - a.sectionMetric) <= 0.05 &&
              j < i
            ) {
              dominated = true;
              break;
            }
          }
          if (!dominated) {
            let originLabel: string | undefined;
            let originScore: number | undefined;
            let originSectionMetric: number | undefined;
            if (a.isChanged) {
              const dominatedOrig = paretoEntries.find(
                (e) =>
                  a.score >= e.score - 50 &&
                  a.sectionMetric >= e.sectionMetric - 0.05 &&
                  (a.score > e.score + SCORE_EPS || a.sectionMetric > e.sectionMetric + METRIC_EPS)
              );
              if (dominatedOrig) {
                originLabel = dominatedOrig.label;
                originScore = dominatedOrig.score;
                originSectionMetric = dominatedOrig.sectionMetric;
              }
            }
            resolvedCeilingNodes.push({
              p: {
                score: a.score,
                sectionMetric: a.sectionMetric,
                scoreLossPercent: a.scoreLossPercent,
                label: a.label,
                isNewOrImproved: a.isChanged,
                originLabel,
                originScore,
                originSectionMetric,
              },
              isChanged: a.isChanged,
              originLabel,
              originScore,
              originSectionMetric,
            });
          }
        }
      }
    }

    const changedCeilCnt = resolvedCeilingNodes.filter((n) => n.isChanged).length;

    const xs = visibleEntries.map((e) => (xMode === 'loss' ? e.scoreLossPercent : e.score));
    const ys = visibleEntries.map((e) => e.sectionMetric);
    if (referenceBaseEntry) {
      xs.push(xMode === 'loss' ? referenceBaseEntry.scoreLossPercent : referenceBaseEntry.score);
      ys.push(referenceBaseEntry.sectionMetric);
    }

    if (showCeiling && resolvedCeilingNodes.length > 0) {
      for (const n of resolvedCeilingNodes) {
        xs.push(xMode === 'loss' ? n.p.scoreLossPercent : n.p.score);
        ys.push(n.p.sectionMetric);
      }
    }
    if (overlayPreview?.points?.length) {
      for (const p of overlayPreview.points) {
        xs.push(xMode === 'loss' ? p.scoreLossPercent : p.score);
        ys.push(p.sectionMetric);
      }
    }

    let minX = xs.length ? Math.min(...xs) : 0;
    let maxX = xs.length ? Math.max(...xs) : 10;
    let minY = ys.length ? Math.min(...ys) : 0;
    let maxY = ys.length ? Math.max(...ys) : 100;

    if (xMode === 'loss') {
      minX = Math.min(0, minX);
      if (maxX - minX < 2) maxX = minX + 10;
      const xPad = (maxX - minX) * 0.08;
      minX = minX < 0 ? minX - xPad : 0;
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

    // Absolute rank-reversal cutoff lines relative to Base #1 deck (drawn only when within plot X bounds)
    const rawCutoffs = rankCutoffs
      ? [
          {
            key: '3to2' as const,
            label: '3→2',
            loss: rankCutoffs.loss3to2,
            score: rankCutoffs.score3to2,
            color: RANK_TIER_META['3to2'].color,
          },
          {
            key: '2to1' as const,
            label: '2→1',
            loss: rankCutoffs.loss2to1,
            score: rankCutoffs.score2to1,
            color: RANK_TIER_META['2to1'].color,
          },
          {
            key: '3to1' as const,
            label: '3→1',
            loss: rankCutoffs.loss3to1,
            score: rankCutoffs.score3to1,
            color: RANK_TIER_META['3to1'].color,
          },
          {
            key: '4to1' as const,
            label: '4→1',
            loss: rankCutoffs.loss4to1,
            score: rankCutoffs.score4to1,
            color: RANK_TIER_META['4to1'].color,
          },
        ]
      : [];

    const visibleCutoffs = rawCutoffs
      .map((c) => {
        const val = xMode === 'loss' ? c.loss : c.score;
        return { ...c, val, px: mapX(val) };
      })
      .filter((c) => c.val >= minX + 1e-6 && c.val <= maxX - 1e-6)
      .sort((a, b) => a.px - b.px);

    let lastCutLabelX = -Infinity;
    const cutoffLines = visibleCutoffs.map((c) => {
      const stagger = c.px - lastCutLabelX < 34;
      lastCutLabelX = c.px;
      return { ...c, labelY: stagger ? padT - 15 : padT - 6 };
    });

    let unreachableShade: { x: number; width: number } | null = null;
    if (rankCutoffs) {
      const cut4Val = xMode === 'loss' ? rankCutoffs.loss4to1 : rankCutoffs.score4to1;
      if (xMode === 'loss' && cut4Val < maxX) {
        const sx = Math.max(padL, mapX(cut4Val));
        const sw = padL + plotW - sx;
        if (sw > 1) unreachableShade = { x: sx, width: sw };
      } else if (xMode === 'score' && cut4Val > minX) {
        const ex = Math.min(padL + plotW, mapX(cut4Val));
        const sw = ex - padL;
        if (sw > 1) unreachableShade = { x: padL, width: sw };
      }
    }

    interface FrontierCurveItem {
      key: string;
      color: string;
      d: string;
      isAnchor: boolean;
    }

    const curves: FrontierCurveItem[] = [];
    let areaD = '';
    const allLabelPts: { id: string; x: number; y: number }[] = [];

    if (multiLayerMode) {
      const grouped = new Map<number, SweepDeckEntry[]>();
      for (const e of paretoEntries) {
        const lk = e.justSnapCount ?? 0;
        const arr = grouped.get(lk) ?? [];
        arr.push(e);
        grouped.set(lk, arr);
      }
      const layerKeys = [...grouped.keys()].sort((a, b) => a - b);
      // Draw higher-snap layers underneath, anchor layer (1장) crisp on top
      const drawOrder = [...layerKeys].reverse();
      const firstKey = layerKeys[0];

      for (const lk of drawOrder) {
        const list = [...(grouped.get(lk) ?? [])].sort((a, b) =>
          xMode === 'loss' ? a.scoreLossPercent - b.scoreLossPercent : a.score - b.score
        );
        const pts = list.map((e) => ({
          id: e.id,
          x: mapX(xMode === 'loss' ? e.scoreLossPercent : e.score),
          y: mapY(e.sectionMetric),
          isLayerBase: e.kind === 'base' || e.kind === 'snap-base',
        }));
        const d =
          pts.length >= 2
            ? pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
            : '';
        if (d) {
          curves.push({
            key: `layer-${lk}`,
            color: getJustLayerColor(lk),
            d,
            isAnchor: lk === firstKey,
          });
        }
        if (lk === firstKey && d) {
          areaD = `${d} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
        }
        for (const p of pts) {
          if (p.isLayerBase || p.id === adoptedId) {
            allLabelPts.push({ id: p.id, x: p.x, y: p.y });
          }
        }
      }
    } else {
      const sortedFrontier = [...paretoEntries].sort((a, b) =>
        xMode === 'loss' ? a.scoreLossPercent - b.scoreLossPercent : a.score - b.score
      );
      const pts = sortedFrontier.map((e) => ({
        id: e.id,
        x: mapX(xMode === 'loss' ? e.scoreLossPercent : e.score),
        y: mapY(e.sectionMetric),
      }));
      const lineD =
        pts.length >= 2
          ? pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ')
          : '';
      if (lineD) {
        curves.push({
          key: 'single',
          color: singleLayerColor,
          d: lineD,
          isAnchor: true,
        });
        areaD = `${lineD} L${pts[pts.length - 1].x.toFixed(1)},${(padT + plotH).toFixed(1)} L${pts[0].x.toFixed(1)},${(padT + plotH).toFixed(1)} Z`;
      }
      allLabelPts.push(...pts);
    }

    const ceilPts =
      showCeiling && resolvedCeilingNodes.length > 0
        ? [...resolvedCeilingNodes]
            .sort((a, b) =>
              xMode === 'loss'
                ? a.p.scoreLossPercent - b.p.scoreLossPercent
                : a.p.score - b.p.score
            )
            .map((n) => ({
              p: n.p,
              isChanged: n.isChanged,
              x: mapX(xMode === 'loss' ? n.p.scoreLossPercent : n.p.score),
              y: mapY(n.p.sectionMetric),
            }))
        : [];
    const ceilD =
      ceilPts.length >= 2
        ? ceilPts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')
        : '';

    const ovPts =
      overlayPreview?.points?.length
        ? [...overlayPreview.points]
            .sort((a, b) =>
              xMode === 'loss' ? a.scoreLossPercent - b.scoreLossPercent : a.score - b.score
            )
            .map((p) => ({
              p,
              x: mapX(xMode === 'loss' ? p.scoreLossPercent : p.score),
              y: mapY(p.sectionMetric),
              originX:
                typeof p.originScore === 'number'
                  ? mapX(xMode === 'loss' ? toLoss(p.originScore) : p.originScore)
                  : null,
              originY:
                typeof p.originSectionMetric === 'number' ? mapY(p.originSectionMetric) : null,
            }))
        : [];
    const ovD =
      ovPts.length >= 2
        ? ovPts.map((pt, i) => `${i === 0 ? 'M' : 'L'}${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(' ')
        : '';

    const base =
      referenceBaseEntry ??
      paretoEntries.find((e) => e.kind === 'zero-base') ??
      paretoEntries.find((e) => e.kind === 'base') ??
      paretoEntries.find((e) => e.kind === 'snap-base');
    const bY = base ? mapY(base.sectionMetric) : null;

    // Simple collision avoidance for labels on Pareto points (including 0장 reference marker first)
    if (referenceBaseEntry) {
      allLabelPts.unshift({
        id: referenceBaseEntry.id,
        x: mapX(xMode === 'loss' ? referenceBaseEntry.scoreLossPercent : referenceBaseEntry.score),
        y: mapY(referenceBaseEntry.sectionMetric),
      });
    }
    const offsets = new Map<string, { dx: number; dy: number; anchor: 'start' | 'middle' | 'end' }>();
    const placed: { x: number; y: number }[] = [];
    for (const p of allLabelPts) {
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
        if (Math.abs(prev.x - (p.x + dx)) < 28 && Math.abs(prev.y - (p.y + dy)) < 14) {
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
      cutoffLinesPx: cutoffLines,
      unreachableShadePx: unreachableShade,
      frontierCurves: curves,
      areaPath: areaD,
      ceilingPath: ceilD,
      overlayPath: ovD,
      overlayPointsPx: ovPts,
      ceilingPointsPx: ceilPts,
      changedCeilingCount: changedCeilCnt,
      baseY: bY,
      labelOffsets: offsets,
    };
  }, [
    visibleEntries,
    paretoEntries,
    mission,
    xMode,
    plotW,
    plotH,
    showCeiling,
    ceilingPoints,
    rankCutoffs,
    overlayPreview,
    multiLayerMode,
    singleLayerColor,
    adoptedId,
    propBaseScoreForLoss,
    referenceBaseEntry,
  ]);

  const activeEntry = useMemo(() => {
    if (hoveredId) {
      if (referenceBaseEntry && referenceBaseEntry.id === hoveredId) return referenceBaseEntry;
      const hit = entries.find((e) => e.id === hoveredId);
      if (hit) return hit;
    }
    if (selectedId) {
      if (referenceBaseEntry && referenceBaseEntry.id === selectedId) return referenceBaseEntry;
      const hit = entries.find((e) => e.id === selectedId);
      if (hit) return hit;
    }
    if (adoptedId) {
      if (referenceBaseEntry && referenceBaseEntry.id === adoptedId) return referenceBaseEntry;
      const hit = entries.find((e) => e.id === adoptedId);
      if (hit) return hit;
    }
    return paretoEntries[paretoEntries.length - 1] ?? paretoEntries[0] ?? referenceBaseEntry ?? null;
  }, [hoveredId, selectedId, adoptedId, entries, paretoEntries, referenceBaseEntry]);

  const activeOverlayHover = useMemo(() => {
    if (!hoveredSpecial || hoveredSpecial.kind !== 'overlay' || !overlayPreview) return null;
    const item = overlayPointsPx[hoveredSpecial.idx];
    return item && item.p.isNewOrImproved ? item : null;
  }, [hoveredSpecial, overlayPreview, overlayPointsPx]);

  const activeCeilingHover = useMemo(() => {
    if (!hoveredSpecial || hoveredSpecial.kind !== 'ceiling' || !showCeiling) return null;
    const item = ceilingPointsPx[hoveredSpecial.idx];
    return item && item.isChanged ? item : null;
  }, [hoveredSpecial, showCeiling, ceilingPointsPx]);

  const crosshairPx = activeOverlayHover
    ? { x: activeOverlayHover.x, y: activeOverlayHover.y }
    : activeCeilingHover
    ? { x: activeCeilingHover.x, y: activeCeilingHover.y }
    : hoveredId && activeEntry
    ? {
        x: xToPx(xMode === 'loss' ? activeEntry.scoreLossPercent : activeEntry.score),
        y: yToPx(activeEntry.sectionMetric),
      }
    : null;

  if (!entries.length && !referenceBaseEntry) return null;

  return (
    <div className="pareto-chart-card">
      <div className="pareto-chart-head">
        <div className="pareto-chart-legend">
          {referenceBaseEntry && (
            <span className="pareto-legend-item tabular">
              <span
                className="pareto-dot"
                style={{
                  background: '#f8fafc',
                  border: '2px solid #fbbf24',
                  width: 9,
                  height: 9,
                }}
              />
              <strong style={{ color: '#fde68a' }}>0장 기준</strong>
              <span style={{ color: 'var(--text-muted)' }}>
                (
                {formatJustTierWindow(
                  referenceBaseEntry.justWindowPercent ?? 0,
                  referenceBaseEntry.justWindowMs ?? 2
                )}
                )
              </span>
            </span>
          )}
          {multiLayerMode && legendLayers.length > 0 ? (
            legendLayers.map((tier) => (
              <span key={tier.snapCount} className="pareto-legend-item tabular">
                <span
                  className="pareto-dot"
                  style={{ background: getJustLayerColor(tier.snapCount) }}
                />
                <strong style={{ color: '#e2e8f0' }}>{tier.snapCount}장</strong>
                <span style={{ color: 'var(--text-muted)' }}>
                  ({formatJustTierWindow(tier.percent, tier.minimumMs)})
                </span>
              </span>
            ))
          ) : (
            <>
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
            </>
          )}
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
              제외 후보 ({dominatedEntries.length})
            </label>
          )}
          {hasCeiling && (
            <label
              className="pareto-legend-item"
              style={{
                cursor: changedCeilingCount > 0 ? 'pointer' : 'default',
                userSelect: 'none',
                color: showCeiling && changedCeilingCount > 0 ? '#f8fafc' : undefined,
                opacity: changedCeilingCount > 0 ? 1 : 0.55,
              }}
              title={
                changedCeilingCount > 0
                  ? `이 밴드 보유 멤버 전원을 각성 유지 풀육성했을 때 개선되는 파레토 지점 (${changedCeilingCount}곳)`
                  : '현재 파레토가 이미 전원 풀육성(각성 유지) 최대치에 도달했습니다'
              }
            >
              <input
                type="checkbox"
                checked={showCeiling && changedCeilingCount > 0}
                disabled={changedCeilingCount === 0}
                onChange={(e) => setShowCeiling(e.target.checked)}
                style={{ margin: 0 }}
              />
              <span
                className="pareto-swatch-square"
                style={{
                  borderColor: '#f8fafc',
                }}
              />
              전원 풀육성{changedCeilingCount === 0 ? ' (이미 최대)' : ''}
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

      {rankCutoffs && (
        <div className="pareto-cutoff-strip tabular">
          <span className="pareto-cutoff-strip__label">
            {hasZeroRef
              ? '0장 기준 1위 절대선'
              : anchorSnapCount && anchorSnapCount > 0
              ? `${anchorSnapCount}장 기준 1위 절대선`
              : '기준 1위 절대선'}
          </span>
          <span
            className="pareto-cutoff-chip"
            style={{
              color: RANK_TIER_META['3to2'].color,
              borderColor: RANK_TIER_META['3to2'].border,
              background: RANK_TIER_META['3to2'].bg,
            }}
            title={RANK_TIER_META['3to2'].tooltip}
          >
            3→2 <strong>-{rankCutoffs.loss3to2.toFixed(1)}%</strong>
          </span>
          <span
            className="pareto-cutoff-chip"
            style={{
              color: RANK_TIER_META['2to1'].color,
              borderColor: RANK_TIER_META['2to1'].border,
              background: RANK_TIER_META['2to1'].bg,
            }}
            title={RANK_TIER_META['2to1'].tooltip}
          >
            2→1 <strong>-{rankCutoffs.loss2to1.toFixed(1)}%</strong>
          </span>
          <span
            className="pareto-cutoff-chip"
            style={{
              color: RANK_TIER_META['3to1'].color,
              borderColor: RANK_TIER_META['3to1'].border,
              background: RANK_TIER_META['3to1'].bg,
            }}
            title={RANK_TIER_META['3to1'].tooltip}
          >
            3→1 <strong>-{rankCutoffs.loss3to1.toFixed(1)}%</strong>
          </span>
          <span
            className="pareto-cutoff-chip"
            style={{
              color: RANK_TIER_META['4to1'].color,
              borderColor: RANK_TIER_META['4to1'].border,
              background: RANK_TIER_META['4to1'].bg,
            }}
            title={RANK_TIER_META['4to1'].tooltip}
          >
            4→1 <strong>-{rankCutoffs.loss4to1.toFixed(1)}%</strong>
          </span>
          <span className="pareto-cutoff-strip__note">초과 시 역전 불가 · 파레토 제외</span>
        </div>
      )}

      {overlayPreview && (
        <div className="pareto-overlay-banner">
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <Sparkles size={13} color="#fb7185" />
            <span>
              개선 비교 중: <strong>{overlayPreview.title}</strong> 1명 풀육성 시 파레토 변화 (코랄 점선 · ◆ 화살표)
            </span>
          </span>
          {onClearOverlay && (
            <button type="button" className="btn btn--xs" onClick={onClearOverlay}>
              <X size={11} /> 비교 해제
            </button>
          )}
        </div>
      )}

      <svg
        className="pareto-svg"
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label={`${missionLabel} 파레토 트레이드오프 그래프`}
        onMouseLeave={() => {
          onHover(null);
          setHoveredSpecial(null);
        }}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={singleLayerColor} stopOpacity="0.22" />
            <stop offset="100%" stopColor={singleLayerColor} stopOpacity="0.01" />
          </linearGradient>
          <marker
            id={arrowMarkerId}
            viewBox="0 0 10 10"
            refX="7"
            refY="5"
            markerWidth="5.5"
            markerHeight="5.5"
            orient="auto-start-reverse"
          >
            <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#fb7185" />
          </marker>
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

        {/* Unreachable zone shading (past 4->1 cutoff, visible when excluded points are shown) */}
        {unreachableShadePx && (
          <rect
            x={unreachableShadePx.x}
            y={padT}
            width={unreachableShadePx.width}
            height={plotH}
            fill="rgba(244, 63, 94, 0.06)"
            pointerEvents="none"
          />
        )}

        {/* Absolute rank-reversal vertical cutoff lines (Base #1 reference) */}
        {cutoffLinesPx.map((c) => (
          <g key={`cut-${c.key}`} pointerEvents="none">
            <line
              x1={c.px}
              y1={padT}
              x2={c.px}
              y2={padT + plotH}
              stroke={c.color}
              strokeOpacity={0.55}
              strokeDasharray="3.5 3"
              strokeWidth={1.2}
            />
            <text
              x={c.px}
              y={c.labelY}
              textAnchor="middle"
              fill={c.color}
              fontSize="9.5"
              fontWeight={700}
              className="tabular"
            >
              {c.label}
            </text>
          </g>
        ))}

        {/* Pareto frontier area + curve(s) */}
        {areaPath && <path d={areaPath} fill={`url(#${gradId})`} />}
        {frontierCurves.map((curve) => (
          <path
            key={curve.key}
            d={curve.d}
            fill="none"
            stroke={curve.color}
            strokeWidth={curve.isAnchor ? 2.3 : 2.0}
            strokeOpacity={curve.isAnchor ? 0.96 : 0.88}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        ))}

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
                onMouseEnter={() => {
                  setHoveredSpecial(null);
                  onHover(e.id);
                }}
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

        {/* Separate 0장 JUST 0% Reference Benchmark Marker (unconnected 0% anchor) */}
        {referenceBaseEntry && (() => {
          const r = referenceBaseEntry;
          const cx = xToPx(xMode === 'loss' ? r.scoreLossPercent : r.score);
          const cy = yToPx(r.sectionMetric);
          const isAdopted = r.id === adoptedId;
          const isActive = hoveredId === r.id || selectedId === r.id;
          const off = labelOffsets.get(r.id) ?? { dx: 6, dy: -11, anchor: 'start' as const };
          return (
            <g
              key={r.id}
              style={{ cursor: 'pointer' }}
              onMouseEnter={() => {
                setHoveredSpecial(null);
                onHover(r.id);
              }}
              onClick={() => onSelect(r.id)}
            >
              <circle cx={cx} cy={cy} r={14} fill="transparent" />
              {isAdopted && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={12}
                  fill="rgba(45, 212, 191, 0.18)"
                  stroke="#2dd4bf"
                  strokeWidth={2}
                />
              )}
              {isActive && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={13.5}
                  fill="rgba(251, 191, 36, 0.2)"
                  stroke="#fbbf24"
                  strokeWidth={1.3}
                />
              )}
              <circle
                cx={cx}
                cy={cy}
                r={isActive ? 7.6 : 6.6}
                fill="#f8fafc"
                stroke="#fbbf24"
                strokeWidth={2.2}
              />
              <text
                x={cx + off.dx}
                y={cy + off.dy}
                textAnchor={off.anchor}
                fill={isAdopted ? '#5eead4' : '#fde68a'}
                fontSize={isActive || isAdopted ? '11' : '10'}
                fontWeight={700}
                className="tabular"
                pointerEvents="none"
              >
                0장 기준{isAdopted ? ' ★' : ''}
              </text>
            </g>
          );
        })()}

        {/* Pareto frontier points + rank labels */}
        {(multiLayerMode ? [...paretoEntries].reverse() : paretoEntries).map((e) => {
          const cx = xToPx(xMode === 'loss' ? e.scoreLossPercent : e.score);
          const cy = yToPx(e.sectionMetric);
          const isBase = e.kind === 'base';
          const isZeroBase = e.kind === 'zero-base';
          const isLayerBase = isBase || isZeroBase || e.kind === 'snap-base';
          const isAdopted = e.id === adoptedId;
          const isDominator = dominatorSet.has(e.id);
          const isPrevDeck = Boolean(previousDeckId && e.id === previousDeckId);
          const isActive = hoveredId === e.id || selectedId === e.id;
          const color = kindColor(e, multiLayerMode);
          const rankNum = paretoIndexMap.get(e.id) ?? 0;
          const off = labelOffsets.get(e.id) ?? { dx: 0, dy: -11, anchor: 'middle' as const };
          const showPointLabel = !multiLayerMode || isLayerBase || isAdopted || isActive;
          const pointLabelText = isZeroBase
            ? `0장 기준${isAdopted ? ' ★' : ''}`
            : multiLayerMode
            ? isLayerBase
              ? `${e.justSnapCount ?? 0}장${isAdopted ? ' ★' : ''}`
              : `${e.justSnapCount ?? 0}장-#${rankNum}${isAdopted ? ' ★' : ''}`
            : `${isLayerBase ? '기준' : `#${rankNum}`}${isAdopted ? ' ★' : ''}`;
          return (
            <g
              key={e.id}
              style={{ cursor: 'pointer' }}
              onMouseEnter={() => {
                setHoveredSpecial(null);
                onHover(e.id);
              }}
              onClick={() => onSelect(e.id)}
            >
              <circle cx={cx} cy={cy} r={14} fill="transparent" />
              {isAdopted && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={isLayerBase ? 11.5 : 10.2}
                  fill="rgba(45, 212, 191, 0.16)"
                  stroke="#2dd4bf"
                  strokeWidth={2}
                />
              )}
              {!isAdopted && isDominator && (
                <circle
                  cx={cx}
                  cy={cy}
                  r={isLayerBase ? 10.5 : 9}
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
                  r={isLayerBase ? 13 : 11.5}
                  fill={color}
                  fillOpacity={0.2}
                  stroke={color}
                  strokeWidth={1.2}
                />
              )}
              <circle
                cx={cx}
                cy={cy}
                r={isLayerBase ? (isActive ? 7.5 : 6.4) : isActive ? 6.5 : 4.9}
                fill={color}
                stroke={multiLayerMode && isLayerBase ? '#f8fafc' : '#0b0e14'}
                strokeWidth={multiLayerMode && isLayerBase ? 1.8 : 1.7}
              />
              {showPointLabel && (
                <text
                  x={cx + off.dx}
                  y={cy + off.dy}
                  textAnchor={off.anchor}
                  fill={
                    isAdopted
                      ? '#5eead4'
                      : isActive
                      ? '#ffffff'
                      : multiLayerMode && isLayerBase
                      ? color
                      : isLayerBase
                      ? '#fde68a'
                      : '#e2e8f0'
                  }
                  fontSize={isActive || isAdopted ? '11' : '10'}
                  fontWeight={700}
                  className="tabular"
                  pointerEvents="none"
                >
                  {pointLabelText}
                </text>
              )}
            </g>
          );
        })}

        {/* Single-Member Upgrade Pareto Improvement Overlay (Coral Rose dashed curve + arrows + ◆ diamonds) */}
        {overlayPreview && (
          <g>
            {overlayPath && (
              <>
                <path
                  d={overlayPath}
                  fill="none"
                  stroke="#0b0e14"
                  strokeWidth={4.6}
                  strokeOpacity={0.6}
                  strokeLinejoin="round"
                  pointerEvents="none"
                />
                <path
                  d={overlayPath}
                  fill="none"
                  stroke="#fb7185"
                  strokeWidth={2.4}
                  strokeDasharray="6 3.5"
                  strokeLinejoin="round"
                  strokeLinecap="round"
                  pointerEvents="none"
                />
              </>
            )}
            {overlayPointsPx.map((pt, idx) => {
              if (!pt.p.isNewOrImproved) return null;
              const isOvHovered =
                hoveredSpecial?.kind === 'overlay' && hoveredSpecial.idx === idx;
              const hasArrow =
                pt.originX !== null &&
                pt.originY !== null &&
                Math.hypot(pt.x - pt.originX, pt.y - pt.originY) > 6;
              const dR = isOvHovered ? 7.2 : 5.8;
              const hR = isOvHovered ? 12 : 9.6;
              const diamondPts = `${pt.x},${pt.y - dR} ${pt.x + dR},${pt.y} ${pt.x},${pt.y + dR} ${pt.x - dR},${pt.y}`;
              const haloPts = `${pt.x},${pt.y - hR} ${pt.x + hR},${pt.y} ${pt.x},${pt.y + hR} ${pt.x - hR},${pt.y}`;
              return (
                <g
                  key={`ov-${idx}`}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => {
                    onHover(null);
                    setHoveredSpecial({ kind: 'overlay', idx });
                  }}
                >
                  {hasArrow && (
                    <line
                      x1={pt.originX!}
                      y1={pt.originY!}
                      x2={pt.x}
                      y2={pt.y}
                      stroke="#fb7185"
                      strokeWidth={isOvHovered ? 2.4 : 1.8}
                      strokeOpacity={isOvHovered ? 1 : 0.9}
                      markerEnd={`url(#${arrowMarkerId})`}
                      pointerEvents="none"
                    />
                  )}
                  <circle cx={pt.x} cy={pt.y} r={14} fill="transparent" />
                  <polygon
                    points={haloPts}
                    fill={isOvHovered ? 'rgba(251, 113, 133, 0.28)' : 'rgba(251, 113, 133, 0.16)'}
                    stroke="#fb7185"
                    strokeWidth={isOvHovered ? 1.6 : 1.1}
                  />
                  <polygon
                    points={diamondPts}
                    fill="#fb7185"
                    stroke="#0b0e14"
                    strokeWidth={1.6}
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* All-Member Full-Growth Curve (TOP-MOST: markers ONLY on genuinely changed/improved Pareto points!) */}
        {showCeiling && changedCeilingCount > 0 && (
          <g>
            {ceilingPath && (
              <>
                <path
                  d={ceilingPath}
                  fill="none"
                  stroke="#0b0e14"
                  strokeWidth={4.2}
                  strokeOpacity={0.65}
                  strokeLinejoin="round"
                  pointerEvents="none"
                />
                <path
                  d={ceilingPath}
                  fill="none"
                  stroke="#f8fafc"
                  strokeWidth={2}
                  strokeDasharray="5 3.5"
                  strokeOpacity={0.95}
                  strokeLinejoin="round"
                  pointerEvents="none"
                />
              </>
            )}
            {ceilingPointsPx.map((pt, idx) => {
              if (!pt.isChanged) return null;
              const isCeilHovered =
                hoveredSpecial?.kind === 'ceiling' && hoveredSpecial.idx === idx;
              const sz = isCeilHovered ? 9.5 : 7.5;
              const half = sz / 2;
              return (
                <g
                  key={`ceil-${idx}`}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={() => {
                    onHover(null);
                    setHoveredSpecial({ kind: 'ceiling', idx });
                  }}
                >
                  <circle cx={pt.x} cy={pt.y} r={12} fill="transparent" />
                  {isCeilHovered && (
                    <rect
                      x={pt.x - half - 3}
                      y={pt.y - half - 3}
                      width={sz + 6}
                      height={sz + 6}
                      rx={2}
                      fill="rgba(248, 250, 252, 0.16)"
                      stroke="#f8fafc"
                      strokeWidth={1.2}
                    />
                  )}
                  <rect
                    x={pt.x - half}
                    y={pt.y - half}
                    width={sz}
                    height={sz}
                    rx={1.5}
                    fill="rgba(11, 14, 20, 0.45)"
                    stroke="#f8fafc"
                    strokeWidth={isCeilHovered ? 2.2 : 1.9}
                  />
                </g>
              );
            })}
          </g>
        )}

        {/* Hover crosshairs */}
        {crosshairPx && (
          <g pointerEvents="none">
            <line
              x1={crosshairPx.x}
              y1={padT}
              x2={crosshairPx.x}
              y2={padT + plotH}
              stroke="rgba(248, 250, 252, 0.32)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
            <line
              x1={padL}
              y1={crosshairPx.y}
              x2={padL + plotW}
              y2={crosshairPx.y}
              stroke="rgba(248, 250, 252, 0.32)"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
          </g>
        )}
      </svg>

      {/* Fixed Inspector Bar (supports Before->After for hovered overlay/ceiling dots too!) */}
      {activeOverlayHover && overlayPreview ? (() => {
        const pt = activeOverlayHover.p;
        const hasOrigin =
          typeof pt.originScore === 'number' && typeof pt.originSectionMetric === 'number';
        const scoreDelta = hasOrigin ? pt.score - pt.originScore! : 0;
        const scorePct =
          hasOrigin && pt.originScore! > 0 ? (scoreDelta / pt.originScore!) * 100 : 0;
        const secDelta = hasOrigin ? pt.sectionMetric - pt.originSectionMetric! : 0;
        const secPct =
          hasOrigin && pt.originSectionMetric! > 0
            ? (secDelta / pt.originSectionMetric!) * 100
            : 0;
        const repKey =
          pt.replacedKey ??
          (pt.originDeckId ? overlayPreview.replacedByDeckId?.[pt.originDeckId] : null);
        const repName = repKey && overlayPreview.resolveCardName ? overlayPreview.resolveCardName(repKey) : '';

        return (
          <div className="pareto-inspector pareto-inspector--overlay tabular">
            <div className="pareto-inspector__main">
              <span className="pareto-swatch-diamond" style={{ background: '#fb7185' }} />
              <strong style={{ color: '#fda4af' }}>
                {hasOrigin ? `[개선] ${pt.originLabel || pt.label || '파레토 덱'}` : '[신규 파레토]'}
              </strong>
              {hasOrigin ? (
                <>
                  <span style={{ color: 'var(--text-dim)' }}>
                    총점 {fmtInt(pt.originScore!)} →{' '}
                    <strong style={{ color: '#f8fafc' }}>{fmtInt(pt.score)}</strong>{' '}
                    <span className={scoreDelta >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}>
                      ({fmtSignedInt(scoreDelta)}
                      {Math.abs(scorePct) >= 0.05
                        ? ` / ${scorePct > 0 ? '+' : ''}${scorePct.toFixed(1)}%`
                        : ''}
                      )
                    </span>
                  </span>
                  <span style={{ color: 'var(--text-dim)' }}>
                    {missionLabel} {fmtMetric(mission, pt.originSectionMetric!)} →{' '}
                    <strong style={{ color: missionColor }}>
                      {fmtMetric(mission, pt.sectionMetric)}
                    </strong>{' '}
                    <span className={secDelta >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}>
                      ({fmtSignedMetric(mission, secDelta)}
                      {Math.abs(secPct) >= 0.1
                        ? ` / ${secPct > 0 ? '+' : ''}${secPct.toFixed(1)}%`
                        : ''}
                      )
                    </span>
                  </span>
                </>
              ) : (
                <>
                  <span style={{ color: 'var(--text-dim)' }}>
                    총점 <strong style={{ color: '#f8fafc' }}>{fmtInt(pt.score)}</strong>{' '}
                    <span className={pt.scoreLossPercent <= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}>
                      (
                      {pt.scoreLossPercent <= 0
                        ? `+${Math.abs(pt.scoreLossPercent).toFixed(1)}%`
                        : `-${pt.scoreLossPercent.toFixed(1)}%`}
                      )
                    </span>
                  </span>
                  <span style={{ color: 'var(--text-dim)' }}>
                    {missionLabel}{' '}
                    <strong style={{ color: missionColor }}>
                      {fmtMetric(mission, pt.sectionMetric)}
                    </strong>
                  </span>
                </>
              )}
              {repName && (
                <span className="rule-chip">
                  {repName} → {overlayPreview.title}
                </span>
              )}
            </div>
          </div>
        );
      })() : activeCeilingHover ? (() => {
        const pt = activeCeilingHover.p;
        const hasOrigin =
          typeof pt.originScore === 'number' && typeof pt.originSectionMetric === 'number';
        const scoreDelta = hasOrigin ? pt.score - pt.originScore! : 0;
        const scorePct =
          hasOrigin && pt.originScore! > 0 ? (scoreDelta / pt.originScore!) * 100 : 0;
        const secDelta = hasOrigin ? pt.sectionMetric - pt.originSectionMetric! : 0;
        const secPct =
          hasOrigin && pt.originSectionMetric! > 0
            ? (secDelta / pt.originSectionMetric!) * 100
            : 0;
        return (
          <div className="pareto-inspector pareto-inspector--ceiling tabular">
            <div className="pareto-inspector__main">
              <span className="pareto-swatch-square" style={{ borderColor: '#f8fafc' }} />
              <strong style={{ color: '#f8fafc' }}>
                [전원 풀육성] {hasOrigin ? `${pt.originLabel || pt.label} 개선` : pt.label || '신규 파레토'}
              </strong>
              {hasOrigin ? (
                <>
                  <span style={{ color: 'var(--text-dim)' }}>
                    총점 {fmtInt(pt.originScore!)} →{' '}
                    <strong style={{ color: '#f8fafc' }}>{fmtInt(pt.score)}</strong>{' '}
                    <span className={scoreDelta >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}>
                      ({fmtSignedInt(scoreDelta)}
                      {Math.abs(scorePct) >= 0.05
                        ? ` / ${scorePct > 0 ? '+' : ''}${scorePct.toFixed(1)}%`
                        : ''}
                      )
                    </span>
                  </span>
                  <span style={{ color: 'var(--text-dim)' }}>
                    {missionLabel} {fmtMetric(mission, pt.originSectionMetric!)} →{' '}
                    <strong style={{ color: missionColor }}>
                      {fmtMetric(mission, pt.sectionMetric)}
                    </strong>{' '}
                    <span className={secDelta >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}>
                      ({fmtSignedMetric(mission, secDelta)}
                      {Math.abs(secPct) >= 0.1
                        ? ` / ${secPct > 0 ? '+' : ''}${secPct.toFixed(1)}%`
                        : ''}
                      )
                    </span>
                  </span>
                </>
              ) : (
                <>
                  <span style={{ color: 'var(--text-dim)' }}>
                    총점 <strong style={{ color: '#f8fafc' }}>{fmtInt(pt.score)}</strong>{' '}
                    <span className={pt.scoreLossPercent <= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}>
                      (현재 기준 대비{' '}
                      {pt.scoreLossPercent <= 0
                        ? `+${Math.abs(pt.scoreLossPercent).toFixed(1)}%`
                        : `-${pt.scoreLossPercent.toFixed(1)}%`}
                      )
                    </span>
                  </span>
                  <span style={{ color: 'var(--text-dim)' }}>
                    {missionLabel}{' '}
                    <strong style={{ color: missionColor }}>
                      {fmtMetric(mission, pt.sectionMetric)}
                    </strong>
                  </span>
                </>
              )}
            </div>
          </div>
        );
      })() : activeEntry && (() => {
        const isInspectorRefBase =
          activeEntry.kind === 'zero-base' || (!hasZeroRef && activeEntry.kind === 'base');
        const showInspectorRankTier =
          !isInspectorRefBase &&
          activeEntry.rankTier &&
          activeEntry.rankTier !== 'base' &&
          activeEntry.scoreLossPercent > 0.05;
        return (
        <div className="pareto-inspector tabular">
          <div className="pareto-inspector__main">
            <span
              className="pareto-dot"
              style={
                activeEntry.kind === 'zero-base'
                  ? {
                      background: '#f8fafc',
                      border: '2px solid #fbbf24',
                      width: 9,
                      height: 9,
                    }
                  : { background: kindColor(activeEntry, multiLayerMode), width: 9, height: 9 }
              }
            />
            {activeEntry.justSnapCount !== undefined && (
              <span
                className="badge tabular"
                style={{
                  color: getJustLayerColor(activeEntry.justSnapCount),
                  borderColor: `${getJustLayerColor(activeEntry.justSnapCount)}66`,
                  background: `${getJustLayerColor(activeEntry.justSnapCount)}1a`,
                }}
              >
                {activeEntry.justSnapCount}장
                {activeEntry.justWindowPercent !== undefined &&
                activeEntry.justWindowMs !== undefined
                  ? ` (${formatJustTierWindow(activeEntry.justWindowPercent, activeEntry.justWindowMs)})`
                  : ''}
              </span>
            )}
            <strong style={{ color: '#f8fafc' }}>
              {activeEntry.kind === 'base' ||
              activeEntry.kind === 'zero-base' ||
              activeEntry.kind === 'snap-base'
                ? activeEntry.label
                : activeEntry.pareto
                ? `#${paretoIndexMap.get(activeEntry.id)} ${activeEntry.label}`
                : activeEntry.nonParetoReason === 'unreachable'
                ? `[역전 불가] ${activeEntry.label}`
                : `[지배됨] ${activeEntry.label}`}
            </strong>
            {activeEntry.kind === 'zero-base' && (
              <span className="badge badge--changed">절대선 기준 (0%)</span>
            )}
            {showInspectorRankTier && activeEntry.rankTier && activeEntry.rankTier !== 'base' && (
              <span
                className="badge badge--rank-tier tabular"
                style={{
                  color: RANK_TIER_META[activeEntry.rankTier].color,
                  background: RANK_TIER_META[activeEntry.rankTier].bg,
                  borderColor: RANK_TIER_META[activeEntry.rankTier].border,
                }}
              >
                {RANK_TIER_META[activeEntry.rankTier].label}
              </span>
            )}
            <span style={{ color: 'var(--text-dim)' }}>
              총점 <strong style={{ color: '#f1f5f9' }}>{fmtInt(activeEntry.score)}</strong>
              {!isInspectorRefBase && (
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
              {!isInspectorRefBase && (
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
                      <RotateCcw size={11} /> {hasZeroRef ? '1장 기준 1위로 복귀' : '기준 1위로 복귀'}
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
                {activeEntry.nonParetoReason === 'unreachable'
                  ? '4→1 역전 불가 (파레토 제외)'
                  : '지배 후보 (파레토 덱만 채택 가능)'}
              </span>
            )}
          </div>
        </div>
        );
      })()}
    </div>
  );
};

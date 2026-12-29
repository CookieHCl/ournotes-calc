import type { BattleRow, BattleSceneStats, BattleSort, SongRef } from '../types';

export const SCREEN_CHARTS = 6;
export const SCREEN_DRAWS = 8;
export const FINALISTS_LIMIT = 8;

export interface BattleCandidateTeam {
  leader: string;
  members: string[];
  snaps: (string | null)[];
  origin?: string;
  mix?: number[];
  power?: number;
}

export interface RawMatchupScene {
  mean: number;
  baseMean: number;
  wins: [number, number, number];
  metrics: [number, number, number];
  leaderLoss: number;
  allWin: number;
}

export function songKey(s: SongRef): string {
  return `${s.songId}:${s.difficulty}`;
}

export function getChartWeightsArray(songs: SongRef[], weightsMap?: Record<string, number>): number[] {
  return songs.map((s) => {
    const w = weightsMap?.[songKey(s)];
    return typeof w === 'number' && Number.isFinite(w) && w > 0 ? w : 1;
  });
}

function weightedAverage<T>(items: T[], weights: number[], getter: (item: T) => number): number {
  let num = 0;
  let den = 0;
  for (let i = 0; i < items.length; i++) {
    const w = weights[i] ?? 1;
    num += getter(items[i]) * w;
    den += w;
  }
  return den > 0 ? num / den : 0;
}

/**
 * Picks up to 6 representative charts evenly spread by note count for fast 1st-round screening
 * (exact match to Haneoka's v-B-4lZHTn-arena-battle.js).
 */
export function pickRepresentativeCharts(
  songs: SongRef[],
  noteCounts: Map<string, number>,
  weights: number[]
): { songs: SongRef[]; weights: number[] } {
  if (songs.length <= SCREEN_CHARTS) return { songs, weights };
  const sorted = songs
    .map((song, i) => ({ song, weight: weights[i] ?? 1, notes: noteCounts.get(songKey(song)) ?? 0 }))
    .sort((a, b) => a.song.difficulty - b.song.difficulty || a.notes - b.notes);

  const buckets = Array.from({ length: SCREEN_CHARTS }, (_, idx) =>
    sorted.slice(
      Math.floor((idx * sorted.length) / SCREEN_CHARTS),
      Math.floor(((idx + 1) * sorted.length) / SCREEN_CHARTS)
    )
  ).filter((b) => b.length > 0);

  return {
    songs: buckets.map((b) => b[Math.floor(b.length / 2)].song),
    weights: buckets.map((b) => b.reduce((sum, x) => sum + x.weight, 0)),
  };
}

export function combineWeightedScenes(
  perChartScenes: RawMatchupScene[][],
  weights: number[],
  tierNames: string[]
): BattleSceneStats[] {
  const numScenes = perChartScenes[0]?.length ?? 0;
  const out: BattleSceneStats[] = [];
  for (let sIdx = 0; sIdx < numScenes; sIdx++) {
    const col = perChartScenes.map((c) => c[sIdx]);
    out.push({
      tier: tierNames[sIdx] ?? `tier-${sIdx + 1}`,
      mean: weightedAverage(col, weights, (r) => r.mean),
      baseMean: weightedAverage(col, weights, (r) => r.baseMean),
      wins: [0, 1, 2].map((k) => weightedAverage(col, weights, (r) => r.wins[k])) as [number, number, number],
      metrics: [0, 1, 2].map((k) => weightedAverage(col, weights, (r) => r.metrics[k])) as [number, number, number],
      leaderLoss: weightedAverage(col, weights, (r) => r.leaderLoss),
      allWin: weightedAverage(col, weights, (r) => r.allWin),
    });
  }
  return out;
}

const avg = (arr: number[]) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
const teamKey = (t: BattleCandidateTeam) => JSON.stringify([t.leader, t.members, t.snaps]);

export function aggregateBattleRows(
  teams: BattleCandidateTeam[],
  perChartTeamScenes: RawMatchupScene[][][], // [chartIdx][teamIdx][sceneIdx]
  weights: number[],
  tierNames: string[],
  maxBaseLoss?: number
): BattleRow[] {
  const raw = teams.map((team, idx) => {
    const scenes = combineWeightedScenes(
      perChartTeamScenes.map((chartData) => chartData[idx]),
      weights,
      tierNames
    );
    const wins = [0, 1, 2].map((k) => avg(scenes.map((s) => s.wins[k]))) as [number, number, number];
    return {
      team,
      key: teamKey(team),
      index: idx,
      scenes,
      wins,
      mean: avg(scenes.map((s) => s.mean)),
      swing: avg(scenes.map((s) => s.mean + s.leaderLoss)),
      denied: avg(scenes.map((s) => s.leaderLoss)),
      base: avg(scenes.map((s) => s.baseMean)),
      first: wins[0] + wins[1] + wins[2],
      sweep: avg(scenes.map((s) => s.allWin)),
      gap: 0,
    };
  });

  if (!raw.length) return [];
  const floorBase = maxBaseLoss === undefined ? -Infinity : raw[0].base * (1 - maxBaseLoss);
  const filtered = raw.filter((r) => r.base + 1e-8 >= floorBase);
  const active = filtered.length ? filtered : [raw[0]];

  const bestPerScene = active[0].scenes.map((_, sIdx) =>
    Math.max(...active.map((r) => r.scenes[sIdx].mean))
  );

  return active.map((r) => ({
    ...r,
    gap: Math.max(...r.scenes.map((sc, sIdx) => bestPerScene[sIdx] - sc.mean)),
  }));
}

export function sortBattleRows(
  rows: BattleRow[],
  sort: BattleSort,
  focusSection: 0 | 1 | 2 | 3 = 0
): BattleRow[] {
  const metric = (r: BattleRow) =>
    sort === 'safe'
      ? -r.gap
      : sort === 'mean'
      ? r.mean
      : sort === 'swing'
      ? r.swing
      : focusSection === 0
      ? r.first
      : r.wins[focusSection - 1];

  return rows
    .slice()
    .sort((a, b) => metric(b) - metric(a) || b.mean - a.mean || a.index - b.index);
}

/**
 * Selects up to 8 diverse finalist candidates from screening results
 * (matches Haneoka's D() finalist selector).
 */
export function selectBattleFinalists(rows: BattleRow[]): BattleCandidateTeam[] {
  if (!rows.length) return [];
  const chosen = new Map<string, BattleCandidateTeam>();
  const add = (r: BattleRow | undefined) => {
    if (r && chosen.size < FINALISTS_LIMIT) chosen.set(r.key, r.team);
  };

  const byMean = sortBattleRows(rows, 'mean', 0);
  const byWins = sortBattleRows(rows, 'wins', 0);
  const bySec = [1, 2, 3].map((s) => sortBattleRows(rows, 'wins', s as 1 | 2 | 3)[0]);

  add(rows[0]); // reference team always included
  add(byMean[0]);
  if (rows[0].scenes.length > 1) add(sortBattleRows(rows, 'safe', 0)[0]);
  add(byWins[0]);
  bySec.forEach(add);
  add(sortBattleRows(rows, 'swing', 0)[0]);

  for (const r of byMean) {
    if (chosen.size >= FINALISTS_LIMIT) break;
    add(r);
  }
  return [...chosen.values()];
}

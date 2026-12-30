import type {
  BandId,
  BoxMember,
  BoxSnap,
  HaneokaCatalog,
  MissionCode,
  PlayerBonuses,
  SavedTeam,
} from '../types';
import { getRarityRank } from '../types';

export type BattleTier = 'starter' | 'advanced' | 'max';
export const BATTLE_TIERS: BattleTier[] = ['starter', 'advanced', 'max'];
export const BATTLE_TIER_LABELS: Record<BattleTier, string> = {
  starter: '초급 상대',
  advanced: '중급 상대',
  max: '풀육성 상대',
};

export interface OpponentEntry {
  members: BoxMember[];
  snaps: BoxSnap[];
  player: PlayerBonuses;
  unknownPolicy: 'max' | 'min';
  team: {
    members: string[];
    snaps: (string | null)[];
    leader: string;
  };
  ranks?: [number, number, number];
}

const f32 = Math.fround;
const levelStat = (base: number, rate: number) => Math.floor(f32(f32(base * rate) / 1e4));
const awakeStat = (base: number, val: number) => Math.floor(f32(f32(val / 1e4) * f32(base)));
const rankStat = (base: number, rate: number) => Math.floor(f32(f32(Math.imul(base, rate)) / 1e4));
const memberStat = (base: number, lvRate: number, awVal: number, rkRate: number) =>
  levelStat(base, lvRate) + awakeStat(base, awVal) + rankStat(base, rkRate);

const scale4 = (v: number) => Math.floor(f32(f32(v) / 1e4));
const mulVec = (a: [number, number, number], b: [number, number, number]): [number, number, number] => [
  scale4(Math.trunc((a[0] * b[0]) / 1e4)) * 1e4,
  scale4(Math.trunc((a[1] * b[1]) / 1e4)) * 1e4,
  scale4(Math.trunc((a[2] * b[2]) / 1e4)) * 1e4,
];
const sumVec = (a: [number, number, number]) =>
  Math.floor(a[0] / 1e4) + Math.floor(a[1] / 1e4) + Math.floor(a[2] / 1e4);

/**
 * Hungarian-style optimal 5-member -> N-snap assignment maximizing total snap power (exact port of Haneoka's `se`).
 */
function bestSnapAssignment(costs: Float64Array[], nSnaps: number): number[] {
  const n = costs.length;
  // Greedy + exact branch-and-bound over top-8 snaps per member (5! = 120 states max, <0.05ms)
  const topPerRow = costs.map((row) => {
    const idxs = Array.from({ length: nSnaps }, (_, i) => i);
    idxs.sort((a, b) => row[b] - row[a]);
    return idxs.slice(0, Math.min(nSnaps, 8));
  });
  let bestVal = -Infinity;
  let bestAssign = [0, 1, 2, 3, 4];
  const cur = new Array<number>(n).fill(-1);
  const used = new Uint8Array(nSnaps);
  const suffixUpper = new Float64Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    suffixUpper[i] = suffixUpper[i + 1] + (topPerRow[i].length ? costs[i][topPerRow[i][0]] : 0);
  }
  const dfs = (row: number, acc: number) => {
    if (row === n) {
      if (acc > bestVal) {
        bestVal = acc;
        bestAssign = cur.slice();
      }
      return;
    }
    if (acc + suffixUpper[row] <= bestVal) return;
    for (const col of topPerRow[row]) {
      if (used[col]) continue;
      used[col] = 1;
      cur[row] = col;
      dfs(row + 1, acc + costs[row][col]);
      used[col] = 0;
    }
  };
  dfs(0, 0);
  return bestAssign;
}

/**
 * Builds Haneoka's 3-tier reference opponents (starter / advanced / max) for a given band, musicType, and missions.
 * Matches v-DigLqmbE-arena-opponents.js logic so Battle Simulation results align with Haneoka.
 */
export function buildTierOpponents(
  catalog: HaneokaCatalog,
  bandId: BandId,
  musicType: number,
  missions: [MissionCode, MissionCode, MissionCode],
  tier: BattleTier
): OpponentEntry[] {
  const scaleTier = (maxVal: number) =>
    tier === 'max' ? maxVal : tier === 'advanced' ? Math.ceil(maxVal / 2) : Math.min(1, maxVal);

  // Progression lookup tables
  const mLevelMap = new Map<string, [number, number, number]>();
  for (const raw of catalog.progression.memberCardLevels || []) {
    const r = raw as Record<string, unknown>;
    mLevelMap.set(`${r.group}:${r.level}`, [
      Number(r.performanceRate ?? 0),
      Number(r.technicRate ?? 0),
      Number(r.visualRate ?? 0),
    ]);
  }
  const mAwakeMap = new Map<number, Map<number, [number, number, number]>>();
  for (const raw of catalog.progression.memberCardAwake || []) {
    const g = Number(raw.group);
    const a = Number(raw.awakeCount);
    if (!mAwakeMap.has(g)) mAwakeMap.set(g, new Map());
    mAwakeMap.get(g)!.set(a, [
      Number(raw.performanceValue ?? raw.performanceRate ?? 0),
      Number(raw.technicValue ?? raw.technicRate ?? 0),
      Number(raw.visualValue ?? raw.visualRate ?? 0),
    ]);
  }
  const mRankMap = new Map<number, Map<number, { rates: [number, number, number]; musicTypeRate: number }>>();
  for (const row of catalog.progression.memberCardRanks || []) {
    const g = Number(row.group);
    if (!mRankMap.has(g)) mRankMap.set(g, new Map());
    mRankMap.get(g)!.set(Number(row.rank), {
      rates: [Number(row.performanceRate ?? 0), Number(row.technicRate ?? 0), Number(row.visualRate ?? 0)],
      musicTypeRate: Number(row.musicTypeBonusRate ?? 0),
    });
  }
  const mLim = new Map<string, number>();
  for (const row of catalog.progression.memberCardLevelLimits || []) {
    mLim.set(`${row.rarity}:${row.awakeCount}`, Number(row.limitLevel));
  }

  const sLevelMap = new Map<string, [number, number, number]>();
  for (const raw of catalog.progression.supportCardLevels || []) {
    const r = raw as Record<string, unknown>;
    sLevelMap.set(`${r.group}:${r.level}`, [
      Number(r.performanceRate ?? 0),
      Number(r.technicRate ?? 0),
      Number(r.visualRate ?? 0),
    ]);
  }
  const sRankMap = new Map<number, Map<number, { limitLevel: number; typeLinkRate: number }>>();
  for (const row of catalog.progression.supportCardRanks || []) {
    const g = Number(row.group);
    if (!sRankMap.has(g)) sRankMap.set(g, new Map());
    sRankMap.get(g)!.set(Number(row.rank), {
      limitLevel: Number(row.limitLevel ?? 40),
      typeLinkRate: Number(row.cardTypeLinkBonusRate ?? 0),
    });
  }

  const skillMaxLv = (tbl: Record<string, { effects: unknown[] }> | undefined, id: number): number => {
    const effs = tbl?.[String(id)]?.effects || [];
    let mx = 1;
    for (const e of effs) {
      const lv = Array.isArray(e)
        ? Number(e[1] ?? 1)
        : Number((e as { level?: number }).level ?? 1);
      if (lv > mx) mx = lv;
    }
    return mx;
  };

  // Max character/band/vip player baseline (matches Haneoka's `ne(a, f)` baseline -> default player for opponents)
  const charIds = Object.keys(catalog.characters || {});
  const maxCharRank = 30;
  const player: PlayerBonuses = {
    characterRanks: Object.fromEntries(charIds.map((c) => [c, tier === 'starter' ? 10 : tier === 'advanced' ? 20 : maxCharRank])),
    characterTotalRank: charIds.length * (tier === 'starter' ? 10 : tier === 'advanced' ? 20 : maxCharRank),
    bandItems: Object.fromEntries(
      Object.keys(catalog.bandItems || {}).map((k) => [k, tier === 'starter' ? 5 : tier === 'advanced' ? 10 : 15])
    ),
    vipRank: tier === 'starter' ? 1 : tier === 'advanced' ? 8 : 16,
    characterMemory: {},
    musicMemory: {},
  };

  // Build candidate snaps at tier growth
  const snaps = Object.values(catalog.snapshots)
    .filter((s) => s.id < 100000)
    .map((card) => {
      const ranks = sRankMap.get(card.awakeningGroup);
      const maxRk = ranks ? Math.max(1, ...ranks.keys()) : 1;
      const rk = scaleTier(maxRk);
      const rkInfo = ranks?.get(rk);
      const lv = rkInfo?.limitLevel ?? 40;
      const lvRates = sLevelMap.get(`${card.levelGroup}:${lv}`) ?? [10000, 10000, 10000];
      const pct: [number, number, number] = [
        rankStat(card.statMax.performance, lvRates[0]),
        rankStat(card.statMax.technique, lvRates[1]),
        rankStat(card.statMax.visual, lvRates[2]),
      ];
      return {
        card,
        box: { key: `s${card.id}`, cardId: card.id, level: lv, rank: rk } as BoxSnap,
        pct,
        typeLinkRate: rkInfo?.typeLinkRate ?? 0,
      };
    });

  if (snaps.length < 5) return [];

  // Build candidate band members at tier growth
  const members = Object.values(catalog.members)
    .filter((m) => m.bandId === bandId && m.id < 100000)
    .map((card) => {
      const awMap = mAwakeMap.get(card.trainingGroup);
      const maxAw = awMap ? Math.max(1, ...awMap.keys()) : 1;
      const rkMap = mRankMap.get(card.awakeningGroup);
      const maxRk = rkMap ? Math.max(1, ...rkMap.keys()) : 1;
      const aw = scaleTier(maxAw);
      const rk = scaleTier(maxRk);
      const lv = (card.levelLimits ? Number(card.levelLimits[String(aw)]) : mLim.get(`${card.rarity}:${aw}`)) ?? 60;
      const liveLv = scaleTier(skillMaxLv(catalog.skills.live, card.liveSkillId));
      const gekLv = scaleTier(skillMaxLv(catalog.skills.gekiso, card.gekisoSkillId));

      const lvRates = mLevelMap.get(`${card.levelGroup}:${lv}`) ?? [10000, 10000, 10000];
      const awVals = awMap?.get(aw) ?? [0, 0, 0];
      const rkInfo = rkMap?.get(rk) ?? { rates: [0, 0, 0] as [number, number, number], musicTypeRate: 0 };
      const own: [number, number, number] = [
        memberStat(card.statMax.performance, lvRates[0], awVals[0], rkInfo.rates[0]) * 1e4,
        memberStat(card.statMax.technique, lvRates[1], awVals[1], rkInfo.rates[1]) * 1e4,
        memberStat(card.statMax.visual, lvRates[2], awVals[2], rkInfo.rates[2]) * 1e4,
      ];
      let fixedPoints = sumVec(own);
      if (card.attribute === 99 || musicType === 99 || card.attribute === musicType) {
        const rate = 500 + rkInfo.musicTypeRate;
        fixedPoints += sumVec(mulVec(own, [rate, rate, rate]));
      }
      const gsk = catalog.skills.gekiso?.[String(card.gekisoSkillId)];
      const missionType = Number(gsk?.gekisouMissionType ?? 0);
      const matches = missions.filter((ms) => missionType === ms || missionType === 4).length;

      const snapScores = Float64Array.from(snaps, (sn) => {
        let p = sumVec(mulVec(own, sn.pct));
        if (sn.card.attribute === card.attribute) {
          const r = 500 + sn.typeLinkRate;
          p += sumVec(mulVec(own, [r, r, r]));
        }
        return p;
      });

      return {
        card,
        box: {
          key: `m${card.id}`,
          cardId: card.id,
          level: lv,
          awake: aw,
          rank: rk,
          liveSkillLevel: liveLv,
          gekisoSkillLevel: gekLv,
        } as BoxMember,
        fixedPoints,
        matches,
        snapScores,
      };
    });

  // Group by characterId -> pick 5 characters
  const byChar = new Map<number, typeof members>();
  for (const m of members) {
    const arr = byChar.get(m.card.characterId) ?? [];
    arr.push(m);
    byChar.set(m.card.characterId, arr);
  }
  const cmp = (a: (typeof members)[number], b: (typeof members)[number]) =>
    b.matches - a.matches || b.fixedPoints - a.fixedPoints || a.card.id - b.card.id;

  const charGroups = [...byChar.values()].map((g) => g.sort(cmp)).sort((a, b) => cmp(a[0], b[0]));
  if (charGroups.length < 5) return [];

  const base5 = charGroups.slice(0, 5).map((g) => g[0]);
  const rosters: (typeof base5)[] = [base5];
  for (let i = 0; i < 5; i++) {
    for (const alt of charGroups[i].slice(1, 3)) {
      const next = base5.slice();
      next[i] = alt;
      rosters.push(next);
    }
  }

  const buildFromRosters = (list: (typeof base5)[], snapIndices: number[]): OpponentEntry[] => {
    const scored = list.map((team) => {
      const subCosts = team.map((m) => Float64Array.from(snapIndices, (idx) => m.snapScores[idx]));
      const assignLocal = bestSnapAssignment(subCosts, snapIndices.length);
      const chosenSnapIdxs = assignLocal.map((li) => snapIndices[li]);
      const total = team.reduce((sum, m, i) => sum + m.fixedPoints + subCosts[i][assignLocal[i]], 0);
      const matches = team.reduce((sum, m) => sum + m.matches, 0);
      // Leader: highest rarity / fixedPoints
      let ldrIdx = 0;
      for (let i = 1; i < team.length; i++) {
        const rankI = getRarityRank(team[i].card.rarity);
        const rankLdr = getRarityRank(team[ldrIdx].card.rarity);
        if (rankI > rankLdr || (rankI === rankLdr && team[i].fixedPoints > team[ldrIdx].fixedPoints)) {
          ldrIdx = i;
        }
      }
      return { team, chosenSnapIdxs, total, matches, leader: team[ldrIdx].box.key };
    });

    scored.sort((a, b) => b.matches - a.matches || b.total - a.total);
    return scored.slice(0, 4).map(({ team, chosenSnapIdxs, leader }) => {
      const chosenSnaps = chosenSnapIdxs.map((idx) => snaps[idx].box);
      return {
        members: team.map((m) => m.box),
        snaps: chosenSnaps,
        player,
        unknownPolicy: 'max',
        team: {
          members: team.map((m) => m.box.key),
          snaps: chosenSnaps.map((s) => s.key),
          leader,
        },
      };
    });
  };

  const allSnapIndices = snaps.map((_, i) => i);
  const primary = buildFromRosters(rosters, allSnapIndices);

  // Add second set using disjoint snaps for opponent diversity (matches Haneoka's `v=true`)
  const usedSnapKeys = new Set(primary.flatMap((e) => e.team.snaps.filter(Boolean) as string[]));
  const remainingSnapIndices = allSnapIndices.filter((i) => !usedSnapKeys.has(snaps[i].box.key));
  if (remainingSnapIndices.length < 5) return primary;

  const altRosters = rosters.map((team) =>
    team.map((m, i) => (m === base5[i] ? charGroups[i][1] ?? m : charGroups[i][0] ?? m))
  );
  const dedupedAlt = [...new Map(altRosters.map((r) => [r.map((x) => x.box.key).join(','), r])).values()];
  return primary.concat(buildFromRosters(dedupedAlt, remainingSnapIndices));
}

/**
 * Converts user's Haneoka saved teams into Battle custom opponents.
 */
export function buildCustomOpponents(
  savedTeams: SavedTeam[],
  selectedIds: string[],
  boxMembers: BoxMember[],
  boxSnaps: BoxSnap[],
  player: PlayerBonuses,
  unknownPolicy: 'max' | 'min',
  ranks: [number, number, number]
): OpponentEntry[] {
  const mMap = new Map(boxMembers.map((m) => [m.cardId, m]));
  const sMap = new Map(boxSnaps.map((s) => [s.cardId, s]));
  const out: OpponentEntry[] = [];

  for (const id of selectedIds.slice(0, 4)) {
    const st = savedTeams.find((t) => t.id === id);
    if (!st || st.members.length !== 5) continue;
    const members: BoxMember[] = st.members.map(
      (cid) =>
        mMap.get(cid) ?? {
          key: `m${cid}`,
          cardId: cid,
          level: null,
          awake: null,
          rank: null,
          liveSkillLevel: null,
          gekisoSkillLevel: null,
        }
    );
    const snaps: BoxSnap[] = st.snaps
      .filter((cid): cid is number => cid !== null)
      .map(
        (cid) =>
          sMap.get(cid) ?? {
            key: `s${cid}`,
            cardId: cid,
            level: null,
            rank: null,
          }
      );
    out.push({
      members,
      snaps,
      player,
      unknownPolicy,
      team: {
        members: st.members.map((cid) => `m${cid}`),
        snaps: st.snaps.map((cid) => (cid === null ? null : `s${cid}`)),
        leader: `m${st.leader ?? st.members[0]}`,
      },
      ranks,
    });
  }
  return out;
}

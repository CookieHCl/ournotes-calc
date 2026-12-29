import { idbGet, idbSet } from '../storage/db';
import type {
  ArenaRegulation,
  BandId,
  BoxChangeEntry,
  BoxMember,
  BoxSnap,
  HaneokaCatalog,
  PlayerBonuses,
  ServerId,
  SongRef,
  TeamDataSnapshot,
} from '../types';

export const HANEOKA_ORIGIN = 'https://haneoka.org';

export interface EngineManifest {
  wasmFilename: string;
  wasmUrl: string;
  fallbackWasmUrl: string;
  modelVersion: string;
  fetchedAt: number;
}

export interface ActiveArenaInfo {
  seasonId: number | null;
  musicType: number;
  regulationIdsByBand: Partial<Record<BandId, number>>;
  activeMissionsByBand: Partial<Record<BandId, [number, number, number]>>;
  nextChangeAt: number | null;
  isLiveSeason: boolean;
}

export function haneokaAssetUrl(path: string | undefined): string {
  if (!path) return '';
  if (path.startsWith('http://') || path.startsWith('https://')) return path;
  return `${HANEOKA_ORIGIN}${path.startsWith('/') ? '' : '/'}${path}`;
}

export function pickLocalized(arr: string[] | undefined, fallback = ''): string {
  if (!arr || !arr.length) return fallback;
  // Haneoka order: [0]=ja, [1]=en, [2]=zh-TW, [3]=zh-CN, [4]=ko
  return arr[4] || arr[0] || arr[1] || fallback;
}

/**
 * Dynamically inspects https://haneoka.org/tools/team-builder.js (max-age=0, must-revalidate)
 * to always discover Haneoka's latest WASM binary hash and model version.
 */
export async function discoverLatestEngine(signal?: AbortSignal): Promise<EngineManifest> {
  try {
    const res = await fetch(`${HANEOKA_ORIGIN}/tools/team-builder.js`, {
      credentials: 'omit',
      cache: 'no-cache',
      signal,
    });
    if (!res.ok) throw new Error(`SDK manifest HTTP ${res.status}`);
    const text = await res.text();
    const wasmMatch = text.match(/["']\.\/assets\/((?:v-)?team-engine[\w.-]+\.wasm)["']/);
    const versionMatch = text.match(/["'](native-[a-z0-9-]+-v\d+)["']/i);
    if (!wasmMatch) throw new Error('WASM filename not found in Haneoka SDK');
    const wasmFilename = wasmMatch[1];
    const manifest: EngineManifest = {
      wasmFilename,
      wasmUrl: `${HANEOKA_ORIGIN}/tools/engine/${wasmFilename}`,
      fallbackWasmUrl: `${HANEOKA_ORIGIN}/tools/assets/${wasmFilename}`,
      modelVersion: versionMatch ? versionMatch[1] : wasmFilename,
      fetchedAt: Date.now(),
    };
    await idbSet('kv', 'engine-manifest', manifest);
    return manifest;
  } catch (err) {
    const cached = await idbGet<EngineManifest>('kv', 'engine-manifest');
    if (cached) return cached;
    throw err;
  }
}

export async function fetchWasmBytes(manifest: EngineManifest, signal?: AbortSignal): Promise<ArrayBuffer> {
  const cached = await idbGet<ArrayBuffer>('wasm', manifest.wasmFilename);
  if (cached && cached.byteLength > 100_000) {
    return cached;
  }
  let res = await fetch(manifest.wasmUrl, { credentials: 'omit', signal }).catch(() => null);
  if (!res || !res.ok) {
    res = await fetch(manifest.fallbackWasmUrl, { credentials: 'omit', signal });
  }
  if (!res.ok) throw new Error(`WASM download failed: HTTP ${res.status}`);
  const buf = await res.arrayBuffer();
  await idbSet('wasm', manifest.wasmFilename, buf);
  return buf;
}

export async function fetchCatalog(server: ServerId, signal?: AbortSignal): Promise<HaneokaCatalog> {
  const cacheKey = `catalog-${server}`;
  try {
    const res = await fetch(`${HANEOKA_ORIGIN}/api/v1/team-builder/${server}`, {
      credentials: 'omit',
      headers: {
        'X-Haneoka-Format': '8',
      },
      signal,
    });
    if (!res.ok) throw new Error(`Catalog HTTP ${res.status}`);
    const data = (await res.json()) as HaneokaCatalog;
    await idbSet('kv', cacheKey, data);
    return data;
  } catch (err) {
    const cached = await idbGet<HaneokaCatalog>('kv', cacheKey);
    if (cached) return cached;
    throw err;
  }
}

export async function fetchChartJson(
  catalog: HaneokaCatalog,
  song: SongRef,
  signal?: AbortSignal
): Promise<unknown> {
  const s = catalog.songs[String(song.songId)];
  const diff = s?.difficulty?.find((d) => Number(d.difficulty) === song.difficulty);
  if (!diff?.file) throw new Error(`Chart file missing for ${song.songId}:${song.difficulty}`);

  const cacheKey = `${catalog.identity.server}:${catalog.identity.releaseId}:${song.songId}:${song.difficulty}`;
  const cached = await idbGet<unknown>('charts', cacheKey);
  if (cached) return cached;

  const url = haneokaAssetUrl(diff.file);
  let res = await fetch(url, {
    credentials: 'omit',
    headers: { 'X-Haneoka-Data': 'gameplay' },
    signal,
  });
  if (
    res.status === 404 ||
    (res.ok &&
      res.headers.get('x-haneoka-release-id') &&
      res.headers.get('x-haneoka-release-id') !== catalog.identity.releaseId)
  ) {
    res = await fetch(url, {
      credentials: 'omit',
      cache: 'reload',
      headers: {
        'X-Haneoka-Data': 'retained',
        'X-Haneoka-Release': catalog.identity.releaseId,
      },
      signal,
    });
  }
  if (!res.ok) throw new Error(`Chart HTTP ${res.status} (${song.songId}:${song.difficulty})`);
  const buf = new Uint8Array(await res.arrayBuffer());
  let bytes = buf;
  if (buf[0] === 0x1f && buf[1] === 0x8b && typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  await idbSet('charts', cacheKey, parsed);
  return parsed;
}

/**
 * Extracts ONLY the active attribute (musicType) from Haneoka's current arena regulation.
 */
export function resolveActiveArena(catalog: HaneokaCatalog, server: ServerId, now = Date.now()): ActiveArenaInfo {
  const arena = catalog.arena?.[server];
  if (!arena) {
    return {
      seasonId: null,
      musicType: 99,
      regulationIdsByBand: {},
      activeMissionsByBand: {},
      nextChangeAt: null,
      isLiveSeason: false,
    };
  }
  const season = arena.seasons.find((s) => s.startAt <= now && now < s.endAt) ?? null;
  const regulationIdsByBand: Partial<Record<BandId, number>> = {};
  const activeMissionsByBand: Partial<Record<BandId, [number, number, number]>> = {};
  let detectedMusicType: number | null = null;
  const futureTimestamps: number[] = [];

  for (const lg of arena.leagues) {
    const bandId = lg.bandId as BandId;
    const regs = arena.regulations.filter((r) => r.leagueId === lg.id);
    const active: ArenaRegulation | undefined = season
      ? regs.filter((r) => r.startAt <= now && now < r.endAt).sort((a, b) => b.startAt - a.startAt)[0]
      : undefined;
    if (active) {
      regulationIdsByBand[bandId] = active.id;
      activeMissionsByBand[bandId] = [...active.missions] as [number, number, number];
      if (detectedMusicType === null) detectedMusicType = active.musicType;
      if (active.endAt > now) futureTimestamps.push(active.endAt);
    } else {
      const latest = regs.sort((a, b) => b.startAt - a.startAt)[0];
      if (latest && detectedMusicType === null) {
        detectedMusicType = latest.musicType;
      }
    }
  }

  return {
    seasonId: season?.id ?? null,
    musicType: detectedMusicType ?? 99,
    regulationIdsByBand,
    activeMissionsByBand,
    nextChangeAt: futureTimestamps.length ? Math.min(...futureTimestamps) : null,
    isLiveSeason: season !== null,
  };
}

/**
 * Fixed passive song pool: ALL released EXPERT (difficulty=3) charts for the given band.
 */
export function getBandExpertSongs(catalog: HaneokaCatalog, bandId: BandId): SongRef[] {
  const songs: SongRef[] = [];
  for (const [idStr, song] of Object.entries(catalog.songs)) {
    const bands = song.bandIds ?? [song.bandId];
    if (!bands.map(Number).includes(bandId)) continue;
    const expert = (song.difficulty ?? []).find((d) => Number(d.difficulty) === 3 && d.file);
    if (expert) {
      songs.push({ songId: Number(idStr), difficulty: 3 });
    }
  }
  songs.sort((a, b) => a.songId - b.songId);
  return songs;
}

/**
 * Build theoretical full-max box from catalog (for token-less preview or 'theoretical' scope).
 */
export function buildTheoreticalBox(catalog: HaneokaCatalog, server: ServerId): TeamDataSnapshot {
  const maxAwake = new Map<number, number>();
  for (const row of catalog.progression.memberCardAwake || []) {
    const g = Number(row.group);
    const v = Number(row.awakeCount);
    if (!maxAwake.has(g) || v > maxAwake.get(g)!) maxAwake.set(g, v);
  }
  const maxMemberRank = new Map<number, number>();
  for (const row of catalog.progression.memberCardRanks || []) {
    const g = Number(row.group);
    const v = Number(row.rank);
    if (!maxMemberRank.has(g) || v > maxMemberRank.get(g)!) maxMemberRank.set(g, v);
  }
  const mLim = new Map<string, number>();
  for (const row of catalog.progression.memberCardLevelLimits || []) {
    mLim.set(`${row.rarity}:${row.awakeCount}`, Number(row.limitLevel));
  }
  const maxSnapRank = new Map<number, number>();
  const sLim = new Map<string, number>();
  for (const row of catalog.progression.supportCardRanks || []) {
    const g = Number(row.group);
    const r = Number(row.rank);
    if (!maxSnapRank.has(g) || r > maxSnapRank.get(g)!) maxSnapRank.set(g, r);
    sLim.set(`${g}:${r}`, Number(row.limitLevel));
  }
  const skillMaxLv = (tbl: Record<string, { effects: unknown[] }> | undefined, id: number): number => {
    const effs = tbl?.[String(id)]?.effects || [];
    let mx = 1;
    for (const e of effs) {
      const lv = Array.isArray(e)
        ? Number(e[1] ?? 1)
        : Number((e as { level?: number; raw?: { _level?: number } }).level ?? (e as { raw?: { _level?: number } }).raw?._level ?? 1);
      if (lv > mx) mx = lv;
    }
    return mx;
  };

  const members: BoxMember[] = Object.values(catalog.members).map((m) => {
    const awake = maxAwake.get(m.trainingGroup) ?? 1;
    const level = (m.levelLimits ? Number(m.levelLimits[String(awake)]) : mLim.get(`${m.rarity}:${awake}`)) ?? 60;
    const rank = maxMemberRank.get(m.awakeningGroup) ?? 1;
    return {
      key: `m${m.id}`,
      cardId: m.id,
      level,
      awake,
      rank,
      liveSkillLevel: skillMaxLv(catalog.skills.live, m.liveSkillId),
      gekisoSkillLevel: skillMaxLv(catalog.skills.gekiso, m.gekisoSkillId),
    };
  });

  const snaps: BoxSnap[] = Object.values(catalog.snapshots).map((s) => {
    const rank = maxSnapRank.get(s.awakeningGroup) ?? 1;
    const level = sLim.get(`${s.awakeningGroup}:${rank}`) ?? 40;
    return {
      key: `s${s.id}`,
      cardId: s.id,
      level,
      rank,
    };
  });

  const charIds = Object.keys(catalog.characters || {});
  const player: PlayerBonuses = {
    characterRanks: Object.fromEntries(charIds.map((c) => [c, 30])),
    characterTotalRank: charIds.length * 30,
    bandItems: Object.fromEntries(Object.keys(catalog.bandItems || {}).map((k) => [k, 15])),
    vipRank: 16,
    characterMemory: {},
    musicMemory: {},
  };

  return {
    server,
    revision: 0,
    members,
    snaps,
    player,
    teams: [],
    fetchedAt: Date.now(),
  };
}

// ===== Official Haneoka API Token Bidirectional Sync =====
export async function pullTeamData(
  server: ServerId,
  token: string,
  signal?: AbortSignal
): Promise<TeamDataSnapshot> {
  const clean = token.trim();
  if (!clean) throw new Error('API 토큰을 입력해 주세요.');
  const res = await fetch(`${HANEOKA_ORIGIN}/api/v1/team-data/${server}`, {
    method: 'GET',
    credentials: 'omit',
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${clean}`,
    },
    signal,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errJson = await res.json();
      if (errJson?.error?.message) detail = `${errJson.error.code}: ${errJson.error.message}`;
    } catch {
      // ignore
    }
    throw new Error(`Haneoka 동기화 읽기 실패 (${detail})`);
  }
  const raw = await res.json();
  return {
    server,
    revision: Number(raw.revision ?? 0),
    members: Array.isArray(raw.members) ? raw.members : [],
    snaps: Array.isArray(raw.snaps) ? raw.snaps : [],
    player: {
      characterRanks: raw.player?.characterRanks ?? {},
      characterTotalRank: raw.player?.characterTotalRank ?? null,
      bandItems: raw.player?.bandItems ?? {},
      vipRank: raw.player?.vipRank ?? null,
      characterMemory: raw.player?.characterMemory ?? {},
      musicMemory: raw.player?.musicMemory ?? {},
    },
    teams: Array.isArray(raw.teams) ? raw.teams : [],
    fetchedAt: Date.now(),
  };
}

export async function pushTeamChanges(
  server: ServerId,
  token: string,
  changes: BoxChangeEntry[],
  signal?: AbortSignal
): Promise<{ revision: number; changed: number }> {
  const clean = token.trim();
  if (!clean) throw new Error('API 토큰이 없습니다.');
  if (!changes.length) return { revision: 0, changed: 0 };
  const res = await fetch(`${HANEOKA_ORIGIN}/api/v1/team-data/${server}`, {
    method: 'POST',
    credentials: 'omit',
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${clean}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ changes }),
    signal,
  });
  if (!res.ok) {
    let detail = `HTTP ${res.status}`;
    try {
      const errJson = await res.json();
      if (errJson?.error?.message) detail = `${errJson.error.code}: ${errJson.error.message}`;
    } catch {
      // ignore
    }
    throw new Error(`Haneoka 동기화 쓰기 실패 (${detail})`);
  }
  return (await res.json()) as { revision: number; changed: number };
}

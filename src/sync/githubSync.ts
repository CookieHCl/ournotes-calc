import { normalizeRuleSettings, makeRuleId } from '../haneoka/defaults';
import type {
  EngineHit,
  ParetoFrontierPoint,
  ParetoImprovementDetail,
  RuleGrowthAnalysis,
  RuleId,
  RuleResult,
  RuleSettings,
  ServerId,
} from '../types';
import { BAND_IDS, MISSION_ORDER } from '../types';

export interface GitHubSyncConfig {
  repo: string; // "owner/repo"
  token: string; // Fine-grained PAT with Contents: Read & Write on this single private repo
}

export interface CloudSyncPayload {
  schema: 'ournotes-calc-sync-v1';
  server: ServerId;
  updatedAt: number;
  ruleSettings: Record<RuleId, RuleSettings>;
  ruleSettingsUpdatedAt: Partial<Record<RuleId, number>>;
  results: Partial<Record<RuleId, RuleResult>>;
}

export type PullGitHubSyncResult =
  | { exists: false; sha: null; payload: null }
  | { exists: true; sha: string; payload: CloudSyncPayload };

export interface RepoVerifyResult {
  ok: boolean;
  fullName: string;
  isPrivate: boolean;
  defaultBranch: string;
  message: string;
}

const GH_API = 'https://api.github.com';

function ghHeaders(token: string, extra: Record<string, string> = {}): HeadersInit {
  return {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token.trim()}`,
    'X-GitHub-Api-Version': '2022-11-28',
    ...extra,
  };
}

export function normalizeRepoSlug(raw: string): string {
  const trimmed = raw
    .trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  const parts = trimmed.split('/').filter(Boolean);
  if (parts.length < 2) return '';
  return `${parts[0]}/${parts[1]}`;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const chunks: string[] = [];
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(chunks.join(''));
}

function base64ToUtf8(b64: string): string {
  const clean = b64.replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function syncFilePath(server: ServerId): string {
  return `sync-${server}.json`;
}

function compactHit(h: EngineHit, keepSlotPowers: boolean): EngineHit {
  const out: EngineHit = {
    song: h.song ?? null,
    members: h.members,
    snaps: h.snaps,
    power: h.power,
    key: h.key,
  };
  if (keepSlotPowers && Array.isArray(h.slotPowers)) {
    out.slotPowers = h.slotPowers;
  }
  if (h.score) {
    out.score = {
      mean: h.score.mean,
      ...(h.score.min !== undefined ? { min: h.score.min } : {}),
      ...(h.score.max !== undefined ? { max: h.score.max } : {}),
    };
  }
  return out;
}

function compactFrontierPoint(p: ParetoFrontierPoint): ParetoFrontierPoint {
  const out: ParetoFrontierPoint = {
    score: p.score,
    sectionMetric: p.sectionMetric,
    scoreLossPercent: p.scoreLossPercent,
  };
  if (p.label !== undefined) out.label = p.label;
  if (p.originDeckId !== undefined) out.originDeckId = p.originDeckId;
  // ParetoChart falls back `originLabel || label`, so omit when identical to `label`
  if (p.originLabel !== undefined && p.originLabel !== p.label) {
    out.originLabel = p.originLabel;
  }
  if (p.originScore !== undefined) out.originScore = p.originScore;
  if (p.originSectionMetric !== undefined) out.originSectionMetric = p.originSectionMetric;
  if (p.replacedKey) out.replacedKey = p.replacedKey;
  if (p.isNewOrImproved) out.isNewOrImproved = true;
  return out;
}

function compactImprovementDetail(d: ParetoImprovementDetail): ParetoImprovementDetail {
  const out: ParetoImprovementDetail = {
    kind: d.kind,
    score: d.score,
    sectionMetric: d.sectionMetric,
    scoreLossPercent: d.scoreLossPercent,
    scoreDelta: d.scoreDelta,
    scoreGainPercent: d.scoreGainPercent,
    sectionDelta: d.sectionDelta,
    sectionGainPercent: d.sectionGainPercent,
  };
  if (d.targetDeckId !== undefined) out.targetDeckId = d.targetDeckId;
  if (d.targetLabel !== undefined) out.targetLabel = d.targetLabel;
  if (d.replacedKey) out.replacedKey = d.replacedKey;
  return out;
}

function compactGrowthAnalysis(g: RuleGrowthAnalysis): RuleGrowthAnalysis {
  return {
    ...(g.justSnapCount !== undefined ? { justSnapCount: g.justSnapCount } : {}),
    perParetoDeck: g.perParetoDeck,
    virtualCeiling: g.virtualCeiling.map(compactFrontierPoint),
    potentialMembers: g.potentialMembers.map((pm) => ({
      ...pm,
      improvedFrontier: pm.improvedFrontier.map(compactFrontierPoint),
      improvements: pm.improvements.map(compactImprovementDetail),
    })),
    scannedUnmaxedCount: g.scannedUnmaxedCount,
    elapsedMs: g.elapsedMs,
  };
}

function getActiveJustSnapCountForSync(r: RuleResult): number | undefined {
  if (r.mission !== 'just') return undefined;
  const hasLayers = Boolean(r.sweepEntries?.some((e) => e.justSnapCount !== undefined));
  if (!hasLayers) return undefined;
  const sel = r.selectedDeck ?? null;
  if (sel) {
    const matchEntry = r.sweepEntries?.find((e) => e.id === sel.deckId);
    return (
      matchEntry?.justSnapCount ??
      sel.intent.justSnapCount ??
      sel.snapshot.justSnapCount ??
      r.justSnapTiers?.[0]?.snapCount
    );
  }
  const baseEntry = r.sweepEntries?.find((e) => e.kind === 'base');
  return baseEntry?.justSnapCount ?? r.justSnapTiers?.[0]?.snapCount;
}

function sanitizeRemoteResult(r: RuleResult): RuleResult {
  const sweepStatus =
    r.sweepStatus === 'running' ? (r.sweepEntries?.length ? 'done' : 'idle') : r.sweepStatus;
  const growthStatus =
    r.growthStatus === 'running' ? (r.growthAnalysis ? 'done' : 'idle') : r.growthStatus;
  if (sweepStatus === r.sweepStatus && growthStatus === r.growthStatus) return r;
  return {
    ...r,
    sweepStatus,
    sweepStageText: undefined,
    growthStatus,
    growthStageText: undefined,
  };
}

/**
 * Strips bulky internal WASM blobs, transient UI text, and redundant optional keys from results
 * while preserving 100% of numeric precision and UI-visible data.
 */
export function compactResultsForCloud(
  results: Partial<Record<RuleId, RuleResult>>
): Partial<Record<RuleId, RuleResult>> {
  const out: Partial<Record<RuleId, RuleResult>> = {};
  for (const [k, r] of Object.entries(results)) {
    if (!r || r.status !== 'done' || !r.hits?.length) continue;
    const item: RuleResult = {
      ruleId: r.ruleId,
      bandId: r.bandId,
      mission: r.mission,
      musicType: r.musicType,
      inputHash: r.inputHash,
      engineVersion: r.engineVersion,
      releaseId: r.releaseId,
      status: 'done',
      proven: r.proven,
      elapsedMs: r.elapsedMs,
      hits: r.hits.map((h, idx) => compactHit(h, idx === 0)),
      computedAt: r.computedAt,
    };
    if (r.stopReason !== undefined) item.stopReason = r.stopReason;
    if (r.battleRows?.length) item.battleRows = r.battleRows;
    if (r.appliedJustWindowMs !== undefined) item.appliedJustWindowMs = r.appliedJustWindowMs;
    if (r.justSnapTiers?.length) item.justSnapTiers = r.justSnapTiers;
    if (r.baseSectionMetric !== undefined) item.baseSectionMetric = r.baseSectionMetric;
    if (r.baseSectionMetrics !== undefined) item.baseSectionMetrics = r.baseSectionMetrics;
    if (r.sweepStatus !== undefined) {
      item.sweepStatus =
        r.sweepStatus === 'running' ? (r.sweepEntries?.length ? 'done' : 'idle') : r.sweepStatus;
    }
    if (r.sweepEntries?.length) {
      item.sweepEntries = r.sweepEntries.map((e) => {
        const { slotPowers: _ignored, ...rest } = e;
        return rest;
      });
    }
    if (r.sweepElapsedMs !== undefined) item.sweepElapsedMs = r.sweepElapsedMs;
    if (r.rankCutoffs !== undefined) item.rankCutoffs = r.rankCutoffs;
    if (r.growthStatus !== undefined) {
      item.growthStatus =
        r.growthStatus === 'running' ? (r.growthAnalysis ? 'done' : 'idle') : r.growthStatus;
    }
    if (r.growthAnalysis !== undefined) {
      item.growthAnalysis = compactGrowthAnalysis(r.growthAnalysis);
    }
    if (r.selectedDeck !== undefined) {
      if (r.selectedDeck) {
        const { slotPowers: _ignored, ...snapRest } = r.selectedDeck.snapshot;
        item.selectedDeck = {
          ...r.selectedDeck,
          snapshot: snapRest,
        };
      } else {
        item.selectedDeck = null;
      }
    }
    if (r.selectedDeckUpdatedAt !== undefined) {
      item.selectedDeckUpdatedAt = r.selectedDeckUpdatedAt;
    }
    if (r.selectionResolution !== undefined) {
      item.selectionResolution = r.selectionResolution;
    }
    if (r.diff !== undefined) item.diff = r.diff;
    out[k as RuleId] = item;
  }
  return out;
}

/**
 * Per-rule timestamp merge between local state and remote Private Repo payload.
 */
export function mergeCloudPayload(
  local: {
    server: ServerId;
    ruleSettings: Record<RuleId, RuleSettings>;
    ruleSettingsUpdatedAt: Partial<Record<RuleId, number>>;
    results: Partial<Record<RuleId, RuleResult>>;
  },
  remote: CloudSyncPayload
): {
  ruleSettings: Record<RuleId, RuleSettings>;
  ruleSettingsUpdatedAt: Partial<Record<RuleId, number>>;
  results: Partial<Record<RuleId, RuleResult>>;
  changedFromRemote: boolean;
} {
  const mergedSettings = { ...local.ruleSettings };
  const mergedTimes = { ...local.ruleSettingsUpdatedAt };
  const mergedResults = { ...local.results };
  let changedFromRemote = false;

  const hasRemoteTimesMap =
    remote.ruleSettingsUpdatedAt !== null &&
    typeof remote.ruleSettingsUpdatedAt === 'object';

  for (const bandId of BAND_IDS) {
    for (const m of MISSION_ORDER) {
      const rid = makeRuleId(bandId, m.key);
      const localT = local.ruleSettingsUpdatedAt[rid] ?? 0;
      // Only fall back to file-level updatedAt for legacy payloads lacking per-rule timestamps;
      // otherwise untouched remote rules have timestamp 0 so they never overwrite newer local edits.
      const remoteT = hasRemoteTimesMap
        ? (remote.ruleSettingsUpdatedAt[rid] ?? 0)
        : (remote.updatedAt ?? 0);
      if (remote.ruleSettings?.[rid] && remoteT > localT) {
        const normalized = normalizeRuleSettings(m.key, remote.ruleSettings[rid]);
        if (JSON.stringify(normalized) !== JSON.stringify(local.ruleSettings[rid])) {
          changedFromRemote = true;
        }
        mergedSettings[rid] = normalized;
        mergedTimes[rid] = remoteT;
      }

      const lRes = local.results[rid];
      const rRes = remote.results?.[rid];
      const localRuleActive = Boolean(
        lRes &&
          (lRes.status === 'running' ||
            lRes.status === 'queued' ||
            lRes.sweepStatus === 'running' ||
            lRes.growthStatus === 'running')
      );
      if (rRes && rRes.status === 'done' && !localRuleActive) {
        const cleanRemote = sanitizeRemoteResult(rRes);
        const lAt = lRes?.computedAt ?? 0;
        const rAt = cleanRemote.computedAt ?? 0;
        if (rAt > lAt) {
          mergedResults[rid] = cleanRemote;
          changedFromRemote = true;
        } else if (rAt === lAt && lRes) {
          let nextRes = lRes;
          let updated = false;
          const lSelAt = lRes.selectedDeckUpdatedAt ?? 0;
          const rSelAt = cleanRemote.selectedDeckUpdatedAt ?? 0;
          if (rSelAt > lSelAt) {
            nextRes = {
              ...nextRes,
              selectedDeck: cleanRemote.selectedDeck ?? null,
              selectedDeckUpdatedAt: rSelAt,
              selectionResolution: cleanRemote.selectionResolution ?? null,
            };
            const targetSnapAfterSel = getActiveJustSnapCountForSync(nextRes);
            if (
              targetSnapAfterSel !== undefined &&
              nextRes.growthAnalysis &&
              nextRes.growthAnalysis.justSnapCount !== targetSnapAfterSel
            ) {
              nextRes = {
                ...nextRes,
                growthStatus: 'idle',
                growthStageText: undefined,
                growthAnalysis: undefined,
              };
            }
            updated = true;
          }
          if (
            nextRes.diff &&
            cleanRemote.diff &&
            cleanRemote.diff.acknowledged &&
            !nextRes.diff.acknowledged
          ) {
            nextRes = { ...nextRes, diff: { ...nextRes.diff, acknowledged: true } };
            updated = true;
          }
          if (
            nextRes.selectionResolution?.needsReview &&
            cleanRemote.selectionResolution &&
            !cleanRemote.selectionResolution.needsReview
          ) {
            nextRes = {
              ...nextRes,
              selectionResolution: { ...nextRes.selectionResolution, needsReview: false },
              selectedDeck: nextRes.selectedDeck?.resolution
                ? {
                    ...nextRes.selectedDeck,
                    resolution: { ...nextRes.selectedDeck.resolution, needsReview: false },
                  }
                : nextRes.selectedDeck,
            };
            updated = true;
          }
          const targetSnap = getActiveJustSnapCountForSync(nextRes);
          const remoteGrowthMatches =
            targetSnap === undefined || cleanRemote.growthAnalysis?.justSnapCount === targetSnap;
          const localNeedsGrowth =
            nextRes.growthStatus !== 'done' ||
            !nextRes.growthAnalysis ||
            (targetSnap !== undefined && nextRes.growthAnalysis.justSnapCount !== targetSnap);
          if (
            cleanRemote.growthStatus === 'done' &&
            cleanRemote.growthAnalysis &&
            remoteGrowthMatches &&
            localNeedsGrowth
          ) {
            nextRes = {
              ...nextRes,
              growthStatus: 'done',
              growthStageText: undefined,
              growthAnalysis: cleanRemote.growthAnalysis,
            };
            updated = true;
          }
          if (updated) {
            mergedResults[rid] = nextRes;
            changedFromRemote = true;
          }
        }
      }
    }
  }

  return {
    ruleSettings: mergedSettings,
    ruleSettingsUpdatedAt: mergedTimes,
    results: mergedResults,
    changedFromRemote,
  };
}

export async function verifyGitHubRepo(
  config: GitHubSyncConfig,
  signal?: AbortSignal
): Promise<RepoVerifyResult> {
  const slug = normalizeRepoSlug(config.repo);
  if (!slug) throw new Error('저장소 형식이 올바르지 않습니다. (예: CookieHCl/ournotes-calc-data)');
  if (!config.token.trim()) throw new Error('GitHub 토큰을 입력해 주세요.');

  const res = await fetch(`${GH_API}/repos/${slug}`, {
    method: 'GET',
    cache: 'no-store',
    headers: ghHeaders(config.token),
    signal,
  });

  if (res.status === 401) throw new Error('GitHub 토큰이 유효하지 않거나 만료되었습니다 (401).');
  if (res.status === 403) throw new Error('저장소 접근 권한이 없습니다. Contents 권한을 확인해 주세요 (403).');
  if (res.status === 404) throw new Error(`저장소(${slug})를 찾을 수 없거나 토큰에 해당 저장소가 선택되지 않았습니다 (404).`);
  if (!res.ok) throw new Error(`GitHub API 오류 (HTTP ${res.status})`);

  const data = (await res.json()) as {
    full_name: string;
    private: boolean;
    default_branch: string;
  };
  return {
    ok: true,
    fullName: data.full_name,
    isPrivate: Boolean(data.private),
    defaultBranch: data.default_branch || 'main',
    message: data.private
      ? `Private 저장소 연결 확인 (${data.full_name})`
      : `주의: ${data.full_name}은 Public 저장소입니다! Private 저장소로 변경을 권장합니다.`,
  };
}

async function readGhError(res: Response): Promise<{
  detail: string;
  message: string;
  codes: string[];
}> {
  let detail = `HTTP ${res.status}`;
  let message = '';
  const codes: string[] = [];
  try {
    const err = (await res.json()) as {
      message?: string;
      errors?: Array<{ code?: string }>;
    };
    if (err?.message) {
      message = err.message;
      detail = `${res.status}: ${err.message}`;
    }
    if (Array.isArray(err?.errors)) {
      for (const e of err.errors) {
        if (typeof e?.code === 'string') codes.push(e.code);
      }
    }
  } catch {
    // ignore non-JSON error body
  }
  return { detail, message, codes };
}

async function fetchGitHubBlobText(
  token: string,
  slug: string,
  sha: string,
  path: string,
  signal?: AbortSignal
): Promise<string> {
  const blobRes = await fetch(`${GH_API}/repos/${slug}/git/blobs/${encodeURIComponent(sha)}`, {
    method: 'GET',
    cache: 'no-store',
    headers: ghHeaders(token),
    signal,
  });
  if (!blobRes.ok) {
    const { detail } = await readGhError(blobRes);
    throw new Error(`GitHub 대용량 동기화 파일(${path}) 읽기 실패 (${detail})`);
  }
  const blob = (await blobRes.json()) as { content?: string; encoding?: string };
  if (typeof blob.content !== 'string' || blob.content.trim().length === 0) {
    throw new Error(`GitHub 원격 파일(${path})의 본문을 읽을 수 없습니다.`);
  }
  return blob.encoding === 'utf-8' ? blob.content : base64ToUtf8(blob.content);
}

async function findRootFileSha(
  token: string,
  slug: string,
  path: string,
  signal?: AbortSignal
): Promise<string | null> {
  const dirRes = await fetch(`${GH_API}/repos/${slug}/contents`, {
    method: 'GET',
    cache: 'no-store',
    headers: ghHeaders(token),
    signal,
  });
  if (dirRes.status === 404) return null;
  if (!dirRes.ok) {
    const { detail } = await readGhError(dirRes);
    throw new Error(`GitHub 저장소 목록 읽기 실패 (${detail})`);
  }
  const items = (await dirRes.json()) as Array<{
    name?: string;
    path?: string;
    type?: string;
    sha?: string;
  }>;
  if (!Array.isArray(items)) return null;
  const hit = items.find((it) => it && it.type === 'file' && (it.path === path || it.name === path));
  return hit?.sha ?? null;
}

function parseSyncPayloadText(rawText: string, path: string): CloudSyncPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error(`원격 파일(${path})의 JSON 형식이 손상되었습니다.`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`원격 파일(${path})의 동기화 데이터 형식이 올바르지 않습니다.`);
  }
  return parsed as CloudSyncPayload;
}

export async function pullGitHubSync(
  config: GitHubSyncConfig,
  server: ServerId,
  signal?: AbortSignal
): Promise<PullGitHubSyncResult> {
  const slug = normalizeRepoSlug(config.repo);
  if (!slug || !config.token.trim()) {
    throw new Error('GitHub 저장소와 토큰을 먼저 입력해 주세요.');
  }
  const path = syncFilePath(server);
  const res = await fetch(`${GH_API}/repos/${slug}/contents/${path}`, {
    method: 'GET',
    cache: 'no-store',
    headers: ghHeaders(config.token),
    signal,
  });

  if (res.status === 404) {
    return { exists: false, sha: null, payload: null };
  }

  if (!res.ok) {
    const { detail, message, codes } = await readGhError(res);
    const isTooLarge =
      res.status === 403 && (codes.includes('too_large') || /too large/i.test(message));
    if (isTooLarge) {
      const sha = await findRootFileSha(config.token, slug, path, signal);
      if (!sha) {
        throw new Error(`GitHub 대용량 동기화 파일(${path})의 SHA를 찾을 수 없습니다.`);
      }
      const rawText = await fetchGitHubBlobText(config.token, slug, sha, path, signal);
      return { exists: true, sha, payload: parseSyncPayloadText(rawText, path) };
    }
    throw new Error(`GitHub 동기화 읽기 실패 (${detail})`);
  }

  const file = (await res.json()) as
    | {
        type?: string;
        sha?: string;
        size?: number;
        content?: string;
        encoding?: string;
      }
    | unknown[];

  if (Array.isArray(file) || !file || typeof file !== 'object' || (file.type && file.type !== 'file')) {
    throw new Error(`원격 경로(${path})가 올바른 파일 형식이 아닙니다.`);
  }
  if (!file.sha) {
    throw new Error(`원격 파일(${path})의 메타데이터(SHA)를 읽지 못했습니다.`);
  }

  let rawText: string;
  if (typeof file.content === 'string' && file.content.trim().length > 0) {
    rawText = file.encoding === 'utf-8' ? file.content : base64ToUtf8(file.content);
  } else if (file.size === 0) {
    throw new Error(`원격 파일(${path})이 비어 있습니다 (0 bytes).`);
  } else {
    // GitHub Contents API omits inline `content` (returns "" with encoding="none") for files > 1 MB.
    // Fall back to Git Blobs API (up to 100 MB, CORS-safe on api.github.com, needs Contents: Read).
    rawText = await fetchGitHubBlobText(config.token, slug, file.sha, path, signal);
  }

  return { exists: true, sha: file.sha, payload: parseSyncPayloadText(rawText, path) };
}

export async function pushGitHubSync(
  config: GitHubSyncConfig,
  payload: CloudSyncPayload,
  knownSha: string | null,
  signal?: AbortSignal,
  options?: { keepalive?: boolean }
): Promise<{
  sha: string;
  mergedPayload: CloudSyncPayload;
  remotePayload: CloudSyncPayload | null;
}> {
  const slug = normalizeRepoSlug(config.repo);
  if (!slug || !config.token.trim()) {
    throw new Error('GitHub 저장소와 토큰이 설정되지 않았습니다.');
  }
  const path = syncFilePath(payload.server);

  const attemptPut = async (
    currentPayload: CloudSyncPayload,
    sha: string | null,
    allowKeepalive = false
  ): Promise<{ ok: true; sha: string } | { ok: false; conflict: boolean; status: number; message: string }> => {
    const bodyObj: Record<string, unknown> = {
      message: `sync(${currentPayload.server}): arena 15-rule settings & results`,
      // Minified JSON cuts sync file size roughly in half vs pretty-printed JSON
      content: utf8ToBase64(JSON.stringify(currentPayload)),
    };
    if (sha) bodyObj.sha = sha;
    const bodyStr = JSON.stringify(bodyObj);
    // Browsers cap keepalive fetch bodies at 64 KiB; stay safely below that limit
    const useKeepalive = Boolean(allowKeepalive && bodyStr.length < 60_000);

    const res = await fetch(`${GH_API}/repos/${slug}/contents/${path}`, {
      method: 'PUT',
      cache: 'no-store',
      keepalive: useKeepalive,
      headers: ghHeaders(config.token, { 'Content-Type': 'application/json' }),
      body: bodyStr,
      signal,
    });

    if (res.ok) {
      const data = (await res.json()) as { content?: { sha?: string } };
      return { ok: true, sha: data.content?.sha ?? sha ?? '' };
    }
    const { detail } = await readGhError(res);
    return {
      ok: false,
      conflict: res.status === 409 || res.status === 422,
      status: res.status,
      message: detail,
    };
  };

  // If we don't know the remote SHA yet, fetch first so we merge rather than overwrite!
  let sha = knownSha;
  let workingPayload: CloudSyncPayload = {
    ...payload,
    results: compactResultsForCloud(payload.results),
  };
  let latestRemotePayload: CloudSyncPayload | null = null;
  if (!sha) {
    const remote = await pullGitHubSync(config, payload.server, signal);
    if (remote.exists) {
      sha = remote.sha;
      latestRemotePayload = remote.payload;
      const merged = mergeCloudPayload(workingPayload, remote.payload);
      workingPayload = {
        ...workingPayload,
        updatedAt: Date.now(),
        ruleSettings: merged.ruleSettings,
        ruleSettingsUpdatedAt: merged.ruleSettingsUpdatedAt,
        results: compactResultsForCloud(merged.results),
      };
    } else {
      sha = null;
    }
  }

  const MAX_CONFLICT_RETRIES = 3;
  for (let attempt = 0; attempt <= MAX_CONFLICT_RETRIES; attempt++) {
    const putRes = await attemptPut(
      workingPayload,
      sha,
      Boolean(options?.keepalive && attempt === 0 && sha !== null)
    );
    if (putRes.ok) {
      return {
        sha: putRes.sha,
        mergedPayload: workingPayload,
        remotePayload: latestRemotePayload,
      };
    }

    // On 409/422 (stale SHA from another device), re-pull, merge, and retry cleanly
    if (putRes.conflict && attempt < MAX_CONFLICT_RETRIES) {
      const remote = await pullGitHubSync(config, payload.server, signal);
      if (remote.exists) {
        sha = remote.sha;
        latestRemotePayload = remote.payload;
        const merged = mergeCloudPayload(workingPayload, remote.payload);
        workingPayload = {
          ...workingPayload,
          updatedAt: Date.now(),
          ruleSettings: merged.ruleSettings,
          ruleSettingsUpdatedAt: merged.ruleSettingsUpdatedAt,
          results: compactResultsForCloud(merged.results),
        };
      } else {
        sha = null;
      }
      continue;
    }

    throw new Error(`GitHub 동기화 저장 실패 (${putRes.message})`);
  }

  throw new Error('GitHub 동기화 저장 실패 (재시도 횟수 초과)');
}

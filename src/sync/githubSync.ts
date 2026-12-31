import { normalizeRuleSettings, makeRuleId } from '../haneoka/defaults';
import type { RuleId, RuleResult, RuleSettings, ServerId } from '../types';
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
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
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

/**
 * Strips bulky 120-order arrays from results before syncing so sync JSON stays ~15-25 KB.
 */
export function compactResultsForCloud(
  results: Partial<Record<RuleId, RuleResult>>
): Partial<Record<RuleId, RuleResult>> {
  const out: Partial<Record<RuleId, RuleResult>> = {};
  for (const [k, r] of Object.entries(results)) {
    if (!r || r.status !== 'done' || !r.hits?.length) continue;
    out[k as RuleId] = {
      ...r,
      stageText: undefined,
      sweepStageText: undefined,
      growthStageText: undefined,
      hits: r.hits.map((h) => ({
        ...h,
        score: h.score
          ? { mean: h.score.mean, min: h.score.min, max: h.score.max }
          : h.score,
      })),
      sweepEntries: r.sweepEntries
        ? r.sweepEntries.map((e) => ({
            ...e,
            slotPowers: undefined,
          }))
        : undefined,
      selectedDeck: r.selectedDeck
        ? {
            ...r.selectedDeck,
            snapshot: {
              ...r.selectedDeck.snapshot,
              slotPowers: undefined,
            },
          }
        : r.selectedDeck,
    };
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

  for (const bandId of BAND_IDS) {
    for (const m of MISSION_ORDER) {
      const rid = makeRuleId(bandId, m.key);
      const localT = local.ruleSettingsUpdatedAt[rid] ?? 0;
      const remoteT = remote.ruleSettingsUpdatedAt?.[rid] ?? remote.updatedAt ?? 0;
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
      if (rRes && rRes.status === 'done') {
        const lAt = lRes?.computedAt ?? 0;
        const rAt = rRes.computedAt ?? 0;
        if (rAt > lAt) {
          mergedResults[rid] = rRes;
          changedFromRemote = true;
        } else if (rAt === lAt && lRes) {
          let nextRes = lRes;
          let updated = false;
          const lSelAt = lRes.selectedDeckUpdatedAt ?? 0;
          const rSelAt = rRes.selectedDeckUpdatedAt ?? 0;
          if (rSelAt > lSelAt) {
            nextRes = {
              ...nextRes,
              selectedDeck: rRes.selectedDeck ?? null,
              selectedDeckUpdatedAt: rSelAt,
              selectionResolution: rRes.selectionResolution ?? null,
            };
            updated = true;
          }
          if (
            nextRes.diff &&
            rRes.diff &&
            rRes.diff.acknowledged &&
            !nextRes.diff.acknowledged
          ) {
            nextRes = { ...nextRes, diff: { ...nextRes.diff, acknowledged: true } };
            updated = true;
          }
          if (
            nextRes.selectionResolution?.needsReview &&
            rRes.selectionResolution &&
            !rRes.selectionResolution.needsReview
          ) {
            nextRes = {
              ...nextRes,
              selectionResolution: { ...nextRes.selectionResolution, needsReview: false },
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

export async function pullGitHubSync(
  config: GitHubSyncConfig,
  server: ServerId,
  signal?: AbortSignal
): Promise<{ exists: boolean; sha: string | null; payload: CloudSyncPayload | null }> {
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
    let detail = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as { message?: string };
      if (err?.message) detail = `${res.status}: ${err.message}`;
    } catch {
      // ignore
    }
    throw new Error(`GitHub 동기화 읽기 실패 (${detail})`);
  }

  const file = (await res.json()) as { sha: string; content?: string; encoding?: string };
  if (!file.content) {
    return { exists: true, sha: file.sha, payload: null };
  }
  const text = base64ToUtf8(file.content);
  const parsed = JSON.parse(text) as CloudSyncPayload;
  return { exists: true, sha: file.sha, payload: parsed };
}

export async function pushGitHubSync(
  config: GitHubSyncConfig,
  payload: CloudSyncPayload,
  knownSha: string | null,
  signal?: AbortSignal
): Promise<{ sha: string; mergedPayload: CloudSyncPayload }> {
  const slug = normalizeRepoSlug(config.repo);
  if (!slug || !config.token.trim()) {
    throw new Error('GitHub 저장소와 토큰이 설정되지 않았습니다.');
  }
  const path = syncFilePath(payload.server);

  const attemptPut = async (
    currentPayload: CloudSyncPayload,
    sha: string | null
  ): Promise<{ ok: true; sha: string } | { ok: false; conflict: boolean; status: number; message: string }> => {
    const bodyObj: Record<string, unknown> = {
      message: `sync(${currentPayload.server}): arena 15-rule settings & results`,
      content: utf8ToBase64(JSON.stringify(currentPayload, null, 2)),
    };
    if (sha) bodyObj.sha = sha;

    const res = await fetch(`${GH_API}/repos/${slug}/contents/${path}`, {
      method: 'PUT',
      cache: 'no-store',
      headers: ghHeaders(config.token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify(bodyObj),
      signal,
    });

    if (res.ok) {
      const data = (await res.json()) as { content?: { sha?: string } };
      return { ok: true, sha: data.content?.sha ?? sha ?? '' };
    }
    let msg = `HTTP ${res.status}`;
    try {
      const err = (await res.json()) as { message?: string };
      if (err?.message) msg = `${res.status}: ${err.message}`;
    } catch {
      // ignore
    }
    return {
      ok: false,
      conflict: res.status === 409 || res.status === 422,
      status: res.status,
      message: msg,
    };
  };

  // If we don't know the remote SHA yet, fetch first so we merge rather than overwrite!
  let sha = knownSha;
  let workingPayload = payload;
  if (!sha) {
    const remote = await pullGitHubSync(config, payload.server, signal);
    sha = remote.sha;
    if (remote.payload) {
      const merged = mergeCloudPayload(workingPayload, remote.payload);
      workingPayload = {
        ...workingPayload,
        updatedAt: Date.now(),
        ruleSettings: merged.ruleSettings,
        ruleSettingsUpdatedAt: merged.ruleSettingsUpdatedAt,
        results: compactResultsForCloud(merged.results),
      };
    }
  }

  const first = await attemptPut(workingPayload, sha);
  if (first.ok) {
    return { sha: first.sha, mergedPayload: workingPayload };
  }

  // On 409/422 (stale SHA from another device), re-pull, merge, and retry once cleanly!
  if (first.conflict) {
    const remote = await pullGitHubSync(config, payload.server, signal);
    if (remote.payload) {
      const merged = mergeCloudPayload(workingPayload, remote.payload);
      workingPayload = {
        ...workingPayload,
        updatedAt: Date.now(),
        ruleSettings: merged.ruleSettings,
        ruleSettingsUpdatedAt: merged.ruleSettingsUpdatedAt,
        results: compactResultsForCloud(merged.results),
      };
    }
    const retry = await attemptPut(workingPayload, remote.sha);
    if (retry.ok) {
      return { sha: retry.sha, mergedPayload: workingPayload };
    }
    throw new Error(`GitHub 동기화 저장 실패 (${retry.message})`);
  }

  throw new Error(`GitHub 동기화 저장 실패 (${first.message})`);
}

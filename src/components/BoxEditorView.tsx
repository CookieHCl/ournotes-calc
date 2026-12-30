import React, { useMemo, useState } from 'react';
import {
  CloudDownload,
  CloudUpload,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { haneokaAssetUrl, pickLocalized } from '../haneoka/api';
import { getJustWindowSnapCandidates } from '../haneoka/justSnaps';
import type { GitHubSyncConfig } from '../sync/githubSync';
import type {
  BandId,
  BoxChangeEntry,
  BoxMember,
  BoxSnap,
  HaneokaCatalog,
  ServerId,
  TeamDataSnapshot,
} from '../types';
import { BAND_IDS } from '../types';

interface BoxEditorViewProps {
  catalog: HaneokaCatalog;
  server: ServerId;
  token: string;
  onTokenChange: (next: string) => void;
  box: TeamDataSnapshot;
  isUsingTheoretical: boolean;
  syncStatus: string;
  syncBusy: boolean;
  pendingCount: number;
  onPullNow: () => void;
  onPushNow: () => void;
  onApplyBoxEdits: (
    updater: (prev: TeamDataSnapshot) => TeamDataSnapshot,
    changes: BoxChangeEntry[],
    affectedBand: BandId | 'all'
  ) => void;
  // Private GitHub Repo Cloud Sync props
  ghConfig: GitHubSyncConfig;
  onGhConfigChange: (patch: Partial<GitHubSyncConfig>) => void;
  ghStatus: string;
  ghBusy: boolean;
  ghVerifiedPrivate: boolean | null; // true=private ok, false=public warning, null=unverified
  onGhVerify: () => void;
  onGhPullNow: () => void;
  onGhPushNow: () => void;
}

export const BoxEditorView: React.FC<BoxEditorViewProps> = ({
  catalog,
  server,
  token,
  onTokenChange,
  box,
  isUsingTheoretical,
  syncStatus,
  syncBusy,
  pendingCount,
  onPullNow,
  onPushNow,
  onApplyBoxEdits,
  ghConfig,
  onGhConfigChange,
  ghStatus,
  ghBusy,
  ghVerifiedPrivate,
  onGhVerify,
  onGhPullNow,
  onGhPushNow,
}) => {
  const [subTab, setSubTab] = useState<'members' | 'snaps' | 'bonuses'>('members');
  const [showToken, setShowToken] = useState(false);
  const [showGhToken, setShowGhToken] = useState(false);
  const [query, setQuery] = useState('');
  const [bandFilter, setBandFilter] = useState<number>(0);
  const [ownedFilter, setOwnedFilter] = useState<'all' | 'owned' | 'unowned'>('all');
  const [justSnapOnly, setJustSnapOnly] = useState(false);

  const ownedMemberMap = useMemo(() => new Map(box.members.map((m) => [m.cardId, m])), [box.members]);
  const ownedSnapMap = useMemo(() => new Map(box.snaps.map((s) => [s.cardId, s])), [box.snaps]);

  // Identify all JUST-window snaps across catalog for helpful visual badges
  const allJustSnapIds = useMemo(() => {
    const fakeAll: BoxSnap[] = Object.values(catalog.snapshots).map((s) => ({
      key: `s${s.id}`,
      cardId: s.id,
      level: 40,
      rank: 5,
    }));
    const cands = getJustWindowSnapCandidates(catalog, 1, fakeAll, 'max');
    return new Set(cands.map((c) => c.cardId));
  }, [catalog]);

  const filteredMembers = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.values(catalog.members)
      .filter((m) => {
        if (bandFilter > 0 && m.bandId !== bandFilter) return false;
        const owned = ownedMemberMap.has(m.id);
        if (ownedFilter === 'owned' && !owned) return false;
        if (ownedFilter === 'unowned' && owned) return false;
        if (q) {
          const allNames = (m.name || []).join(' ').toLowerCase();
          if (!allNames.includes(q) && !String(m.id).includes(q)) return false;
        }
        return true;
      })
      .sort((a, b) => Number(ownedMemberMap.has(b.id)) - Number(ownedMemberMap.has(a.id)) || b.rarity - a.rarity || b.id - a.id);
  }, [catalog.members, bandFilter, ownedFilter, query, ownedMemberMap]);

  const filteredSnaps = useMemo(() => {
    const q = query.trim().toLowerCase();
    return Object.values(catalog.snapshots)
      .filter((s) => {
        if (justSnapOnly && !allJustSnapIds.has(s.id)) return false;
        const owned = ownedSnapMap.has(s.id);
        if (ownedFilter === 'owned' && !owned) return false;
        if (ownedFilter === 'unowned' && owned) return false;
        if (q) {
          const allNames = [...(s.name || []), ...(s.characterDescription || [])].join(' ').toLowerCase();
          if (!allNames.includes(q) && !String(s.id).includes(q)) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          Number(ownedSnapMap.has(b.id)) - Number(ownedSnapMap.has(a.id)) ||
          Number(allJustSnapIds.has(b.id)) - Number(allJustSnapIds.has(a.id)) ||
          b.rarity - a.rarity ||
          b.id - a.id
      );
  }, [catalog.snapshots, justSnapOnly, allJustSnapIds, ownedFilter, query, ownedSnapMap]);

  const toggleMemberOwned = (cardId: number, bandId: BandId) => {
    const existing = ownedMemberMap.get(cardId);
    if (existing) {
      onApplyBoxEdits(
        (prev) => ({ ...prev, members: prev.members.filter((m) => m.cardId !== cardId) }),
        [{ key: `m.${cardId}.own`, value: false }],
        bandId
      );
    } else {
      const created: BoxMember = {
        key: `m${cardId}`,
        cardId,
        level: null,
        awake: null,
        rank: null,
        liveSkillLevel: null,
        gekisoSkillLevel: null,
      };
      onApplyBoxEdits(
        (prev) => ({ ...prev, members: [...prev.members, created] }),
        [{ key: `m.${cardId}.own`, value: true }],
        bandId
      );
    }
  };

  const editMemberField = (
    cardId: number,
    bandId: BandId,
    field: keyof Omit<BoxMember, 'key' | 'cardId'>,
    haneokaKey: string,
    rawVal: string
  ) => {
    const clean = rawVal.trim() === '' ? null : Math.max(1, Math.floor(Number(rawVal) || 1));
    onApplyBoxEdits(
      (prev) => ({
        ...prev,
        members: prev.members.map((m) => (m.cardId === cardId ? { ...m, [field]: clean } : m)),
      }),
      [{ key: `m.${cardId}.${haneokaKey}`, value: clean }],
      bandId
    );
  };

  const toggleSnapOwned = (cardId: number) => {
    const existing = ownedSnapMap.get(cardId);
    if (existing) {
      onApplyBoxEdits(
        (prev) => ({ ...prev, snaps: prev.snaps.filter((s) => s.cardId !== cardId) }),
        [{ key: `s.${cardId}.own`, value: false }],
        'all'
      );
    } else {
      const created: BoxSnap = { key: `s${cardId}`, cardId, level: null, rank: null };
      onApplyBoxEdits(
        (prev) => ({ ...prev, snaps: [...prev.snaps, created] }),
        [{ key: `s.${cardId}.own`, value: true }],
        'all'
      );
    }
  };

  const editSnapField = (cardId: number, field: 'level' | 'rank', haneokaKey: string, rawVal: string) => {
    const clean = rawVal.trim() === '' ? null : Math.max(1, Math.floor(Number(rawVal) || 1));
    onApplyBoxEdits(
      (prev) => ({
        ...prev,
        snaps: prev.snaps.map((s) => (s.cardId === cardId ? { ...s, [field]: clean } : s)),
      }),
      [{ key: `s.${cardId}.${haneokaKey}`, value: clean }],
      'all'
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* Haneoka Bidirectional API Token Sync Panel */}
      <div className="settings-section">
        <div className="settings-section__title">
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <KeyRound size={15} color="#38bdf8" /> Haneoka API 토큰 양방향 상시 동기화 ({server.toUpperCase()})
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {box.revision > 0 && <span className="badge badge--ok tabular">Rev #{box.revision}</span>}
            {pendingCount > 0 && <span className="badge badge--changed">미전송 수정 {pendingCount}건</span>}
            {isUsingTheoretical && <span className="badge badge--muted">토큰 미연동 · 이론상 풀육성 미리보기</span>}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <div style={{ position: 'relative', flex: 1, minWidth: 260 }}>
            <input
              className="input tabular"
              type={showToken ? 'text' : 'password'}
              placeholder="hnk_... (Haneoka 계정 설정 → API 토큰에서 team:read + team:write 발급)"
              value={token}
              onChange={(e) => onTokenChange(e.target.value)}
              style={{ paddingRight: 36 }}
            />
            <button
              type="button"
              onClick={() => setShowToken((v) => !v)}
              style={{
                position: 'absolute',
                right: 6,
                top: '50%',
                transform: 'translateY(-50%)',
                border: 'none',
                background: 'transparent',
                cursor: 'pointer',
                color: 'var(--text-dim)',
              }}
              aria-label="토큰 표시 전환"
            >
              {showToken ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <button className="btn btn--primary btn--sm" disabled={!token.trim() || syncBusy} onClick={onPullNow}>
            <CloudDownload size={14} /> Haneoka에서 가져오기
          </button>
          <button className="btn btn--sm" disabled={!token.trim() || syncBusy || pendingCount === 0} onClick={onPushNow}>
            <CloudUpload size={14} /> 수정사항 바로 올리기
          </button>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, fontSize: 12, color: 'var(--text-dim)' }}>
          <span>
            {syncBusy && <RefreshCw size={12} className="spin" style={{ verticalAlign: -2, marginRight: 5 }} />}
            {syncStatus || '토큰을 입력하면 브라우저 로컬에만 저장되며, 탭 복귀 시 자동 Pull · 카드 수정 시 자동 Push(1.2초 디바운스) 됩니다.'}
          </span>
          <span className="tabular">
            보유 멤버 {box.members.length}장 · 보유 스냅 {box.snaps.length}장 · 저장 팀 {box.teams.length}개
          </span>
        </div>
      </div>

      {/* Private GitHub Repo Sync Panel (15-Rule Settings + Calculated Decks across PC <-> Phone) */}
      <div className="settings-section">
        <div className="settings-section__title">
          <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Lock size={15} color="#a855f7" /> PC ↔ 폰 클라우드 동기화 (Private GitHub 저장소 · 15규칙 설정 + 계산 덱)
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {ghVerifiedPrivate === true && (
              <span className="badge badge--ok">
                <ShieldCheck size={11} /> Private 확인됨
              </span>
            )}
            {ghVerifiedPrivate === false && (
              <span className="badge badge--danger">
                <ShieldAlert size={11} /> Public 저장소 경고
              </span>
            )}
            {!ghConfig.repo.trim() || !ghConfig.token.trim() ? (
              <span className="badge badge--muted">미연동 (로컬 저장만 사용 중)</span>
            ) : null}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <input
            className="input tabular"
            style={{ width: 260, flex: '0 1 260px' }}
            placeholder="owner/repo (예: CookieHCl/ournotes-calc-data)"
            value={ghConfig.repo}
            onChange={(e) => onGhConfigChange({ repo: e.target.value })}
          />
          <div style={{ position: 'relative', flex: 1, minWidth: 240 }}>
            <input
              className="input tabular"
              type={showGhToken ? 'text' : 'password'}
              placeholder="github_pat_... (Fine-grained PAT · 해당 Private 저장소 Contents Read/Write 권한만)"
              value={ghConfig.token}
              onChange={(e) => onGhConfigChange({ token: e.target.value })}
              style={{ paddingRight: 36 }}
            />
            <button
              type="button"
              onClick={() => setShowGhToken((v) => !v)}
              style={{
                position: 'absolute',
                right: 6,
                top: '50%',
                transform: 'translateY(-50%)',
                border: 'none',
                background: 'transparent',
                cursor: 'pointer',
                color: 'var(--text-dim)',
              }}
              aria-label="GitHub 토큰 표시 전환"
            >
              {showGhToken ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          </div>
          <button
            className="btn btn--sm"
            disabled={!ghConfig.repo.trim() || !ghConfig.token.trim() || ghBusy}
            onClick={onGhVerify}
          >
            연결 확인
          </button>
          <button
            className="btn btn--primary btn--sm"
            disabled={!ghConfig.repo.trim() || !ghConfig.token.trim() || ghBusy}
            onClick={onGhPullNow}
          >
            <CloudDownload size={14} /> 가져오기
          </button>
          <button
            className="btn btn--sm"
            disabled={!ghConfig.repo.trim() || !ghConfig.token.trim() || ghBusy}
            onClick={onGhPushNow}
          >
            <CloudUpload size={14} /> 지금 올리기
          </button>
        </div>

        <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8, fontSize: 12, color: 'var(--text-dim)' }}>
          <span>
            {ghBusy && <RefreshCw size={12} className="spin" style={{ verticalAlign: -2, marginRight: 5 }} />}
            {ghStatus ||
              '15개 규칙 세부 설정과 계산된 덱 결과(sync-intl.json)만 Private 저장소에 자동 동기화됩니다. 토큰 자체는 절대 업로드되지 않습니다.'}
          </span>
        </div>
      </div>

      {/* Sub-tabs & Filters */}
      <div className="control-ribbon">
        <div className="seg-group">
          <button
            type="button"
            className={`seg-btn ${subTab === 'members' ? 'seg-btn--active' : ''}`}
            onClick={() => setSubTab('members')}
          >
            멤버 카드 ({box.members.length})
          </button>
          <button
            type="button"
            className={`seg-btn ${subTab === 'snaps' ? 'seg-btn--active' : ''}`}
            onClick={() => setSubTab('snaps')}
          >
            스냅샷 ({box.snaps.length})
          </button>
          <button
            type="button"
            className={`seg-btn ${subTab === 'bonuses' ? 'seg-btn--active' : ''}`}
            onClick={() => setSubTab('bonuses')}
          >
            계정 보너스 (캐릭랭크/아이템/VIP)
          </button>
        </div>

        {subTab !== 'bonuses' && (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <div style={{ position: 'relative' }}>
              <Search size={14} style={{ position: 'absolute', left: 9, top: '50%', transform: 'translateY(-50%)', color: 'var(--text-muted)' }} />
              <input
                className="input"
                style={{ paddingLeft: 28, width: 190 }}
                placeholder="카드 이름 / ID 검색"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>

            {subTab === 'members' && (
              <select
                className="select"
                style={{ width: 150 }}
                value={bandFilter}
                onChange={(e) => setBandFilter(Number(e.target.value))}
              >
                <option value={0}>전체 5밴드</option>
                {BAND_IDS.map((bid) => (
                  <option key={bid} value={bid}>
                    {pickLocalized(catalog.bands[String(bid)]?.bandName, `Band ${bid}`)}
                  </option>
                ))}
              </select>
            )}

            {subTab === 'snaps' && (
              <button
                type="button"
                className={`btn btn--sm ${justSnapOnly ? 'btn--amber' : ''}`}
                onClick={() => setJustSnapOnly((v) => !v)}
              >
                <Sparkles size={13} /> JUST 판정 범위 스냅만
              </button>
            )}

            <select
              className="select"
              style={{ width: 115 }}
              value={ownedFilter}
              onChange={(e) => setOwnedFilter(e.target.value as 'all' | 'owned' | 'unowned')}
            >
              <option value="all">전체</option>
              <option value="owned">보유만</option>
              <option value="unowned">미보유만</option>
            </select>
          </div>
        )}
      </div>

      {/* Members Grid */}
      {subTab === 'members' && (
        <div className="box-grid">
          {filteredMembers.map((card) => {
            const owned = ownedMemberMap.get(card.id);
            const band = catalog.bands[String(card.bandId)];
            return (
              <div key={card.id} className={`box-card-item ${owned ? '' : 'box-card-item--unowned'}`}>
                <div className="box-card-item__head">
                  <img className="box-card-item__img" src={haneokaAssetUrl(card.image)} alt="" loading="lazy" />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {pickLocalized(card.name, `m${card.id}`)}
                    </div>
                    <div style={{ fontSize: 11, color: 'var(--text-dim)' }}>
                      {band ? pickLocalized(band.bandName) : ''} · #{card.id}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={Boolean(owned)}
                    onChange={() => toggleMemberOwned(card.id, card.bandId as BandId)}
                    title="보유 여부"
                  />
                </div>
                {owned && (
                  <div className="box-card-item__inputs">
                    <label className="mini-input-group">
                      <span>레벨</span>
                      <input
                        className="tabular"
                        type="number"
                        min={1}
                        max={100}
                        value={owned.level ?? ''}
                        onChange={(e) => editMemberField(card.id, card.bandId as BandId, 'level', 'lvl', e.target.value)}
                      />
                    </label>
                    <label className="mini-input-group">
                      <span>특훈</span>
                      <input
                        className="tabular"
                        type="number"
                        min={1}
                        max={5}
                        value={owned.awake ?? ''}
                        onChange={(e) => editMemberField(card.id, card.bandId as BandId, 'awake', 'awk', e.target.value)}
                      />
                    </label>
                    <label className="mini-input-group">
                      <span>각성</span>
                      <input
                        className="tabular"
                        type="number"
                        min={1}
                        max={5}
                        value={owned.rank ?? ''}
                        onChange={(e) => editMemberField(card.id, card.bandId as BandId, 'rank', 'rnk', e.target.value)}
                      />
                    </label>
                    <label className="mini-input-group">
                      <span>라이브Sk</span>
                      <input
                        className="tabular"
                        type="number"
                        min={1}
                        max={5}
                        value={owned.liveSkillLevel ?? ''}
                        onChange={(e) => editMemberField(card.id, card.bandId as BandId, 'liveSkillLevel', 'sk', e.target.value)}
                      />
                    </label>
                    <label className="mini-input-group">
                      <span>격주Sk</span>
                      <input
                        className="tabular"
                        type="number"
                        min={1}
                        max={5}
                        value={owned.gekisoSkillLevel ?? ''}
                        onChange={(e) => editMemberField(card.id, card.bandId as BandId, 'gekisoSkillLevel', 'gsk', e.target.value)}
                      />
                    </label>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Snaps Grid */}
      {subTab === 'snaps' && (
        <div className="box-grid">
          {filteredSnaps.map((card) => {
            const owned = ownedSnapMap.get(card.id);
            const isJustSnap = allJustSnapIds.has(card.id);
            return (
              <div
                key={card.id}
                className={`box-card-item ${owned ? '' : 'box-card-item--unowned'}`}
                style={isJustSnap ? { borderColor: 'rgba(245, 158, 11, 0.35)' } : undefined}
              >
                <div className="box-card-item__head">
                  <img
                    className="box-card-item__img"
                    style={{ width: 58, height: 38 }}
                    src={haneokaAssetUrl(card.image)}
                    alt=""
                    loading="lazy"
                  />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ fontSize: 12.5, fontWeight: 700, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {pickLocalized(card.name, `s${card.id}`)}
                    </div>
                    <div style={{ display: 'flex', gap: 4, alignItems: 'center', marginTop: 2 }}>
                      <span style={{ fontSize: 11, color: 'var(--text-dim)' }}>#{card.id}</span>
                      {isJustSnap && (
                        <span className="badge badge--changed">
                          JUST 판정 {owned?.rank === 5 ? '(상시)' : ''}
                        </span>
                      )}
                    </div>
                  </div>
                  <input
                    type="checkbox"
                    checked={Boolean(owned)}
                    onChange={() => toggleSnapOwned(card.id)}
                    title="보유 여부"
                  />
                </div>
                {owned && (
                  <div className="box-card-item__inputs" style={{ gridTemplateColumns: 'repeat(2, 1fr)' }}>
                    <label className="mini-input-group">
                      <span>레벨</span>
                      <input
                        className="tabular"
                        type="number"
                        min={1}
                        max={100}
                        value={owned.level ?? ''}
                        onChange={(e) => editSnapField(card.id, 'level', 'lvl', e.target.value)}
                      />
                    </label>
                    <label className="mini-input-group">
                      <span>각성 (5 = 풀돌)</span>
                      <input
                        className="tabular"
                        type="number"
                        min={1}
                        max={5}
                        value={owned.rank ?? ''}
                        onChange={(e) => editSnapField(card.id, 'rank', 'rnk', e.target.value)}
                      />
                    </label>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Account Bonuses */}
      {subTab === 'bonuses' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="settings-section">
            <div className="settings-section__title">VIP 랭크 (T.G.W CARD)</div>
            <div style={{ maxWidth: 220 }}>
              <input
                className="input tabular"
                type="number"
                min={1}
                max={30}
                value={box.player.vipRank ?? 1}
                onChange={(e) => {
                  const val = Math.max(1, Math.floor(Number(e.target.value) || 1));
                  onApplyBoxEdits(
                    (prev) => ({ ...prev, player: { ...prev.player, vipRank: val } }),
                    [{ key: 'p.vip', value: val }],
                    'all'
                  );
                }}
              />
            </div>
          </div>

          <div className="settings-section">
            <div className="settings-section__title">밴드 아이템 레벨</div>
            <div className="box-grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(175px, 1fr))' }}>
              {Object.values(catalog.bandItems)
                .slice()
                .sort((a, b) => a.bandId - b.bandId || (a.displayOrder ?? 0) - (b.displayOrder ?? 0) || a.bandItemId - b.bandItemId)
                .map((bi) => {
                  const key = String(bi.bandItemId);
                  const val = box.player.bandItems[key] ?? 0;
                  return (
                    <label key={key} className="mini-input-group" style={{ background: 'var(--bg-inset)', padding: 8, borderRadius: 8 }}>
                      <span>{pickLocalized(bi.name, `아이템 #${bi.bandItemId}`)}</span>
                      <input
                        className="tabular"
                        type="number"
                        min={0}
                        max={100}
                        value={val}
                        onChange={(e) => {
                          const n = Math.max(0, Math.floor(Number(e.target.value) || 0));
                          onApplyBoxEdits(
                            (prev) => ({
                              ...prev,
                              player: {
                                ...prev.player,
                                bandItems: { ...prev.player.bandItems, [key]: n },
                              },
                            }),
                            [{ key: `bi.${bi.bandItemId}`, value: n }],
                            (bi.bandId as BandId) || 'all'
                          );
                        }}
                      />
                    </label>
                  );
                })}
            </div>
          </div>

          <div className="settings-section">
            <div className="settings-section__title">캐릭터 랭크</div>
            <div className="box-grid" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(175px, 1fr))' }}>
              {Object.entries(catalog.characters)
                .map(([mapKey, ch]) => ({
                  charId: Number(ch.characterId ?? ch.id ?? mapKey),
                  ch,
                }))
                .filter(({ charId, ch }) => charId < 1000 && Boolean(ch.faceImage || ch.thumbnailImage))
                .sort(
                  (a, b) =>
                    a.ch.bandId - b.ch.bandId ||
                    (a.ch.displayOrder ?? 0) - (b.ch.displayOrder ?? 0) ||
                    a.charId - b.charId
                )
                .map(({ charId, ch }) => {
                  const key = String(charId);
                  const val = box.player.characterRanks[key] ?? 1;
                  const label = pickLocalized(ch.characterName ?? ch.name, `캐릭터 #${charId}`);
                  return (
                    <label
                      key={key}
                      className="mini-input-group"
                      style={{
                        background: 'var(--bg-inset)',
                        padding: 8,
                        borderRadius: 8,
                        borderLeft: ch.colorCode ? `3px solid ${ch.colorCode}` : undefined,
                      }}
                    >
                      <span style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        {ch.faceImage && (
                          <img
                            src={haneokaAssetUrl(ch.faceImage)}
                            alt=""
                            loading="lazy"
                            style={{ width: 20, height: 20, borderRadius: '50%', objectFit: 'cover', flexShrink: 0 }}
                          />
                        )}
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {label}
                        </span>
                      </span>
                      <input
                        className="tabular"
                        type="number"
                        min={1}
                        max={200}
                        value={val}
                        onChange={(e) => {
                          const n = Math.max(1, Math.floor(Number(e.target.value) || 1));
                          onApplyBoxEdits(
                            (prev) => {
                              const nextRanks = { ...prev.player.characterRanks, [key]: n };
                              const total = Object.values(nextRanks).reduce((a, b) => a + b, 0);
                              return {
                                ...prev,
                                player: { ...prev.player, characterRanks: nextRanks, characterTotalRank: total },
                              };
                            },
                            [{ key: `cr.${charId}`, value: n }],
                            'all'
                          );
                        }}
                      />
                    </label>
                  );
                })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

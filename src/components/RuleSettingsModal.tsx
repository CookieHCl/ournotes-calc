import React, { useEffect, useMemo, useState } from 'react';
import { Copy, RotateCcw, X } from 'lucide-react';
import { buildTheoreticalBox, getBandExpertSongs, haneokaAssetUrl, pickLocalized } from '../haneoka/api';
import { createDefaultRuleSettings, getDefaultSweepMaxLossPercent, normalizeSweepMaxLossPercent } from '../haneoka/defaults';
import { clampRuleMissionSettings, computeRuleMissionCaps } from '../haneoka/gekisoSweep';
import { getSteadyJustSnapTiers } from '../haneoka/justSnaps';
import type {
  BandId,
  HaneokaCatalog,
  MissionKey,
  RuleSettings,
  ServerId,
  TeamDataSnapshot,
} from '../types';
import { MISSION_ORDER, getRarityRank } from '../types';

interface RuleSettingsModalProps {
  catalog: HaneokaCatalog;
  server: ServerId;
  bandId: BandId;
  mission: MissionKey;
  settings: RuleSettings;
  box: TeamDataSnapshot;
  isRuleRunning?: boolean;
  onSave: (next: RuleSettings, runNow: boolean) => void;
  onCopyToSameMission: (next: RuleSettings) => void;
  onClose: () => void;
}

export const RuleSettingsModal: React.FC<RuleSettingsModalProps> = ({
  catalog,
  server,
  bandId,
  mission,
  settings,
  box,
  isRuleRunning = false,
  onSave,
  onCopyToSameMission,
  onClose,
}) => {
  const [draft, setDraft] = useState<RuleSettings>(() => {
    const cloned = structuredClone(settings);
    const initBox = cloned.scope === 'theoretical' ? buildTheoreticalBox(catalog, server) : box;
    const initBandMembers = initBox.members.filter(
      (m) => catalog.members[String(m.cardId)]?.bandId === bandId
    );
    return clampRuleMissionSettings(catalog, mission, initBandMembers, cloned);
  });
  const [bindMember, setBindMember] = useState('');
  const [bindSnap, setBindSnap] = useState('');
  const [rawSkillRoles, setRawSkillRoles] = useState(() =>
    settings.skillRoles ? JSON.stringify(settings.skillRoles, null, 2) : ''
  );
  const [skillRolesErr, setSkillRolesErr] = useState('');
  const defaultMaxLoss = useMemo(() => getDefaultSweepMaxLossPercent(mission), [mission]);
  const [maxLossText, setMaxLossText] = useState(() => {
    const v = settings.sweepSectionMaxLossPercent ?? getDefaultSweepMaxLossPercent(mission);
    return v > 0 ? String(v) : '';
  });

  const parseMaxLossText = (text: string): number => {
    const trimmed = text.trim();
    if (!trimmed) return 0;
    return normalizeSweepMaxLossPercent(Number(trimmed), 0);
  };

  const band = catalog.bands[String(bandId)];
  const bandName = band ? pickLocalized(band.bandName, `Band ${bandId}`) : `Band ${bandId}`;
  const missionMeta = MISSION_ORDER.find((m) => m.key === mission)!;
  const songCount = useMemo(() => getBandExpertSongs(catalog, bandId).length, [catalog, bandId]);

  const effectiveBox = useMemo(
    () => (draft.scope === 'theoretical' ? buildTheoreticalBox(catalog, server) : box),
    [catalog, server, draft.scope, box]
  );

  const effectiveBandBoxMembers = useMemo(
    () => effectiveBox.members.filter((m) => catalog.members[String(m.cardId)]?.bandId === bandId),
    [effectiveBox.members, catalog.members, bandId]
  );

  const bandMembers = useMemo(
    () =>
      effectiveBandBoxMembers
        .map((m) => ({
          ...m,
          card: catalog.members[String(m.cardId)],
        }))
        .sort((a, b) => getRarityRank(b.card?.rarity) - getRarityRank(a.card?.rarity) || a.cardId - b.cardId),
    [effectiveBandBoxMembers, catalog.members]
  );

  const missionCaps = useMemo(
    () => computeRuleMissionCaps(catalog, mission, effectiveBandBoxMembers, draft),
    [catalog, mission, effectiveBandBoxMembers, draft]
  );

  useEffect(() => {
    setDraft((prev) => clampRuleMissionSettings(catalog, mission, effectiveBandBoxMembers, prev));
  }, [
    catalog,
    mission,
    effectiveBandBoxMembers,
    draft.leader,
    draft.requiredMembers,
    draft.excludedMembers,
    draft.bindings,
    draft.scope,
    draft.unknownPolicy,
  ]);

  const availableSnaps = useMemo(
    () =>
      effectiveBox.snaps
        .map((s) => ({
          ...s,
          card: catalog.snapshots[String(s.cardId)],
        }))
        .sort((a, b) => getRarityRank(b.card?.rarity) - getRarityRank(a.card?.rarity) || a.cardId - b.cardId),
    [effectiveBox.snaps, catalog.snapshots]
  );

  const steadyJustTiers = useMemo(
    () =>
      mission === 'just'
        ? getSteadyJustSnapTiers(catalog, bandId, effectiveBox.snaps, draft)
        : [],
    [catalog, bandId, mission, effectiveBox.snaps, draft]
  );

  const justTierRangeText = useMemo(() => {
    if (mission !== 'just' || steadyJustTiers.length === 0) return '';
    const first = steadyJustTiers[0];
    const last = steadyJustTiers[steadyJustTiers.length - 1];
    if (first.snapCount === 0) return '상시 JUST 스냅 없음 (0장 폴백)';
    return first.snapCount === last.snapCount
      ? `상시 JUST 스냅 ${first.snapCount}장 고정`
      : `상시 JUST 스냅 ${first.snapCount}~${last.snapCount}장 자동 파레토`;
  }, [mission, steadyJustTiers]);

  const update = (patch: Partial<RuleSettings>) => setDraft((prev) => ({ ...prev, ...patch }));

  const toggleInList = (
    field: 'requiredMembers' | 'excludedMembers' | 'requiredSnaps' | 'excludedSnaps',
    key: string
  ) => {
    setDraft((prev) => {
      const cur = prev[field];
      const next = cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key];
      return { ...prev, [field]: next };
    });
  };

  const handleApply = (runNow: boolean) => {
    let parsedRoles: Record<string, unknown> | null = null;
    if (rawSkillRoles.trim()) {
      try {
        parsedRoles = JSON.parse(rawSkillRoles) as Record<string, unknown>;
      } catch {
        setSkillRolesErr('skillRoles JSON 형식이 올바르지 않습니다.');
        return;
      }
    }
    const parsedMaxLoss = parseMaxLossText(maxLossText);
    const clamped = clampRuleMissionSettings(catalog, mission, effectiveBandBoxMembers, {
      ...draft,
      skillRoles: parsedRoles,
      sweepSectionMaxLossPercent: parsedMaxLoss,
    });
    onSave(clamped, runNow);
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-title">
            {band?.icon && <img src={haneokaAssetUrl(band.icon)} alt="" className="band-icon" />}
            <span>{bandName}</span>
            <span className="badge badge--info" style={{ color: missionMeta.color }}>
              {missionMeta.label} 세부 규칙
            </span>
          </div>
          <button className="btn btn--icon" onClick={onClose} aria-label="닫기">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {/* Passive Fixed Settings Notice */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '9px 12px',
              borderRadius: 9,
              background: 'rgba(56, 189, 248, 0.08)',
              border: '1px solid rgba(56, 189, 248, 0.25)',
              fontSize: 12,
              color: '#bae6fd',
            }}
          >
            <span>
              <strong>패시브 고정:</strong> {bandName} EXPERT 전곡 ({songCount}곡) · 다곡 공용 덱 · 총점 최대화 (전구간 1위 기준) · All Perfect · 자동 샘플링 · 타임아웃 없음
              {justTierRangeText ? ` · ${justTierRangeText}` : ''}
              {mission === 'combo' ? ' · 시작 COMBO BONUS 제한 없음' : ''}
            </span>
            <span className="badge badge--muted">기본 고정</span>
          </div>

          {/* 1. Stage-2 Hybrid Automatic GEKISO Pareto Sweep Settings */}
          <div className="settings-section">
            <div className="settings-section__title">
              <span>1. 격주 확장 탐색 (파레토 비교)</span>
            </div>

            <div className="sweep-config-box">
              <label
                className="field-label"
                style={{ justifyContent: 'flex-start', cursor: 'pointer', color: '#e2e8f0' }}
              >
                <input
                  type="checkbox"
                  checked={draft.autoSweep}
                  onChange={(e) => update({ autoSweep: e.target.checked })}
                />
                2단계 자동 격주 확장 탐색 (하이브리드 B안 · 파레토 비교)
              </label>
              {draft.autoSweep && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  <div style={{ fontSize: 11.5, color: 'var(--text-dim)', lineHeight: 1.45 }}>
                    {mission === 'luck'
                      ? '1단계 최고점 덱 계산 직후 ① B안 (게이지+pt) 스윕(11003 제외) ② 다목적 후보(arenaCandidates) ③ 아래 최대 손실에서 실제 손실 바로 아래로 자동 점프(tighterLossProof)하는 구간최적 탐색을 병합해 파레토 최적 덱을 자동 생성합니다. (4→1 역전 불가 덱은 파레토 제외)'
                      : mission === 'just'
                          ? '0장(JUST +0% · ±2ms) 최고점 1위 덱을 별도 기준점으로 삼아 절대선(3→2·2→1·3→1·4→1)을 계산하고, 상시(풀돌 Rank 5) JUST 스냅 1장~보유 최대장수 각각에 대해 ① JUST 인원 스윕 ② 다목적 후보(arenaCandidates) ③ 구간최적(tighterLossProof)을 자동 탐색해 장수별 파레토를 생성합니다. (0장 1위 대비 4→1 역전 불가 덱은 파레토 제외)'
                          : `1단계 최고점 덱 계산 직후 ① ${missionMeta.label} 인원 +1명~최대명수 스윕 ② 다목적 후보(arenaCandidates) ③ 아래 최대 손실에서 실제 손실 바로 아래로 자동 점프(tighterLossProof)하는 구간최적 탐색을 병합해 파레토 최적 덱을 자동 생성합니다. (4→1 역전 불가 덱은 파레토 제외)`}
                  </div>
                  <div className="field">
                    <span className="field-label">
                      <span>구간최적(sections) 적응형 파레토 최대 손실 상한 (%, 0 또는 비우면 생략)</span>
                      <span className="tabular" style={{ color: '#7dd3fc' }}>
                        기본: {defaultMaxLoss}%
                      </span>
                    </span>
                    <input
                      className="input tabular"
                      type="number"
                      min={0}
                      max={95}
                      step={1}
                      placeholder={`비우면 구간최적 생략 (기본 ${defaultMaxLoss}%)`}
                      value={maxLossText}
                      onChange={(e) => setMaxLossText(e.target.value)}
                    />
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 2. Team Requirements (Mission-Specific Only + Real-Time Caps) */}
          <div className="settings-section">
            <div className="settings-section__title">
              <span>2. 팀 요구 조건</span>
              <span className="badge badge--info tabular">
                {mission === 'luck'
                  ? `LUCK 가능 ${missionCaps.eligibleCharCount}명 · 최대 합산 ${missionCaps.luck?.maxCombinedGP ?? 0}명`
                  : `가능 캐릭 ${missionCaps.eligibleCharCount}명 · 최대 ${missionCaps.maxCount}명`}
              </span>
            </div>

            {(mission === 'just' || mission === 'combo') && (() => {
              const missionIdx = mission === 'combo' ? 0 : 2;
              const currentVal = draft.minMissionMembers[missionIdx];
              return (
                <div className="mission-req-box">
                  <div className="field-label">
                    <span>{missionMeta.label} 격주 스킬 멤버 최소 인원</span>
                    <span
                      className="tabular"
                      style={{ color: missionCaps.maxCount > 0 ? '#7dd3fc' : 'var(--text-muted)' }}
                    >
                      가능 캐릭 {missionCaps.eligibleCharCount}명 · 최대 {missionCaps.maxCount}명
                    </span>
                  </div>

                  <div className="snap-stepper">
                    {[0, 1, 2, 3, 4, 5].map((n) => (
                      <button
                        key={n}
                        type="button"
                        disabled={n > missionCaps.maxCount}
                        className={`snap-step-btn ${currentVal === n ? 'snap-step-btn--active' : ''}`}
                        onClick={() =>
                          update({
                            minMissionMembers: mission === 'combo' ? [n, 0, 0] : [0, 0, n],
                          })
                        }
                      >
                        {n === 0 ? '제한 없음' : `${n}명 이상`}
                      </button>
                    ))}
                  </div>

                  <div className="mission-req-chars">
                    {missionCaps.eligibleCharNames.length > 0 ? (
                      <>
                        <span>
                          현재 조건 가능 캐릭 ({missionCaps.eligibleCharCount}명):{' '}
                          <strong style={{ color: '#e2e8f0' }}>
                            {missionCaps.eligibleCharNames.join(', ')}
                          </strong>
                        </span>
                        {missionCaps.maxCount < missionCaps.eligibleCharCount && (
                          <span style={{ color: '#fbbf24' }}>
                            {' '}· 고정된 비-{missionMeta.label} 멤버로 최대 {missionCaps.maxCount}명까지 선택 가능
                          </span>
                        )}
                      </>
                    ) : (
                      <span>현재 조건에서 사용 가능한 {missionMeta.label} 격주 스킬 멤버가 없습니다.</span>
                    )}
                  </div>
                </div>
              );
            })()}

            {mission === 'luck' && missionCaps.luck && (() => {
              const lk = missionCaps.luck;
              return (
                <div className="mission-req-box">
                  {/* LUCK Gauge UP (11001) */}
                  <div className="mission-req-group">
                    <div className="field-label">
                      <span>LUCK 게이지 UP 최소 인원</span>
                      <span
                        className="tabular"
                        style={{ color: lk.maxGauge > 0 ? '#7dd3fc' : 'var(--text-muted)' }}
                      >
                        가능 캐릭 {lk.availableGaugeChars}명 · 최대 {lk.maxGauge}명
                      </span>
                    </div>

                    <div className="snap-stepper">
                      {[0, 1, 2, 3, 4, 5].map((n) => (
                        <button
                          key={n}
                          type="button"
                          disabled={n > lk.maxGauge}
                          className={`snap-step-btn ${draft.minLuckGaugeMembers === n ? 'snap-step-btn--active' : ''}`}
                          onClick={() =>
                            update({ minLuckGaugeMembers: n, minMissionMembers: [0, 0, 0] })
                          }
                        >
                          {n === 0 ? '제한 없음' : `${n}명 이상`}
                        </button>
                      ))}
                    </div>

                    <div className="mission-req-chars">
                      {lk.gaugeCharNames.length > 0 ? (
                        <>
                          <span>
                            가능 캐릭 ({lk.availableGaugeChars}명):{' '}
                            <strong style={{ color: '#e2e8f0' }}>{lk.gaugeCharNames.join(', ')}</strong>
                          </span>
                          {lk.maxGauge < lk.availableGaugeChars && (
                            <span style={{ color: '#fbbf24' }}>
                              {draft.minLuckPtMembers > 0
                                ? ` · pt ${draft.minLuckPtMembers}명과 캐릭터 중복/슬롯 제한으로 최대 ${lk.maxGauge}명`
                                : ` · 고정 멤버 슬롯 제한으로 최대 ${lk.maxGauge}명`}
                            </span>
                          )}
                        </>
                      ) : (
                        <span>현재 조건에서 사용 가능한 LUCK 게이지 UP 멤버가 없습니다.</span>
                      )}
                    </div>
                  </div>

                  {/* LUCK Direct pt (11002) */}
                  <div className="mission-req-group mission-req-group--divider">
                    <div className="field-label">
                      <span>LUCK pt 직접 획득 최소 인원</span>
                      <span
                        className="tabular"
                        style={{ color: lk.maxPt > 0 ? '#f472b6' : 'var(--text-muted)' }}
                      >
                        가능 캐릭 {lk.availablePtChars}명 · 최대 {lk.maxPt}명
                      </span>
                    </div>

                    <div className="snap-stepper">
                      {[0, 1, 2, 3, 4, 5].map((n) => (
                        <button
                          key={n}
                          type="button"
                          disabled={n > lk.maxPt}
                          className={`snap-step-btn ${draft.minLuckPtMembers === n ? 'snap-step-btn--active' : ''}`}
                          onClick={() =>
                            update({ minLuckPtMembers: n, minMissionMembers: [0, 0, 0] })
                          }
                        >
                          {n === 0 ? '제한 없음' : `${n}명 이상`}
                        </button>
                      ))}
                    </div>

                    <div className="mission-req-chars">
                      {lk.ptCharNames.length > 0 ? (
                        <>
                          <span>
                            가능 캐릭 ({lk.availablePtChars}명):{' '}
                            <strong style={{ color: '#e2e8f0' }}>{lk.ptCharNames.join(', ')}</strong>
                          </span>
                          {lk.maxPt < lk.availablePtChars && (
                            <span style={{ color: '#fbbf24' }}>
                              {draft.minLuckGaugeMembers > 0
                                ? ` · 게이지 ${draft.minLuckGaugeMembers}명과 캐릭터 중복/슬롯 제한으로 최대 ${lk.maxPt}명`
                                : ` · 고정 멤버 슬롯 제한으로 최대 ${lk.maxPt}명`}
                            </span>
                          )}
                        </>
                      ) : (
                        <span>현재 조건에서 사용 가능한 LUCK pt 직접 획득 멤버가 없습니다.</span>
                      )}
                    </div>
                  </div>

                  <div className="mission-req-note">
                    1회성 LIFE보너스 게이지 스킬은 LUCK 인원 카운트에서 제외됩니다 (검색 풀에는 정상 포함 · 현재 가능 캐릭{' '}
                    <strong className="tabular">{lk.availableLifeGaugeChars}명</strong>
                    {lk.lifeGaugeCharNames.length > 0 ? `: ${lk.lifeGaugeCharNames.join(', ')}` : ''}).
                  </div>
                </div>
              );
            })()}
          </div>

          {/* 3. Card Constraints */}
          <div className="settings-section">
            <div className="settings-section__title">
              <span>3. 카드 제약 조건</span>
              <div className="seg-group">
                <button
                  type="button"
                  className={`seg-btn ${draft.scope === 'box' ? 'seg-btn--active' : ''}`}
                  onClick={() => update({ scope: 'box' })}
                >
                  내 카드함
                </button>
                <button
                  type="button"
                  className={`seg-btn ${draft.scope === 'theoretical' ? 'seg-btn--active' : ''}`}
                  onClick={() => update({ scope: 'theoretical' })}
                >
                  이론상 풀육성
                </button>
              </div>
            </div>

            <div className="field-grid">
              <div className="field">
                <span className="field-label">리더 고정</span>
                <select
                  className="select"
                  value={draft.leader ?? ''}
                  onChange={(e) => update({ leader: e.target.value || null })}
                >
                  <option value="">자동 (제한 없음)</option>
                  {bandMembers.map((m) => (
                    <option key={m.key} value={m.key}>
                      {m.card ? pickLocalized(m.card.name, m.key) : m.key}
                    </option>
                  ))}
                </select>
              </div>

              <div className="field">
                <span className="field-label">스냅 사용 여부</span>
                <label className="field-label" style={{ justifyContent: 'flex-start', paddingTop: 8, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={draft.noSnaps}
                    onChange={(e) => update({ noSnaps: e.target.checked })}
                  />
                  스냅 장착 안 함 (No Snaps)
                </label>
              </div>
            </div>

            {/* Required / Excluded Members */}
            <div className="field-grid">
              <div className="field">
                <span className="field-label">필수 멤버 ({draft.requiredMembers.length})</span>
                <select
                  className="select"
                  value=""
                  onChange={(e) => e.target.value && toggleInList('requiredMembers', e.target.value)}
                >
                  <option value="">+ 필수 멤버 추가</option>
                  {bandMembers
                    .filter((m) => !draft.requiredMembers.includes(m.key))
                    .map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.card ? pickLocalized(m.card.name, m.key) : m.key}
                      </option>
                    ))}
                </select>
                <div className="snap-chip-list">
                  {draft.requiredMembers.map((k) => {
                    const card = catalog.members[k.replace(/^m/, '')];
                    return (
                      <button
                        type="button"
                        key={k}
                        className="snap-chip"
                        onClick={() => toggleInList('requiredMembers', k)}
                      >
                        {card ? pickLocalized(card.name, k) : k} ×
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="field">
                <span className="field-label">제외 멤버 ({draft.excludedMembers.length})</span>
                <select
                  className="select"
                  value=""
                  onChange={(e) => e.target.value && toggleInList('excludedMembers', e.target.value)}
                >
                  <option value="">+ 제외 멤버 추가</option>
                  {bandMembers
                    .filter((m) => !draft.excludedMembers.includes(m.key))
                    .map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.card ? pickLocalized(m.card.name, m.key) : m.key}
                      </option>
                    ))}
                </select>
                <div className="snap-chip-list">
                  {draft.excludedMembers.map((k) => {
                    const card = catalog.members[k.replace(/^m/, '')];
                    return (
                      <button
                        type="button"
                        key={k}
                        className="snap-chip"
                        onClick={() => toggleInList('excludedMembers', k)}
                      >
                        {card ? pickLocalized(card.name, k) : k} ×
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Required / Excluded Snaps */}
            {!draft.noSnaps && (
              <div className="field-grid">
                <div className="field">
                  <span className="field-label">필수 스냅 ({draft.requiredSnaps.length})</span>
                  <select
                    className="select"
                    value=""
                    onChange={(e) => e.target.value && toggleInList('requiredSnaps', e.target.value)}
                  >
                    <option value="">+ 필수 스냅 추가</option>
                    {availableSnaps
                      .filter((s) => !draft.requiredSnaps.includes(s.key))
                      .map((s) => (
                        <option key={s.key} value={s.key}>
                          {s.card ? pickLocalized(s.card.name, s.key) : s.key}
                        </option>
                      ))}
                  </select>
                  <div className="snap-chip-list">
                    {draft.requiredSnaps.map((k) => {
                      const card = catalog.snapshots[k.replace(/^s/, '')];
                      return (
                        <button
                          type="button"
                          key={k}
                          className="snap-chip"
                          onClick={() => toggleInList('requiredSnaps', k)}
                        >
                          {card ? pickLocalized(card.name, k) : k} ×
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="field">
                  <span className="field-label">제외 스냅 ({draft.excludedSnaps.length})</span>
                  <select
                    className="select"
                    value=""
                    onChange={(e) => e.target.value && toggleInList('excludedSnaps', e.target.value)}
                  >
                    <option value="">+ 제외 스냅 추가</option>
                    {availableSnaps
                      .filter((s) => !draft.excludedSnaps.includes(s.key))
                      .map((s) => (
                        <option key={s.key} value={s.key}>
                          {s.card ? pickLocalized(s.card.name, s.key) : s.key}
                        </option>
                      ))}
                  </select>
                  <div className="snap-chip-list">
                    {draft.excludedSnaps.map((k) => {
                      const card = catalog.snapshots[k.replace(/^s/, '')];
                      return (
                        <button
                          type="button"
                          key={k}
                          className="snap-chip"
                          onClick={() => toggleInList('excludedSnaps', k)}
                        >
                          {card ? pickLocalized(card.name, k) : k} ×
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            {/* Member-Snap Bindings */}
            {!draft.noSnaps && (
              <div className="field">
                <span className="field-label">멤버-스냅 고정 바인딩 ({draft.bindings.length})</span>
                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                  <select
                    className="select"
                    style={{ flex: 1, minWidth: 150 }}
                    value={bindMember}
                    onChange={(e) => setBindMember(e.target.value)}
                  >
                    <option value="">멤버 선택</option>
                    {bandMembers.map((m) => (
                      <option key={m.key} value={m.key}>
                        {m.card ? pickLocalized(m.card.name, m.key) : m.key}
                      </option>
                    ))}
                  </select>
                  <select
                    className="select"
                    style={{ flex: 1, minWidth: 150 }}
                    value={bindSnap}
                    onChange={(e) => setBindSnap(e.target.value)}
                  >
                    <option value="">스냅 없음 (빈 슬롯 고정)</option>
                    {availableSnaps.map((s) => (
                      <option key={s.key} value={s.key}>
                        {s.card ? pickLocalized(s.card.name, s.key) : s.key}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn--sm"
                    disabled={!bindMember}
                    onClick={() => {
                      if (!bindMember) return;
                      const filtered = draft.bindings.filter(([m]) => m !== bindMember);
                      update({ bindings: [...filtered, [bindMember, bindSnap || null]] });
                      setBindMember('');
                      setBindSnap('');
                    }}
                  >
                    바인딩 추가
                  </button>
                </div>
                {draft.bindings.length > 0 && (
                  <div className="snap-chip-list">
                    {draft.bindings.map(([mKey, sKey]) => {
                      const mc = catalog.members[mKey.replace(/^m/, '')];
                      const sc = sKey ? catalog.snapshots[sKey.replace(/^s/, '')] : null;
                      return (
                        <button
                          key={mKey}
                          type="button"
                          className="snap-chip"
                          onClick={() => update({ bindings: draft.bindings.filter(([m]) => m !== mKey) })}
                        >
                          {mc ? pickLocalized(mc.name, mKey) : mKey} ↔{' '}
                          {sc ? pickLocalized(sc.name, sKey ?? '') : '스냅 없음'} ×
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* 4. Search Engine Options */}
          <div className="settings-section">
            <div className="settings-section__title">
              <span>4. 고급 검색 옵션</span>
            </div>
            <div className="field-grid">
              <div className="field">
                <span className="field-label">후보 덱 개수 k (1 = 최고속 증명)</span>
                <select
                  className="select tabular"
                  value={draft.k}
                  onChange={(e) => update({ k: Number(e.target.value) })}
                >
                  {[1, 2, 3, 5].map((k) => (
                    <option key={k} value={k}>
                      Top {k} {k === 1 ? '(추천 · 가장 빠름)' : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <span className="field-label">미확인 스탯 처리</span>
                <select
                  className="select"
                  value={draft.unknownPolicy}
                  onChange={(e) => update({ unknownPolicy: e.target.value as 'max' | 'min' })}
                >
                  <option value="min">최소치 가정 (min · 기본)</option>
                  <option value="max">최대치 가정 (max)</option>
                </select>
              </div>
            </div>

            <details>
              <summary style={{ fontSize: 12, color: 'var(--text-dim)', cursor: 'pointer' }}>
                고급: Haneoka `skillRoles` JSON 직접 입력 (선택)
              </summary>
              <textarea
                className="input tabular"
                rows={3}
                style={{ marginTop: 8, fontSize: 11.5 }}
                placeholder='비워두면 미사용 (예: {"combo": ...})'
                value={rawSkillRoles}
                onChange={(e) => {
                  setRawSkillRoles(e.target.value);
                  setSkillRolesErr('');
                }}
              />
              {skillRolesErr && <div style={{ fontSize: 11.5, color: 'var(--danger)' }}>{skillRolesErr}</div>}
            </details>
          </div>
        </div>

        <div className="modal-foot">
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => {
                const def = createDefaultRuleSettings(mission);
                setDraft(def);
                setRawSkillRoles('');
                setMaxLossText(def.sweepSectionMaxLossPercent > 0 ? String(def.sweepSectionMaxLossPercent) : '');
              }}
            >
              <RotateCcw size={13} /> 기본값
            </button>
            <button
              type="button"
              className="btn btn--sm"
              onClick={() => {
                const parsedMaxLoss = parseMaxLossText(maxLossText);
                const clamped = clampRuleMissionSettings(catalog, mission, effectiveBandBoxMembers, {
                  ...draft,
                  sweepSectionMaxLossPercent: parsedMaxLoss,
                });
                onCopyToSameMission(clamped);
                onClose();
              }}
              title="카드 고정/제외를 제외한 조건을 같은 미션 5개 밴드에 모두 복사"
            >
              <Copy size={13} /> {missionMeta.label} 5밴드 공통 복사
            </button>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn--sm" onClick={() => handleApply(false)}>
              저장만
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              title={
                isRuleRunning
                  ? '진행 중인 다른 규칙은 유지되며, 이 규칙의 기존 계산을 취소하고 1단계부터 다시 계산합니다'
                  : '진행 중인 다른 규칙 계산을 유지한 채 이 규칙을 대기열에 추가해 계산합니다'
              }
              onClick={() => handleApply(true)}
            >
              {isRuleRunning ? '저장 후 처음부터 다시 계산' : '저장 후 이 규칙 계산'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

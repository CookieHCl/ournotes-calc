import React from 'react';
import { Check, Crown, Swords, X } from 'lucide-react';
import { haneokaAssetUrl, pickLocalized } from '../haneoka/api';
import { getBaseJustMs } from '../haneoka/justSnaps';
import type { ChangeReason, HaneokaCatalog, RuleResult, RuleSettings } from '../types';
import { MISSION_ORDER } from '../types';
import { DeckStrip, DISPLAY_SLOT_ORDER } from './DeckStrip';

const SEAT_LABELS: Record<number, string> = {
  1: '좌 1',
  2: '좌 2',
  0: '리더 (중앙)',
  3: '우 1',
  4: '우 2',
};

interface RuleDetailModalProps {
  catalog: HaneokaCatalog;
  result: RuleResult;
  settings: RuleSettings;
  onClose: () => void;
  onAcknowledgeDiff: () => void;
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
  result,
  settings,
  onClose,
  onAcknowledgeDiff,
  onOpenSettings,
  onRecalculate,
}) => {
  const band = catalog.bands[String(result.bandId)];
  const bandName = band ? pickLocalized(band.bandName, `Band ${result.bandId}`) : `Band ${result.bandId}`;
  const missionMeta = MISSION_ORDER.find((m) => m.key === result.mission)!;
  const topHit = result.hits[0];
  const baseJustMs = getBaseJustMs(catalog);
  const diff = result.diff;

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
            {result.proven && <span className="badge badge--ok">최적 증명</span>}
            {diff?.changed && !diff.acknowledged && (
              <span className="badge badge--changed">
                덱 변경됨 ({REASON_LABELS[diff.reason]})
              </span>
            )}
          </div>
          <button className="btn btn--icon" onClick={onClose} aria-label="닫기">
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {/* Diff Comparison Section */}
          {diff?.changed && (
            <div className="settings-section" style={{ borderColor: 'rgba(245, 158, 11, 0.5)' }}>
              <div className="settings-section__title">
                <span style={{ color: '#fcd34d' }}>
                  변경 내역 비교 · 사유: {REASON_LABELS[diff.reason]}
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
                    <span>이전 덱</span>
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
                    <span style={{ color: '#fde68a' }}>새 덱</span>
                    <span className="tabular">
                      {fmtNum(topHit?.score?.mean ?? topHit?.key)}점{' '}
                      <strong className={diff.scoreDelta >= 0 ? 'rule-card__delta--pos' : 'rule-card__delta--neg'}>
                        ({diff.scoreDelta >= 0 ? '+' : ''}
                        {fmtNum(diff.scoreDelta)})
                      </strong>
                    </span>
                  </div>
                  {topHit && (
                    <DeckStrip
                      catalog={catalog}
                      members={topHit.members}
                      snaps={topHit.snaps}
                      diff={diff}
                      highlightDiff
                    />
                  )}
                </div>
              </div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 12 }}>
                {diff.leaderChanged && (
                  <span className="badge badge--changed">
                    리더 변경: {cardName(catalog, diff.previous.leader)} → {cardName(catalog, topHit?.members[0] ?? null)}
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

          {/* Top Deck Detailed Breakdown */}
          {topHit ? (
            <div className="settings-section">
              <div className="settings-section__title">
                <span>추천 1위 편성 상세</span>
                <span className="tabular" style={{ fontSize: 12, color: 'var(--text-dim)' }}>
                  평균 점수 {fmtNum(topHit.score?.mean ?? topHit.key)} · 종합력 {fmtNum(topHit.power)} · 계산{' '}
                  {(result.elapsedMs / 1000).toFixed(2)}s
                  {result.appliedJustWindowMs
                    ? ` · JUST ±${result.appliedJustWindowMs.toFixed(1)}ms (+${Math.round(
                        (result.appliedJustWindowMs / baseJustMs - 1) * 100
                      )}%)`
                    : ''}
                </span>
              </div>

              <div className="box-grid" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(165px, 1fr))' }}>
                {DISPLAY_SLOT_ORDER.filter((idx) => idx < topHit.members.length).map((idx) => {
                  const mKey = topHit.members[idx];
                  const mId = Number(mKey.replace(/^m/, ''));
                  const mCard = catalog.members[String(mId)];
                  const sKey = topHit.snaps[idx] ?? null;
                  const sId = sKey ? Number(sKey.replace(/^s/, '')) : null;
                  const sCard = sId !== null ? catalog.snapshots[String(sId)] : undefined;
                  const slotPower = topHit.slotPowers?.[idx];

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

          {/* Battle Simulation Matchup Table */}
          {settings.mode === 'battle' && result.battleRows && result.battleRows.length > 0 && (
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
          {result.hits.length > 1 && (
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

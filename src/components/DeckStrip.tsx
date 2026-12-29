import React from 'react';
import { haneokaAssetUrl, pickLocalized } from '../haneoka/api';
import type { DeckDiff, HaneokaCatalog } from '../types';

interface DeckStripProps {
  catalog: HaneokaCatalog;
  members: string[];
  snaps: (string | null)[];
  diff?: DeckDiff | null;
  highlightDiff?: boolean;
}

function parseCardId(key: string | null): number | null {
  if (!key) return null;
  const n = Number(key.replace(/^[ms]/, ''));
  return Number.isFinite(n) ? n : null;
}

// Haneoka & in-game physical formation display order: [slot1, slot2, LEADER(center), slot3, slot4]
export const DISPLAY_SLOT_ORDER = [1, 2, 0, 3, 4] as const;

export const DeckStrip: React.FC<DeckStripProps> = ({
  catalog,
  members,
  snaps,
  diff,
  highlightDiff = true,
}) => {
  const showDiff = Boolean(highlightDiff && diff?.changed && !diff.acknowledged);
  const changedMemberSlots = new Set(showDiff ? diff!.memberChanges.map((c) => c.slot) : []);
  const changedSnapSlots = new Set(showDiff ? diff!.snapChanges.map((c) => c.slot) : []);

  const order = DISPLAY_SLOT_ORDER.filter((idx) => idx < members.length);

  return (
    <div className="deck-strip">
      {order.map((slot) => {
        const mKey = members[slot];
        const mId = parseCardId(mKey);
        const mCard = mId !== null ? catalog.members[String(mId)] : undefined;
        const sKey = snaps[slot] ?? null;
        const sId = parseCardId(sKey);
        const sCard = sId !== null ? catalog.snapshots[String(sId)] : undefined;
        const isLeader = slot === 0;
        const mChanged = changedMemberSlots.has(slot);
        const sChanged = changedSnapSlots.has(slot);

        const mName = mCard ? pickLocalized(mCard.name, mKey) : mKey;
        const sName = sCard ? pickLocalized(sCard.name, sKey ?? '') : sKey ?? '없음';

        return (
          <div className="deck-slot" key={`${slot}-${mKey}`}>
            <div
              className={`card-thumb-wrap ${isLeader ? 'card-thumb-wrap--leader' : ''} ${
                mChanged ? 'card-thumb-wrap--changed' : ''
              }`}
              title={`${isLeader ? '[리더 · 중앙] ' : ''}${mName}${mChanged ? ' (변경됨)' : ''}`}
            >
              {mCard?.image ? (
                <img
                  className="card-thumb"
                  src={haneokaAssetUrl(mCard.image)}
                  alt={mName}
                  loading="lazy"
                />
              ) : (
                <div className="snap-empty">{mKey}</div>
              )}
              {isLeader && <span className="card-leader-tag">L</span>}
              {mChanged && <span className="card-changed-dot">NEW</span>}
            </div>
            <div
              className={`snap-thumb-wrap ${sChanged ? 'snap-thumb-wrap--changed' : ''}`}
              title={`스냅: ${sName}${sChanged ? ' (변경됨)' : ''}`}
            >
              {sCard?.image ? (
                <img
                  className="card-thumb"
                  src={haneokaAssetUrl(sCard.image)}
                  alt={sName}
                  loading="lazy"
                />
              ) : (
                <div className="snap-empty">—</div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
};

import React, { useMemo, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowUpNarrowWide,
  Check,
  CloudDownload,
  CloudUpload,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Minus,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import { haneokaAssetUrl, pickLocalized } from '../haneoka/api';
import { getJustWindowSnapCandidates } from '../haneoka/justSnaps';
import { buildProgressionLookup } from '../haneoka/progression';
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
import { BAND_IDS, MUSIC_TYPE_META, RARITY_META, getRarityLabel, getRarityRank } from '../types';

type MemberSortKey =
  | 'rarity'
  | 'id'
  | 'level'
  | 'awake'
  | 'rank'
  | 'liveSkill'
  | 'gekisoSkill'
  | 'statMax'
  | 'character'
  | 'name';

type SnapSortKey = 'rarity' | 'id' | 'level' | 'rank' | 'statMax' | 'name';
type SortDir = 'desc' | 'asc';

const MISSION_FILTER_META: Record<number, { label: string; color: string }> = {
  3: { label: 'JUST', color: '#f59e0b' },
  1: { label: 'COMBO', color: '#38bdf8' },
  2: { label: 'LUCK', color: '#a855f7' },
  4: { label: 'ALL', color: '#4ade80' },
};

interface NumberStepperProps {
  label?: string;
  headerPrefix?: React.ReactNode;
  value: number | null;
  min: number;
  max: number;
  hardMax?: number;
  allowEmpty?: boolean;
  showMaxButton?: boolean;
  showMaxSuffix?: boolean;
  maxTooltip?: string;
  warningText?: string;
  onChange: (next: number | null) => void;
  size?: 'card' | 'bonus' | 'lg';
  accentColor?: string;
  title?: string;
}

const NumberStepper: React.FC<NumberStepperProps> = ({
  label,
  headerPrefix,
  value,
  min,
  max,
  hardMax,
  allowEmpty = false,
  showMaxButton = false,
  showMaxSuffix = false,
  maxTooltip,
  warningText,
  onChange,
  size = 'card',
  accentColor,
  title,
}) => {
  const [draft, setDraft] = useState<string | null>(null);
  const displayStr = draft !== null ? draft : value === null ? '' : String(value);
  const upperClamp = Math.max(hardMax ?? max, max, value ?? 0);

  const isAtMin = value !== null && value <= min;
  const isAtMax = value !== null && value === max;
  const isPlusDisabled = value !== null && value >= max;
  const isOverSoftMax = value !== null && value > max;

  const commitNumber = (n: number) => {
    setDraft(null);
    onChange(n);
  };

  const handleDecrement = () => {
    if (value === null) {
      commitNumber(min);
      return;
    }
    const next = Math.max(min, value - 1);
    if (next !== value) commitNumber(next);
  };

  const handleIncrement = () => {
    if (value === null) {
      commitNumber(min === 0 && max >= 1 ? 1 : min);
      return;
    }
    if (value >= max) return;
    commitNumber(Math.min(max, value + 1));
  };

  const handleMax = () => {
    commitNumber(max);
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const raw = e.target.value;
    setDraft(raw);
    if (raw.trim() === '') {
      if (allowEmpty) onChange(null);
      return;
    }
    const parsed = Math.floor(Number(raw));
    if (!Number.isFinite(parsed)) return;
    if (parsed > upperClamp) {
      setDraft(String(upperClamp));
      onChange(upperClamp);
    } else if (parsed >= min) {
      onChange(parsed);
    }
  };

  const handleBlur = () => {
    if (draft !== null) {
      const trimmed = draft.trim();
      if (trimmed === '') {
        if (allowEmpty && value !== null) onChange(null);
      } else {
        const parsed = Math.floor(Number(trimmed));
        if (Number.isFinite(parsed)) {
          const clamped = Math.min(upperClamp, Math.max(min, parsed));
          if (clamped !== value) onChange(clamped);
        }
      }
    }
    setDraft(null);
  };

  return (
    <div
      className={`num-stepper num-stepper--${size} ${isOverSoftMax ? 'num-stepper--warn' : ''}`}
      style={accentColor ? { borderLeft: `3px solid ${accentColor}` } : undefined}
      title={title}
    >
      {(label || headerPrefix || showMaxButton) && (
        <div className="num-stepper__head">
          <span className="num-stepper__label">
            {headerPrefix}
            {label && <span className="num-stepper__label-text">{label}</span>}
            {showMaxSuffix && (
              <span className="num-stepper__cap tabular">/{max}</span>
            )}
          </span>
          <div className="num-stepper__head-right">
            {warningText && <span className="num-stepper__warn-tag">{warningText}</span>}
            {showMaxButton && (
              <button
                type="button"
                className={`num-stepper__max-btn ${isAtMax ? 'num-stepper__max-btn--active' : ''}`}
                onClick={handleMax}
                disabled={isAtMax}
                title={maxTooltip ?? `최대치(${max})로 설정`}
              >
                MAX
              </button>
            )}
          </div>
        </div>
      )}

      <div className="num-stepper__controls">
        <button
          type="button"
          className="num-stepper__step-btn"
          onClick={handleDecrement}
          disabled={isAtMin}
          aria-label={`${label ?? '값'} 감소`}
        >
          <Minus size={size === 'lg' ? 16 : 14} />
        </button>
        <input
          className="num-stepper__input tabular"
          type="number"
          inputMode="numeric"
          min={min}
          max={upperClamp}
          placeholder={allowEmpty ? '—' : String(min)}
          value={displayStr}
          onFocus={(e) => {
            setDraft(value === null ? '' : String(value));
            e.currentTarget.select();
          }}
          onChange={handleInputChange}
          onBlur={handleBlur}
          onWheel={(e) => e.currentTarget.blur()}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.currentTarget.blur();
            } else if (e.key === 'Escape') {
              setDraft(null);
              e.currentTarget.blur();
            }
          }}
        />
        <button
          type="button"
          className="num-stepper__step-btn"
          onClick={handleIncrement}
          disabled={isPlusDisabled}
          aria-label={`${label ?? '값'} 증가`}
        >
          <Plus size={size === 'lg' ? 16 : 14} />
        </button>
      </div>
    </div>
  );
};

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

  // Filters (shared & per-tab)
  const [query, setQuery] = useState('');
  const [bandFilter, setBandFilter] = useState<number>(0);
  const [charFilter, setCharFilter] = useState<number>(0);
  const [attrFilter, setAttrFilter] = useState<number>(0);
  const [rarityFilter, setRarityFilter] = useState<number>(0);
  const [missionFilter, setMissionFilter] = useState<number>(0);
  const [ownedFilter, setOwnedFilter] = useState<'all' | 'owned' | 'unowned'>('all');
  const [justSnapOnly, setJustSnapOnly] = useState(false);

  // Sort state (independent per tab)
  const [memberSortKey, setMemberSortKey] = useState<MemberSortKey>('rarity');
  const [memberSortDir, setMemberSortDir] = useState<SortDir>('desc');
  const [snapSortKey, setSnapSortKey] = useState<SnapSortKey>('rarity');
  const [snapSortDir, setSnapSortDir] = useState<SortDir>('desc');
  const [ownedFirst, setOwnedFirst] = useState(true);

  const ownedMemberMap = useMemo(() => new Map(box.members.map((m) => [m.cardId, m])), [box.members]);
  const ownedSnapMap = useMemo(() => new Map(box.snaps.map((s) => [s.cardId, s])), [box.snaps]);

  const progression = useMemo(() => buildProgressionLookup(catalog), [catalog]);

  // Playable characters ordered by band -> displayOrder -> id
  const playableCharacters = useMemo(() => {
    return Object.entries(catalog.characters)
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
      );
  }, [catalog.characters]);

  const charById = useMemo(
    () => new Map(playableCharacters.map((c) => [c.charId, c.ch])),
    [playableCharacters]
  );

  // Group characters by bandId (5 members per band -> 1 row per band)
  const characterBandGroups = useMemo(() => {
    const byBand = new Map<number, typeof playableCharacters>();
    for (const item of playableCharacters) {
      const bid = Number(item.ch.bandId ?? 0);
      const arr = byBand.get(bid) ?? [];
      arr.push(item);
      byBand.set(bid, arr);
    }
    const orderedIds: number[] = [...BAND_IDS.filter((id) => byBand.has(id))];
    for (const id of [...byBand.keys()].sort((a, b) => a - b)) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }
    return orderedIds.map((bandId) => ({
      bandId,
      band: catalog.bands[String(bandId)],
      characters: byBand.get(bandId)!,
    }));
  }, [playableCharacters, catalog.bands]);

  // Group band items by bandId (5 items per band -> 1 row per band)
  const bandItemGroups = useMemo(() => {
    const allItems = Object.values(catalog.bandItems)
      .slice()
      .sort(
        (a, b) =>
          a.bandId - b.bandId ||
          (a.displayOrder ?? 0) - (b.displayOrder ?? 0) ||
          a.bandItemId - b.bandItemId
      );
    const byBand = new Map<number, typeof allItems>();
    for (const item of allItems) {
      const bid = Number(item.bandId ?? 0);
      const arr = byBand.get(bid) ?? [];
      arr.push(item);
      byBand.set(bid, arr);
    }
    const orderedIds: number[] = [...BAND_IDS.filter((id) => byBand.has(id))];
    for (const id of [...byBand.keys()].sort((a, b) => a - b)) {
      if (!orderedIds.includes(id)) orderedIds.push(id);
    }
    return orderedIds.map((bandId) => ({
      bandId,
      band: catalog.bands[String(bandId)],
      items: byBand.get(bandId)!,
    }));
  }, [catalog.bandItems, catalog.bands]);

  // Total character rank across playable characters
  const totalCharacterRank = useMemo(
    () => playableCharacters.reduce((sum, { charId }) => sum + (box.player.characterRanks[String(charId)] ?? 1), 0),
    [playableCharacters, box.player.characterRanks]
  );

  // Distinct available filter values derived from catalog
  const memberRarities = useMemo(
    () =>
      [...new Set(Object.values(catalog.members).map((m) => m.rarity))].sort(
        (a, b) => getRarityRank(b) - getRarityRank(a) || b - a
      ),
    [catalog.members]
  );
  const snapRarities = useMemo(
    () =>
      [...new Set(Object.values(catalog.snapshots).map((s) => s.rarity))].sort(
        (a, b) => getRarityRank(b) - getRarityRank(a) || b - a
      ),
    [catalog.snapshots]
  );
  const memberAttributes = useMemo(
    () => [...new Set(Object.values(catalog.members).map((m) => m.attribute))].sort((a, b) => a - b),
    [catalog.members]
  );
  const snapAttributes = useMemo(
    () => [...new Set(Object.values(catalog.snapshots).map((s) => s.attribute))].sort((a, b) => a - b),
    [catalog.snapshots]
  );

  const filterableCharacters = useMemo(
    () =>
      bandFilter > 0
        ? playableCharacters.filter((c) => c.ch.bandId === bandFilter)
        : playableCharacters,
    [playableCharacters, bandFilter]
  );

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

  const totalMembersCount = useMemo(() => Object.keys(catalog.members).length, [catalog.members]);
  const totalSnapsCount = useMemo(() => Object.keys(catalog.snapshots).length, [catalog.snapshots]);

  const hasActiveFilter =
    query.trim() !== '' ||
    bandFilter !== 0 ||
    (subTab === 'members' && charFilter !== 0) ||
    attrFilter !== 0 ||
    rarityFilter !== 0 ||
    missionFilter !== 0 ||
    ownedFilter !== 'all' ||
    (subTab === 'snaps' && justSnapOnly);

  const resetFilters = () => {
    setQuery('');
    setBandFilter(0);
    setCharFilter(0);
    setAttrFilter(0);
    setRarityFilter(0);
    setMissionFilter(0);
    setOwnedFilter('all');
    setJustSnapOnly(false);
  };

  const handleSubTabChange = (nextTab: 'members' | 'snaps' | 'bonuses') => {
    setSubTab(nextTab);
    if (nextTab === 'members' && rarityFilter > 0 && !memberRarities.includes(rarityFilter)) {
      setRarityFilter(0);
    } else if (nextTab === 'snaps' && rarityFilter > 0 && !snapRarities.includes(rarityFilter)) {
      setRarityFilter(0);
    }
  };

  const handleBandFilterChange = (nextBand: number) => {
    setBandFilter(nextBand);
    if (nextBand > 0 && charFilter > 0) {
      const ch = charById.get(charFilter);
      if (ch && ch.bandId !== nextBand) setCharFilter(0);
    }
  };

  const handleMemberSortKeyChange = (next: MemberSortKey) => {
    setMemberSortKey(next);
    setMemberSortDir(next === 'name' || next === 'character' ? 'asc' : 'desc');
  };

  const handleSnapSortKeyChange = (next: SnapSortKey) => {
    setSnapSortKey(next);
    setSnapSortDir(next === 'name' ? 'asc' : 'desc');
  };

  const filteredMembers = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = Object.values(catalog.members).filter((m) => {
      if (bandFilter > 0 && m.bandId !== bandFilter) return false;
      if (charFilter > 0 && m.characterId !== charFilter) return false;
      if (attrFilter > 0 && m.attribute !== attrFilter) return false;
      if (rarityFilter > 0 && m.rarity !== rarityFilter) return false;
      if (missionFilter > 0 && progression.getMemberMissionType(m) !== missionFilter) return false;
      const owned = ownedMemberMap.has(m.id);
      if (ownedFilter === 'owned' && !owned) return false;
      if (ownedFilter === 'unowned' && owned) return false;
      if (q) {
        const ch = charById.get(m.characterId);
        const searchPool = [
          ...(m.name || []),
          ...(ch?.characterName || []),
          ...(ch?.name || []),
        ]
          .join(' ')
          .toLowerCase();
        if (!searchPool.includes(q) && !String(m.id).includes(q)) return false;
      }
      return true;
    });

    const dir = memberSortDir === 'asc' ? 1 : -1;
    const compareNullableNum = (va: number | null | undefined, vb: number | null | undefined) => {
      const hasA = typeof va === 'number';
      const hasB = typeof vb === 'number';
      if (hasA !== hasB) return hasA ? -1 : 1; // Always keep missing/unowned values at bottom
      if (!hasA || !hasB) return 0;
      return (va - vb) * dir;
    };

    const statTotal = (s: { performance: number; technique: number; visual: number }) =>
      (s?.performance ?? 0) + (s?.technique ?? 0) + (s?.visual ?? 0);

    return list.sort((a, b) => {
      const oa = ownedMemberMap.get(a.id);
      const ob = ownedMemberMap.get(b.id);
      if (ownedFirst && ownedFilter === 'all') {
        const ownDiff = Number(Boolean(ob)) - Number(Boolean(oa));
        if (ownDiff !== 0) return ownDiff;
      }

      let cmp = 0;
      switch (memberSortKey) {
        case 'id':
          cmp = (a.id - b.id) * dir;
          break;
        case 'rarity':
          cmp = (getRarityRank(a.rarity) - getRarityRank(b.rarity)) * dir;
          break;
        case 'level':
          cmp = compareNullableNum(oa?.level, ob?.level);
          break;
        case 'awake':
          cmp = compareNullableNum(oa?.awake, ob?.awake);
          break;
        case 'rank':
          cmp = compareNullableNum(oa?.rank, ob?.rank);
          break;
        case 'liveSkill':
          cmp = compareNullableNum(oa?.liveSkillLevel, ob?.liveSkillLevel);
          break;
        case 'gekisoSkill':
          cmp = compareNullableNum(oa?.gekisoSkillLevel, ob?.gekisoSkillLevel);
          break;
        case 'statMax':
          cmp = (statTotal(a.statMax) - statTotal(b.statMax)) * dir;
          break;
        case 'character': {
          const ca = charById.get(a.characterId);
          const cb = charById.get(b.characterId);
          cmp =
            ((a.bandId - b.bandId) ||
              ((ca?.displayOrder ?? 0) - (cb?.displayOrder ?? 0)) ||
              (a.characterId - b.characterId)) * dir;
          break;
        }
        case 'name': {
          const na = pickLocalized(a.name, `m${a.id}`);
          const nb = pickLocalized(b.name, `m${b.id}`);
          cmp = na.localeCompare(nb, 'ko') * dir;
          break;
        }
      }
      return cmp || getRarityRank(b.rarity) - getRarityRank(a.rarity) || b.id - a.id;
    });
  }, [
    catalog.members,
    bandFilter,
    charFilter,
    attrFilter,
    rarityFilter,
    missionFilter,
    ownedFilter,
    query,
    ownedMemberMap,
    charById,
    progression,
    memberSortKey,
    memberSortDir,
    ownedFirst,
  ]);

  const filteredSnaps = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = Object.values(catalog.snapshots).filter((s) => {
      if (justSnapOnly && !allJustSnapIds.has(s.id)) return false;
      if (bandFilter > 0 && !progression.getSnapBandIds(s).includes(bandFilter)) return false;
      if (attrFilter > 0 && s.attribute !== attrFilter) return false;
      if (rarityFilter > 0 && s.rarity !== rarityFilter) return false;
      if (missionFilter > 0 && !progression.getSnapMissionTypes(s).includes(missionFilter)) return false;
      const owned = ownedSnapMap.has(s.id);
      if (ownedFilter === 'owned' && !owned) return false;
      if (ownedFilter === 'unowned' && owned) return false;
      if (q) {
        const charNames = (s.characterIds || []).flatMap((cid) => {
          const ch = charById.get(cid);
          return [...(ch?.characterName || []), ...(ch?.name || [])];
        });
        const searchPool = [...(s.name || []), ...(s.characterDescription || []), ...charNames]
          .join(' ')
          .toLowerCase();
        if (!searchPool.includes(q) && !String(s.id).includes(q)) return false;
      }
      return true;
    });

    const dir = snapSortDir === 'asc' ? 1 : -1;
    const compareNullableNum = (va: number | null | undefined, vb: number | null | undefined) => {
      const hasA = typeof va === 'number';
      const hasB = typeof vb === 'number';
      if (hasA !== hasB) return hasA ? -1 : 1;
      if (!hasA || !hasB) return 0;
      return (va - vb) * dir;
    };
    const statTotal = (s: { performance: number; technique: number; visual: number }) =>
      (s?.performance ?? 0) + (s?.technique ?? 0) + (s?.visual ?? 0);

    return list.sort((a, b) => {
      const oa = ownedSnapMap.get(a.id);
      const ob = ownedSnapMap.get(b.id);
      if (ownedFirst && ownedFilter === 'all') {
        const ownDiff = Number(Boolean(ob)) - Number(Boolean(oa));
        if (ownDiff !== 0) return ownDiff;
      }

      let cmp = 0;
      switch (snapSortKey) {
        case 'id':
          cmp = (a.id - b.id) * dir;
          break;
        case 'rarity':
          cmp = (getRarityRank(a.rarity) - getRarityRank(b.rarity)) * dir;
          break;
        case 'level':
          cmp = compareNullableNum(oa?.level, ob?.level);
          break;
        case 'rank':
          cmp = compareNullableNum(oa?.rank, ob?.rank);
          break;
        case 'statMax':
          cmp = (statTotal(a.statMax) - statTotal(b.statMax)) * dir;
          break;
        case 'name': {
          const na = pickLocalized(a.name, `s${a.id}`);
          const nb = pickLocalized(b.name, `s${b.id}`);
          cmp = na.localeCompare(nb, 'ko') * dir;
          break;
        }
      }
      return cmp || getRarityRank(b.rarity) - getRarityRank(a.rarity) || b.id - a.id;
    });
  }, [
    catalog.snapshots,
    justSnapOnly,
    allJustSnapIds,
    bandFilter,
    attrFilter,
    rarityFilter,
    missionFilter,
    ownedFilter,
    query,
    ownedSnapMap,
    charById,
    progression,
    snapSortKey,
    snapSortDir,
    ownedFirst,
  ]);

  // ===== Box Mutation Handlers =====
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

  const setMemberFieldValue = (
    cardId: number,
    bandId: BandId,
    field: keyof Omit<BoxMember, 'key' | 'cardId'>,
    haneokaKey: string,
    nextVal: number | null
  ) => {
    onApplyBoxEdits(
      (prev) => ({
        ...prev,
        members: prev.members.map((m) => (m.cardId === cardId ? { ...m, [field]: nextVal } : m)),
      }),
      [{ key: `m.${cardId}.${haneokaKey}`, value: nextVal }],
      bandId
    );
  };

  const setMemberAllMax = (
    cardId: number,
    bandId: BandId,
    vals: { awake: number; level: number; rank: number; liveSkillLevel: number; gekisoSkillLevel: number }
  ) => {
    onApplyBoxEdits(
      (prev) => ({
        ...prev,
        members: prev.members.map((m) => (m.cardId === cardId ? { ...m, ...vals } : m)),
      }),
      [
        { key: `m.${cardId}.awk`, value: vals.awake },
        { key: `m.${cardId}.lvl`, value: vals.level },
        { key: `m.${cardId}.rnk`, value: vals.rank },
        { key: `m.${cardId}.sk`, value: vals.liveSkillLevel },
        { key: `m.${cardId}.gsk`, value: vals.gekisoSkillLevel },
      ],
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

  const setSnapFieldValue = (
    cardId: number,
    field: 'level' | 'rank',
    haneokaKey: string,
    nextVal: number | null
  ) => {
    onApplyBoxEdits(
      (prev) => ({
        ...prev,
        snaps: prev.snaps.map((s) => (s.cardId === cardId ? { ...s, [field]: nextVal } : s)),
      }),
      [{ key: `s.${cardId}.${haneokaKey}`, value: nextVal }],
      'all'
    );
  };

  const setSnapAllMax = (cardId: number, vals: { rank: number; level: number }) => {
    onApplyBoxEdits(
      (prev) => ({
        ...prev,
        snaps: prev.snaps.map((s) => (s.cardId === cardId ? { ...s, ...vals } : s)),
      }),
      [
        { key: `s.${cardId}.rnk`, value: vals.rank },
        { key: `s.${cardId}.lvl`, value: vals.level },
      ],
      'all'
    );
  };

  const setCharacterRankValue = (charId: number, nextVal: number) => {
    const key = String(charId);
    onApplyBoxEdits(
      (prev) => {
        const nextRanks = { ...prev.player.characterRanks, [key]: nextVal };
        const total = Object.values(nextRanks).reduce((a, b) => a + b, 0);
        return {
          ...prev,
          player: { ...prev.player, characterRanks: nextRanks, characterTotalRank: total },
        };
      },
      [{ key: `cr.${charId}`, value: nextVal }],
      'all'
    );
  };

  const setBandItemValue = (bandItemId: number, bandId: number, nextVal: number) => {
    const key = String(bandItemId);
    onApplyBoxEdits(
      (prev) => ({
        ...prev,
        player: {
          ...prev.player,
          bandItems: { ...prev.player.bandItems, [key]: nextVal },
        },
      }),
      [{ key: `bi.${bandItemId}`, value: nextVal }],
      (bandId >= 1 && bandId <= 5 ? (bandId as BandId) : 'all')
    );
  };

  const activeRarities = subTab === 'members' ? memberRarities : snapRarities;
  const activeAttributes = subTab === 'members' ? memberAttributes : snapAttributes;
  const currentSortDir = subTab === 'members' ? memberSortDir : snapSortDir;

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

      {/* Sub-tabs & Filter / Sort Toolbar */}
      <div className="box-toolbar">
        <div className="box-toolbar__top">
          <div className="seg-group">
            <button
              type="button"
              className={`seg-btn ${subTab === 'members' ? 'seg-btn--active' : ''}`}
              onClick={() => handleSubTabChange('members')}
            >
              멤버 카드 ({box.members.length})
            </button>
            <button
              type="button"
              className={`seg-btn ${subTab === 'snaps' ? 'seg-btn--active' : ''}`}
              onClick={() => handleSubTabChange('snaps')}
            >
              스냅 ({box.snaps.length})
            </button>
            <button
              type="button"
              className={`seg-btn ${subTab === 'bonuses' ? 'seg-btn--active' : ''}`}
              onClick={() => handleSubTabChange('bonuses')}
            >
              계정 보너스 (캐릭랭크/아이템/VIP)
            </button>
          </div>

          {subTab !== 'bonuses' && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className="badge badge--muted tabular">
                표시 {subTab === 'members' ? filteredMembers.length : filteredSnaps.length} /{' '}
                {subTab === 'members' ? totalMembersCount : totalSnapsCount}장
              </span>
              {hasActiveFilter && (
                <button type="button" className="btn btn--xs" onClick={resetFilters}>
                  <RotateCcw size={12} /> 필터 초기화
                </button>
              )}
            </div>
          )}
        </div>

        {subTab !== 'bonuses' && (
          <div className="box-toolbar__controls">
            {/* Filters */}
            <div className="box-filter-group">
              <div style={{ position: 'relative' }}>
                <Search
                  size={14}
                  style={{
                    position: 'absolute',
                    left: 9,
                    top: '50%',
                    transform: 'translateY(-50%)',
                    color: 'var(--text-muted)',
                  }}
                />
                <input
                  className="input box-filter-search"
                  style={{ paddingLeft: 28 }}
                  placeholder="카드 / 캐릭터 / ID 검색"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
              </div>

              <select
                className="select box-filter-select"
                value={bandFilter}
                onChange={(e) => handleBandFilterChange(Number(e.target.value))}
                aria-label="밴드 필터"
              >
                <option value={0}>전체 5밴드</option>
                {BAND_IDS.map((bid) => (
                  <option key={bid} value={bid}>
                    {pickLocalized(catalog.bands[String(bid)]?.bandName, `Band ${bid}`)}
                  </option>
                ))}
              </select>

              {subTab === 'members' && (
                <select
                  className="select box-filter-select"
                  value={charFilter}
                  onChange={(e) => setCharFilter(Number(e.target.value))}
                  aria-label="캐릭터 필터"
                >
                  <option value={0}>전체 캐릭터</option>
                  {filterableCharacters.map(({ charId, ch }) => (
                    <option key={charId} value={charId}>
                      {pickLocalized(ch.characterName ?? ch.name, `#${charId}`)}
                    </option>
                  ))}
                </select>
              )}

              <select
                className="select box-filter-select box-filter-select--sm"
                value={attrFilter}
                onChange={(e) => setAttrFilter(Number(e.target.value))}
                aria-label="속성 필터"
              >
                <option value={0}>전체 속성</option>
                {activeAttributes.map((attr) => (
                  <option key={attr} value={attr}>
                    {MUSIC_TYPE_META[attr]?.short ?? `속성 ${attr}`}
                  </option>
                ))}
              </select>

              <select
                className="select box-filter-select box-filter-select--sm"
                value={rarityFilter}
                onChange={(e) => setRarityFilter(Number(e.target.value))}
                aria-label="등급 필터"
              >
                <option value={0}>전체 등급</option>
                {activeRarities.map((r) => (
                  <option key={r} value={r}>
                    {getRarityLabel(r)}
                  </option>
                ))}
              </select>

              <select
                className="select box-filter-select box-filter-select--sm"
                value={missionFilter}
                onChange={(e) => setMissionFilter(Number(e.target.value))}
                aria-label="격주 타입 필터"
              >
                <option value={0}>전체 격주</option>
                <option value={3}>JUST</option>
                <option value={1}>COMBO</option>
                <option value={2}>LUCK</option>
                <option value={4}>ALL</option>
              </select>

              <select
                className="select box-filter-select box-filter-select--sm"
                value={ownedFilter}
                onChange={(e) => setOwnedFilter(e.target.value as 'all' | 'owned' | 'unowned')}
                aria-label="보유 여부 필터"
              >
                <option value="all">전체 보유</option>
                <option value="owned">보유만</option>
                <option value="unowned">미보유만</option>
              </select>

              {subTab === 'snaps' && (
                <button
                  type="button"
                  className={`btn btn--sm ${justSnapOnly ? 'btn--amber' : ''}`}
                  onClick={() => setJustSnapOnly((v) => !v)}
                >
                  <Sparkles size={13} /> JUST 판정 스냅만
                </button>
              )}
            </div>

            {/* Sort Controls */}
            <div className="box-sort-group">
              <span className="box-sort-label">정렬</span>
              {subTab === 'members' ? (
                <select
                  className="select box-filter-select"
                  value={memberSortKey}
                  onChange={(e) => handleMemberSortKeyChange(e.target.value as MemberSortKey)}
                  aria-label="멤버 카드 정렬 기준"
                >
                  <option value="rarity">등급순</option>
                  <option value="id">출시순 (ID)</option>
                  <option value="level">레벨순</option>
                  <option value="awake">특훈순</option>
                  <option value="rank">각성순</option>
                  <option value="liveSkill">라이브 스킬순</option>
                  <option value="gekisoSkill">격주 스킬순</option>
                  <option value="statMax">기본 종합력순</option>
                  <option value="character">밴드·캐릭터순</option>
                  <option value="name">이름순</option>
                </select>
              ) : (
                <select
                  className="select box-filter-select"
                  value={snapSortKey}
                  onChange={(e) => handleSnapSortKeyChange(e.target.value as SnapSortKey)}
                  aria-label="스냅 정렬 기준"
                >
                  <option value="rarity">등급순</option>
                  <option value="id">출시순 (ID)</option>
                  <option value="level">레벨순</option>
                  <option value="rank">각성순</option>
                  <option value="statMax">기본 종합력순</option>
                  <option value="name">이름순</option>
                </select>
              )}

              <button
                type="button"
                className="btn btn--sm"
                onClick={() =>
                  subTab === 'members'
                    ? setMemberSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
                    : setSnapSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))
                }
                title="정렬 방향 전환"
              >
                {currentSortDir === 'desc' ? (
                  <>
                    <ArrowDownWideNarrow size={14} /> 높은순
                  </>
                ) : (
                  <>
                    <ArrowUpNarrowWide size={14} /> 낮은순
                  </>
                )}
              </button>

              {ownedFilter === 'all' && (
                <button
                  type="button"
                  className={`btn btn--sm ${ownedFirst ? 'btn--active-toggle' : ''}`}
                  onClick={() => setOwnedFirst((v) => !v)}
                  title="보유한 카드를 항상 상단에 배치"
                >
                  <Check size={13} /> 보유 우선
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Members Grid */}
      {subTab === 'members' && (
        filteredMembers.length === 0 ? (
          <div className="empty-rule-body" style={{ minHeight: 140 }}>
            조건에 맞는 멤버 카드가 없습니다.
          </div>
        ) : (
          <div className="box-grid box-grid--cards">
            {filteredMembers.map((card) => {
              const owned = ownedMemberMap.get(card.id);
              const band = catalog.bands[String(card.bandId)];
              const ch = charById.get(card.characterId);
              const attrMeta = MUSIC_TYPE_META[card.attribute];
              const rarityMeta = RARITY_META[card.rarity];
              const missionType = progression.getMemberMissionType(card);
              const missionMeta = MISSION_FILTER_META[missionType];
              const bounds = progression.getMemberBounds(card);

              const levelMax = bounds.getLevelMaxForAwake(owned?.awake ?? null);
              const awakeLabelForTip =
                owned?.awake !== null && owned?.awake !== undefined
                  ? `특훈 ${owned.awake}`
                  : `특훈 미입력 (기본 ${bounds.minAwake})`;
              const isAllMax =
                Boolean(owned) &&
                owned!.awake === bounds.maxAwake &&
                owned!.level === bounds.maxLevelAtMaxAwake &&
                owned!.rank === bounds.maxRank &&
                owned!.liveSkillLevel === bounds.maxLiveSkill &&
                owned!.gekisoSkillLevel === bounds.maxGekisoSkill;

              return (
                <div key={card.id} className={`box-card-item ${owned ? '' : 'box-card-item--unowned'}`}>
                  <div className="box-card-item__head">
                    <img className="box-card-item__img box-card-item__img--lg" src={haneokaAssetUrl(card.image)} alt="" loading="lazy" />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="box-card-item__title" title={pickLocalized(card.name, `m${card.id}`)}>
                        {pickLocalized(card.name, `m${card.id}`)}
                      </div>
                      <div className="box-card-item__meta">
                        {attrMeta && (
                          <span
                            className="attr-mini-dot"
                            style={{ background: attrMeta.color }}
                            title={attrMeta.label}
                          />
                        )}
                        <span
                          className="box-rarity-tag tabular"
                          style={
                            rarityMeta
                              ? {
                                  color: rarityMeta.color,
                                  background: rarityMeta.bg,
                                  borderColor: rarityMeta.border,
                                }
                              : undefined
                          }
                        >
                          {getRarityLabel(card.rarity)}
                        </span>
                        {missionMeta && (
                          <span className="box-mission-tag" style={{ color: missionMeta.color }}>
                            {missionMeta.label}
                          </span>
                        )}
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {ch ? pickLocalized(ch.characterName ?? ch.name) : band ? pickLocalized(band.bandName) : ''} · #{card.id}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`own-toggle-btn ${owned ? 'own-toggle-btn--owned' : ''}`}
                      onClick={() => toggleMemberOwned(card.id, card.bandId as BandId)}
                      title={owned ? '보유 해제' : '보유로 추가'}
                    >
                      {owned ? (
                        <>
                          <Check size={13} /> 보유
                        </>
                      ) : (
                        <>
                          <Plus size={13} /> 미보유
                        </>
                      )}
                    </button>
                  </div>

                  {owned && (
                    <div className="box-card-item__inputs box-card-item__inputs--2col">
                      <NumberStepper
                        label="레벨"
                        value={owned.level}
                        min={1}
                        max={levelMax}
                        hardMax={bounds.maxLevelAtMaxAwake}
                        allowEmpty
                        showMaxButton
                        showMaxSuffix
                        maxTooltip={`${awakeLabelForTip} 기준 최대 Lv.${levelMax}로 설정`}
                        warningText={owned.level !== null && owned.level > levelMax ? '초과' : undefined}
                        onChange={(v) => setMemberFieldValue(card.id, card.bandId as BandId, 'level', 'lvl', v)}
                      />
                      <NumberStepper
                        label="특훈"
                        value={owned.awake}
                        min={bounds.minAwake}
                        max={bounds.maxAwake}
                        allowEmpty
                        showMaxButton
                        showMaxSuffix
                        maxTooltip={`특훈 최대치(${bounds.maxAwake})로 설정`}
                        onChange={(v) => setMemberFieldValue(card.id, card.bandId as BandId, 'awake', 'awk', v)}
                      />
                      <NumberStepper
                        label="각성"
                        value={owned.rank}
                        min={bounds.minRank}
                        max={bounds.maxRank}
                        allowEmpty
                        showMaxButton
                        showMaxSuffix
                        maxTooltip={`각성 최대치(${bounds.maxRank})로 설정`}
                        onChange={(v) => setMemberFieldValue(card.id, card.bandId as BandId, 'rank', 'rnk', v)}
                      />
                      <NumberStepper
                        label="라이브Sk"
                        value={owned.liveSkillLevel}
                        min={1}
                        max={bounds.maxLiveSkill}
                        allowEmpty
                        showMaxButton
                        showMaxSuffix
                        maxTooltip={`라이브 스킬 최대치(${bounds.maxLiveSkill})로 설정`}
                        onChange={(v) =>
                          setMemberFieldValue(card.id, card.bandId as BandId, 'liveSkillLevel', 'sk', v)
                        }
                      />
                      <NumberStepper
                        label="격주Sk"
                        value={owned.gekisoSkillLevel}
                        min={1}
                        max={bounds.maxGekisoSkill}
                        allowEmpty
                        showMaxButton
                        showMaxSuffix
                        maxTooltip={`격주 스킬 최대치(${bounds.maxGekisoSkill})로 설정`}
                        onChange={(v) =>
                          setMemberFieldValue(card.id, card.bandId as BandId, 'gekisoSkillLevel', 'gsk', v)
                        }
                      />
                      <button
                        type="button"
                        className={`card-all-max-btn ${isAllMax ? 'card-all-max-btn--done' : ''}`}
                        disabled={isAllMax}
                        onClick={() =>
                          setMemberAllMax(card.id, card.bandId as BandId, {
                            awake: bounds.maxAwake,
                            level: bounds.maxLevelAtMaxAwake,
                            rank: bounds.maxRank,
                            liveSkillLevel: bounds.maxLiveSkill,
                            gekisoSkillLevel: bounds.maxGekisoSkill,
                          })
                        }
                        title={`특훈 ${bounds.maxAwake} · Lv.${bounds.maxLevelAtMaxAwake} · 각성 ${bounds.maxRank} · 스킬 MAX`}
                      >
                        <span className="card-all-max-btn__title">
                          {isAllMax ? (
                            <>
                              <Check size={14} /> 풀육성
                            </>
                          ) : (
                            <>
                              <Sparkles size={14} /> 전체 MAX
                            </>
                          )}
                        </span>
                        <span className="card-all-max-btn__sub tabular">
                          Lv.{bounds.maxLevelAtMaxAwake} · 특{bounds.maxAwake} · 각{bounds.maxRank}
                        </span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}

      {/* Snaps Grid */}
      {subTab === 'snaps' && (
        filteredSnaps.length === 0 ? (
          <div className="empty-rule-body" style={{ minHeight: 140 }}>
            조건에 맞는 스냅이 없습니다.
          </div>
        ) : (
          <div className="box-grid box-grid--cards">
            {filteredSnaps.map((card) => {
              const owned = ownedSnapMap.get(card.id);
              const isJustSnap = allJustSnapIds.has(card.id);
              const attrMeta = MUSIC_TYPE_META[card.attribute];
              const rarityMeta = RARITY_META[card.rarity];
              const missionTypes = progression.getSnapMissionTypes(card);
              const bounds = progression.getSnapBounds(card);
              const snapLevelMax = bounds.getLevelMaxForRank(owned?.rank ?? null);
              const rankLabelForTip =
                owned?.rank !== null && owned?.rank !== undefined
                  ? `각성 ${owned.rank}`
                  : `각성 미입력 (기본 ${bounds.minRank})`;
              const isAllMax =
                Boolean(owned) &&
                owned!.rank === bounds.maxRank &&
                owned!.level === bounds.maxLevelAtMaxRank;

              return (
                <div
                  key={card.id}
                  className={`box-card-item ${owned ? '' : 'box-card-item--unowned'}`}
                  style={isJustSnap ? { borderColor: 'rgba(245, 158, 11, 0.35)' } : undefined}
                >
                  <div className="box-card-item__head">
                    <img
                      className="box-card-item__img"
                      style={{ width: 68, height: 44 }}
                      src={haneokaAssetUrl(card.image)}
                      alt=""
                      loading="lazy"
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div className="box-card-item__title" title={pickLocalized(card.name, `s${card.id}`)}>
                        {pickLocalized(card.name, `s${card.id}`)}
                      </div>
                      <div className="box-card-item__meta">
                        {attrMeta && (
                          <span
                            className="attr-mini-dot"
                            style={{ background: attrMeta.color }}
                            title={attrMeta.label}
                          />
                        )}
                        <span
                          className="box-rarity-tag tabular"
                          style={
                            rarityMeta
                              ? {
                                  color: rarityMeta.color,
                                  background: rarityMeta.bg,
                                  borderColor: rarityMeta.border,
                                }
                              : undefined
                          }
                        >
                          {getRarityLabel(card.rarity)}
                        </span>
                        {missionTypes.map((mt) => {
                          const meta = MISSION_FILTER_META[mt];
                          return meta ? (
                            <span key={mt} className="box-mission-tag" style={{ color: meta.color }}>
                              {meta.label}
                            </span>
                          ) : null;
                        })}
                        <span>#{card.id}</span>
                        {isJustSnap && (
                          <span className="badge badge--changed">
                            JUST 판정 {owned?.rank === bounds.maxRank ? '(상시)' : ''}
                          </span>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={`own-toggle-btn ${owned ? 'own-toggle-btn--owned' : ''}`}
                      onClick={() => toggleSnapOwned(card.id)}
                      title={owned ? '보유 해제' : '보유로 추가'}
                    >
                      {owned ? (
                        <>
                          <Check size={13} /> 보유
                        </>
                      ) : (
                        <>
                          <Plus size={13} /> 미보유
                        </>
                      )}
                    </button>
                  </div>

                  {owned && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <div className="box-card-item__inputs box-card-item__inputs--2col">
                        <NumberStepper
                          label="레벨"
                          value={owned.level}
                          min={1}
                          max={snapLevelMax}
                          hardMax={bounds.maxLevelAtMaxRank}
                          allowEmpty
                          showMaxButton
                          showMaxSuffix
                          maxTooltip={`${rankLabelForTip} 기준 최대 Lv.${snapLevelMax}로 설정`}
                          warningText={owned.level !== null && owned.level > snapLevelMax ? '초과' : undefined}
                          onChange={(v) => setSnapFieldValue(card.id, 'level', 'lvl', v)}
                        />
                        <NumberStepper
                          label="각성"
                          value={owned.rank}
                          min={bounds.minRank}
                          max={bounds.maxRank}
                          allowEmpty
                          showMaxButton
                          showMaxSuffix
                          maxTooltip={`각성 최대치(${bounds.maxRank} = 풀돌)로 설정`}
                          onChange={(v) => setSnapFieldValue(card.id, 'rank', 'rnk', v)}
                        />
                      </div>
                      <button
                        type="button"
                        className={`card-all-max-btn card-all-max-btn--inline ${isAllMax ? 'card-all-max-btn--done' : ''}`}
                        disabled={isAllMax}
                        onClick={() =>
                          setSnapAllMax(card.id, {
                            rank: bounds.maxRank,
                            level: bounds.maxLevelAtMaxRank,
                          })
                        }
                      >
                        {isAllMax ? (
                          <>
                            <Check size={13} /> 풀육성 (Lv.{bounds.maxLevelAtMaxRank} · 각성 {bounds.maxRank})
                          </>
                        ) : (
                          <>
                            <Sparkles size={13} /> 전체 MAX (Lv.{bounds.maxLevelAtMaxRank} · 각성 {bounds.maxRank})
                          </>
                        )}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )
      )}

      {/* Account Bonuses: VIP -> 캐릭터 랭크 (5명/행) -> 밴드 아이템 레벨 (5개/행) */}
      {subTab === 'bonuses' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* 1. VIP 랭크 */}
          <div className="settings-section">
            <div className="settings-section__title">
              <span>VIP 랭크 (T.G.W CARD)</span>
            </div>
            <div style={{ maxWidth: 260 }}>
              <NumberStepper
                size="lg"
                value={box.player.vipRank ?? 1}
                min={1}
                max={Math.max(30, box.player.vipRank ?? 1)}
                onChange={(v) => {
                  if (v === null) return;
                  onApplyBoxEdits(
                    (prev) => ({ ...prev, player: { ...prev.player, vipRank: v } }),
                    [{ key: 'p.vip', value: v }],
                    'all'
                  );
                }}
              />
            </div>
          </div>

          {/* 2. 캐릭터 랭크 (밴드별 1행 = 5명씩) */}
          <div className="settings-section">
            <div className="settings-section__title">
              <span>캐릭터 랭크</span>
              <span className="badge badge--info tabular">총합 {totalCharacterRank}</span>
            </div>
            <div className="bonus-band-list">
              {characterBandGroups.map(({ bandId, band, characters }) => {
                const bandSum = characters.reduce(
                  (sum, { charId }) => sum + (box.player.characterRanks[String(charId)] ?? 1),
                  0
                );
                return (
                  <div
                    key={bandId}
                    className="bonus-band-row"
                    style={{ '--band-color': band?.color ?? '#38bdf8' } as React.CSSProperties}
                  >
                    <div className="bonus-band-row__head">
                      <div className="bonus-band-row__title">
                        {band?.icon && (
                          <img
                            src={haneokaAssetUrl(band.icon)}
                            alt=""
                            className="bonus-band-row__icon"
                            loading="lazy"
                          />
                        )}
                        <span>{band ? pickLocalized(band.bandName, `Band ${bandId}`) : `기타 (#${bandId})`}</span>
                      </div>
                      <span className="bonus-band-row__meta tabular">합계 {bandSum}</span>
                    </div>
                    <div className="bonus-five-grid">
                      {characters.map(({ charId, ch }) => {
                        const val = box.player.characterRanks[String(charId)] ?? 1;
                        const label = pickLocalized(ch.characterName ?? ch.name, `캐릭터 #${charId}`);
                        return (
                          <NumberStepper
                            key={charId}
                            size="bonus"
                            label={label}
                            title={label}
                            accentColor={ch.colorCode}
                            headerPrefix={
                              ch.faceImage ? (
                                <img
                                  src={haneokaAssetUrl(ch.faceImage)}
                                  alt=""
                                  loading="lazy"
                                  className="char-rank-face"
                                />
                              ) : undefined
                            }
                            value={val}
                            min={1}
                            max={Math.max(progression.maxCharacterRank, val)}
                            onChange={(v) => {
                              if (v !== null) setCharacterRankValue(charId, v);
                            }}
                          />
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          {/* 3. 밴드 아이템 레벨 (밴드별 1행 = 5개씩) */}
          <div className="settings-section">
            <div className="settings-section__title">
              <span>밴드 아이템 레벨</span>
            </div>
            <div className="bonus-band-list">
              {bandItemGroups.map(({ bandId, band, items }) => (
                <div
                  key={bandId}
                  className="bonus-band-row"
                  style={{ '--band-color': band?.color ?? '#38bdf8' } as React.CSSProperties}
                >
                  <div className="bonus-band-row__head">
                    <div className="bonus-band-row__title">
                      {band?.icon && (
                        <img
                          src={haneokaAssetUrl(band.icon)}
                          alt=""
                          className="bonus-band-row__icon"
                          loading="lazy"
                        />
                      )}
                      <span>{band ? pickLocalized(band.bandName, `Band ${bandId}`) : `공용 / 기타 (#${bandId})`}</span>
                    </div>
                  </div>
                  <div className="bonus-five-grid">
                    {items.map((bi) => {
                      const key = String(bi.bandItemId);
                      const val = box.player.bandItems[key] ?? 0;
                      const maxLv = progression.getBandItemMaxLevel(bi.bandItemId);
                      const label = pickLocalized(bi.name, `아이템 #${bi.bandItemId}`);
                      return (
                        <NumberStepper
                          key={key}
                          size="bonus"
                          label={label}
                          title={label}
                          value={val}
                          min={0}
                          max={Math.max(maxLv ?? 100, val)}
                          onChange={(v) => {
                            if (v !== null) setBandItemValue(bi.bandItemId, bi.bandId, v);
                          }}
                        />
                      );
                    })}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

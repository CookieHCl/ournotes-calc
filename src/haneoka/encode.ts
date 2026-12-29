import type { HaneokaCatalog, SongRef } from '../types';

const encoder = new TextEncoder();

const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

const asArr = (v: unknown): Record<string, unknown>[] =>
  (Array.isArray(v) ? v : Object.values(asObj(v))).map(asObj);

const flattenRaw = (v: unknown): Record<string, unknown> => {
  const o = asObj(v);
  if (!Object.prototype.hasOwnProperty.call(o, 'raw')) return { ...o };
  const raw = asObj(o.raw);
  return {
    ...Object.fromEntries(Object.entries(raw).map(([k, val]) => [k.replace(/^_/u, ''), val])),
    ...Object.fromEntries(Object.entries(o).filter(([k]) => k !== 'raw')),
  };
};

const EFFECT_FIELDS = [
  'id',
  'level',
  'skillTriggerType',
  'effectExecuteLimitCount',
  'effectExecuteLimitResetConditionGroup',
  'skillEffectType',
  'effectValue',
  'activationTimeSecond',
  'skillConditionGroup',
  'skillTriggerConditionGroup',
  'skillReleaseConditionGroup',
  'skillCumulativeConditionID',
  'skillTargetIDs',
  'effectLimitCount',
  'maxEffectValue',
] as const;

function normalizeEffect(raw: unknown): Record<string, unknown> {
  const o = asObj(raw);
  const a = o.raw === undefined ? o : flattenRaw(o);
  return {
    id: a.id ?? a.effectId,
    level: a.level,
    skillTriggerType: a.skillTriggerType ?? a.triggerType,
    effectExecuteLimitCount: a.effectExecuteLimitCount ?? a.executeLimitCount,
    effectExecuteLimitResetConditionGroup:
      a.effectExecuteLimitResetConditionGroup ?? a.executeLimitResetConditionGroup,
    skillEffectType: a.skillEffectType ?? a.effectType,
    effectValue: a.effectValue,
    activationTimeSecond: a.activationTimeSecond,
    skillConditionGroup: a.skillConditionGroup ?? a.conditionGroup,
    skillTriggerConditionGroup: a.skillTriggerConditionGroup ?? a.triggerConditionGroup,
    skillReleaseConditionGroup: a.skillReleaseConditionGroup ?? a.releaseConditionGroup,
    skillCumulativeConditionID: a.skillCumulativeConditionID ?? a.cumulativeConditionId,
    skillTargetIDs: a.skillTargetIDs ?? a.targetIds,
    effectLimitCount: a.effectLimitCount,
    maxEffectValue: a.maxEffectValue,
  };
}

function encodeEffects(list: unknown): unknown[] {
  if (
    Array.isArray(list) &&
    list.every((item) => Array.isArray(item) && item.length === EFFECT_FIELDS.length)
  ) {
    return list;
  }
  return asArr(list).map((item) => {
    const e = normalizeEffect(item);
    return EFFECT_FIELDS.map((k) => e[k]);
  });
}

const EVENT_TABLES = [
  'MasterEventEffect',
  'MasterLiveEventPoint',
  'MasterChallengeLiveEventPoint',
  'MasterLiveEventReward',
  'MasterChallengeLiveEventReward',
] as const;

/**
 * Encodes Haneoka's /api/v1/team-builder/{server} payload into the exact compact JSON
 * format expected by team-engine.wasm's `create` op (matches tools/team-builder.js).
 */
export function encodeCatalogForWasm(catalog: HaneokaCatalog): Uint8Array {
  const j = catalog as unknown as Record<string, unknown>;
  const pickRows = (src: unknown, ...cols: string[]) =>
    asArr(src).map((row) => {
      const q = row.raw === undefined ? row : flattenRaw(row);
      return cols.map((c) => q[c]);
    });

  const encodeEventEffect = (src: unknown) => {
    const a = flattenRaw(src);
    const perRank = Array.isArray(a.perRank) ? asArr(a.perRank) : undefined;
    const ranks = [1, 2, 3, 4, 5].map((r) =>
      perRank ? perRank.find((t) => Math.trunc(Number(t.rank)) === r)?.value : a[`rank${r}EffectValue`]
    );
    return [
      a.resourceTypeConstraint,
      a.characterId,
      a.bandId,
      a.cardType,
      a.tagId,
      a.memberCardId,
      a.supportCardId,
      a.eventBonusType,
      ...ranks,
    ];
  };

  const liveTools = asObj(j.liveTools);
  const progression = asObj(j.progression);
  const skillReference = asObj(j.skillReference);

  const encodeLevelRows = (src: unknown) =>
    pickRows(src, 'group', 'level', 'performanceRate', 'technicRate', 'visualRate');

  const stripUi = (src: unknown) =>
    Object.fromEntries(
      Object.entries(asObj(src)).map(([k, val]) => {
        const { name: _n, image: _i, catalogMetadata: _cm, ...rest } = asObj(val);
        return [k, rest];
      })
    );

  const skills = Object.fromEntries(
    Object.entries(asObj(j.skills)).map(([group, tbl]) => [
      group,
      Object.fromEntries(
        Object.entries(asObj(tbl)).map(([id, sk]) => {
          const s = asObj(sk);
          return [
            id,
            {
              gekisouMissionType: s.gekisouMissionType,
              categories: s.categories,
              effects: encodeEffects(s.effects),
            },
          ];
        })
      ),
    ])
  );

  const bandItems = Object.fromEntries(
    Object.entries(asObj(j.bandItems)).map(([id, bi]) => {
      const b = asObj(bi);
      return [id, { bandItemId: b.bandItemId, bandId: b.bandId, effects: encodeEffects(b.effects) }];
    })
  );

  const events = Object.fromEntries(
    Object.entries(asObj(j.events)).map(([id, ev]) => {
      const a = asObj(ev);
      const tablesObj = asObj(a.tables);
      const eventItem = asObj(a.eventItem);
      return [
        id,
        {
          id: a.id,
          startAt: a.startAt,
          endAt: a.endAt,
          musicId: a.musicId,
          eventItemId: a.eventItemId,
          eventItem: { resourceId: eventItem.resourceId, id: eventItem.id },
          plannerRules: a.plannerRules,
          groups: a.groups,
          liveEventPointGroup: a.liveEventPointGroup,
          challengeLiveEventPointGroup: a.challengeLiveEventPointGroup,
          effects: Array.isArray(a.effects) ? a.effects.map(encodeEventEffect) : a.effects,
          tables: Object.fromEntries(
            EVENT_TABLES.map((tblName) => {
              if (tblName === 'MasterEventEffect' && Array.isArray(a.effects)) return [tblName, undefined];
              const rows = tablesObj[tblName];
              if (rows == null || !tblName.endsWith('Reward')) return [tblName, rows];
              return [
                tblName,
                asArr(rows).map((row) => {
                  const r = flattenRaw(row);
                  return {
                    scoreRank: r.scoreRank,
                    group: r.group,
                    resourceType: r.resourceType,
                    resourceId: r.resourceId,
                    resourceCount: r.resourceCount,
                    probability: r.probability,
                  };
                }),
              ];
            })
          ),
        },
      ];
    })
  );

  const songs = Object.fromEntries(
    Object.entries(asObj(j.songs)).map(([id, sg]) => {
      const s = asObj(sg);
      const diff = Array.isArray(s.difficulty)
        ? asArr(s.difficulty).map((d) => ({
            difficulty: d.difficulty,
            scoreId: d.scoreId,
            playLevel: d.playLevel,
            displayLevel: d.displayLevel,
            noteCount: d.noteCount,
            file: d.file,
          }))
        : s.difficulty;
      return [
        id,
        {
          musicId: s.musicId,
          bandId: s.bandId,
          bandIds: s.bandIds,
          musicType: s.musicType,
          bestMusicTagIds: s.bestMusicTagIds,
          liveScoreRankGroup: s.liveScoreRankGroup,
          difficulty: diff,
          gekisou: s.gekisou,
        },
      ];
    })
  );

  const roster = asObj(j.masterCharacterRoster);

  const payload = {
    identity: j.identity,
    characters: j.characters,
    masterCharacterRoster: {
      rows: asArr(roster.rows)
        .map(flattenRaw)
        .filter((s) => s.isNonPlayable === true),
    },
    members: stripUi(j.members),
    snapshots: stripUi(j.snapshots),
    skills,
    bandItems,
    events,
    songs,
    trialMusic: j.trialMusic,
    eventRules: j.eventRules,
    runtimeRules: j.runtimeRules,
    challengePointTable: j.challengePointTable,
    challengeMusicTable: j.challengeMusicTable,
    progression: {
      characterRanks: progression.characterRanks,
      characterTotalRanks: progression.characterTotalRanks,
      memberCardLevels: encodeLevelRows(progression.memberCardLevels),
      supportCardLevels: encodeLevelRows(progression.supportCardLevels),
      memberCardRanks: progression.memberCardRanks,
      supportCardRanks: progression.supportCardRanks,
      memberCardLevelLimits: progression.memberCardLevelLimits,
      memberCardAwake: progression.memberCardAwake,
    },
    skillReference: {
      conditionSets: pickRows(skillReference.conditionSets, 'group', 'conditionIds'),
      conditions: pickRows(
        skillReference.conditions,
        'id',
        'conditionType',
        'conditionTargetIDs',
        'conditionValues',
        'isPositive'
      ),
      cumulativeConditions: skillReference.cumulativeConditions,
      targets: skillReference.targets,
      effectSettings: skillReference.effectSettings,
    },
    liveTools: {
      scoreRanks: pickRows(
        liveTools.scoreRanks,
        'group',
        'liveScoreRank',
        'requiredScore',
        'battleLiveRequiredScore'
      ),
      liveSettings: liveTools.liveSettings,
      noteParameters: liveTools.noteParameters,
      judgementParameters: liveTools.judgementParameters,
      judgementAreaOffsets: liveTools.judgementAreaOffsets,
      judgementTiming: liveTools.judgementTiming,
      comboScoreBonuses: liveTools.comboScoreBonuses,
      liveBoostBonuses: liveTools.liveBoostBonuses,
      challengeBoostBonuses: liveTools.challengeBoostBonuses,
      gekisouRankingScoreBonuses: liveTools.gekisouRankingScoreBonuses,
      gekisouLuckBasePoints: liveTools.gekisouLuckBasePoints,
      gekisouLuckBonusLots: liveTools.gekisouLuckBonusLots,
    },
  };

  return encoder.encode(JSON.stringify(payload));
}

function encodeNoteTuple(raw: unknown): unknown[] {
  const a = asObj(raw);
  const tuple: unknown[] = [
    a.type,
    a.t,
    a.pos,
    a.size,
    a.crit,
    a.dir,
    a.ease,
    a.visible,
    Array.isArray(a.node) ? a.node.map(encodeNoteTuple) : undefined,
  ];
  while (tuple.length && tuple[tuple.length - 1] == null) tuple.pop();
  return tuple;
}

/**
 * Compact chart serialization matching Haneoka's D7() tuple encoder (cuts worker transfer size ~50%).
 */
export function encodeChartEntry(song: SongRef, chart: unknown): { song: SongRef; bytes: Uint8Array } {
  const c = asObj(chart);
  const score = asObj(c.score);
  const compacted =
    Array.isArray(score.notes) && c._engineNoteTuples !== true
      ? {
          song,
          chart: {
            ...c,
            _engineNoteTuples: true,
            score: { ...score, notes: score.notes.map(encodeNoteTuple) },
          },
        }
      : { song, chart: c };
  return { song, bytes: encoder.encode(JSON.stringify(compacted)) };
}

import type { ActivityKind } from '../primitives.js'

export interface SchemaDefinition {
  readonly type: 'table' | 'index' | 'trigger'
  readonly name: string
  readonly sql: string
}
const definitions: SchemaDefinition[] = []
const max = Number.MAX_SAFE_INTEGER
const unsigned = (column: string) => `${column} BETWEEN 0 AND ${max}`
const signed = (column: string) => `${column} BETWEEN -${max} AND ${max}`
// Native encoding identities and block digests use canonical 32-byte base64url. The separate
// complete persisted-event/payload identities in schema.ts intentionally remain lowercase hex.
const encodedDigest = (column: string) =>
  `length(${column})=43 AND ${column} NOT GLOB '*[^A-Za-z0-9_-]*' AND substr(${column},43,1) GLOB '[AEIMQUYcgkosw048]'`
const amount = (column: string) => `abs(${column})<=1.7976931348623157e308`
const activity = 'REFERENCES activities(activityId)'
const measurement = 'REFERENCES local_measurements(activityId)'
const history = 'REFERENCES foreground_history_measurements(activityId)'
const block = 'REFERENCES blocks(number)'
const route = 'REFERENCES routes(routeId)'
const price = 'REFERENCES price_adoptions(activityId)'
const payload = 'REFERENCES request_payloads(payloadId)'

function table(name: string, body: string): void {
  definitions.push({ type: 'table', name, sql: `CREATE TABLE ${name} (${body}\n  ) STRICT` })
}
function index(name: string, body: string, unique = false): void {
  definitions.push({
    type: 'index',
    name,
    sql: `CREATE ${unique ? 'UNIQUE ' : ''}INDEX ${name} ON ${body}`,
  })
}
function constraint(tableName: string, role: string, invalid: string, diagnostic: string): void {
  for (const operation of ['INSERT', 'UPDATE']) {
    const name = `${tableName}_${role}_${operation.toLowerCase()}`
    definitions.push({
      type: 'trigger',
      name,
      sql:
        `CREATE TRIGGER ${name} BEFORE ${operation} ON ${tableName} BEGIN SELECT RAISE(ABORT, '${diagnostic}') WHERE ` +
        `${invalid}; END`,
    })
  }
}
function typed(
  tableName: string,
  column: string,
  kinds: readonly ActivityKind[],
  nullable = false,
): void {
  constraint(
    tableName,
    `${column}_type`,
    `${nullable ? `NEW.${column} IS NOT NULL AND ` : ''}COALESCE((SELECT kind FROM activities WHERE activityId=NEW.` +
      `${column}), '') NOT IN (${kinds.map((kind) => `'${kind}'`).join(',')})`,
    'Domain source has the wrong activity type',
  )
}
function oneFill(tableName: string, columns: readonly string[]): void {
  const name = `${tableName}_one_fill`
  definitions.push({
    type: 'trigger',
    name,
    sql:
      `CREATE TRIGGER ${name} BEFORE UPDATE ON ${tableName} BEGIN SELECT RAISE(ABORT, 'Completed source is immutable')` +
      ` WHERE ${columns.map((column) => `(OLD.${column} IS NOT NULL AND NEW.${column} IS NOT OLD.${column})`).join(' OR ')}` +
      '; END',
  })
}
function immutable(tableName: string, columns: readonly string[]): void {
  const name = `${tableName}_facts_immutable`
  definitions.push({
    type: 'trigger',
    name,
    sql:
      `CREATE TRIGGER ${name} BEFORE UPDATE ON ${tableName} BEGIN SELECT RAISE(ABORT, 'Accepted facts are immutable')` +
      ` WHERE ${columns.map((column) => `NEW.${column} IS NOT OLD.${column}`).join(' OR ')}; END`,
  })
}

// This constructs the sole current format. Mutation commands, rather than a schema version or
// completion shell, atomically accept each source fact and its current projections/aggregates.
table(
  'blocks',
  `
    number INTEGER PRIMARY KEY CHECK(number BETWEEN 1 AND ${max}),
    hash TEXT NOT NULL UNIQUE CHECK(${encodedDigest('hash')}),
    startTagSeq INTEGER NOT NULL UNIQUE REFERENCES raw_events(seq),
    endTagSeq INTEGER UNIQUE REFERENCES raw_events(seq),
    sealActivityId INTEGER UNIQUE ${activity},
    foregroundHistoryMeasurementActivityId INTEGER ${history},
    summaryActivityId INTEGER,
    representation TEXT NOT NULL CHECK(representation IN ('raw','reduced','minimal','hidden')),
    currentRatingActivityId INTEGER,
    expiryActivityId INTEGER REFERENCES block_expiries(activityId),
    candidateMeasurementActivityId INTEGER,
    unpreparedMeasurementActivityId INTEGER,
    volumeMeasurementActivityId INTEGER,
    CHECK((sealActivityId IS NULL)=(foregroundHistoryMeasurementActivityId IS NULL)),
    CHECK(sealActivityId IS NULL OR endTagSeq IS NOT NULL),
    CHECK(endTagSeq IS NULL OR startTagSeq<endTagSeq),
    CHECK(representation='raw' OR summaryActivityId IS NOT NULL),
    CHECK(representation!='hidden' OR currentRatingActivityId IS NULL),
    CHECK(candidateMeasurementActivityId IS NULL OR (sealActivityId IS NOT NULL AND summaryActivityId IS NOT NULL)),
    CHECK(unpreparedMeasurementActivityId IS NULL OR (sealActivityId IS NOT NULL AND summaryActivityId IS NULL)),
    CHECK(volumeMeasurementActivityId IS NULL OR (sealActivityId IS NOT NULL AND summaryActivityId IS NULL)),
    CHECK(candidateMeasurementActivityId IS NULL OR unpreparedMeasurementActivityId IS NULL),
    FOREIGN KEY(summaryActivityId,number) REFERENCES summary_results(completionActivityId,blockNumber),
    FOREIGN KEY(currentRatingActivityId,number) REFERENCES block_ratings(activityId,blockNumber),
    FOREIGN KEY(candidateMeasurementActivityId,number) REFERENCES block_measurements(activityId,blockNumber),
    FOREIGN KEY(unpreparedMeasurementActivityId,number) REFERENCES block_measurements(activityId,blockNumber),
    FOREIGN KEY(volumeMeasurementActivityId,number) REFERENCES block_measurements(activityId,blockNumber)`,
)
table(
  'block_sources',
  `
    blockNumber INTEGER NOT NULL ${block}, seq INTEGER NOT NULL UNIQUE REFERENCES raw_events(seq),
    PRIMARY KEY(blockNumber,seq)`,
)
table('user_inputs', `eventActivityId INTEGER PRIMARY KEY REFERENCES raw_events(activityId)`)
table(
  'block_ratings',
  `
    activityId INTEGER NOT NULL ${activity}, blockNumber INTEGER NOT NULL ${block},
    retentionLevel INTEGER NOT NULL CHECK(retentionLevel BETWEEN 0 AND 4),
    foregroundHistoryMeasurementActivityId INTEGER NOT NULL ${history}, PRIMARY KEY(activityId,blockNumber)`,
)
table(
  'block_expiries',
  `
    activityId INTEGER PRIMARY KEY ${activity}, blockNumber INTEGER NOT NULL ${block},
    ratingActivityId INTEGER NOT NULL,
    foregroundHistoryMeasurementActivityId INTEGER NOT NULL ${history}, UNIQUE(blockNumber,ratingActivityId),
    UNIQUE(activityId,blockNumber), FOREIGN KEY(ratingActivityId,blockNumber) REFERENCES ` +
    'block_ratings(activityId,blockNumber)',
)
table(
  'tool_calls',
  `
    eventActivityId INTEGER NOT NULL REFERENCES raw_events(activityId),
    toolCallId TEXT NOT NULL UNIQUE CHECK(length(toolCallId)>0),
    resultEventActivityId INTEGER REFERENCES raw_events(activityId),
    firstProtectedBlock INTEGER ${block}, lastProtectedBlock INTEGER ${block},
    PRIMARY KEY(eventActivityId,toolCallId),
    CHECK((firstProtectedBlock IS NULL)=(lastProtectedBlock IS NULL)),
    CHECK(firstProtectedBlock IS NULL OR firstProtectedBlock<=lastProtectedBlock),
    CHECK(resultEventActivityId IS NULL OR resultEventActivityId>eventActivityId)`,
)

table(
  'foreground_requests',
  `
    startActivityId INTEGER PRIMARY KEY ${activity}, routeId INTEGER NOT NULL ${route},
    inputBasisActivityId INTEGER NOT NULL CHECK(${unsigned('inputBasisActivityId')}` +
    ` AND inputBasisActivityId<startActivityId),
    generationOptionsJson TEXT NOT NULL CHECK(json_valid(generationOptionsJson)` +
    ` AND json_type(generationOptionsJson)='object'), inputOverridePayloadId TEXT ${payload},
    endActivityId INTEGER UNIQUE ${activity}, endKind TEXT CHECK(endKind IN ('committed','abandoned')),
    endPullObserved INTEGER CHECK(endPullObserved IN (0,1)), endPayloadId TEXT ${payload},
    CHECK((endActivityId IS NULL)=(endKind IS NULL)), CHECK(endActivityId IS NOT NULL OR endPullObserved IS NULL),
    CHECK(endActivityId IS NULL OR endActivityId>startActivityId), CHECK(endPayloadId IS NULL` +
    ' OR endActivityId IS NOT NULL)',
)
table(
  'maintenance_calls',
  `
    startActivityId INTEGER PRIMARY KEY ${activity}, taskStartActivityId INTEGER NOT NULL ${activity},
    routeId INTEGER NOT NULL ${route}, generationOptionsJson TEXT NOT NULL CHECK(json_valid(generationOptionsJson)` +
    ` AND json_type(generationOptionsJson)='object'),
    baseCallStartActivityId INTEGER REFERENCES maintenance_calls(startActivityId),
    endActivityId INTEGER UNIQUE ${activity}, endKind TEXT CHECK(endKind IN ('complete','error','cancelled')),
    endPullObserved INTEGER CHECK(endPullObserved IN (0,1)),
    CHECK(taskStartActivityId<startActivityId), CHECK(baseCallStartActivityId IS NULL` +
    ` OR baseCallStartActivityId<startActivityId),
    CHECK((endActivityId IS NULL)=(endKind IS NULL)), CHECK(endActivityId IS NOT NULL OR endPullObserved IS NULL),
    CHECK(endActivityId IS NULL OR endActivityId>startActivityId), UNIQUE(startActivityId,taskStartActivityId),
    FOREIGN KEY(baseCallStartActivityId,taskStartActivityId) REFERENCES ` +
    'maintenance_calls(startActivityId,taskStartActivityId)',
)
table(
  'maintenance_input_parts',
  `
    callStartActivityId INTEGER NOT NULL REFERENCES maintenance_calls(startActivityId),
    ordinal INTEGER NOT NULL CHECK(${unsigned('ordinal')}` +
    `), sourceEventActivityId INTEGER REFERENCES raw_events(activityId),
    payloadId TEXT ${payload}, responseEndActivityId INTEGER REFERENCES maintenance_responses(endActivityId),
    PRIMARY KEY(callStartActivityId,ordinal),
    CHECK((sourceEventActivityId IS NOT NULL)+(payloadId IS NOT NULL)+(responseEndActivityId IS NOT NULL)=1)`,
)
table(
  'maintenance_responses',
  `
    endActivityId INTEGER PRIMARY KEY REFERENCES maintenance_calls(endActivityId),
    streamOutcomeJson TEXT NOT NULL CHECK(json_valid(streamOutcomeJson)),
    assembledResponseJson TEXT CHECK(assembledResponseJson IS NULL OR json_valid(assembledResponseJson)),
    replayMessageJson TEXT CHECK(replayMessageJson IS NULL OR json_valid(replayMessageJson)),
    retainedToolCallsJson TEXT CHECK(retainedToolCallsJson IS NULL OR json_valid(retainedToolCallsJson))`,
)
table(
  'pending_call_calculations',
  `
    callStartActivityId INTEGER NOT NULL ${activity}` +
    `, calculator TEXT NOT NULL CHECK(calculator IN ('local','provider')),
    PRIMARY KEY(callStartActivityId,calculator)`,
)
table(
  'summary_batches',
  `
    startActivityId INTEGER PRIMARY KEY ${activity}, sourceEndActivityId INTEGER NOT NULL ${activity},
    basisActivityId INTEGER NOT NULL CHECK(${unsigned('basisActivityId')} AND basisActivityId<startActivityId),
    instructionPayloadId TEXT NOT NULL ${payload}, endActivityId INTEGER UNIQUE ${activity},
    CHECK(sourceEndActivityId<=basisActivityId), CHECK(endActivityId IS NULL OR endActivityId>startActivityId)`,
)
table(
  'summary_targets',
  `
    batchStartActivityId INTEGER NOT NULL REFERENCES summary_batches(startActivityId), blockNumber INTEGER NOT NULL ` +
    `${block},
    PRIMARY KEY(batchStartActivityId,blockNumber)`,
)
table(
  'summary_results',
  `
    completionActivityId INTEGER NOT NULL REFERENCES summary_batches(endActivityId), blockNumber INTEGER NOT NULL ` +
    `UNIQUE ${block},
    reducedPayloadId TEXT NOT NULL ${payload}, minimalPayloadId TEXT NOT NULL ${payload}` +
    `, auditPayloadId TEXT NOT NULL ${payload},
    acceptedAtValidationActivityId INTEGER NOT NULL REFERENCES summary_validations(activityId), PRIMARY ` +
    'KEY(completionActivityId,blockNumber)',
)
table(
  'summary_validations',
  `
    activityId INTEGER PRIMARY KEY ${activity}` +
    `, callEndActivityId INTEGER NOT NULL REFERENCES maintenance_responses(endActivityId),
    diagnosticJson TEXT NOT NULL CHECK(json_valid(diagnosticJson))`,
)
table(
  'summary_validation_targets',
  `
    validationActivityId INTEGER NOT NULL REFERENCES summary_validations(activityId), blockNumber INTEGER NOT NULL ` +
    `${block},
    status TEXT NOT NULL CHECK(status IN ('accepted','partial','rejected','retry-batch')),
    reasonJson TEXT CHECK(reasonJson IS NULL` +
    ' OR json_valid(reasonJson)), PRIMARY KEY(validationActivityId,blockNumber)',
)

table(
  'price_adoptions',
  `
    activityId INTEGER PRIMARY KEY ${activity}, routeId INTEGER NOT NULL ${route},
    fixedCost REAL NOT NULL CHECK(${amount('fixedCost')} AND fixedCost>=0),
    tokenCorrection REAL CHECK(tokenCorrection IS NULL OR (${amount('tokenCorrection')} AND tokenCorrection>0)), UNIQUE(activityId,routeId)`,
)
table(
  'price_tiers',
  `
    priceActivityId INTEGER NOT NULL ${price}, tierOrdinal INTEGER NOT NULL CHECK(${unsigned('tierOrdinal')}),
    lowerBoundTokens INTEGER NOT NULL CHECK(${unsigned('lowerBoundTokens')}),
    hitPrice REAL NOT NULL CHECK(${amount('hitPrice')} AND hitPrice>=0),
    missPrice REAL NOT NULL CHECK(${amount('missPrice')} AND missPrice>=hitPrice),
    outputPrice REAL NOT NULL CHECK(${amount('outputPrice')} AND outputPrice>=0),
    PRIMARY KEY(priceActivityId,tierOrdinal), UNIQUE(priceActivityId,lowerBoundTokens),
    CHECK((tierOrdinal=0)=(lowerBoundTokens=0))`,
)
table(
  'foreground_history_measurements',
  `
    activityId INTEGER PRIMARY KEY ${activity}, dependsOnActivityId INTEGER NOT NULL ${activity},
    tokens INTEGER NOT NULL CHECK(${unsigned('tokens')}),
    anchorStartSeq INTEGER NOT NULL CHECK(${unsigned('anchorStartSeq')}),
    conversionBoundarySeq INTEGER NOT NULL CHECK(${unsigned('conversionBoundarySeq')}),
    anchorOffset INTEGER NOT NULL CHECK(${signed('anchorOffset')}),
    CHECK(dependsOnActivityId<activityId), CHECK(anchorStartSeq<=conversionBoundarySeq)`,
)
table(
  'local_measurements',
  `
    activityId INTEGER PRIMARY KEY ${activity}, kind TEXT NOT NULL CHECK(kind IN ('call','context','plan','after')),` +
    `
    dependsOnActivityId INTEGER NOT NULL ${activity}, basisActivityId INTEGER NOT NULL CHECK(` +
    `${unsigned('basisActivityId')}),
    controlOverridesJson TEXT CHECK(controlOverridesJson IS NULL OR (json_valid(controlOverridesJson)` +
    ` AND json_type(controlOverridesJson)='text')),
    inputTokens INTEGER NOT NULL CHECK(${unsigned('inputTokens')}),
    reasoningTokens INTEGER CHECK(${unsigned('reasoningTokens')}), visibleOutputTokens INTEGER CHECK(` +
    `${unsigned('visibleOutputTokens')}),
    cacheRead INTEGER CHECK(${unsigned('cacheRead')}), cacheWrite INTEGER CHECK(${unsigned('cacheWrite')}),
    priceActivityId INTEGER ${price}, tierOrdinal INTEGER CHECK(${unsigned('tierOrdinal')}),
    foregroundHistoryMeasurementActivityId INTEGER ${history}, baselineMeasurementActivityId INTEGER ${measurement},` +
    `
    decisionTaskStartActivityId INTEGER REFERENCES decision_tasks(startActivityId),
    contextTokenCorrection REAL GENERATED ALWAYS AS
      (json_extract(json_extract(controlOverridesJson,'$'),'$.tokenCorrection')) STORED,
    CHECK(dependsOnActivityId<activityId), CHECK(basisActivityId<activityId),
    CHECK(tierOrdinal IS NULL OR priceActivityId IS NOT NULL),
    CHECK(cacheRead IS NULL OR cacheWrite IS NULL OR cacheRead+cacheWrite<=inputTokens),
    CHECK(kind='call' OR (reasoningTokens IS NULL AND visibleOutputTokens IS NULL AND cacheRead IS NULL` +
    ` AND cacheWrite IS NULL AND priceActivityId IS NULL AND tierOrdinal IS NULL)),
    CHECK((kind='plan')=(decisionTaskStartActivityId IS NOT NULL)),
    CHECK((foregroundHistoryMeasurementActivityId IS NULL)=(baselineMeasurementActivityId IS NULL)),
    CHECK(foregroundHistoryMeasurementActivityId IS NULL OR kind IN ('context','after')),
    CHECK(kind!='after' OR (baselineMeasurementActivityId=activityId` +
    ` AND foregroundHistoryMeasurementActivityId IS NOT NULL)),
    FOREIGN KEY(priceActivityId,tierOrdinal) REFERENCES price_tiers(priceActivityId,tierOrdinal)`,
)
// Derived first-adoption reference, rebuilt only from retained actual measurements.
table(
  'quality_measurement_references',
  `firstExhaustionMeasurementActivityId INTEGER NOT NULL ${measurement}`,
)
index('quality_measurement_references_singleton', 'quality_measurement_references((1))', true)
constraint(
  'quality_measurement_references',
  'adopted_measurement',
  'NOT EXISTS(SELECT 1 FROM local_measurements WHERE activityId=NEW.firstExhaustionMeasurementActivityId' +
    ' AND baselineMeasurementActivityId IS NOT NULL)',
  'First exhaustion reference requires an adopted quality measurement',
)
immutable('quality_measurement_references', ['firstExhaustionMeasurementActivityId'])
table(
  'block_measurements',
  `
    activityId INTEGER PRIMARY KEY ${activity}, blockNumber INTEGER NOT NULL ${block},
    contextMeasurementActivityId INTEGER NOT NULL ${measurement}, ratingActivityId INTEGER,
    rawContextTokens INTEGER NOT NULL CHECK(${unsigned('rawContextTokens')}),
    reducedContextTokens INTEGER CHECK(${unsigned('reducedContextTokens')}),
    minimalContextTokens INTEGER CHECK(${unsigned('minimalContextTokens')}),
    hiddenContextTokens INTEGER NOT NULL CHECK(${unsigned('hiddenContextTokens')}),
    prefixContextTokens INTEGER NOT NULL CHECK(${unsigned('prefixContextTokens')}),
    CHECK(contextMeasurementActivityId<activityId),
    CHECK((ratingActivityId IS NULL)=(reducedContextTokens IS NULL)),
    CHECK((reducedContextTokens IS NULL)=(minimalContextTokens IS NULL)),
    UNIQUE(activityId,blockNumber), FOREIGN KEY(ratingActivityId,blockNumber) REFERENCES ` +
    'block_ratings(activityId,blockNumber)',
)
table(
  'provider_measurements',
  `
    activityId INTEGER PRIMARY KEY ${activity}, dependsOnActivityId INTEGER NOT NULL UNIQUE ${activity},
    priceActivityId INTEGER ${price}, tierOrdinal INTEGER CHECK(${unsigned('tierOrdinal')}),
    uncachedInput INTEGER CHECK(${unsigned('uncachedInput')}), cacheRead INTEGER CHECK(${unsigned('cacheRead')}),
    cacheWrite INTEGER CHECK(${unsigned('cacheWrite')}), output INTEGER CHECK(${unsigned('output')}),
    CHECK(dependsOnActivityId<activityId), CHECK(tierOrdinal IS NULL OR priceActivityId IS NOT NULL),
    CHECK((uncachedInput IS NULL AND cacheRead IS NULL AND cacheWrite IS NULL AND output IS NULL` +
    ` AND tierOrdinal IS NULL)
      OR (uncachedInput IS NOT NULL AND cacheRead IS NOT NULL AND cacheWrite IS NOT NULL AND output IS NOT NULL)),
    FOREIGN KEY(priceActivityId,tierOrdinal) REFERENCES price_tiers(priceActivityId,tierOrdinal)`,
)
table(
  'quality_usage_totals',
  `
    routeId INTEGER NOT NULL ${route}, priceActivityId INTEGER ${price}, tierOrdinal INTEGER CHECK(` +
    `${unsigned('tierOrdinal')}),
    uncachedInput INTEGER NOT NULL CHECK(${unsigned('uncachedInput')}), cacheRead INTEGER NOT NULL CHECK(` +
    `${unsigned('cacheRead')}),
    cacheWrite INTEGER NOT NULL CHECK(${unsigned('cacheWrite')}), output INTEGER NOT NULL CHECK(` +
    `${unsigned('output')}),
    unresolvedCalls INTEGER NOT NULL CHECK(${unsigned('unresolvedCalls')}), CHECK(tierOrdinal IS NULL` +
    ` OR priceActivityId IS NOT NULL),
    CHECK(tierOrdinal IS NOT NULL OR (uncachedInput=0 AND cacheRead=0 AND cacheWrite=0 AND output=0)),
    FOREIGN KEY(priceActivityId,routeId) REFERENCES price_adoptions(activityId,routeId),
    FOREIGN KEY(priceActivityId,tierOrdinal) REFERENCES price_tiers(priceActivityId,tierOrdinal)`,
)
table(
  'call_cache_inputs',
  `
    callStartActivityId INTEGER PRIMARY KEY ${activity},
    referenceStatus TEXT NOT NULL CHECK(referenceStatus IN ('none','observed','intent-assumed')),
    referenceInputHash TEXT CHECK(referenceInputHash IS NULL OR (${encodedDigest('referenceInputHash')})),
    sharedPrefixTokens INTEGER CHECK(${unsigned('sharedPrefixTokens')}` +
    `), estimationRule TEXT NOT NULL CHECK(estimationRule='ideal-prefix-v1'),
    hotStatus TEXT CHECK(hotStatus IN ('no-prior','known','unsupported-prefix','unknown')),
    hotReferenceInputHash TEXT CHECK(hotReferenceInputHash IS NULL OR (${encodedDigest('hotReferenceInputHash')})),
    hotReferenceInputTokens INTEGER CHECK(${unsigned('hotReferenceInputTokens')}), normalMissTokens INTEGER CHECK(` +
    `${unsigned('normalMissTokens')}),
    CHECK((referenceStatus='none' AND referenceInputHash IS NULL AND sharedPrefixTokens=0)
      OR (referenceStatus='observed' AND referenceInputHash IS NOT NULL AND sharedPrefixTokens IS NOT NULL)
      OR (referenceStatus='intent-assumed' AND ((referenceInputHash IS NULL)=(sharedPrefixTokens IS NULL)))),
    CHECK((hotStatus IS NULL AND hotReferenceInputHash IS NULL AND hotReferenceInputTokens IS NULL` +
    ` AND normalMissTokens IS NULL)
      OR (hotStatus='no-prior' AND hotReferenceInputHash IS NULL AND hotReferenceInputTokens IS NULL` +
    ` AND normalMissTokens IS NULL)
      OR (hotStatus='known' AND hotReferenceInputHash IS NOT NULL AND hotReferenceInputTokens IS NOT NULL` +
    ` AND normalMissTokens IS NOT NULL)
      OR (hotStatus='unsupported-prefix' AND hotReferenceInputHash IS NOT NULL` +
    ` AND hotReferenceInputTokens IS NOT NULL AND normalMissTokens IS NULL)
      OR (hotStatus='unknown' AND normalMissTokens IS NULL))`,
)

const purposes = ['foreground', 'summary', 'decision'] as const
const quantities = ['UncachedInput', 'CacheRead', 'CacheWrite', 'Output'] as const
/** Pure DDL column rendering, repeated for each original local/provider table. */
function prefixQuantityColumns(): string {
  return purposes
    .flatMap((purpose) =>
      quantities.map(
        (quantity) =>
          `${purpose}${quantity} INTEGER NOT NULL CHECK(${unsigned(purpose + quantity)})`,
      ),
    )
    .join(',\n    ')
}

for (const name of ['local_prefixes', 'provider_prefixes']) {
  table(
    name,
    `
    entryActivityId INTEGER PRIMARY KEY REFERENCES ${name === 'local_prefixes' ? 'local' : 'provider'}_measurements(activityId),
    routeId INTEGER NOT NULL ${route},
    ${prefixQuantityColumns()}`,
  )
}
table(
  'call_accounting_counts',
  `
    routeId INTEGER NOT NULL ${route}, purpose TEXT NOT NULL CHECK(purpose IN ('foreground','summary','decision')),
    calls INTEGER NOT NULL CHECK(${unsigned('calls')}), openCalls INTEGER NOT NULL CHECK(${unsigned('openCalls')}` +
    ` AND openCalls<=calls),
    localIncompleteCalls INTEGER NOT NULL CHECK(${unsigned('localIncompleteCalls')}` +
    ` AND localIncompleteCalls<=calls),
    providerIncompleteCalls INTEGER NOT NULL CHECK(${unsigned('providerIncompleteCalls')}` +
    ` AND providerIncompleteCalls<=calls),
    unassociatedSettlements INTEGER NOT NULL CHECK(${unsigned('unassociatedSettlements')}` +
    ` AND unassociatedSettlements<=calls),
    lastUnassociatedSettlementActivityId INTEGER REFERENCES foreground_settlements(eventActivityId),
    CHECK((unassociatedSettlements=0)=(lastUnassociatedSettlementActivityId IS NULL)),
    CHECK(purpose='foreground' OR unassociatedSettlements=0), PRIMARY KEY(routeId,purpose)`,
)
table(
  'economic_intervals',
  `
    measurementActivityId INTEGER PRIMARY KEY REFERENCES block_measurements(activityId), exitActivityId INTEGER ` +
    `${activity},
    CHECK(exitActivityId IS NULL OR exitActivityId>=measurementActivityId)`,
)
table(
  'foreground_settlements',
  `
    eventActivityId INTEGER PRIMARY KEY REFERENCES raw_events(activityId), routeId INTEGER NOT NULL ${route},
    hasBillingEvidence INTEGER NOT NULL CHECK(hasBillingEvidence IN (0,1)),
    priceActivityId INTEGER ${price}, tierOrdinal INTEGER CHECK(${unsigned('tierOrdinal')}),
    routeEvidenceOrdinal INTEGER CHECK(routeEvidenceOrdinal BETWEEN 1 AND ${max}),
    priceEvidenceOrdinal INTEGER CHECK(priceEvidenceOrdinal BETWEEN 1 AND ${max}),
    groupEvidenceOrdinal INTEGER CHECK(groupEvidenceOrdinal BETWEEN 1 AND ${max}),
    CHECK((hasBillingEvidence=1)=(routeEvidenceOrdinal IS NOT NULL)),
    CHECK(tierOrdinal IS NULL OR priceActivityId IS NOT NULL),
    CHECK((priceActivityId IS NOT NULL AND hasBillingEvidence=1)=(priceEvidenceOrdinal IS NOT NULL)),
    CHECK((tierOrdinal IS NOT NULL AND hasBillingEvidence=1)=(groupEvidenceOrdinal IS NOT NULL)),
    FOREIGN KEY(priceActivityId,routeId) REFERENCES price_adoptions(activityId,routeId),
    FOREIGN KEY(priceActivityId,tierOrdinal) REFERENCES price_tiers(priceActivityId,tierOrdinal)`,
)
table(
  'foreground_waiting_history',
  `
    activityId INTEGER NOT NULL ${activity}, routeId INTEGER NOT NULL ${route}, priceActivityId INTEGER NOT NULL ` +
    `${price},
    tierOrdinal INTEGER NOT NULL CHECK(${unsigned('tierOrdinal')}),
    compressibleTokens INTEGER NOT NULL CHECK(${signed('compressibleTokens')}),
    unpreparedWaitingTokens INTEGER NOT NULL CHECK(${unsigned('unpreparedWaitingTokens')}),
    compressibleTokenCalls INTEGER NOT NULL CHECK(${signed('compressibleTokenCalls')}),
    unpreparedTokenCalls INTEGER NOT NULL CHECK(${unsigned('unpreparedTokenCalls')}),
    PRIMARY KEY(activityId,routeId,priceActivityId,tierOrdinal),
    FOREIGN KEY(priceActivityId,routeId) REFERENCES price_adoptions(activityId,routeId),
    FOREIGN KEY(priceActivityId,tierOrdinal) REFERENCES price_tiers(priceActivityId,tierOrdinal)`,
)
table(
  'foreground_tier_boundaries',
  `
    routeId INTEGER NOT NULL ${route}, priceActivityId INTEGER NOT NULL ${price}, resetActivityId INTEGER NOT NULL ` +
    `${activity},
    tierOrdinal INTEGER NOT NULL CHECK(tierOrdinal BETWEEN 1 AND ${max}),
    crossingSettlementActivityId INTEGER NOT NULL REFERENCES foreground_settlements(eventActivityId),
    inputTokens INTEGER NOT NULL CHECK(${unsigned('inputTokens')}), normalMissTokens INTEGER CHECK(` +
    `${unsigned('normalMissTokens')}),
    hotReferenceInputHash TEXT CHECK(hotReferenceInputHash IS NULL OR (${encodedDigest('hotReferenceInputHash')})),
    supportStatus TEXT NOT NULL CHECK(supportStatus IN ('hot-append','unsupported-prefix','unknown')),
    PRIMARY KEY(routeId,priceActivityId,resetActivityId,tierOrdinal), ` +
    `UNIQUE(crossingSettlementActivityId,tierOrdinal),
    CHECK((supportStatus='hot-append' AND normalMissTokens IS NOT NULL AND hotReferenceInputHash IS NOT NULL)
      OR (supportStatus IN ('unsupported-prefix','unknown') AND normalMissTokens IS NULL)),
    CHECK(normalMissTokens IS NULL OR normalMissTokens<=inputTokens),
    FOREIGN KEY(priceActivityId,routeId) REFERENCES price_adoptions(activityId,routeId),
    FOREIGN KEY(priceActivityId,tierOrdinal) REFERENCES price_tiers(priceActivityId,tierOrdinal)`,
)
table(
  'preparation_volume',
  `
    pendingTokens INTEGER NOT NULL CHECK(${signed('pendingTokens')}),
    pendingMeasurements INTEGER NOT NULL CHECK(${unsigned('pendingMeasurements')})`,
)
table(
  'session_statistics',
  `
    sealedBlocks INTEGER NOT NULL CHECK(${unsigned('sealedBlocks')}),
    summarizedBlocks INTEGER NOT NULL CHECK(${unsigned('summarizedBlocks')} AND summarizedBlocks<=sealedBlocks),
    reducedBlocks INTEGER NOT NULL CHECK(${unsigned('reducedBlocks')}),
    minimalBlocks INTEGER NOT NULL CHECK(${unsigned('minimalBlocks')}),
    hiddenBlocks INTEGER NOT NULL CHECK(${unsigned('hiddenBlocks')}),
    completedCompressions INTEGER NOT NULL CHECK(${unsigned('completedCompressions')}),
    compressibleTokens INTEGER NOT NULL CHECK(${signed('compressibleTokens')}),
    unpreparedWaitingTokens INTEGER NOT NULL CHECK(${unsigned('unpreparedWaitingTokens')}),
    CHECK(reducedBlocks+minimalBlocks+hiddenBlocks<=summarizedBlocks)`,
)

table(
  'decision_tasks',
  `
    startActivityId INTEGER PRIMARY KEY ${activity}, contextMeasurementActivityId INTEGER NOT NULL ${measurement},
    foregroundHistoryMeasurementActivityId INTEGER NOT NULL ${history}, schedulingRouteId INTEGER NOT NULL ${route},
    force INTEGER NOT NULL CHECK(force IN (0,1)), endActivityId INTEGER UNIQUE ${activity},
    CHECK(contextMeasurementActivityId<startActivityId), CHECK(foregroundHistoryMeasurementActivityId<startActivityId),
    CHECK(endActivityId IS NULL OR endActivityId>startActivityId)`,
)
table(
  'decision_task_targets',
  `
    taskStartActivityId INTEGER NOT NULL REFERENCES decision_tasks(startActivityId), blockNumber INTEGER NOT NULL ` +
    `${block},
    measurementActivityId INTEGER NOT NULL, PRIMARY KEY(taskStartActivityId,blockNumber),
    FOREIGN KEY(measurementActivityId,blockNumber) REFERENCES block_measurements(activityId,blockNumber)`,
)
const statuses = "'known','not-applicable','unknown','approximate','omitted-positive'"
table(
  'decisions',
  `
    activityId INTEGER PRIMARY KEY REFERENCES decision_tasks(endActivityId), decisionKey TEXT NOT NULL UNIQUE ` +
    `CHECK(length(decisionKey)>0),
    lowerTolerance REAL NOT NULL CHECK(${amount('lowerTolerance')} AND lowerTolerance>=0),
    Hkv REAL CHECK(${amount('Hkv')}), Hquality REAL CHECK(${amount('Hquality')}), J REAL CHECK(${amount('J')}),
    Bnow REAL CHECK(${amount('Bnow')}), Kcache REAL CHECK(${amount('Kcache')}),
    HStatus TEXT NOT NULL CHECK(HStatus IN (${statuses})), qualityStatus TEXT NOT NULL CHECK(qualityStatus IN (` +
    `${statuses})),
    JStatus TEXT NOT NULL CHECK(JStatus IN (${statuses})), BStatus TEXT NOT NULL CHECK(BStatus IN (${statuses})),
    KStatus TEXT NOT NULL CHECK(KStatus IN (${statuses})), modelRule TEXT NOT NULL CHECK(length(modelRule)>0),
    netMeasurementActivityId INTEGER ${measurement}, beforeMeasurementActivityId INTEGER ${measurement}` +
    `, beforeAdoptionActivityId INTEGER UNIQUE ${activity},
    CHECK((beforeMeasurementActivityId IS NULL)=(beforeAdoptionActivityId IS NULL)),
    CHECK(beforeMeasurementActivityId IS NULL OR activityId<beforeMeasurementActivityId` +
    ` AND beforeMeasurementActivityId<beforeAdoptionActivityId),
    CHECK((HStatus IN ('known','approximate'))=(Hkv IS NOT NULL)),
    CHECK((qualityStatus IN ('known','approximate'))=(Hquality IS NOT NULL)),
    CHECK((JStatus IN ('known','approximate'))=(J IS NOT NULL)),
    CHECK((BStatus IN ('known','approximate'))=(Bnow IS NOT NULL)),
    CHECK((KStatus IN ('known','approximate'))=(Kcache IS NOT NULL))`,
)
table(
  'decision_choices',
  `
    decisionActivityId INTEGER NOT NULL REFERENCES decisions(activityId), blockNumber INTEGER NOT NULL ${block},
    targetRepresentation TEXT NOT NULL CHECK(targetRepresentation IN ('raw','reduced','minimal','hidden')),
    retentionLevel INTEGER CHECK(retentionLevel BETWEEN 1 AND 4), PRIMARY KEY(decisionActivityId,blockNumber),
    CHECK((targetRepresentation='hidden')=(retentionLevel IS NULL))`,
)
for (const name of ['authorized_applications', 'pending_applications']) {
  table(
    name,
    `decisionActivityId INTEGER NOT NULL, blockNumber INTEGER NOT NULL,
    PRIMARY KEY(decisionActivityId,blockNumber), FOREIGN KEY(decisionActivityId,blockNumber) REFERENCES ` +
      `${name === 'authorized_applications' ? 'decision_choices' : 'authorized_applications'}` +
      '(decisionActivityId,blockNumber)',
  )
}
table(
  'decision_cache_evidence',
  `
    decisionActivityId INTEGER NOT NULL REFERENCES decisions(activityId), routeId INTEGER NOT NULL ${route},
    priceActivityId INTEGER ${price}, postTierOrdinal INTEGER CHECK(${unsigned('postTierOrdinal')}),
    referenceStatus TEXT NOT NULL CHECK(referenceStatus IN ('none','observed','uncertain')),
    referenceInputHash TEXT CHECK(referenceInputHash IS NULL OR (${encodedDigest('referenceInputHash')})),
    sharedPrefixTokens INTEGER CHECK(${unsigned('sharedPrefixTokens')}), rewritePosition INTEGER NOT NULL CHECK(` +
    `${unsigned('rewritePosition')}),
    rebuildTokens INTEGER CHECK(${unsigned('rebuildTokens')}` +
    `), intersectionStatus TEXT NOT NULL CHECK(intersectionStatus IN ('none','known','unknown')),
    referenceAlternativesJson TEXT CHECK(referenceAlternativesJson IS NULL` +
    ` OR json_valid(referenceAlternativesJson)),
    PRIMARY KEY(decisionActivityId,routeId), CHECK(postTierOrdinal IS NULL OR priceActivityId IS NOT NULL),
    CHECK(referenceStatus='uncertain' OR referenceAlternativesJson IS NULL),
    FOREIGN KEY(priceActivityId,routeId) REFERENCES price_adoptions(activityId,routeId),
    FOREIGN KEY(priceActivityId,postTierOrdinal) REFERENCES price_tiers(priceActivityId,tierOrdinal)`,
)
table(
  'decision_tier_terms',
  `
    decisionActivityId INTEGER NOT NULL REFERENCES decisions(activityId), tierOrdinal INTEGER NOT NULL ` +
    `CHECK(tierOrdinal BETWEEN 1 AND ${max}),
    boundarySettlementActivityId INTEGER REFERENCES foreground_settlements(eventActivityId), ` +
    `previewMeasurementActivityId INTEGER ${measurement},
    supportStartActivityId INTEGER NOT NULL CHECK(${unsigned('supportStartActivityId')}),
    priorEvidenceCalls INTEGER NOT NULL CHECK(${unsigned('priorEvidenceCalls')}` +
    `), inputTokens INTEGER NOT NULL CHECK(${unsigned('inputTokens')}),
    normalMissTokens INTEGER CHECK(${unsigned('normalMissTokens')}),
    hotReferenceInputHash TEXT CHECK(hotReferenceInputHash IS NULL OR (${encodedDigest('hotReferenceInputHash')})),
    outputMeasurementActivityId INTEGER ${measurement}, termStatus TEXT NOT NULL CHECK(termStatus IN (${statuses}` +
    `,'unsupported-prefix')),
    PRIMARY KEY(decisionActivityId,tierOrdinal), CHECK((boundarySettlementActivityId IS ` +
    'NULL)!=(previewMeasurementActivityId IS NULL))',
)
table(
  'decision_uncached_targets',
  `
    decisionActivityId INTEGER NOT NULL, blockNumber INTEGER NOT NULL,
    classification TEXT NOT NULL CHECK(classification IN ('uncached','cached','excluded-boundary','unknown')),
    rangeStart INTEGER NOT NULL CHECK(${unsigned('rangeStart')}), rangeEnd INTEGER NOT NULL CHECK(` +
    `${unsigned('rangeEnd')} AND rangeEnd>=rangeStart),
    PRIMARY KEY(decisionActivityId,blockNumber), FOREIGN KEY(decisionActivityId,blockNumber) REFERENCES ` +
    'decision_choices(decisionActivityId,blockNumber)',
)
table(
  'replacement_receipts',
  `
    activityId INTEGER PRIMARY KEY REFERENCES raw_events(activityId), decisionActivityId INTEGER NOT NULL, ` +
    `blockNumber INTEGER NOT NULL,
    UNIQUE(decisionActivityId,blockNumber), UNIQUE(activityId,decisionActivityId),
    FOREIGN KEY(decisionActivityId,blockNumber) REFERENCES authorized_applications(decisionActivityId,blockNumber)`,
)
table(
  'compression_completions',
  `
    activityId INTEGER PRIMARY KEY REFERENCES replacement_receipts(activityId), decisionActivityId INTEGER NOT NULL ` +
    `UNIQUE REFERENCES decisions(activityId),
    afterMeasurementActivityId INTEGER NOT NULL ${measurement},
    FOREIGN KEY(activityId,decisionActivityId) REFERENCES replacement_receipts(activityId,decisionActivityId)`,
)

// Actual source kinds and real call ownership are checked in addition to ordinary foreign keys.
for (const [name, column, kinds] of [
  ['blocks', 'sealActivityId', ['block-seal']],
  ['block_ratings', 'activityId', ['summary-batch-end', 'decision', 'raw-event']],
  ['block_expiries', 'activityId', ['block-expiry']],
  ['foreground_requests', 'startActivityId', ['foreground-request-start']],
  ['maintenance_calls', 'startActivityId', ['maintenance-call-start']],
  ['maintenance_calls', 'taskStartActivityId', ['summary-batch-start', 'decision-task-start']],
  ['summary_batches', 'startActivityId', ['summary-batch-start']],
  ['summary_batches', 'sourceEndActivityId', ['block-seal']],
  ['summary_validations', 'activityId', ['summary-validation']],
  ['price_adoptions', 'activityId', ['price-adoption']],
  ['foreground_history_measurements', 'activityId', ['foreground-history-measurement']],
  ['foreground_history_measurements', 'dependsOnActivityId', ['raw-event']],
  ['local_measurements', 'activityId', ['local-measurement']],
  ['block_measurements', 'activityId', ['block-measurement']],
  ['provider_measurements', 'activityId', ['provider-measurement']],
  ['decision_tasks', 'startActivityId', ['decision-task-start']],
  ['decisions', 'activityId', ['decision']],
  ['decisions', 'beforeAdoptionActivityId', ['before-adoption']],
  ['foreground_tier_boundaries', 'resetActivityId', ['enrollment', 'raw-event']],
  [
    'pending_call_calculations',
    'callStartActivityId',
    ['foreground-request-start', 'maintenance-call-start'],
  ],
  [
    'call_cache_inputs',
    'callStartActivityId',
    ['foreground-request-start', 'maintenance-call-start'],
  ],
] as const)
  typed(name, column, kinds, ['sealActivityId', 'beforeAdoptionActivityId'].includes(column))

for (const name of [
  'foreground_requests',
  'maintenance_calls',
  'summary_batches',
  'decision_tasks',
]) {
  oneFill(
    name,
    name.includes('requests') || name === 'maintenance_calls'
      ? [
          'endActivityId',
          'endKind',
          'endPullObserved',
          ...(name === 'foreground_requests' ? ['endPayloadId'] : []),
        ]
      : ['endActivityId'],
  )
  const kinds: ActivityKind[] =
    name === 'foreground_requests'
      ? ['raw-event', 'foreground-request-end']
      : name === 'maintenance_calls'
        ? ['maintenance-call-end']
        : name === 'summary_batches'
          ? ['summary-batch-end']
          : ['decision']
  typed(name, 'endActivityId', kinds, true)
  constraint(
    name,
    'end_source',
    'NEW.endActivityId IS NOT NULL AND (SELECT resultOfActivityId FROM activities' +
      ' WHERE activityId=NEW.endActivityId) IS NOT NEW.startActivityId',
    'End does not complete this start',
  )
}
constraint(
  'foreground_requests',
  'end_kind',
  'NEW.endActivityId IS NOT NULL AND (SELECT kind FROM activities WHERE activityId=NEW.endActivityId)!=CASE ' +
    "NEW.endKind WHEN 'committed' THEN 'raw-event' ELSE 'foreground-request-end' END",
  'Foreground end kind disagrees with its source',
)
constraint(
  'maintenance_input_parts',
  'response_source',
  `NEW.responseEndActivityId IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM maintenance_calls AS current` +
    ` JOIN maintenance_calls AS prior ON current.taskStartActivityId=prior.taskStartActivityId
  WHERE current.startActivityId=NEW.callStartActivityId AND prior.endActivityId=NEW.responseEndActivityId` +
    ' AND prior.endActivityId<NEW.callStartActivityId)',
  'Response part is not an earlier call of this task',
)
constraint(
  'pending_call_calculations',
  'ended',
  'NOT EXISTS(SELECT 1 FROM foreground_requests WHERE startActivityId=NEW.callStartActivityId' +
    ` AND endActivityId IS NOT NULL AND endPullObserved IS NOT 0)
  AND NOT EXISTS(SELECT 1 FROM maintenance_calls WHERE startActivityId=NEW.callStartActivityId` +
    ' AND endActivityId IS NOT NULL AND endPullObserved IS NOT 0)',
  'Pending calculation requires a real participating end',
)
// The event envelope type does not distinguish append from replacement or real user from
// management marker. Those properties are validated against the complete source by its writer.
constraint(
  'user_inputs',
  'source_type',
  `COALESCE((SELECT eventType FROM raw_events WHERE activityId=NEW.eventActivityId),'')!='user/message'`,
  'User protection requires a real user message',
)
constraint(
  'tool_calls',
  'source_type',
  'COALESCE((SELECT eventType FROM raw_events' +
    ` WHERE activityId=NEW.eventActivityId),'') NOT IN ('assistant/message','assistant/attempt')
  OR (NEW.resultEventActivityId IS NOT NULL AND COALESCE((SELECT eventType FROM raw_events` +
    " WHERE activityId=NEW.resultEventActivityId),'')!='tool/result')",
  'Tool relation has the wrong raw source',
)
constraint(
  'blocks',
  'tag_type',
  '(COALESCE((SELECT eventType FROM raw_events' +
    ` WHERE seq=NEW.startTagSeq),'')!='user/message')
  OR (NEW.endTagSeq IS NOT NULL AND COALESCE((SELECT eventType FROM raw_events` +
    " WHERE seq=NEW.endTagSeq),'')!='user/message')",
  'Block boundary requires an actual tag message',
)
constraint(
  'blocks',
  'expiry_block',
  'NEW.expiryActivityId IS NOT NULL AND NOT EXISTS(SELECT 1 FROM block_expiries WHERE activityId=NEW.expiryActivityId' +
    ' AND blockNumber=NEW.number AND ratingActivityId=NEW.currentRatingActivityId)',
  'Expiry does not belong to the current block rating',
)
constraint(
  'block_measurements',
  'context_kind',
  'COALESCE((SELECT kind FROM local_measurements' +
    " WHERE activityId=NEW.contextMeasurementActivityId),'') NOT IN ('context','plan','after')",
  'Block sample needs an actual context measurement',
)
constraint(
  'block_ratings',
  'rating_source',
  "((SELECT kind FROM activities WHERE activityId=NEW.activityId)='raw-event' AND NOT EXISTS(SELECT 1" +
    ` FROM replacement_receipts WHERE activityId=NEW.activityId AND blockNumber=NEW.blockNumber))
  OR ((SELECT kind FROM activities WHERE activityId=NEW.activityId)='summary-batch-end' AND NOT EXISTS(SELECT 1` +
    ` FROM summary_results WHERE completionActivityId=NEW.activityId AND blockNumber=NEW.blockNumber))
  OR ((SELECT kind FROM activities WHERE activityId=NEW.activityId)='decision' AND NOT EXISTS(SELECT 1` +
    ' FROM decision_choices WHERE decisionActivityId=NEW.activityId AND blockNumber=NEW.blockNumber' +
    " AND targetRepresentation!='hidden'))",
  'Rating has no matching accepted source',
)
constraint(
  'block_ratings',
  'initial_level',
  `NEW.retentionLevel=0 AND (SELECT kind FROM activities WHERE activityId=NEW.activityId)!='summary-batch-end'`,
  'L0 is only an initial raw rating',
)
constraint(
  'summary_results',
  'accepted_source',
  'NOT EXISTS(SELECT 1 FROM summary_batches AS batch' +
    ` JOIN summary_targets AS target ON target.batchStartActivityId=batch.startActivityId
  JOIN summary_validations AS validation ON validation.activityId=NEW.acceptedAtValidationActivityId
  JOIN maintenance_calls AS call ON call.endActivityId=validation.callEndActivityId` +
    ` AND call.taskStartActivityId=batch.startActivityId
  JOIN summary_validation_targets AS accepted ON accepted.validationActivityId=validation.activityId` +
    ` AND accepted.blockNumber=NEW.blockNumber
  WHERE batch.endActivityId=NEW.completionActivityId AND target.blockNumber=NEW.blockNumber` +
    " AND accepted.status='accepted')",
  'Summary result is outside its complete batch validation',
)
constraint(
  'summary_validation_targets',
  'task_target',
  'NOT EXISTS(SELECT 1 FROM summary_validations AS validation' +
    ` JOIN maintenance_calls AS call ON call.endActivityId=validation.callEndActivityId
  JOIN summary_targets AS target ON target.batchStartActivityId=call.taskStartActivityId` +
    ' WHERE validation.activityId=NEW.validationActivityId AND target.blockNumber=NEW.blockNumber)',
  'Validation target is outside its summary task',
)
constraint(
  'price_tiers',
  'ordinal_order',
  'NEW.tierOrdinal>0 AND NOT EXISTS(SELECT 1 FROM price_tiers WHERE priceActivityId=NEW.priceActivityId' +
    ' AND tierOrdinal=NEW.tierOrdinal-1 AND lowerBoundTokens<NEW.lowerBoundTokens)',
  'Price tiers must be a consecutive increasing rule',
)
constraint(
  'local_measurements',
  'source_kind',
  "(NEW.kind='call' AND NOT EXISTS(SELECT 1 FROM foreground_requests WHERE endActivityId=NEW.dependsOnActivityId" +
    ` AND endPullObserved IS NOT 0)
  AND NOT EXISTS(SELECT 1 FROM maintenance_calls WHERE endActivityId=NEW.dependsOnActivityId` +
    ` AND endPullObserved IS NOT 0))
  OR (NEW.kind='plan' AND NOT EXISTS(SELECT 1 FROM maintenance_calls WHERE endActivityId=NEW.dependsOnActivityId` +
    ` AND taskStartActivityId=NEW.decisionTaskStartActivityId))
  OR (NEW.kind='after' AND NOT EXISTS(SELECT 1 FROM replacement_receipts WHERE activityId=NEW.dependsOnActivityId))`,
  'Local measurement has no matching actual source',
)
constraint(
  'local_measurements',
  'quality_baseline',
  `NEW.baselineMeasurementActivityId IS NOT NULL AND NEW.baselineMeasurementActivityId!=NEW.activityId
  AND NOT EXISTS(SELECT 1 FROM local_measurements WHERE activityId=NEW.baselineMeasurementActivityId` +
    ' AND baselineMeasurementActivityId=activityId)',
  'Quality baseline is not a real baseline measurement',
)
constraint(
  'provider_measurements',
  'source_kind',
  'NOT EXISTS(SELECT 1 FROM foreground_requests WHERE endActivityId=NEW.dependsOnActivityId' +
    ` AND endPullObserved IS NOT 0)
  AND NOT EXISTS(SELECT 1 FROM maintenance_calls WHERE endActivityId=NEW.dependsOnActivityId` +
    ` AND endPullObserved IS NOT 0)
  AND NOT EXISTS(SELECT 1 FROM foreground_settlements JOIN activities ON activityId=eventActivityId` +
    ' WHERE eventActivityId=NEW.dependsOnActivityId AND resultOfActivityId IS NULL)',
  'Provider measurement has no matching actual end or unassociated settlement',
)
for (const name of ['local_measurements', 'provider_measurements']) {
  constraint(
    name,
    'unassociated_price',
    'NEW.priceActivityId IS NOT NULL AND EXISTS(SELECT 1 FROM activities WHERE activityId=NEW.dependsOnActivityId' +
      " AND kind='raw-event' AND resultOfActivityId IS NULL)",
    'An unassociated settlement cannot prove an original price',
  )
}
constraint(
  'foreground_settlements',
  'source_type',
  'COALESCE((SELECT eventType FROM raw_events' +
    " WHERE activityId=NEW.eventActivityId),'') NOT IN ('assistant/message','assistant/attempt')",
  'Settlement requires a real assistant raw event',
)
constraint(
  'foreground_settlements',
  'unassociated_price',
  'NEW.priceActivityId IS NOT NULL AND (SELECT resultOfActivityId FROM activities' +
    ' WHERE activityId=NEW.eventActivityId) IS NULL',
  'An unassociated settlement cannot prove an original price',
)
constraint(
  'call_cache_inputs',
  'call_kind',
  '((SELECT kind FROM activities' +
    " WHERE activityId=NEW.callStartActivityId)='foreground-request-start')!=(NEW.hotStatus IS NOT NULL)",
  'Only foreground starts carry normal-hot evidence',
)
constraint(
  'foreground_tier_boundaries',
  'source_group',
  'NOT EXISTS(SELECT 1 FROM foreground_settlements WHERE eventActivityId=NEW.crossingSettlementActivityId' +
    ' AND routeId=NEW.routeId AND priceActivityId=NEW.priceActivityId AND hasBillingEvidence=1)',
  'Tier boundary has no matching real settlement group',
)
constraint(
  'foreground_tier_boundaries',
  'reset_source',
  "(SELECT kind FROM activities WHERE activityId=NEW.resetActivityId)='raw-event' AND NOT EXISTS(SELECT 1" +
    ' FROM replacement_receipts WHERE activityId=NEW.resetActivityId)',
  'A J reset is an actual receipt or initial enrollment',
)
constraint(
  'decision_tasks',
  'context_source',
  "NOT EXISTS(SELECT 1 FROM local_measurements WHERE activityId=NEW.contextMeasurementActivityId AND kind='context'" +
    ' AND foregroundHistoryMeasurementActivityId=NEW.foregroundHistoryMeasurementActivityId)',
  'Decision context and history must be the same accepted precheck',
)
constraint(
  'decisions',
  'net_source',
  'NEW.netMeasurementActivityId IS NOT NULL AND NOT EXISTS(SELECT 1 FROM local_measurements' +
    ` JOIN activities AS decision ON decision.activityId=NEW.activityId
  WHERE local_measurements.activityId=NEW.netMeasurementActivityId AND local_measurements.kind='plan'` +
    ' AND local_measurements.decisionTaskStartActivityId=decision.resultOfActivityId)',
  'Decision plan is not owned by this task',
)
constraint(
  'decisions',
  'before_source',
  'NEW.beforeMeasurementActivityId IS NOT NULL AND NOT EXISTS(SELECT 1 FROM local_measurements' +
    " WHERE activityId=NEW.beforeMeasurementActivityId AND kind='context' AND basisActivityId>=NEW.activityId)",
  'Before adoption requires a post-authorization context',
)
constraint(
  'decision_choices',
  'task_target',
  'NOT EXISTS(SELECT 1 FROM activities AS decision' +
    ' JOIN decision_task_targets AS target ON target.taskStartActivityId=decision.resultOfActivityId' +
    ' WHERE decision.activityId=NEW.decisionActivityId AND target.blockNumber=NEW.blockNumber)',
  'Choice is outside the fixed decision targets',
)
constraint(
  'decision_tier_terms',
  'preview_owner',
  'NEW.previewMeasurementActivityId IS NOT NULL AND NOT EXISTS(SELECT 1 FROM decisions' +
    ` JOIN activities AS decision ON decision.activityId=decisions.activityId
  JOIN decision_tasks AS task ON task.startActivityId=decision.resultOfActivityId
  WHERE decisions.activityId=NEW.decisionActivityId` +
    ' AND task.contextMeasurementActivityId=NEW.previewMeasurementActivityId)',
  'Preview must use the fixed decision context',
)
constraint(
  'replacement_receipts',
  'before_source',
  'NOT EXISTS(SELECT 1 FROM decisions WHERE activityId=NEW.decisionActivityId AND beforeAdoptionActivityId IS NOT NULL' +
    ` AND beforeAdoptionActivityId<NEW.activityId)
  OR COALESCE((SELECT eventType FROM raw_events` +
    " WHERE activityId=NEW.activityId),'') NOT IN ('user/message','system/message')",
  'Receipt requires its actual replacement after before adoption',
)
constraint(
  'compression_completions',
  'after_source',
  "NOT EXISTS(SELECT 1 FROM local_measurements WHERE activityId=NEW.afterMeasurementActivityId AND kind='after'" +
    ' AND dependsOnActivityId=NEW.activityId AND baselineMeasurementActivityId=activityId)',
  'Completion requires its actual final after baseline',
)

oneFill('blocks', [
  'endTagSeq',
  'sealActivityId',
  'foregroundHistoryMeasurementActivityId',
  'summaryActivityId',
])
oneFill('tool_calls', ['resultEventActivityId'])
oneFill('economic_intervals', ['exitActivityId'])
oneFill('decisions', ['beforeMeasurementActivityId', 'beforeAdoptionActivityId'])
immutable('blocks', ['number', 'hash', 'startTagSeq'])
immutable('tool_calls', ['eventActivityId', 'toolCallId'])
constraint(
  'tool_calls',
  'protection_order',
  `NEW.firstProtectedBlock IS NOT NULL AND NEW.lastProtectedBlock IS NULL`,
  'Tool protection endpoints are paired',
)
const protectionTrigger = 'tool_calls_protection_one_fill'
definitions.push({
  type: 'trigger',
  name: protectionTrigger,
  sql:
    `CREATE TRIGGER ${protectionTrigger} BEFORE UPDATE ON tool_calls BEGIN
  SELECT RAISE(ABORT, 'Tool protection history is immutable') WHERE
    (OLD.firstProtectedBlock IS NOT NULL AND NEW.firstProtectedBlock IS NOT OLD.firstProtectedBlock)
    OR (OLD.lastProtectedBlock IS NOT NULL AND (NEW.lastProtectedBlock IS NULL` +
    ` OR NEW.lastProtectedBlock<OLD.lastProtectedBlock))
    OR (OLD.resultEventActivityId IS NOT NULL AND (NEW.firstProtectedBlock IS NOT OLD.firstProtectedBlock` +
    ' OR NEW.lastProtectedBlock IS NOT OLD.lastProtectedBlock)); END',
})
for (const name of [
  'block_sources',
  'user_inputs',
  'block_ratings',
  'block_expiries',
  'maintenance_input_parts',
  'maintenance_responses',
  'summary_targets',
  'summary_results',
  'summary_validations',
  'summary_validation_targets',
  'price_adoptions',
  'price_tiers',
  'call_cache_inputs',
  'local_prefixes',
  'provider_prefixes',
  'foreground_settlements',
  'foreground_waiting_history',
  'foreground_tier_boundaries',
  'decision_task_targets',
  'decision_choices',
  'authorized_applications',
  'decision_cache_evidence',
  'decision_tier_terms',
  'decision_uncached_targets',
  'replacement_receipts',
  'compression_completions',
]) {
  const nameOfTrigger = `${name}_immutable`
  definitions.push({
    type: 'trigger',
    name: nameOfTrigger,
    sql:
      `CREATE TRIGGER ${nameOfTrigger} BEFORE UPDATE ON ${name}` +
      " BEGIN SELECT RAISE(ABORT, 'Accepted facts are immutable'); END",
  })
}
immutable('economic_intervals', ['measurementActivityId'])
immutable('decisions', [
  'activityId',
  'decisionKey',
  'lowerTolerance',
  'Hkv',
  'Hquality',
  'J',
  'Bnow',
  'Kcache',
  'HStatus',
  'qualityStatus',
  'JStatus',
  'BStatus',
  'KStatus',
  'modelRule',
  'netMeasurementActivityId',
])
for (const [name, columns] of [
  [
    'foreground_requests',
    [
      'startActivityId',
      'routeId',
      'inputBasisActivityId',
      'generationOptionsJson',
      'inputOverridePayloadId',
    ],
  ],
  [
    'maintenance_calls',
    [
      'startActivityId',
      'taskStartActivityId',
      'routeId',
      'generationOptionsJson',
      'baseCallStartActivityId',
    ],
  ],
  [
    'summary_batches',
    ['startActivityId', 'sourceEndActivityId', 'basisActivityId', 'instructionPayloadId'],
  ],
  [
    'decision_tasks',
    [
      'startActivityId',
      'contextMeasurementActivityId',
      'foregroundHistoryMeasurementActivityId',
      'schedulingRouteId',
      'force',
    ],
  ],
  [
    'block_measurements',
    [
      'activityId',
      'blockNumber',
      'contextMeasurementActivityId',
      'ratingActivityId',
      'rawContextTokens',
      'reducedContextTokens',
      'minimalContextTokens',
      'hiddenContextTokens',
      'prefixContextTokens',
    ],
  ],
  [
    'foreground_history_measurements',
    [
      'activityId',
      'dependsOnActivityId',
      'tokens',
      'anchorStartSeq',
      'conversionBoundarySeq',
      'anchorOffset',
    ],
  ],
  [
    'local_measurements',
    [
      'activityId',
      'kind',
      'dependsOnActivityId',
      'basisActivityId',
      'controlOverridesJson',
      'inputTokens',
      'reasoningTokens',
      'visibleOutputTokens',
      'cacheRead',
      'cacheWrite',
      'priceActivityId',
      'tierOrdinal',
      'foregroundHistoryMeasurementActivityId',
      'baselineMeasurementActivityId',
      'decisionTaskStartActivityId',
    ],
  ],
  [
    'provider_measurements',
    [
      'activityId',
      'dependsOnActivityId',
      'priceActivityId',
      'tierOrdinal',
      'uncachedInput',
      'cacheRead',
      'cacheWrite',
      'output',
    ],
  ],
] as const)
  immutable(name, columns)

index('blocks_candidates', 'blocks(number) WHERE candidateMeasurementActivityId IS NOT NULL')
index('blocks_unprepared', 'blocks(number) WHERE unpreparedMeasurementActivityId IS NOT NULL')
// The archive corpus enumerates only representations with an actual accepted replacement.
index('blocks_archived', "blocks(number) WHERE representation IN ('reduced','minimal','hidden')")
index(
  'blocks_missing_summary',
  'blocks(number) WHERE sealActivityId IS NOT NULL AND summaryActivityId IS NULL',
)
index(
  'blocks_missing_volume',
  'blocks(number) WHERE sealActivityId IS NOT NULL AND summaryActivityId IS NULL AND volumeMeasurementActivityId IS NULL',
)
// Precheck only visits actual missing members; current protection supplies number bounds.
index(
  'blocks_missing_candidate',
  'blocks(number) WHERE sealActivityId IS NOT NULL AND summaryActivityId IS NOT NULL AND expiryActivityId IS NOT NULL' +
    " AND representation!='hidden' AND candidateMeasurementActivityId IS NULL",
)
index(
  'blocks_missing_unprepared',
  'blocks(number) WHERE sealActivityId IS NOT NULL AND summaryActivityId IS NULL' +
    ' AND unpreparedMeasurementActivityId IS NULL',
)
index(
  'blocks_unexpired',
  'blocks(currentRatingActivityId) WHERE expiryActivityId IS NULL AND currentRatingActivityId IS NOT NULL',
)
index(
  'local_measurements_quality_current',
  'local_measurements(basisActivityId DESC,dependsOnActivityId DESC,activityId DESC)' +
    ' WHERE baselineMeasurementActivityId IS NOT NULL',
)
index(
  'local_measurements_baseline_source',
  'local_measurements(basisActivityId DESC,dependsOnActivityId DESC,activityId DESC)' +
    ' WHERE baselineMeasurementActivityId=activityId',
)
index(
  'local_measurements_baseline_acceptance',
  'local_measurements(activityId DESC) WHERE baselineMeasurementActivityId=activityId',
)
index(
  'local_measurements_context_identity',
  'local_measurements(dependsOnActivityId,basisActivityId,controlOverridesJson,' +
    'foregroundHistoryMeasurementActivityId,baselineMeasurementActivityId)' +
    " WHERE kind='context'",
)
// Loaded task windows need only original context IDs, never the potentially large controls
// in the separate same-I identity index above. Each selected context seeks its own task starts.
index(
  'local_measurements_context_source',
  "local_measurements(dependsOnActivityId,activityId) WHERE kind='context'",
)
index('decision_tasks_context', 'decision_tasks(contextMeasurementActivityId,startActivityId)')
index(
  'foreground_history_measurements_source',
  'foreground_history_measurements(dependsOnActivityId DESC,activityId DESC)',
)
index('block_measurements_block', 'block_measurements(blockNumber,activityId)')
index(
  'block_measurements_complete',
  'block_measurements(blockNumber,activityId DESC) WHERE reducedContextTokens IS NOT NULL' +
    ' AND minimalContextTokens IS NOT NULL',
)
index(
  'block_measurements_context',
  'block_measurements(blockNumber,contextMeasurementActivityId,ratingActivityId)',
)
index('block_ratings_block', 'block_ratings(blockNumber,activityId DESC)')
index('economic_intervals_exit', 'economic_intervals(exitActivityId)')
index(
  'tool_calls_open',
  'tool_calls(eventActivityId,toolCallId) WHERE resultEventActivityId IS NULL',
)
index('tool_calls_protected_range', 'tool_calls(firstProtectedBlock,lastProtectedBlock)')
index(
  'tool_calls_results',
  'tool_calls(resultEventActivityId) WHERE resultEventActivityId IS NOT NULL',
)
index(
  'foreground_requests_route',
  'foreground_requests(routeId,startActivityId DESC) WHERE endPullObserved IS NULL OR endPullObserved=1',
)
index(
  'maintenance_calls_route',
  'maintenance_calls(routeId,startActivityId DESC) WHERE endPullObserved IS NULL OR endPullObserved=1',
)
// Each table's last proven participation must seek past its older uncertain suffix, even
// when a newer observed call in the other table/live owner makes the global Z set empty.
index(
  'foreground_requests_observed_route',
  'foreground_requests(routeId,startActivityId DESC) WHERE endPullObserved=1',
)
index(
  'maintenance_calls_observed_route',
  'maintenance_calls(routeId,startActivityId DESC) WHERE endPullObserved=1',
)
index('maintenance_calls_task', 'maintenance_calls(taskStartActivityId,startActivityId)')
// Loaded raw ranges reach tasks through their genuine last seal; call details fetch only
// the selected call's actual validations. Neither path scans unrelated task/call history.
index('summary_batches_source_end', 'summary_batches(sourceEndActivityId,startActivityId)')
index('summary_validations_call_end', 'summary_validations(callEndActivityId,activityId)')
index('price_adoptions_route', 'price_adoptions(routeId,activityId DESC)')
index(
  'foreground_settlements_route',
  'foreground_settlements(routeId,eventActivityId DESC) WHERE hasBillingEvidence=1',
)
index(
  'foreground_settlements_price',
  'foreground_settlements(priceActivityId,eventActivityId) WHERE hasBillingEvidence=1',
)
index(
  'foreground_settlements_group',
  'foreground_settlements(priceActivityId,tierOrdinal,eventActivityId) WHERE hasBillingEvidence=1',
)
index(
  'foreground_settlements_unclassified',
  'foreground_settlements(eventActivityId) WHERE hasBillingEvidence=1 AND (priceActivityId IS NULL' +
    ' OR tierOrdinal IS NULL)',
)
// Global H exception reads range by event across routes. A real first-crossing proof instead
// probes one route's exceptions; its equality/range prefix must not scan classified calls or
// other routes' unknown history through either the general route or global exception index.
index(
  'foreground_settlements_unclassified_route',
  'foreground_settlements(routeId,eventActivityId) WHERE hasBillingEvidence=1 AND (priceActivityId IS NULL' +
    ' OR tierOrdinal IS NULL)',
)
// Cache potential-reference membership is independent of H billing qualification. Unknown
// no-start failure inputs must remain in one route's source-ordered suffix, including billing=0.
index(
  'foreground_settlements_unassociated_route',
  'foreground_settlements(routeId,eventActivityId) WHERE priceActivityId IS NULL',
)
index(
  'foreground_waiting_history_tail',
  'foreground_waiting_history(priceActivityId,tierOrdinal,activityId DESC)',
)
index('local_measurements_call', "local_measurements(dependsOnActivityId) WHERE kind='call'", true)
export const LOCAL_ENTRY_PREDICATE =
  "kind='call' AND priceActivityId IS NOT NULL AND tierOrdinal IS NOT NULL AND reasoningTokens IS NOT NULL" +
  ' AND visibleOutputTokens IS NOT NULL AND cacheRead IS NOT NULL AND cacheWrite IS NOT NULL'
export const PROVIDER_ENTRY_PREDICATE =
  'priceActivityId IS NOT NULL AND tierOrdinal IS NOT NULL AND uncachedInput IS NOT NULL AND cacheRead IS NOT NULL' +
  ' AND cacheWrite IS NOT NULL AND output IS NOT NULL'
index(
  'local_measurements_valid_entry',
  `local_measurements(priceActivityId,tierOrdinal,activityId DESC) WHERE ${LOCAL_ENTRY_PREDICATE}`,
)
index(
  'provider_measurements_valid_entry',
  `provider_measurements(priceActivityId,tierOrdinal,activityId DESC) WHERE ${PROVIDER_ENTRY_PREDICATE}`,
)
for (const [name, entryName, predicate] of [
  ['local_prefixes', 'local_measurements', LOCAL_ENTRY_PREDICATE],
  ['provider_prefixes', 'provider_measurements', PROVIDER_ENTRY_PREDICATE],
] as const) {
  constraint(
    name,
    'valid_entry',
    `NOT EXISTS(SELECT 1 FROM ${entryName} WHERE activityId=NEW.entryActivityId AND ${predicate})`,
    'Prefix requires a complete priced entry',
  )
}
index(
  'quality_usage_totals_group',
  'quality_usage_totals(priceActivityId,tierOrdinal) WHERE priceActivityId IS NOT NULL AND tierOrdinal IS NOT NULL',
  true,
)
index(
  'quality_usage_totals_unknown_tier',
  'quality_usage_totals(priceActivityId) WHERE priceActivityId IS NOT NULL AND tierOrdinal IS NULL',
  true,
)
index(
  'quality_usage_totals_unknown_price',
  'quality_usage_totals(routeId) WHERE priceActivityId IS NULL AND tierOrdinal IS NULL',
  true,
)
index('preparation_volume_singleton', 'preparation_volume((1))', true)
index('session_statistics_singleton', 'session_statistics((1))', true)
index('replacement_receipts_block', 'replacement_receipts(blockNumber,activityId DESC)')

export const BUSINESS_SCHEMA_DEFINITIONS: readonly SchemaDefinition[] = definitions

import type { WorkspaceBindingPort } from '../../application/capture/turn-capture-processor.js'
import type { GapScanResult } from '../../application/capture/bounded-gap-scanner.js'
import {
  GAP_SCAN_MAX_EVENTS,
  GAP_SCAN_MAX_SESSIONS,
  GAP_SCAN_TIME_SLICE_MS,
} from '../../application/capture/bounded-gap-scanner.js'
import type { RuntimeNotices } from '../../application/capture/runtime-notices.js'
import { canonicalJson } from '../../domain/learn/identity.js'
import { sha256Utf8 } from '../../domain/observe/hashing.js'
import { deriveSessionCwdDigest, deriveSessionLifecycleKey } from '../../domain/observe/signal-key.js'
import {
  GlobalV2Schema,
  deriveLegacyPendingProposalCatalogV2,
} from '../../domain/v2/index.js'
import type { Run2skillV2Domain } from '../dsh-storage/v2-types.js'
import { Run2skillV2GlobalStore } from '../dsh-storage/v2-global-store.js'
import { classifySessionRoot } from './observation.js'
import type { DshSessionEvent, DshSessionHeader } from './types.js'
import type { DshSessionGapReader } from './gap-reader.js'
import {
  advanceDshRequestRouteV2,
  type DshRequestRouteSnapshot,
} from './v2-turn-observation.js'
import {
  DSH_SESSION_LOG_PREFIX_GENESIS,
  deriveDshSessionLogPrefixDigest,
  extendDshSessionLogPrefixDigest,
} from './v2-log-prefix.js'

const EMPTY_COUNTS = Object.freeze({ workItems: 0, lineages: 0, activeLegacyProposals: 0 })

interface RootSnapshot {
  readonly header: DshSessionHeader
  readonly revision: string
  readonly lifecycleKey: string
}

interface PartialScan {
  readonly fromSeq: number
  readonly inspectedEvents: number
}

interface SettledTailScan extends PartialScan {
  readonly revision: string
}

interface SessionRouteCache {
  readonly throughSeq: number
  readonly route?: DshRequestRouteSnapshot
}

export interface FreshV2ActivationResult {
  readonly status: 'ACTIVATED' | 'ALREADY_ACTIVATED'
  readonly observedSessions: number
}

export interface V2GapTurnSink {
  observeTurn(
    header: DshSessionHeader,
    events: readonly DshSessionEvent[],
    turnEndSeq: number,
    workspace: WorkspaceBindingPort,
    recovery: { readonly headerRevision: string; readonly observedLogPrefixDigest: string },
    inheritedRoute?: DshRequestRouteSnapshot,
  ): Promise<
    | { readonly status: 'OBSERVED' }
    | { readonly status: 'CHILD' }
    | { readonly status: 'UNAVAILABLE'; readonly healthCode: string }
  >
}

function lifecycleKey(header: DshSessionHeader): string {
  return deriveSessionLifecycleKey({
    rootSessionId: header.id,
    sessionCreatedAt: header.createdAt,
    sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
  })
}

/**
 * One Session's durable events are not a valid log. This is deterministic for
 * a given revision, so the scanner quarantines that Session instead of failing
 * the whole batch.
 */
class CorruptSessionEventsError extends Error {
  constructor() {
    super('SESSION_LOG_UNAVAILABLE')
  }
}

function assertContiguous(events: readonly DshSessionEvent[], fromSeq: number): void {
  for (let index = 0; index < events.length; index += 1) {
    if (events[index]?.seq !== fromSeq + index) throw new CorruptSessionEventsError()
  }
}

function activationTail(
  events: readonly DshSessionEvent[],
  activationFenceTime: number,
): DshSessionEvent | undefined {
  let openTurn = false
  let tail: DshSessionEvent | undefined
  let index = 0
  for (; index < events.length; index += 1) {
    const event = events[index]!
    if (event.time >= activationFenceTime) break
    if (event.type === 'session/end-seed') {
      openTurn = false
    } else if (event.type === 'turn/start') {
      if (openTurn) throw new CorruptSessionEventsError()
      openTurn = true
    } else if (event.type === 'turn/end') {
      if (!openTurn) throw new CorruptSessionEventsError()
      openTurn = false
    }
    tail = event
  }
  if (!openTurn) return tail

  for (; index < events.length; index += 1) {
    const event = events[index]!
    if (event.type === 'session/end-seed' || event.type === 'turn/end') {
      openTurn = false
      tail = event
      index += 1
      break
    }
  }
  if (openTurn) throw new Error('SESSION_NOT_QUIESCENT')
  for (; index < events.length; index += 1) {
    const event = events[index]!
    if (event.type === 'turn/start') break
    tail = event
  }
  return tail
}

function rootsFromSnapshots(
  snapshots: readonly { readonly header: DshSessionHeader; readonly revision: string }[],
): RootSnapshot[] {
  const roots: RootSnapshot[] = []
  for (const snapshot of snapshots) {
    const classification = classifySessionRoot(snapshot.header)
    if (classification.status === 'CHILD') continue
    if (classification.status !== 'ROOT') throw new Error(classification.healthCode)
    roots.push({
      header: snapshot.header,
      revision: snapshot.revision,
      lifecycleKey: lifecycleKey(snapshot.header),
    })
  }
  return roots.sort((left, right) => left.lifecycleKey.localeCompare(right.lifecycleKey))
}

function v2TablesAreEmpty(domain: Run2skillV2Domain): boolean {
  return domain.table('turn_observations').size === 0
    && domain.table('session_batches').size === 0
    && domain.table('experience_intents').size === 0
    && domain.table('proposal_lineages').size === 0
    && domain.table('legacy_items').size === 0
}

function isUnverifiedInitialCursor(
  cursor: ReturnType<typeof GlobalV2Schema.parse>['sessions'][string] | undefined,
): boolean {
  return cursor !== undefined
    && cursor.observedThroughTurnEndSeq === 0
    && cursor.detectedThroughTurnEndSeq === 0
    && cursor.headerRevision === undefined
    && cursor.observedLogPrefixDigest === undefined
    && cursor.batchManifestBaseline?.afterTurnEndSeq === 0
}

/**
 * Enables v2 as a fresh product. Existing DSH Session history becomes the
 * activation fence; no v1-derived cache or Proposal is copied.
 */
export async function activateFreshRun2skillV2(
  domain: Run2skillV2Domain,
  reader: DshSessionGapReader,
  options: {
    readonly now?: () => string
    readonly signal?: AbortSignal
    readonly onCorrupt?: (root: RootSnapshot) => void
    readonly activationFenceTime?: number
  } = {},
): Promise<FreshV2ActivationResult> {
  const current = GlobalV2Schema.parse(domain.global.get())
  if (current.migration.phase === 'COMMITTED' && current.activation !== undefined) {
    return {
      status: 'ALREADY_ACTIVATED',
      observedSessions: Object.keys(current.activation.observerStartWatermarks).length,
    }
  }
  if (current.migration.phase !== 'NOT_STARTED' || !v2TablesAreEmpty(domain)) {
    throw new Error('V2_CACHE_NOT_EMPTY')
  }

  // Some persistence backends finish reads even after unload. Never consume a late result.
  const listed = await reader.listSnapshots(options.signal)
  options.signal?.throwIfAborted()
  if (listed.status === 'UNAVAILABLE') throw new Error(listed.healthCode)
  const roots = rootsFromSnapshots(listed.snapshots)
  const deferredSessionFences: Record<string, number> = {}
  const observerStartWatermarks: Record<string, {
    nextSeq: number
    observedTailSeq: number
    headerRevision: string
  }> = {}
  const sessions: Record<string, {
    observedThroughTurnEndSeq: number
    detectedThroughTurnEndSeq: number
    headerRevision: string
    observedLogPrefixDigest: string
    openExperienceCarry: []
    updatedAt: string
  }> = {}
  const committedAt = options.now?.() ?? new Date().toISOString()
  const deferCorruptSession = (root: RootSnapshot): void => {
    deferredSessionFences[root.lifecycleKey] = options.activationFenceTime ?? Date.parse(committedAt)
    options.onCorrupt?.(root)
  }

  for (const root of roots) {
    options.signal?.throwIfAborted()
    const read = await reader.readFrom(root.header.id, 0, options.signal)
    options.signal?.throwIfAborted()
    if (read.status === 'UNAVAILABLE') {
      if (read.healthCode !== 'SESSION_LOG_CORRUPT') throw new Error(read.healthCode)
      deferCorruptSession(root)
      continue
    }
    let tail: DshSessionEvent | undefined
    try {
      assertContiguous(read.events, 0)
      if (read.events.length === 0) continue
      tail = activationTail(read.events, options.activationFenceTime ?? Number.POSITIVE_INFINITY)
    } catch (error) {
      if (!(error instanceof CorruptSessionEventsError)) throw error
      deferCorruptSession(root)
      continue
    }
    if (tail === undefined) continue
    observerStartWatermarks[root.lifecycleKey] = {
      nextSeq: tail.seq + 1,
      observedTailSeq: tail.seq,
      headerRevision: root.revision,
    }
    sessions[root.lifecycleKey] = {
      observedThroughTurnEndSeq: tail.seq,
      detectedThroughTurnEndSeq: tail.seq,
      headerRevision: root.revision,
      observedLogPrefixDigest: deriveDshSessionLogPrefixDigest(read.events, tail.seq)!,
      openExperienceCarry: [],
      updatedAt: committedAt,
    }
  }

  const sourceFingerprint = sha256Utf8(canonicalJson({
    cutover: 'FRESH_V2',
    observerStartWatermarks,
  }))
  const activationFenceDigest = sha256Utf8(canonicalJson({
    sourceFingerprint,
    counts: EMPTY_COUNTS,
    committedAt,
  }))
  const emptyPending = deriveLegacyPendingProposalCatalogV2([])
  await domain.global.set(GlobalV2Schema.parse({
    ...current,
    migration: {
      schemaVersion: 1,
      phase: 'COMMITTED',
      source: current.migration.source,
      sourceFingerprint,
      counts: EMPTY_COUNTS,
      startedAt: committedAt,
      updatedAt: committedAt,
      committedAt,
      activationFenceDigest,
    },
    sessions,
    activation: {
      committedAt,
      sourceFingerprint,
      observerStartWatermarks,
      ...(Object.keys(deferredSessionFences).length ? { deferredSessionFences } : {}),
      observerStartWatermarkDigest: sha256Utf8(canonicalJson(observerStartWatermarks)),
      legacyPendingCatalogDigest: emptyPending.digest,
      legacyPendingCandidateCount: 0,
    },
  }))
  return { status: 'ACTIVATED', observedSessions: Object.keys(observerStartWatermarks).length }
}

export class DshV2GapScanner {
  readonly #corruptRevisions = new Map<string, string>()
  readonly #partial = new Map<string, PartialScan>()
  readonly #settledTails = new Map<string, SettledTailScan>()
  readonly #routeCache = new Map<string, SessionRouteCache>()
  readonly #now
  readonly #heapUsed
  readonly #activationFenceTime

  constructor(
    private readonly reader: DshSessionGapReader,
    private readonly domain: Run2skillV2Domain,
    private readonly sink: V2GapTurnSink,
    private readonly workspace: WorkspaceBindingPort,
    private readonly notices: RuntimeNotices,
    options: {
      readonly now?: () => number
      readonly heapUsed?: () => number
      readonly activationFenceTime?: number
    } = {},
  ) {
    this.#now = options.now ?? Date.now
    this.#heapUsed = options.heapUsed ?? (() => process.memoryUsage().heapUsed)
    this.#activationFenceTime = options.activationFenceTime ?? this.#now()
  }

  isQuarantined(key: string): boolean {
    return this.#corruptRevisions.has(key)
  }

  #quarantine(root: RootSnapshot): void {
    this.notices.record({ healthCode: 'SESSION_LOG_CORRUPT', sessionId: root.header.id })
    this.#corruptRevisions.set(root.lifecycleKey, root.revision)
    this.#partial.delete(root.lifecycleKey)
    this.#routeCache.delete(root.lifecycleKey)
    this.#settledTails.delete(root.lifecycleKey)
  }

  async ensureActivated(signal?: AbortSignal): Promise<GapScanResult> {
    signal?.throwIfAborted()
    try {
      await activateFreshRun2skillV2(
        this.domain,
        this.reader,
        {
          activationFenceTime: this.#activationFenceTime,
          onCorrupt: root => this.#quarantine(root),
          ...(signal === undefined ? {} : { signal }),
        },
      )
      return this.#result('COMPLETE', 0, 0, 0, this.#heapUsed())
    } catch (error) {
      signal?.throwIfAborted()
      const candidateCode = error instanceof Error ? error.message : ''
      const healthCode = /^[A-Z][A-Z0-9_]{0,63}$/u.test(candidateCode)
        ? candidateCode
        : 'V2_ACTIVATION_UNAVAILABLE'
      this.notices.record({ healthCode, sessionId: 'global' })
      return this.#result('UNAVAILABLE', 0, 0, 0, this.#heapUsed(), healthCode)
    }
  }

  async scanBatch(signal?: AbortSignal): Promise<GapScanResult> {
    signal?.throwIfAborted()
    const activation = await this.ensureActivated(signal)
    signal?.throwIfAborted()
    if (activation.status !== 'COMPLETE') return activation
    const listed = await this.reader.listSnapshots(signal)
    signal?.throwIfAborted()
    if (listed.status === 'UNAVAILABLE') {
      this.notices.record({ healthCode: listed.healthCode, sessionId: 'global' })
      return this.#result('UNAVAILABLE', 0, 0, 0, this.#heapUsed(), listed.healthCode)
    }

    let roots: RootSnapshot[]
    try {
      roots = rootsFromSnapshots(listed.snapshots)
    } catch (error) {
      const healthCode = error instanceof Error ? error.message : 'ROOT_IDENTITY_UNAVAILABLE'
      this.notices.record({ healthCode, sessionId: 'global' })
      return this.#result('UNAVAILABLE', 0, 0, 0, this.#heapUsed(), healthCode)
    }
    const rootKeys = new Set(roots.map(root => root.lifecycleKey))
    for (const key of this.#corruptRevisions.keys()) if (!rootKeys.has(key)) this.#corruptRevisions.delete(key)
    for (const key of this.#partial.keys()) if (!rootKeys.has(key)) this.#partial.delete(key)
    for (const key of this.#settledTails.keys()) if (!rootKeys.has(key)) this.#settledTails.delete(key)
    for (const key of this.#routeCache.keys()) if (!rootKeys.has(key)) this.#routeCache.delete(key)

    let processedSessions = 0
    let processedEvents = 0
    let maxReadFromLatencyMs = 0
    let peakHeapBytes = this.#heapUsed()
    const startedAt = this.#now()
    let visitedRoots = 0

    sessions: for (const root of roots) {
      if (processedSessions >= GAP_SCAN_MAX_SESSIONS || processedEvents >= GAP_SCAN_MAX_EVENTS) break
      signal?.throwIfAborted()
      if (this.#corruptRevisions.get(root.lifecycleKey) === root.revision) {
        visitedRoots += 1
        continue
      }
      this.#corruptRevisions.delete(root.lifecycleKey)
      const global = GlobalV2Schema.parse(this.domain.global.get())
      const deferredFence = global.activation?.deferredSessionFences?.[root.lifecycleKey]
      let cursor = global.sessions[root.lifecycleKey]
      const unverifiedInitialCursor = isUnverifiedInitialCursor(cursor)
      let fromSeq = cursor === undefined || unverifiedInitialCursor
        ? 0
        : cursor.observedThroughTurnEndSeq + 1
      const mustValidatePrefix = cursor !== undefined
        && !unverifiedInitialCursor
        && cursor.headerRevision !== root.revision
      const readFromSeq = mustValidatePrefix ? 0 : fromSeq
      const settledTail = this.#settledTails.get(root.lifecycleKey)
      if (
        !mustValidatePrefix
        && this.#partial.get(root.lifecycleKey) === undefined
        && settledTail?.fromSeq === fromSeq
        && settledTail.revision === root.revision
      ) {
        visitedRoots += 1
        continue
      }
      const readStartedAt = this.#now()
      const read = await this.reader.readFrom(root.header.id, readFromSeq, signal)
      signal?.throwIfAborted()
      maxReadFromLatencyMs = Math.max(maxReadFromLatencyMs, this.#now() - readStartedAt)
      peakHeapBytes = Math.max(peakHeapBytes, this.#heapUsed())
      if (read.status === 'UNAVAILABLE') {
        if (read.healthCode === 'SESSION_LOG_CORRUPT') {
          this.#quarantine(root)
          visitedRoots += 1
          continue
        }
        this.notices.record({ healthCode: read.healthCode, sessionId: root.header.id })
        return this.#result(
          'UNAVAILABLE', processedSessions, processedEvents,
          maxReadFromLatencyMs, peakHeapBytes, read.healthCode,
        )
      }
      try {
        assertContiguous(read.events, readFromSeq)
      } catch (error) {
        if (!(error instanceof CorruptSessionEventsError)) throw error
        this.#quarantine(root)
        visitedRoots += 1
        continue
      }
      if (deferredFence !== undefined && readFromSeq === 0) {
        // Rebuild only the pre-install prefix once DSH can validate this history again.
        try {
          cursor = await this.#restoreFence(root, read.events, deferredFence, signal)
          signal?.throwIfAborted()
        } catch (error) {
          if (!(error instanceof CorruptSessionEventsError)) throw error
          this.#quarantine(root)
          visitedRoots += 1
          continue
        }
        fromSeq = cursor === undefined || isUnverifiedInitialCursor(cursor) ? 0 : cursor.observedThroughTurnEndSeq + 1
      }
      if (mustValidatePrefix && cursor !== undefined) {
        const actual = deriveDshSessionLogPrefixDigest(read.events, cursor.observedThroughTurnEndSeq)
        if (actual === undefined || actual !== cursor.observedLogPrefixDigest) {
          this.notices.record({ healthCode: 'SESSION_LOG_ROLLBACK', sessionId: root.header.id })
          return this.#result(
            'UNAVAILABLE', processedSessions, processedEvents,
            maxReadFromLatencyMs, peakHeapBytes, 'SESSION_LOG_ROLLBACK',
          )
        }
      }
      const scanEvents = readFromSeq < fromSeq
        ? read.events.filter(event => event.seq >= fromSeq)
        : read.events
      visitedRoots += 1
      if (scanEvents.length === 0) {
        this.#partial.delete(root.lifecycleKey)
        this.#settledTails.delete(root.lifecycleKey)
        await this.#updateRecoveryMetadata(root, cursor, read.events, readFromSeq === 0, signal)
        continue
      }

      processedSessions += 1
      const saved = this.#partial.get(root.lifecycleKey)
      const startOffset = saved?.fromSeq === fromSeq ? saved.inspectedEvents : 0
      const remainingBudget = GAP_SCAN_MAX_EVENTS - processedEvents
      const inspectedThrough = Math.min(scanEvents.length, startOffset + remainingBudget)
      processedEvents += inspectedThrough - startOffset
      let turnSliceStart = 0
      let recoveredRouteEvents: readonly DshSessionEvent[] | undefined
      const cachedRoute = this.#routeCache.get(root.lifecycleKey)
      const cacheMatchesCursor = cursor !== undefined
        && cachedRoute?.throughSeq === cursor.observedThroughTurnEndSeq
      let inheritedRoute = cacheMatchesCursor ? cachedRoute.route : undefined
      let inheritedRouteBound = cursor === undefined || fromSeq === 0 || cacheMatchesCursor
      let runningPrefixDigest = cursor?.observedLogPrefixDigest ?? DSH_SESSION_LOG_PREFIX_GENESIS
      runningPrefixDigest = extendDshSessionLogPrefixDigest(
        runningPrefixDigest,
        scanEvents.slice(0, startOffset),
      )
      for (let index = startOffset; index < inspectedThrough; index += 1) {
        const event = scanEvents[index]
        if (event !== undefined) {
          runningPrefixDigest = extendDshSessionLogPrefixDigest(runningPrefixDigest, [event])
        }
        if (event?.type !== 'turn/end') continue
        const turnEvents = scanEvents.slice(turnSliceStart, index + 1)
        const turnContainsRoute = turnEvents.some(candidate => candidate.type === 'request/header')
        if (!inheritedRouteBound && !turnContainsRoute) {
          if (recoveredRouteEvents === undefined) {
            if (readFromSeq === 0) {
              recoveredRouteEvents = read.events
            } else {
              const routeReadStartedAt = this.#now()
              const routeRead = await this.reader.readFrom(root.header.id, 0, signal)
              signal?.throwIfAborted()
              maxReadFromLatencyMs = Math.max(maxReadFromLatencyMs, this.#now() - routeReadStartedAt)
              peakHeapBytes = Math.max(peakHeapBytes, this.#heapUsed())
              if (routeRead.status === 'UNAVAILABLE') {
                if (routeRead.healthCode === 'SESSION_LOG_CORRUPT') {
                  this.#quarantine(root)
                  continue sessions
                }
                this.notices.record({ healthCode: routeRead.healthCode, sessionId: root.header.id })
                return this.#result(
                  'UNAVAILABLE', processedSessions, processedEvents,
                  maxReadFromLatencyMs, peakHeapBytes, routeRead.healthCode,
                )
              }
              try {
                assertContiguous(routeRead.events, 0)
              } catch (error) {
                if (!(error instanceof CorruptSessionEventsError)) throw error
                this.#quarantine(root)
                continue sessions
              }
              const actualPrefix = cursor === undefined
                ? undefined
                : deriveDshSessionLogPrefixDigest(routeRead.events, cursor.observedThroughTurnEndSeq)
              if (
                cursor?.observedLogPrefixDigest !== undefined
                && actualPrefix !== cursor.observedLogPrefixDigest
              ) {
                this.notices.record({ healthCode: 'SESSION_LOG_ROLLBACK', sessionId: root.header.id })
                return this.#result(
                  'UNAVAILABLE', processedSessions, processedEvents,
                  maxReadFromLatencyMs, peakHeapBytes, 'SESSION_LOG_ROLLBACK',
                )
              }
              recoveredRouteEvents = routeRead.events
            }
          }
          inheritedRoute = advanceDshRequestRouteV2(
            undefined,
            recoveredRouteEvents,
            cursor?.observedThroughTurnEndSeq ?? 0,
          )
          inheritedRouteBound = true
        }
        inheritedRoute = advanceDshRequestRouteV2(inheritedRoute, turnEvents, event.seq)
        if (turnContainsRoute) inheritedRouteBound = true
        const observed = await this.sink.observeTurn(
          read.header,
          turnEvents,
          event.seq,
          this.workspace,
          { headerRevision: root.revision, observedLogPrefixDigest: runningPrefixDigest },
          inheritedRoute,
        )
        signal?.throwIfAborted()
        if (observed.status !== 'OBSERVED') {
          const healthCode = observed.status === 'UNAVAILABLE'
            ? observed.healthCode
            : 'ROOT_IDENTITY_UNAVAILABLE'
          this.notices.record({ healthCode, sessionId: root.header.id, turnEndSeq: event.seq })
          return this.#result(
            'UNAVAILABLE', processedSessions, processedEvents,
            maxReadFromLatencyMs, peakHeapBytes, healthCode,
          )
        }
        this.#routeCache.set(root.lifecycleKey, {
          throughSeq: event.seq,
          ...(inheritedRoute === undefined ? {} : { route: inheritedRoute }),
        })
        turnSliceStart = index + 1
      }

      if (inspectedThrough < scanEvents.length) {
        this.#partial.set(root.lifecycleKey, { fromSeq, inspectedEvents: inspectedThrough })
        this.#settledTails.delete(root.lifecycleKey)
      } else {
        this.#partial.delete(root.lifecycleKey)
        if (turnSliceStart < inspectedThrough) {
          this.#settledTails.set(root.lifecycleKey, {
            fromSeq,
            inspectedEvents: inspectedThrough,
            revision: root.revision,
          })
        } else {
          this.#settledTails.delete(root.lifecycleKey)
        }
      }
      await this.#updateRecoveryMetadata(root, cursor, read.events, readFromSeq === 0, signal)
      if (this.#now() - startedAt >= GAP_SCAN_TIME_SLICE_MS) break
    }

    const partial = [...this.#partial.entries()].sort(([left], [right]) => left.localeCompare(right))[0]
    const hasUnvisitedRoots = visitedRoots < roots.length
    if (partial !== undefined || hasUnvisitedRoots) {
      const [key, progress] = partial ?? [roots.at(-1)?.lifecycleKey ?? 'global', { fromSeq: 0, inspectedEvents: 0 }]
      return {
        status: 'MORE',
        cursor: { lifecycleKey: key, nextSeq: progress.fromSeq + progress.inspectedEvents },
        processedSessions,
        processedEvents,
        maxReadFromLatencyMs,
        peakHeapBytes,
      }
    }
    return this.#result(
      'COMPLETE', processedSessions, processedEvents,
      maxReadFromLatencyMs, peakHeapBytes,
    )
  }

  async #restoreFence(
    root: RootSnapshot,
    events: readonly DshSessionEvent[],
    fence: number,
    signal?: AbortSignal,
  ) {
    const tail = activationTail(events, fence)
    return Run2skillV2GlobalStore.for(this.domain).runExclusive(async current => {
      signal?.throwIfAborted()
      const activation = current.activation!
      const previous = current.sessions[root.lifecycleKey]
      if (activation.deferredSessionFences?.[root.lifecycleKey] !== fence) return { value: previous }
      const { deferredSessionFences, ...activated } = activation
      const remaining = { ...deferredSessionFences }
      delete remaining[root.lifecycleKey]
      const cursor = tail === undefined || (previous !== undefined && !isUnverifiedInitialCursor(previous))
        ? previous
        : {
            observedThroughTurnEndSeq: tail.seq,
            detectedThroughTurnEndSeq: tail.seq,
            headerRevision: root.revision,
            observedLogPrefixDigest: deriveDshSessionLogPrefixDigest(events, tail.seq)!,
            openExperienceCarry: [],
            updatedAt: new Date(this.#now()).toISOString(),
          }
      return {
        value: cursor,
        global: {
          ...current,
          sessions: cursor ? { ...current.sessions, [root.lifecycleKey]: cursor } : current.sessions,
          activation: Object.keys(remaining).length ? { ...activated, deferredSessionFences: remaining } : activated,
        },
      }
    })
  }

  async #updateRecoveryMetadata(
    root: RootSnapshot,
    previous: ReturnType<typeof GlobalV2Schema.parse>['sessions'][string] | undefined,
    readEvents: readonly DshSessionEvent[],
    fullRead: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const store = Run2skillV2GlobalStore.for(this.domain)
    await store.runExclusive(async current => {
      signal?.throwIfAborted()
      const cursor = current.sessions[root.lifecycleKey]
      if (cursor === undefined) return { value: undefined }
      let digest: string | undefined
      if (fullRead || previous === undefined) {
        digest = deriveDshSessionLogPrefixDigest(readEvents, cursor.observedThroughTurnEndSeq)
      } else if (
        previous.observedLogPrefixDigest !== undefined
        && cursor.observedThroughTurnEndSeq >= previous.observedThroughTurnEndSeq
      ) {
        digest = extendDshSessionLogPrefixDigest(
          previous.observedLogPrefixDigest,
          readEvents.filter(event => event.seq <= cursor.observedThroughTurnEndSeq),
        )
      }
      if (digest === undefined) return { value: undefined }
      return {
        value: undefined,
        global: {
          ...current,
          sessions: {
            ...current.sessions,
            [root.lifecycleKey]: {
              ...cursor,
              headerRevision: root.revision,
              observedLogPrefixDigest: digest,
            },
          },
        },
      }
    })
  }

  #result(
    status: 'COMPLETE' | 'UNAVAILABLE',
    processedSessions: number,
    processedEvents: number,
    maxReadFromLatencyMs: number,
    peakHeapBytes: number,
    healthCode?: string,
  ): GapScanResult {
    return status === 'UNAVAILABLE'
      ? {
          status, healthCode: healthCode ?? 'RECOVERY_UNAVAILABLE', processedSessions,
          processedEvents, maxReadFromLatencyMs, peakHeapBytes,
        }
      : { status, processedSessions, processedEvents, maxReadFromLatencyMs, peakHeapBytes }
  }
}

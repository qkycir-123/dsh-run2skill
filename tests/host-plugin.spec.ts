import { describe, expect, it, vi } from 'vitest'
import { apply, inject, name } from '../src/host/index.js'
import type { Run2skillRemoteService } from '../src/adapters/dsh-remote/service.js'
import type {
  DshSessionEvent,
  DshSessionHeader,
  DshSessionPersistencePort,
  SessionPersistencePort,
} from '../src/adapters/dsh-session/types.js'
import { createMemoryRun2skillV2Domain } from './support/memory-run2skill-v2-domain.js'
import { deriveSessionCwdDigest, deriveSessionLifecycleKey } from '../src/domain/observe/signal-key.js'


function turnEvents(header: DshSessionHeader): DshSessionEvent[] {
  return [
    { type: 'turn/start', seq: 0, time: header.createdAt + 1, data: { turn: 0 } },
    {
      type: 'request/header', seq: 1, time: header.createdAt + 2,
      data: { header: { config: { provider: 'deepseek-official', model: 'deepseek-chat' } } },
    },
    {
      type: 'user/message', seq: 2, time: header.createdAt + 3,
      data: { id: 'user-1', source: { kind: 'user' }, content: [{ type: 'text', text: '继续完成任务。' }] },
    },
    {
      type: 'assistant/message', seq: 3, time: header.createdAt + 4,
      data: {
        turn: 0,
        message: {
          id: 'assistant-1', role: 'assistant', source: { kind: 'assistant' },
          content: [{ type: 'text', text: '任务已完成。' }],
        },
      },
    },
    { type: 'turn/end', seq: 4, time: header.createdAt + 5, data: { turn: 0, reason: { kind: 'completed' } } },
  ]
}

function alpha2Persistence(legacy: SessionPersistencePort): DshSessionPersistencePort {
  return {
    async list(options) {
      return await legacy.listSnapshots(options?.signal)
    },
    async open(sessionId, _access, options) {
      const snapshot = (await legacy.listSnapshots(options?.signal))
        .find(candidate => candidate.header.id === sessionId)
      if (snapshot === undefined) throw new Error('SESSION_NOT_FOUND')
      return {
        header: snapshot.header,
        async read(offset = 0, length, readOptions) {
          const loaded = await legacy.readFrom(sessionId, offset, readOptions?.signal)
          return {
            eventState: 'detached',
            events: length === undefined ? loaded.events : loaded.events.slice(0, length),
          }
        },
        async close() {},
      }
    },
  }
}

function services() {
  return {
    sessions: { get: () => undefined },
    agents: { get: () => undefined },
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 16_384 } } },
      async *stream() { yield { type: 'finish' as const, reason: { kind: 'stop' } } },
    },
    skills: {
      async snapshot() { return { skills: [], complete: true } },
      async get() { return undefined },
    },
    agentPresets: {
      async acquireScope() { return { key: {}, async [Symbol.asyncDispose]() {} } },
    },
    fs: {},
    reflect: { provide() {} },
    emit() {},
  }
}

describe('Host plugin v2 production cutover', () => {
  it('declares the live Agent and Session services required by the v2 quiescence fence', () => {
    expect(name).toBe('run2skill')
    expect(inject).toEqual([
      'agents',
      'sessions',
      'sessionPersistence',
      'storageDomain',
      'workspaceRegistry',
      'llm',
      'skills',
      'agentPresets',
      'fs',
    ])
  })

  it('registers ingress before fresh v2 activation and persists a later durable Turn without calling the model', async () => {
    const order: string[] = []
    const domain = createMemoryRun2skillV2Domain()
    const close = vi.fn(async () => { order.push('domain-close') })
    domain.close = close
    const header: DshSessionHeader = { version: 1, id: 'session-1', createdAt: Date.now(), cwd: 'D:/workspace' }
    const events = turnEvents(header)
    let present = false
    let revision = 'rev-1'
    let eventListener: ((session: { header: DshSessionHeader }, event: DshSessionEvent) => void) | undefined
    let remoteService: Run2skillRemoteService | undefined
    const stream = vi.fn(async function * () { yield { type: 'finish' as const, reason: { kind: 'stop' } } })
    const context = {
      ...services(),
      llm: { async resolveModelInfo() { return { context: { contextWindow: 16_384 } } }, stream },
      sessionPersistence: alpha2Persistence({
        async listSnapshots() {
          order.push('list-snapshots')
          return present ? [{ header, revision }] : []
        },
        async readFrom(_id: string, fromSeq: number) {
          return { meta: header, events: events.filter(event => event.seq >= fromSeq) }
        },
      }),
      storageDomain: { async open() { order.push('run2skill_v2-open'); return domain } },
      workspaceRegistry: {
        async resolveByPath() { return { id: 'workspace-1', path: 'D:/workspace' } },
        get() { return { id: 'workspace-1', path: 'D:/workspace' } },
      },
      reflect: {
        provide(name: string, service: unknown) {
          if (name === 'run2skillRemote') remoteService = service as Run2skillRemoteService
        },
      },
      on(event: string, listener: (...args: never[]) => unknown) {
        order.push(`listener:${event}`)
        if (event === 'session/event') eventListener = listener as unknown as typeof eventListener
      },
    }

    const dispose = await apply(context, {})
    expect(order.indexOf('listener:session/event')).toBeLessThan(order.indexOf('run2skill_v2-open'))
    present = true
    revision = 'rev-2'
    for (const event of events) eventListener?.({ header }, event)
    await vi.waitFor(() => expect(domain.turnObservations.size).toBe(1))
    expect(domain.sessionBatches.size).toBe(0)
    expect(stream).not.toHaveBeenCalled()
    await expect(remoteService?.query(
      { endpoint: 'observe-summary', payload: { apiVersion: 1 } }, new AbortController().signal,
    ))
      .resolves.toMatchObject({ ok: true, value: { status: 'READY', capturedCount: 1 } })
    await expect(remoteService?.query({
      endpoint: 'recent-activity/list',
      payload: {
        apiVersion: 1,
        currentScope: { kind: 'WORKSPACE', generation: 1, workspaceId: 'workspace-1' },
      },
    }, new AbortController().signal))
      .resolves.toMatchObject({ ok: true, value: { items: [] } })
    await expect(remoteService?.query(
      { endpoint: 'purge/status', payload: { apiVersion: 1 } }, new AbortController().signal,
    ))
      .resolves.toMatchObject({ ok: true, value: { state: 'IDLE' } })
    expect(order.filter(item => item === 'run2skill_v2-open')).toHaveLength(1)

    await dispose()
    expect(close).toHaveBeenCalledOnce()
  })

  it('does not reinterpret durable history that predates fresh v2 activation', async () => {
    const domain = createMemoryRun2skillV2Domain()
    const header: DshSessionHeader = { version: 1, id: 'old-session', createdAt: 1_725_000_000_000 }
    const events = turnEvents(header)
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return [{ header, revision: 'rev-1' }] },
        async readFrom(_id: string, fromSeq: number) {
          return { meta: header, events: events.filter(event => event.seq >= fromSeq) }
        },
      }),
      storageDomain: { async open() { return domain } },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      connection: { rpc: { handle() { return async () => undefined } } },
      on() {},
    }

    const dispose = await apply(context, {})
    expect(domain.turnObservations.size).toBe(0)
    expect(Object.values(domain.global.get().sessions)[0]?.observedThroughTurnEndSeq).toBe(4)
    await dispose()
  })

  it('durably prepares the batch window at step 1 before preserving the Agent waterfall decision', async () => {
    const domain = createMemoryRun2skillV2Domain()
    let preStep: ((payload: { agent: never; step: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return [] }, async readFrom() { throw new Error('unused') },
      }),
      storageDomain: { async open() { return domain } },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      connection: { rpc: { handle() { return async () => undefined } } },
      on(event: string, listener: (...args: never[]) => unknown) {
        if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
      },
    }
    const dispose = await apply(context, {})
    const agent = {
      id: 'agent-session',
      ctx: { registry: { values: () => [] } },
      session: { header: { version: 1, id: 'agent-session', createdAt: 1_725_000_000_000 }, events: [] },
    }
    const decision = { kind: 'enter', messages: [] }
    const next = vi.fn(async () => {
      domain.writeLog.push('next')
      return decision
    })
    const lifecycleKey = deriveSessionLifecycleKey({
      rootSessionId: agent.session.header.id,
      sessionCreatedAt: agent.session.header.createdAt,
      sessionCwdDigest: deriveSessionCwdDigest(undefined),
    })

    domain.writeLog.length = 0
    await expect(preStep?.({ agent: agent as never, step: 2 }, next)).resolves.toBe(decision)
    expect(domain.global.get().sessions[lifecycleKey]?.batchManifestBaseline).toBeUndefined()
    next.mockClear()

    domain.writeLog.length = 0
    await expect(preStep?.({ agent: agent as never, step: 1 }, next)).resolves.toBe(decision)
    expect(domain.global.get().sessions[lifecycleKey]?.batchManifestBaseline).toMatchObject({
      afterTurnEndSeq: 0,
      complete: false,
    })
    expect(domain.writeLog.indexOf('global')).toBeGreaterThanOrEqual(0)
    expect(domain.writeLog.indexOf('global')).toBeLessThan(domain.writeLog.indexOf('next'))
    expect(next).toHaveBeenCalledOnce()
    await dispose()
  })

  it('captures the previous durable Turn before preparing the next Turn baseline', async () => {
    const domain = createMemoryRun2skillV2Domain()
    const header: DshSessionHeader = {
      version: 1, id: 'agent-session', createdAt: 1_725_000_000_000, cwd: 'D:/workspace',
    }
    const events = turnEvents(header)
    let present = false
    let eventListener: ((session: { header: DshSessionHeader }, event: DshSessionEvent) => void) | undefined
    let preStep: ((payload: { agent: never; step: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return present ? [{ header, revision: 'jsonl:4' }] : [] },
        async readFrom(_id: string, fromSeq: number) {
          return { meta: header, events: events.filter(event => event.seq >= fromSeq) }
        },
      }),
      storageDomain: { async open() { return domain } },
      workspaceRegistry: {
        async resolveByPath() { return { id: 'workspace-1', path: 'D:/workspace' } },
        get() { return { id: 'workspace-1', path: 'D:/workspace' } },
      },
      connection: { rpc: { handle() { return async () => undefined } } },
      on(event: string, listener: (...args: never[]) => unknown) {
        if (event === 'session/event') eventListener = listener as unknown as typeof eventListener
        if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
      },
    }
    const dispose = await apply(context, {})
    const agent = {
      id: header.id,
      ctx: { registry: { values: () => [] } },
      session: { header, events: [] },
    }
    const decision = { kind: 'enter', messages: [] }
    const next = vi.fn(async () => decision)
    const lifecycleKey = deriveSessionLifecycleKey({
      rootSessionId: header.id,
      sessionCreatedAt: header.createdAt,
      sessionCwdDigest: deriveSessionCwdDigest(header.cwd),
    })

    present = true
    for (const item of events) eventListener?.({ header }, item)
    await expect(preStep?.({ agent: agent as never, step: 1 }, next)).resolves.toBe(decision)

    expect(domain.turnObservations.size).toBe(1)
    expect(domain.global.get().sessions[lifecycleKey]).toMatchObject({
      observedThroughTurnEndSeq: 4,
      batchManifestBaseline: { afterTurnEndSeq: 0, complete: false },
    })
    expect(next).toHaveBeenCalledOnce()
    await dispose()
  })

  it('contains invalid Agent scope identity without blocking the pre-step waterfall', async () => {
    const domain = createMemoryRun2skillV2Domain()
    let preStep: ((payload: { agent: never; step: number }, next: () => Promise<unknown>) => Promise<unknown>) | undefined
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return [] }, async readFrom() { throw new Error('unused') },
      }),
      storageDomain: { async open() { return domain } },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      connection: { rpc: { handle() { return async () => undefined } } },
      on(event: string, listener: (...args: never[]) => unknown) {
        if (event === 'agent/pre-step') preStep = listener as unknown as typeof preStep
      },
    }
    const dispose = await apply(context, {})
    const agent = {
      id: 'agent-session',
      ctx: { registry: { values: () => [] } },
      session: { header: { version: 1, id: 'different-session', createdAt: 1_725_000_000_000 }, events: [] },
    }
    const decision = { kind: 'enter', messages: [] }
    const next = vi.fn(async () => decision)

    await expect(preStep?.({ agent: agent as never, step: 1 }, next)).resolves.toBe(decision)
    expect(next).toHaveBeenCalledOnce()
    await dispose()
  })

  it('releases Host activation during a slow history read and cancels it on unload', async () => {
    const domain = createMemoryRun2skillV2Domain()
    const close = vi.spyOn(domain, 'close')
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    let remote: Run2skillRemoteService | undefined
    const context = {
      ...services(),
      sessionPersistence: {
        async list(options?: { signal?: AbortSignal }) {
          signal = options?.signal
          signal?.addEventListener('abort', () => gate.resolve(), { once: true })
          entered.resolve()
          await gate.promise
          return []
        },
        async open() { throw new Error('unused') },
      },
      storageDomain: { async open() { return domain } },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      reflect: { provide(key: string, service: unknown) {
        if (key === 'run2skillRemote') remote = service as Run2skillRemoteService
      } },
      on() {},
    }
    const starting = apply(context, {})
    await entered.promise
    let activated = false
    void starting.then(() => { activated = true })
    try {
      await vi.waitFor(() => expect(activated).toBe(true), { timeout: 750 })
      await expect(remote?.query(
        { endpoint: 'observe-summary', payload: { apiVersion: 1 } }, new AbortController().signal,
      )).resolves.toMatchObject({ ok: true, value: { status: 'RECOVERING' } })
    } finally {
      const disposing = starting.then(dispose => dispose())
      await Promise.resolve()
      gate.resolve()
      await disposing
    }
    expect(signal?.aborted).toBe(true)
    expect(close).toHaveBeenCalledOnce()
  })

  it('closes the v2 runtime during plugin disposal', async () => {
    const domain = createMemoryRun2skillV2Domain()
    const close = vi.fn(async () => undefined)
    domain.close = close
    const context = {
      ...services(),
      sessionPersistence: alpha2Persistence({
        async listSnapshots() { return [] }, async readFrom() { throw new Error('unused') },
      }),
      storageDomain: { async open() { return domain } },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      on() {},
    }
    const dispose = await apply(context, {})

    await expect(dispose()).resolves.toBeUndefined()
    expect(close).toHaveBeenCalledOnce()
  })

  it('bounds plugin unload when a history read ignores abort', async () => {
    vi.useFakeTimers()
    const domain = createMemoryRun2skillV2Domain()
    const close = vi.spyOn(domain, 'close')
    const gate = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    let remote: Run2skillRemoteService | undefined
    const context = {
      ...services(),
      sessionPersistence: {
        async list(options?: { signal?: AbortSignal }) {
          signal = options?.signal
          entered.resolve()
          await gate.promise
          return []
        },
        async open() { throw new Error('unused') },
      },
      storageDomain: { async open() { return domain } },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      reflect: { provide(key: string, service: unknown) {
        if (key === 'run2skillRemote') remote = service as Run2skillRemoteService
      } },
      on() {},
    }
    try {
      const starting = apply(context, {})
      await entered.promise
      let activated = false
      void starting.then(() => { activated = true })
      await vi.advanceTimersByTimeAsync(100)
      expect(activated).toBe(true)
      await expect(remote?.query(
        { endpoint: 'observe-summary', payload: { apiVersion: 1 } }, new AbortController().signal,
      )).resolves.toMatchObject({ ok: true, value: { status: 'RECOVERING' } })

      const dispose = await starting
      const disposing = dispose()
      expect(signal?.aborted).toBe(true)
      let disposed = false
      void disposing.then(() => { disposed = true })
      await vi.advanceTimersByTimeAsync(2_000)
      expect(disposed).toBe(true)
      expect(close).not.toHaveBeenCalled()
      gate.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(close).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('does not commit fresh activation if the final history read returns after unload', async () => {
    vi.useFakeTimers()
    const domain = createMemoryRun2skillV2Domain()
    const close = vi.spyOn(domain, 'close')
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const header: DshSessionHeader = { version: 1, id: 'late-history', createdAt: 1_000 }
    let lists = 0
    const context = {
      ...services(),
      sessionPersistence: {
        // The session appears between dormant hydration and the activation scan.
        async list() { return ++lists === 1 ? [] : [{ header, revision: 'r1' }] },
        async open() {
          return {
            header,
            async read() {
              entered.resolve()
              await gate.promise
              return { eventState: 'detached' as const, events: turnEvents(header) }
            },
            async close() {},
          }
        },
      },
      storageDomain: { async open() { return domain } },
      workspaceRegistry: { async resolveByPath() { return undefined } },
      on() {},
    }
    try {
      const starting = apply(context, {})
      await entered.promise
      await vi.advanceTimersByTimeAsync(100)
      const dispose = await starting
      const disposing = dispose()
      await vi.advanceTimersByTimeAsync(2_000)
      await disposing
      const write = vi.spyOn(domain.global, 'set')
      gate.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(close).toHaveBeenCalledOnce()
      expect(write).not.toHaveBeenCalled()
      expect(domain.global.get().migration.phase).toBe('NOT_STARTED')
    } finally {
      gate.resolve()
      vi.useRealTimers()
    }
  })
})

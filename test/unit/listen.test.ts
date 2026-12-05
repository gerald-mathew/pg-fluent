import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type FakeHandler = (...args: unknown[]) => void

interface FakeClientLike {
  queries: string[]
  handlers: Map<string, Set<FakeHandler>>
  endCount: number
  emit(event: string, ...args: unknown[]): void
}

const pgState = vi.hoisted(() => ({
  clients: [] as FakeClientLike[],
  connectHook: null as null | ((client: FakeClientLike) => Promise<void>),
  queryHook: null as null | ((text: string, client: FakeClientLike) => Promise<unknown>),
}))

vi.mock('pg', () => {
  class FakeClient {
    readonly queries: string[] = []
    readonly handlers = new Map<string, Set<FakeHandler>>()
    endCount = 0

    constructor() {
      pgState.clients.push(this as unknown as FakeClientLike)
    }

    on(event: string, handler: FakeHandler): this {
      let set = this.handlers.get(event)
      if (!set) {
        set = new Set()
        this.handlers.set(event, set)
      }
      set.add(handler)
      return this
    }

    emit(event: string, ...args: unknown[]): void {
      for (const handler of [...(this.handlers.get(event) ?? [])]) handler(...args)
    }

    async connect(): Promise<void> {
      if (pgState.connectHook) await pgState.connectHook(this as unknown as FakeClientLike)
    }

    async query(text: string): Promise<unknown> {
      this.queries.push(text)
      if (pgState.queryHook) return pgState.queryHook(text, this as unknown as FakeClientLike)
      return {}
    }

    async end(): Promise<void> {
      this.endCount++
    }
  }

  return {
    default: {
      Client: FakeClient,
      escapeIdentifier: (name: string) => `"${name.replace(/"/g, '""')}"`,
    },
  }
})

import { ListenManager } from '../../src/listen/manager.js'

const managers: ListenManager[] = []

function makeManager(options?: { maxReconnectAttempts?: number }): ListenManager {
  const manager = new ListenManager({}, options)
  managers.push(manager)
  return manager
}

beforeEach(() => {
  pgState.clients.length = 0
  pgState.connectHook = null
  pgState.queryHook = null
  vi.spyOn(Math, 'random').mockReturnValue(0.5)
})

afterEach(async () => {
  await Promise.all(managers.map((manager) => manager.stop()))
  managers.length = 0
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('ListenManager', () => {
  it('LISTENs the first subscription exactly once and only new channels afterwards', async () => {
    const manager = makeManager()
    await manager.subscribe('one', () => {})

    const client = pgState.clients[0]!
    expect(client.queries).toEqual(['LISTEN "one"'])

    await manager.subscribe('two', () => {})
    expect(client.queries).toEqual(['LISTEN "one"', 'LISTEN "two"'])
  })

  it('emits an error event and rejects when a LISTEN query fails', async () => {
    const manager = makeManager()
    const errors: Error[] = []
    manager.on('error', (err) => errors.push(err as Error))
    pgState.queryHook = async (text) => {
      if (text === 'LISTEN "bad"') throw new Error('query boom')
      return {}
    }

    await expect(manager.subscribe('bad', () => {})).rejects.toMatchObject({
      code: 'PGFLUENT_CONNECTION',
    })

    expect(errors.some((err) => err.message === 'query boom')).toBe(true)
  })

  it('rejects subscribe when the initial connection cannot be established', async () => {
    const manager = makeManager()
    pgState.connectHook = async () => {
      throw new Error('connect down')
    }

    await expect(manager.subscribe('chan', () => {})).rejects.toMatchObject({
      code: 'PGFLUENT_CONNECTION',
    })
    expect(pgState.clients[0]!.queries).toEqual([])
  })

  it('reports rejected async notification callbacks through the error event', async () => {
    const manager = makeManager()
    const boom = new Error('async boom')
    const errors: Error[] = []
    manager.on('error', (err) => errors.push(err as Error))

    await manager.subscribe('chan', async () => {
      throw boom
    })
    pgState.clients[0]!.emit('notification', { channel: 'chan', payload: 'p', processId: 7 })
    await new Promise<void>((resolve) => setImmediate(resolve))

    expect(errors).toContain(boom)
  })

  it('defers a pending UNLISTEN until the next successful connection', async () => {
    vi.useFakeTimers()
    const manager = makeManager({ maxReconnectAttempts: 3 })
    const sub = await manager.subscribe('chan', () => {})

    // Simulate a dropped connection; the first reconnect attempt fails.
    pgState.connectHook = async (client) => {
      if (pgState.clients.indexOf(client) === 1) throw new Error('connect down')
    }
    pgState.clients[0]!.emit('error', new Error('drop'))
    await sub.unlisten()
    await vi.advanceTimersByTimeAsync(3500)

    const reconnected = pgState.clients[2]!
    expect(reconnected.queries).toContain('UNLISTEN "chan"')
    expect(reconnected.queries).not.toContain('LISTEN "chan"')
  })

  it('defers UNLISTEN * until the next successful connection', async () => {
    vi.useFakeTimers()
    const manager = makeManager({ maxReconnectAttempts: 3 })
    await manager.subscribe('chan', () => {})

    // Simulate a dropped connection; the first reconnect attempt fails.
    pgState.connectHook = async (client) => {
      if (pgState.clients.indexOf(client) === 1) throw new Error('connect down')
    }
    pgState.clients[0]!.emit('error', new Error('drop'))
    await manager.unlistenAll()
    await vi.advanceTimersByTimeAsync(3500)

    const reconnected = pgState.clients[2]!
    expect(reconnected.queries).toContain('UNLISTEN *')
    expect(reconnected.queries).not.toContain('LISTEN "chan"')
  })

  it('retries failed re-LISTENs and only reports successfully re-registered channels', async () => {
    vi.useFakeTimers()
    const manager = makeManager({ maxReconnectAttempts: 1 })
    const reconnected: string[] = []
    await manager.subscribe('good', () => {}, { onReconnect: () => { reconnected.push('good') } })
    await manager.subscribe('flaky', () => {}, { onReconnect: () => { reconnected.push('flaky') } })
    await manager.subscribe('dead', () => {}, { onReconnect: () => { reconnected.push('dead') } })
    expect(pgState.clients[0]!.queries).toEqual(['LISTEN "good"', 'LISTEN "flaky"', 'LISTEN "dead"'])

    let flakyFailure = 1
    pgState.queryHook = async (text) => {
      if (text === 'LISTEN "dead"') throw new Error('dead listen')
      if (text === 'LISTEN "flaky"' && flakyFailure > 0) {
        flakyFailure--
        throw new Error('flaky listen')
      }
      return {}
    }

    pgState.clients[0]!.emit('error', new Error('drop'))
    await vi.advanceTimersByTimeAsync(2000)

    const reconnectedClient = pgState.clients[1]!
    expect(reconnectedClient.queries.filter((text) => text === 'LISTEN "flaky"')).toHaveLength(2)
    expect(reconnectedClient.queries.filter((text) => text === 'LISTEN "dead"')).toHaveLength(2)
    expect(reconnected).toEqual(['good', 'flaky'])
  })

  it('stops automatic reconnects after maxReconnectAttempts', async () => {
    vi.useFakeTimers()
    const manager = makeManager({ maxReconnectAttempts: 2 })
    const errors: Error[] = []
    manager.on('error', (err) => errors.push(err as Error))
    pgState.connectHook = async () => {
      throw new Error('connect down')
    }

    await expect(manager.subscribe('chan', () => {})).rejects.toMatchObject({
      code: 'PGFLUENT_CONNECTION',
    })
    expect(pgState.clients).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(4000)

    expect(pgState.clients).toHaveLength(3)
    expect(errors.some((err) => err.message.includes('Max reconnection attempts (2) reached'))).toBe(true)
  })

  it('cancels a pending reconnect when a manual connection succeeds', async () => {
    vi.useFakeTimers()
    const manager = makeManager()

    await manager.subscribe('one', () => {})
    pgState.clients[0]!.emit('error', new Error('drop'))
    await manager.subscribe('two', () => {})

    expect(pgState.clients).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(3000)
    expect(pgState.clients).toHaveLength(2)
  })

  it('does not resurrect a listener when stop races an in-flight connect', async () => {
    const manager = makeManager()
    let releaseConnect!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseConnect = resolve
    })
    pgState.connectHook = async () => {
      await gate
    }
    const connected = vi.fn()
    manager.on('connected', connected)

    const subscribing = manager.subscribe('chan', () => {})
    await Promise.resolve()
    const stopping = manager.stop()
    releaseConnect()
    await stopping

    await expect(subscribing).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    expect(connected).not.toHaveBeenCalled()
    expect((manager as any).running).toBe(false)
    expect((manager as any).client).toBeNull()
    expect(pgState.clients[0]!.endCount).toBeGreaterThanOrEqual(1)
  })

  it('rejects subscribe and ensureConnected after stop without opening a connection', async () => {
    const manager = makeManager()
    await manager.stop()

    await expect(manager.subscribe('chan', () => {})).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await expect((manager as any).ensureConnected()).rejects.toMatchObject({ code: 'PGFLUENT_CLOSED' })
    await (manager as any).connect()
    expect(pgState.clients).toHaveLength(0)
  })

  it('drains in-flight notification callbacks on stop', async () => {
    const manager = makeManager()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    await manager.subscribe('chan', () => gate)
    pgState.clients[0]!.emit('notification', { channel: 'chan', payload: 'p', processId: 1 })

    let stopped = false
    const stopping = manager.stop().then(() => {
      stopped = true
    })
    await Promise.resolve()
    expect(stopped).toBe(false)

    release()
    await stopping
    expect(stopped).toBe(true)
  })

  it('normalizes quoted channel identifiers for LISTEN and dispatch', async () => {
    const manager = makeManager()
    const callback = vi.fn()
    const sub = await manager.subscribe('"My Channel"', callback)

    expect(pgState.clients[0]!.queries).toEqual(['LISTEN "My Channel"'])
    pgState.clients[0]!.emit('notification', { channel: 'My Channel', payload: 'p', processId: 1 })
    expect(callback).toHaveBeenCalledTimes(1)

    await sub.unlisten()
    expect(pgState.clients[0]!.queries).toEqual(['LISTEN "My Channel"', 'UNLISTEN "My Channel"'])
  })

  it('accepts doubled quotes inside quoted identifiers and rejects unbalanced quotes', async () => {
    const manager = makeManager()
    await manager.subscribe('"a""b"', () => {})
    expect(pgState.clients[0]!.queries).toEqual(['LISTEN "a""b"'])
    await expect(manager.subscribe('"bad"name"', () => {})).rejects.toMatchObject({
      code: 'PGFLUENT_INVALID_QUERY',
    })
  })

  it('emits PostgreSQL NOTICE messages', async () => {
    const manager = makeManager()
    const notices: unknown[] = []
    manager.on('notice', (notice) => notices.push(notice))

    await manager.subscribe('chan', () => {})
    const notice = { message: 'notice text' }
    pgState.clients[0]!.emit('notice', notice)

    expect(notices).toContain(notice)
  })

  it('compares channel, options and callback when removing a subscription', async () => {
    const manager = makeManager()
    const callback = vi.fn()
    const first = await manager.subscribe('chan', callback, { onReconnect: () => {} })
    await manager.subscribe('chan', callback)

    await first.unlisten()
    pgState.clients[0]!.emit('notification', { channel: 'chan', payload: 'p', processId: 1 })
    expect(callback).toHaveBeenCalledTimes(1)

    await manager.unsubscribe('chan', callback)
    pgState.clients[0]!.emit('notification', { channel: 'chan', payload: 'p', processId: 2 })
    expect(callback).toHaveBeenCalledTimes(1)
  })

  it('clears pending reconnect timers on stop', async () => {
    vi.useFakeTimers()
    const manager = makeManager()

    await manager.subscribe('chan', () => {})
    pgState.clients[0]!.emit('error', new Error('drop'))
    await manager.stop()
    await vi.advanceTimersByTimeAsync(5000)

    expect(pgState.clients).toHaveLength(1)
  })
})

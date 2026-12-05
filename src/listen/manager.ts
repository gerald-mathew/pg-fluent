import pg from 'pg'
import { PgFluentError } from '../errors/index.js'

/** Notification metadata passed to listeners. */
export interface ListenMeta {
  channel: string
  payload: string
  processId: number
}

/** The handle returned by `db.listen(...)`. */
export interface ListenSubscription {
  unlisten(): Promise<void>
}

/** Per-subscription options. */
export interface ListenOptions {
  /** Called after a reconnection re-registers this channel (for re-sync). */
  onReconnect?: () => void | Promise<void>
}

type ListenCallback = (payload: string, meta: ListenMeta) => void | Promise<void>

interface Subscription {
  id: number
  channel: string
  callback: ListenCallback
  options?: ListenOptions
}

let subscriptionIdCounter = 0

const CHANNEL_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/** Validate a channel name, allowing both unquoted and double-quoted identifiers. */
function validateChannel(channel: string): void {
  // Quoted identifiers may contain most characters, but embedded quotes must
  // be doubled (PostgreSQL's escaping rule) and the decoded name must fit the
  // 63-byte identifier limit.
  if (channel.startsWith('"') && channel.endsWith('"') && channel.length >= 2) {
    const inner = channel.slice(1, -1)
    if (inner.length === 0) {
      throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Invalid quoted channel name: ${channel}`)
    }
    for (let i = 0; i < inner.length; i++) {
      const char = inner[i]!
      if (char === '\0') {
        throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Invalid quoted channel name: ${channel}`)
      }
      if (char === '"') {
        if (inner[i + 1] !== '"') {
          throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Invalid quoted channel name: ${channel}`)
        }
        i++
      }
    }
    if (Buffer.byteLength(normalizeQuotedChannel(channel), 'utf8') > 63) {
      throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Invalid quoted channel name: ${channel}`)
    }
    return
  }
  // Unquoted identifier
  if (!CHANNEL_RE.test(channel) || Buffer.byteLength(channel, 'utf8') > 63) {
    throw new PgFluentError('PGFLUENT_INVALID_QUERY', `Invalid channel name: ${channel}`)
  }
}

/** Strip SQL quoting and unescape doubled quotes. */
function normalizeQuotedChannel(channel: string): string {
  return channel.slice(1, -1).replace(/""/g, '"')
}

/**
 * Validate `channel` and return the actual PostgreSQL channel name used as the
 * subscription key. Quoted identifiers are unescaped here so LISTEN/UNLISTEN
 * and dispatched notifications agree on the same channel string.
 */
function normalizeChannel(channel: string): string {
  validateChannel(channel)
  return channel.startsWith('"') ? normalizeQuotedChannel(channel) : channel
}

/** Throw unless `channel` is a valid PostgreSQL identifier. */
export function assertChannel(channel: string): void {
  validateChannel(channel)
}

function sameListenOptions(a: ListenOptions | undefined, b: ListenOptions | undefined): boolean {
  return a?.onReconnect === b?.onReconnect
}

function closedError(): PgFluentError {
  return new PgFluentError('PGFLUENT_CLOSED', 'ListenManager is closed')
}

/**
 * A dedicated, non-pooled LISTEN connection (shared across channels) with
 * automatic reconnect (exponential backoff + jitter) and re-`LISTEN` on every
 * channel. Always uses the primary connection.
 */
export class ListenManager {
  private client: pg.Client | null = null
  private stopped = false
  private running = false
  private firstConnect = true
  private reconnectAttempt = 0
  private reconnectTimer?: NodeJS.Timeout
  private reconnectScheduled = false
  private connecting: Promise<void> | null = null
  private readonly subscriptions = new Map<string, Set<Subscription>>()
  private readonly eventHandlers = new Map<string, Set<(...args: unknown[]) => void>>()

  /** Maximum reconnection attempts before giving up (default: 10). */
  private readonly maxReconnectAttempts: number

  /** Invalidates async work started before stop(). */
  private epoch = 0
  private stopPromise: Promise<void> | null = null

  /** Channels already LISTENed on the current physical connection. */
  private readonly listenedChannels = new Set<string>()
  /** One in-flight LISTEN per channel, shared by connect() and subscribe(). */
  private readonly listeningInFlight = new Map<string, Promise<boolean>>()
  /** UNLISTEN requests that could not be applied yet. */
  private readonly pendingUnlistens = new Set<string>()
  private pendingUnlistenAll = false
  /** Async notification callbacks still running, drained by stop(). */
  private readonly inFlightCallbacks = new Set<Promise<void>>()

  constructor(private readonly config: pg.PoolConfig, options?: { maxReconnectAttempts?: number }) {
    this.maxReconnectAttempts = options?.maxReconnectAttempts ?? 10
  }

  /** Subscribe to `channel`. Establishes the connection (and LISTENs) first. */
  async subscribe(
    channel: string,
    callback: ListenCallback,
    options?: ListenOptions
  ): Promise<ListenSubscription> {
    const channelKey = normalizeChannel(channel)
    if (this.stopped) throw closedError()
    const sub: Subscription = { id: ++subscriptionIdCounter, channel: channelKey, callback, options }
    let set = this.subscriptions.get(channelKey)
    if (!set) {
      set = new Set<Subscription>()
      this.subscriptions.set(channelKey, set)
    }
    set.add(sub)
    // A fresh subscription supersedes any earlier UNLISTEN of this channel.
    this.pendingUnlistens.delete(channelKey)
    if (this.running && this.client !== null) this.pendingUnlistenAll = false
    try {
      await this.ensureConnected()
      if (this.stopped) throw closedError()
      // ensureConnected() schedules background reconnects on failure but does
      // not throw; a manual subscribe must not report success while offline.
      if (!this.running || this.client === null) {
        throw new PgFluentError(
          'PGFLUENT_CONNECTION',
          `Failed to connect while subscribing to channel ${channelKey}`
        )
      }
      // connect() already re-LISTENs every registered channel (including the
      // first subscription). listenChannel() is idempotent per connection, so
      // this only issues a query for channels that are not registered yet.
      const listening = await this.listenChannel(channelKey)
      if (!listening) {
        if (this.stopped) throw closedError()
        throw new PgFluentError(
          'PGFLUENT_CONNECTION',
          `Failed to LISTEN channel ${channelKey}`
        )
      }
    } catch (err) {
      const current = this.subscriptions.get(channelKey)
      current?.delete(sub)
      if (current?.size === 0) this.subscriptions.delete(channelKey)
      throw err
    }
    return {
      unlisten: () => this.unsubscribe(channel, callback, sub.id, sub.options),
    }
  }

  /** Remove a callback (or all callbacks) for `channel`. */
  async unsubscribe(
    channel: string,
    callback?: ListenCallback,
    subId?: number,
    options?: ListenOptions
  ): Promise<void> {
    const channelKey = normalizeChannel(channel)
    if (this.stopped) return
    const set = this.subscriptions.get(channelKey)
    if (!set) return
    if (callback === undefined && subId === undefined && options === undefined) {
      set.clear()
    } else {
      for (const sub of set) {
        // Match the full subscription identity: channel (the map key), options
        // and callback, plus the unique id when supplied by a listen handle.
        if (callback !== undefined && sub.callback !== callback) continue
        if (subId !== undefined && sub.id !== subId) continue
        if (options !== undefined && !sameListenOptions(sub.options, options)) continue
        if (callback !== undefined && options === undefined && subId === undefined && sub.options !== undefined) continue
        set.delete(sub)
      }
    }
    if (set.size === 0) {
      this.subscriptions.delete(channelKey)
      this.listenedChannels.delete(channelKey)
      if (!this.running || !this.client) {
        // query() deliberately no-ops while disconnected; remember this so the
        // reconnected client does not re-LISTEN the channel.
        this.pendingUnlistens.add(channelKey)
        return
      }
      this.pendingUnlistens.delete(channelKey)
      const ok = await this.query('UNLISTEN ' + pg.escapeIdentifier(channelKey))
      if (!ok) this.pendingUnlistens.add(channelKey)
    }
  }

  /** Remove every listener. */
  async unlistenAll(): Promise<void> {
    if (this.stopped) return
    this.subscriptions.clear()
    this.pendingUnlistens.clear()
    this.listenedChannels.clear()
    this.listeningInFlight.clear()
    if (!this.running || !this.client) {
      this.pendingUnlistenAll = true
      return
    }
    this.pendingUnlistenAll = true
    const ok = await this.query('UNLISTEN *')
    if (ok) this.pendingUnlistenAll = false
  }

  /** Stop the connection and release all listeners. Idempotent. */
  async stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise
    this.stopped = true
    this.epoch++
    this.running = false
    this.cancelReconnectTimer()
    this.subscriptions.clear()
    this.listenedChannels.clear()
    this.listeningInFlight.clear()
    this.pendingUnlistens.clear()
    this.pendingUnlistenAll = false
    const client = this.client
    const connecting = this.connecting
    this.client = null
    this.stopPromise = (async () => {
      if (client) {
        try {
          await client.end()
        } catch {
          // Best-effort teardown.
        }
      }
      // Let an in-flight connection attempt observe the stopped/epoch guard and
      // tear itself down before stop() resolves. Ending the client above aborts
      // any pending connect/query so this cannot wait forever.
      if (connecting) {
        try {
          await connecting
        } catch {
          // Connection errors during teardown are irrelevant.
        }
      }
      // Wait for in-flight notification callbacks instead of leaving them
      // running against a torn-down manager.
      const callbacks = [...this.inFlightCallbacks]
      if (callbacks.length > 0) await Promise.allSettled(callbacks)
    })()
    return this.stopPromise
  }

  on(event: ListenEvent, handler: (payload?: unknown) => void): void {
    let set = this.eventHandlers.get(event)
    if (!set) {
      set = new Set()
      this.eventHandlers.set(event, set)
    }
    set.add(handler as (...args: unknown[]) => void)
  }

  off(event: ListenEvent, handler: (...args: unknown[]) => void): void {
    this.eventHandlers.get(event)?.delete(handler as (...args: unknown[]) => void)
  }

  private emit(event: ListenEvent, ...args: unknown[]): void {
    for (const handler of this.eventHandlers.get(event) ?? []) {
      try {
        handler(...args)
      } catch {
        // A listener throwing must never crash the manager.
      }
    }
  }

  /** @returns true when this call started a new physical connection. */
  private async ensureConnected(): Promise<boolean> {
    if (this.stopped) throw closedError()
    if (this.running && this.client) return false
    if (this.connecting) {
      await this.connecting
      if (this.stopped) throw closedError()
      return false
    }
    const started = this.beginConnect()
    if (!started) {
      if (this.stopped) throw closedError()
      return false
    }
    await started
    if (this.stopped) throw closedError()
    return true
  }

  /** Start a connection unless one is already running or in progress. */
  private beginConnect(): Promise<void> | null {
    if (this.stopped || this.connecting || (this.running && this.client !== null)) return null
    // A manual attempt supersedes a scheduled automatic reconnect.
    this.cancelReconnectTimer()
    this.connecting = this.connect().finally(() => {
      this.connecting = null
    })
    return this.connecting
  }

  private async connect(): Promise<void> {
    // Check before creating/connecting the client: a stale reconnect timer
    // must not open a socket after stop().
    if (this.stopped) return
    const epoch = this.epoch
    const client = new pg.Client({ ...this.config, application_name: 'pg-fluent-listen' })
    this.client = client
    client.on('notification', (msg) => {
      if (this.client !== client) return
      this.dispatch(msg.channel ?? '', msg.payload ?? '', msg.processId)
    })
    client.on('error', (err) => {
      if (this.stopped || epoch !== this.epoch) return
      this.emit('error', err as Error)
      this.handleDisconnect(client)
    })
    client.on('end', () => {
      if (this.stopped || epoch !== this.epoch) return
      this.handleDisconnect(client)
    })
    // Handle PostgreSQL NOTICE messages (non-error informational messages).
    // They are emitted on ListenManager's 'notice' event; the public db facade
    // does not expose an event-registration method (only listen/unlisten), so
    // direct ListenManager consumers are the intended audience for this event.
    client.on('notice', (notice) => {
      if (!this.stopped) this.emit('notice', notice)
    })
    try {
      if (this.stopped || epoch !== this.epoch) {
        await client.end()
        return
      }
      await client.connect()
    } catch (err) {
      if (this.stopped || epoch !== this.epoch) {
        try {
          await client.end()
        } catch {
          // Best-effort teardown.
        }
        return
      }
      this.emit('error', err as Error)
      this.handleDisconnect(client)
      return
    }
    if (this.stopped || epoch !== this.epoch) {
      try {
        await client.end()
      } catch {
        // Best-effort teardown.
      }
      return
    }
    this.client = client
    this.reconnectAttempt = 0
    this.running = true
    this.cancelReconnectTimer()
    this.listenedChannels.clear()
    this.listeningInFlight.clear()
    this.emit('connected')
    const reconnected = !this.firstConnect
    this.firstConnect = false
    // Apply deferred UNLISTENs before re-registering any live subscriptions.
    await this.flushPendingUnlistens()
    const successful = await this.restoreSubscriptions(epoch, reconnected)
    if (this.stopped || epoch !== this.epoch) return
    if (reconnected) {
      for (const [channel, set] of this.subscriptions) {
        if (!successful.has(channel)) continue
        for (const sub of set) {
          if (this.stopped || epoch !== this.epoch) return
          if (sub.options?.onReconnect) {
            try {
              await sub.options.onReconnect()
            } catch {
              // Best-effort re-sync hook.
            }
          }
        }
      }
    }
  }

  /**
   * Re-LISTEN every subscription on a fresh connection. Failures are retried
   * with backoff on reconnect, and only successfully re-registered channels
   * are reported to onReconnect hooks.
   */
  private async restoreSubscriptions(epoch: number, reconnected: boolean): Promise<Set<string>> {
    const successful = new Set<string>()
    for (const channel of [...this.subscriptions.keys()]) {
      if (this.stopped || epoch !== this.epoch) return successful
      if (this.pendingUnlistenAll || this.pendingUnlistens.has(channel)) continue
      let ok = await this.listenChannel(channel)
      if (!ok && reconnected && this.maxReconnectAttempts > 0) {
        for (let attempt = 1; attempt <= this.maxReconnectAttempts; attempt++) {
          if (this.stopped || epoch !== this.epoch || this.pendingUnlistenAll || this.pendingUnlistens.has(channel)) break
          await this.waitForRelistenRetry(attempt)
          if (this.stopped || epoch !== this.epoch || this.pendingUnlistenAll || this.pendingUnlistens.has(channel)) break
          ok = await this.listenChannel(channel)
          if (ok) break
        }
      }
      if (ok) {
        successful.add(channel)
      } else if (!this.pendingUnlistenAll && !this.pendingUnlistens.has(channel)) {
        this.emit('error', new PgFluentError('PGFLUENT_CONNECTION', `Failed to LISTEN channel ${channel}`))
      }
    }
    return successful
  }

  private async waitForRelistenRetry(attempt: number): Promise<void> {
    const base = Math.min(50 * 2 ** Math.min(attempt - 1, 5), 1000)
    const delay = Math.floor(base * (0.75 + Math.random() * 0.5))
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, delay)
      timer.unref?.()
    })
  }

  /** Apply UNLISTEN requests that were issued while disconnected. */
  private async flushPendingUnlistens(): Promise<void> {
    if (this.stopped || !this.running || !this.client) return
    if (this.pendingUnlistenAll) {
      const ok = await this.query('UNLISTEN *')
      if (ok) {
        this.pendingUnlistenAll = false
        this.pendingUnlistens.clear()
        this.listenedChannels.clear()
      }
      return
    }
    for (const channel of [...this.pendingUnlistens]) {
      if (this.stopped || !this.running || !this.client) return
      const ok = await this.query('UNLISTEN ' + pg.escapeIdentifier(channel))
      if (ok) {
        this.pendingUnlistens.delete(channel)
        this.listenedChannels.delete(channel)
      }
    }
  }

  /** LISTEN a channel at most once per connection, even under concurrent subscribes. */
  private listenChannel(channel: string): Promise<boolean> {
    if (this.stopped || !this.running || !this.client) return Promise.resolve(false)
    if (this.pendingUnlistenAll || this.pendingUnlistens.has(channel)) return Promise.resolve(false)
    if (this.listenedChannels.has(channel)) return Promise.resolve(true)
    const existing = this.listeningInFlight.get(channel)
    if (existing) return existing
    const client = this.client
    const epoch = this.epoch
    const task = (async () => {
      const ok = await this.query('LISTEN ' + pg.escapeIdentifier(channel), client)
      if (
        ok &&
        !this.stopped &&
        this.epoch === epoch &&
        this.client === client &&
        !this.pendingUnlistenAll &&
        !this.pendingUnlistens.has(channel)
      ) {
        this.listenedChannels.add(channel)
      }
      return ok
    })().finally(() => {
      if (this.listeningInFlight.get(channel) === task) this.listeningInFlight.delete(channel)
    })
    this.listeningInFlight.set(channel, task)
    return task
  }

  private handleDisconnect(client: pg.Client): void {
    if (this.stopped || this.client !== client) return
    this.client = null
    this.running = false
    this.listenedChannels.clear()
    this.listeningInFlight.clear()
    this.emit('disconnected')
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.running) return
    // Use a mutex-like pattern to prevent timer collision
    if (this.reconnectTimer !== undefined || this.reconnectScheduled) return
    this.reconnectScheduled = true
    const epoch = this.epoch
    const attempt = ++this.reconnectAttempt
    if (attempt > this.maxReconnectAttempts) {
      this.reconnectScheduled = false
      this.emit('error', new PgFluentError('PGFLUENT_CONNECTION', `Max reconnection attempts (${this.maxReconnectAttempts}) reached`))
      return
    }
    const base = Math.min(1000 * 2 ** Math.min(attempt - 1, 6), 30000)
    const jitter = Math.floor(base * (0.75 + Math.random() * 0.5))
    this.emit('reconnecting', attempt, jitter)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      this.reconnectScheduled = false
      if (this.stopped || epoch !== this.epoch) return
      const pending = this.beginConnect()
      if (pending) void pending.catch(() => {})
    }, jitter)
    this.reconnectTimer.unref?.()
  }

  private cancelReconnectTimer(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.reconnectScheduled = false
  }

  private dispatch(channel: string, payload: string, processId: number): void {
    if (this.stopped) return
    const set = this.subscriptions.get(channel)
    if (!set) return
    const meta: ListenMeta = { channel, payload, processId }
    for (const sub of set) {
      if (this.stopped) break
      try {
        const result = sub.callback(payload, meta)
        if (result && typeof (result as Promise<void>).then === 'function') {
          this.trackCallback(Promise.resolve(result))
        }
      } catch (err) {
        this.emit('error', err as Error)
      }
    }
  }

  private trackCallback(promise: Promise<void>): void {
    this.inFlightCallbacks.add(promise)
    void promise.then(
      () => {
        this.inFlightCallbacks.delete(promise)
      },
      (err: unknown) => {
        this.inFlightCallbacks.delete(promise)
        this.emit('error', err as Error)
      }
    )
  }

  private async query(text: string, target?: pg.Client): Promise<boolean> {
    const client = target ?? this.client
    if (this.stopped || !this.running || !client) return false
    try {
      await client.query(text)
      return true
    } catch (err) {
      // Connection may have dropped between the check and the query; the
      // reconnect path re-LISTENs from the subscription set.
      if (!this.stopped) this.emit('error', err as Error)
      return false
    }
  }
}

export type ListenEvent = 'connected' | 'disconnected' | 'error' | 'reconnecting' | 'notice'

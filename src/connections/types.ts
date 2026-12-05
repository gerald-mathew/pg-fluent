import type pg from 'pg'
import type { PoolOptions } from '../client.js'

export interface SingleConnectionConfig {
  connectionString?: string
  host?: string
  port?: number
  database?: string
  user?: string
  password?: string
  ssl?: pg.PoolConfig['ssl']
  pool?: pg.Pool | (pg.PoolConfig & PoolOptions)
  statementTimeoutMs?: number | null
  /**
   * Read replicas for this connection. When provided, reads may be routed to
   * replicas while writes/transactions/volatile operations stay on the primary.
   */
  replicas?: ReplicaConfig[]
}

export type ReplicaConfig = Omit<SingleConnectionConfig, 'replicas'>

export interface RoutedConnectionConfig {
  primary: SingleConnectionConfig
  replicas?: ReplicaConfig[]
}

export type ConnectionConfig = SingleConnectionConfig | RoutedConnectionConfig

export function isRouted(config: ConnectionConfig): config is RoutedConnectionConfig {
  return 'primary' in config && config.primary !== undefined
}

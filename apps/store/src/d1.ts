/**
 * The smallest slice of Cloudflare D1 that the store uses.
 * Real D1 bindings satisfy these shapes. Tests satisfy them with a better-sqlite3 adapter,
 * so the Worker can be tested without a Cloudflare account, wrangler or workerd.
 */
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  /** Runs the statements in order as one transaction. */
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

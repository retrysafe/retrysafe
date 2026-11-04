/**
 * A D1-compatible adapter over better-sqlite3, for local tests only.
 * It applies the real files in migrations/ so the tests exercise the real schema.
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import type { D1Database, D1PreparedStatement } from "../src/d1.ts";

type Binding = string | number | bigint | Buffer | null;

class Statement implements D1PreparedStatement {
  constructor(
    private readonly db: Database.Database,
    readonly sql: string,
    readonly values: Binding[] = [],
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new Statement(this.db, this.sql, values as Binding[]);
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    return (this.db.prepare(this.sql).get(...this.values) as T | undefined) ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
    return { results: this.db.prepare(this.sql).all(...this.values) as T[] };
  }

  async run(): Promise<unknown> {
    return this.db.prepare(this.sql).run(...this.values);
  }
}

export interface TestDb extends D1Database {
  raw: Database.Database;
}

export function createTestDb(): TestDb {
  const raw = new Database(":memory:");
  const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    raw.exec(readFileSync(`${dir}${file}`, "utf8"));
  }
  return {
    raw,
    prepare: (sql) => new Statement(raw, sql),
    async batch(statements) {
      const results: unknown[] = [];
      raw.transaction(() => {
        for (const s of statements) {
          const st = s as Statement;
          results.push(raw.prepare(st.sql).run(...st.values));
        }
      })();
      return results;
    },
  };
}

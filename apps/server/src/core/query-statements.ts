import type Database from 'better-sqlite3';

export type Statement = { sql: string; params: (string | number)[] };

export function executeStatements(db: Database.Database, statements: Statement[], statementMs?: number[]): unknown[][] {
  return db.transaction(() => statements.map(({ sql, params }) => {
    if (!statementMs) return db.prepare(sql).all(...params);
    const start = performance.now();
    try { return db.prepare(sql).all(...params); }
    finally { statementMs.push(performance.now() - start); }
  }))();
}

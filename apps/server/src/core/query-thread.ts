import { parentPort, workerData } from 'node:worker_threads';
import Database from 'better-sqlite3';
import { registerLegacyFunctions } from './legacy-functions.ts';
import { executeStatements, type Statement } from './query-statements.ts';

const db = new Database(workerData.filename as string, { readonly: true, fileMustExist: true });
registerLegacyFunctions(db);
db.pragma('query_only = ON');
db.pragma('busy_timeout = 5000');
parentPort!.on('message', ({ id, statements, timed }: { id: number; statements: Statement[]; timed: boolean }) => {
  const statementMs = timed ? [] : undefined;
  try {
    const rows = executeStatements(db, statements, statementMs);
    parentPort!.postMessage({ id, rows, statementMs });
  } catch {
    parentPort!.postMessage({ id, error: true, statementMs });
  }
});

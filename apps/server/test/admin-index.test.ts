import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ALL_MISSING_SQL, MEDIA_COUNTS_SQL, RECENT_MISSING_SQL } from '../src/api/admin-overview.ts';
import { openDatabase } from '../src/core/database.ts';

const indexNames = ['cache_overview_bytes', 'files_overview', 'files_thumb_missing', 'jobs_overview_order'];

function installedIndexes(db: ReturnType<typeof openDatabase>): string[] {
  const names = db.prepare(`SELECT name FROM sqlite_schema
    WHERE type='index' AND name IN (?,?,?,?) ORDER BY name`).pluck();
  return names.all(...indexNames) as string[];
}

test('新库 v39 的管理查询使用覆盖索引或有序索引', () => {
  const db = openDatabase(':memory:');
  try {
    assert.equal(db.pragma('user_version', { simple: true }), 39);
    const explain = (sql: string, ...params: (string | number | null)[]) => {
      const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[];
      return rows.map(({ detail }) => detail).join('\n');
    };

    assert.match(explain(MEDIA_COUNTS_SQL), /USING COVERING INDEX files_overview\b/);
    for (const plan of [explain(ALL_MISSING_SQL), explain(RECENT_MISSING_SQL, 1000)]) {
      assert.match(plan, /USING COVERING INDEX files_overview \(library_id=\? AND missing_at_ms>\?\)/);
    }

    const cache = explain('SELECT COALESCE(sum(bytes),0) AS bytes FROM cache_entries');
    assert.match(cache, /USING COVERING INDEX cache_overview_bytes\b/);

    const jobs = explain(`SELECT * FROM jobs ORDER BY CASE WHEN status IN ('running','queued') THEN 0 ELSE 1 END,
      created_at DESC, id DESC LIMIT ?`, 100);
    assert.match(jobs, /USING INDEX jobs_overview_order\b/);
    assert.doesNotMatch(jobs, /TEMP B-TREE/);
    const filtered = explain('SELECT * FROM jobs WHERE status=? ORDER BY created_at DESC, id DESC LIMIT ?', 'queued', 100);
    assert.match(filtered, /SEARCH jobs USING INDEX jobs_status_created\b/);

    const thumbs = explain(`SELECT f.id FROM files f
      WHERE f.library_id=? AND f.id>? AND f.thumb_ready=0 AND f.missing_at_ms IS NULL
        AND f.media_type IN ('image','video') ORDER BY f.id LIMIT ?`, 'lib', '', 256);
    assert.match(thumbs, /USING (?:COVERING )?INDEX files_thumb_missing \(library_id=\? AND id>\?\)/);
    assert.doesNotMatch(thumbs, /TEMP B-TREE/);
  } finally {
    db.close();
  }
});

test('已有 v39 首次可写重开补齐索引，保留数据和版本，再次重开无需改写模式', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'luvia-admin-index-'));
  const filename = path.join(dir, 'luvia.db');
  let db: ReturnType<typeof openDatabase> | undefined;
  try {
    db = openDatabase(filename);
    for (const index of indexNames) db.exec(`DROP INDEX IF EXISTS ${index}`);
    db.exec(`INSERT INTO jobs(id,type,label,status,trigger,created_at)
      VALUES ('existing','scan','扫描','queued','system',1)`);
    db.close();

    db = openDatabase(filename, { readonly: true });
    assert.equal(db.pragma('user_version', { simple: true }), 39);
    assert.deepEqual(installedIndexes(db), []);
    db.close();

    db = openDatabase(filename);
    assert.equal(db.pragma('user_version', { simple: true }), 39);
    assert.deepEqual(installedIndexes(db), indexNames);
    assert.deepEqual(db.prepare('SELECT id,status FROM jobs').get(), { id: 'existing', status: 'queued' });
    const schemaVersion = db.pragma('schema_version', { simple: true });
    db.close();

    db = openDatabase(filename);
    assert.deepEqual(installedIndexes(db), indexNames);
    assert.equal(db.pragma('schema_version', { simple: true }), schemaVersion);
  } finally {
    if (db?.open) db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { AdminOverview, JobList, LogList } from '@luvia/contracts';
import { openDatabase } from '../src/core/database.ts';
import { QueryExecutor } from '../src/core/query-executor.ts';
import { writeSettings } from '../src/core/settings.ts';
import { createApp } from '../src/api/app.ts';

async function setup(filename = ':memory:') {
  const db = openDatabase(filename);
  const app = await createApp({ db, legacyPending: false });
  const init = await app.inject({ method: 'POST', url: '/api/v2/auth/setup', headers: { 'x-luvia-request': '1' }, payload: { username: 'admin', password: 'test password' } });
  assert.equal(init.statusCode, 200);
  const cookie = (init.headers['set-cookie'] as string).split(';')[0]!;
  const request = () => app.inject({ method: 'GET', url: '/api/v2/admin/overview', headers: { cookie } });
  const overview = async () => {
    const response = await request();
    assert.equal(response.statusCode, 200);
    return AdminOverview.parse(response.json());
  };
  const close = async () => { await app.close(); db.close(); };
  db.exec(`INSERT INTO libraries(id,name,root,last_scan_at) VALUES ('lib','照片','/fixture',100);
    INSERT INTO files(id,library_id,relative_path,folder,name,mime,media_type,size,modified_at,taken_at,taken_at_source)
      VALUES ('image','lib','image.jpg','lib','image.jpg','image/jpeg','image',1,1,1,'mtime'),
      ('missing','lib','missing.jpg','lib','missing.jpg','image/jpeg','image',1,1,1,'mtime');
    UPDATE files SET missing_at_ms=1 WHERE id='missing';
    INSERT INTO cache_entries(cache_key,relative_path,bytes,last_access_at) VALUES ('thumb','fixture',123,1);
    INSERT INTO jobs(id,type,label,status,trigger,created_at) VALUES ('job','scan','扫描','queued','manual',1)`);
  return { db, app, cookie, request, overview, close };
}

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test('概览并发请求合并聚合，并实时读取作业、扫描时间和缓存设置', async (t) => {
  const { db, overview, close } = await setup();
  t.after(close);
  const run = QueryExecutor.prototype.run;
  const started = gate();
  const release = gate();
  let refreshes = 0;
  t.mock.method(QueryExecutor.prototype, 'run', async function (this: QueryExecutor, ...args: Parameters<QueryExecutor['run']>) {
    const rows = await run.apply(this, args);
    if (args[0].some(({ sql }) => sql.includes('FROM cache_entries'))) {
      refreshes++;
      started.resolve();
      await release.promise;
    }
    return rows;
  });
  const first = overview();
  await started.promise;
  const second = overview();
  await setImmediate();
  db.exec("UPDATE jobs SET status='running'; UPDATE libraries SET last_scan_at=200; UPDATE cache_entries SET bytes=456");
  writeSettings(db, { cache: { limitGB: 33 } });
  release.resolve();

  for (const result of await Promise.all([first, second, overview()])) {
    assert.equal(result.media.total, 1);
    assert.equal(result.cache.bytes, 123);
    assert.equal(result.cache.limitBytes, 33 * 1024 ** 3);
    assert.equal(result.activeJobs, 1);
    assert.equal(result.health.queueDepth, 0);
    assert.equal(result.lastScanAt, new Date(200_000).toISOString());
  }
  assert.equal(refreshes, 1);
});

test('概览设置、媒体库范围变化立即生效，快照到期重新聚合', async (t) => {
  const { db, overview, close } = await setup();
  t.after(close);
  let time = performance.now();
  t.mock.method(performance, 'now', () => time);
  assert.equal((await overview()).media.missing, 0);
  writeSettings(db, { libraries: { missingGraceDays: 0 } });
  assert.equal((await overview()).media.missing, 1);
  db.exec("UPDATE libraries SET enabled=0");
  assert.deepEqual((await overview()).media, { total: 0, missing: 0, images: 0, videos: 0, audio: 0 });
  db.exec("UPDATE libraries SET enabled=1");
  assert.equal((await overview()).media.total, 1);
  db.exec("UPDATE cache_entries SET bytes=456");
  assert.equal((await overview()).cache.bytes, 123);
  time += 60_000;
  assert.equal((await overview()).cache.bytes, 456);
});

test('概览聚合失败允许重试，查询期间的媒体库变化会重新聚合', async (t) => {
  const { db, request, overview, close } = await setup();
  t.after(close);
  const run = QueryExecutor.prototype.run;
  let refreshes = 0;
  t.mock.method(QueryExecutor.prototype, 'run', async function (this: QueryExecutor, ...args: Parameters<QueryExecutor['run']>) {
    if (!args[0].some(({ sql }) => sql.includes('FROM cache_entries'))) return run.apply(this, args);
    if (++refreshes === 1) throw new Error('模拟查询失败');
    const rows = await run.apply(this, args);
    if (refreshes === 2) db.exec("UPDATE libraries SET enabled=0");
    return rows;
  });
  assert.equal((await request()).statusCode, 500);
  assert.equal((await overview()).media.total, 0);
  assert.equal(refreshes, 3);
});

test('文件数据库执行概览与作业查询，慢日志保留分段耗时', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'luvia-overview-'));
  const filename = path.join(dir, 'overview.db');
  try {
    const { db, app, cookie, overview, close } = await setup(filename);
    try {
      const run = QueryExecutor.prototype.run;
      t.mock.method(QueryExecutor.prototype, 'run', function (this: QueryExecutor, ...[statements, observe]: Parameters<QueryExecutor['run']>) {
        return run.call(this, statements, observe && ((timing) => observe({ ...timing, elapsedMs: 600 })));
      });
      db.exec(`INSERT INTO jobs(id,type,label,status,trigger,created_at) VALUES
        ('paused','scan','扫描','paused','manual',30),('failed','scan','扫描','failed','manual',40),
        ('running','scan','扫描','running','manual',2),('queued-b','scan','扫描','queued','manual',1)`);
      assert.equal((await overview()).activeJobs, 1);
      const list = async (query: string) => {
        const response = await app.inject({ method: 'GET', url: `/api/v2/admin/jobs?${query}`, headers: { cookie } });
        assert.equal(response.statusCode, 200);
        return JobList.parse(response.json()).jobs.map(({ id }) => id);
      };
      assert.deepEqual(await list('limit=4'), ['running', 'queued-b', 'job', 'failed']);
      assert.deepEqual(await list('status=queued&secret=synthetic-secret'), ['queued-b', 'job']);

      const response = await app.inject({ method: 'GET', url: '/api/v2/admin/logs?level=warn', headers: { cookie } });
      assert.equal(response.statusCode, 200);
      assert.ok(!response.body.includes('synthetic-secret'));
      assert.ok(!response.body.includes(cookie));
      assert.ok(!response.body.includes(filename));
      const { logs } = LogList.parse(response.json());
      for (const [name, segments] of [['admin_overview_stats', ['mediaMs', 'cacheMs', 'librariesMs']], ['admin_jobs', ['jobsMs']]] as const) {
        const entry = logs.find(({ ctx }) => ctx?.type === name);
        assert.equal(entry?.ctx?.elapsedMs, 600);
        for (const field of ['queueMs', ...segments]) assert.equal(typeof entry?.ctx?.[field], 'number');
      }
    } finally { await close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

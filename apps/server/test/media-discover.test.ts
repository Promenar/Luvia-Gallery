import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DiscoverQuery, DiscoverWindow } from '@luvia/contracts';
import { createApp } from '../src/api/app.ts';
import { openDatabase } from '../src/core/database.ts';
import { MediaReader } from '../src/core/media-query.ts';
import { QueryExecutor, type Statement } from '../src/core/query-executor.ts';

type Db = ReturnType<typeof openDatabase>;
type Fixture = { rowid: number; id: string; folder: string; type?: 'image' | 'video' | 'audio'; missing?: boolean; relative?: string; library?: string };

function fixture(db: Db) {
  const insert = db.prepare(`INSERT INTO files
    (rowid,id,library_id,relative_path,folder,name,mime,media_type,size,modified_at,taken_at,taken_at_source,missing_at_ms)
    VALUES (?,?,?,?,?,?,?,?,1,1,1,'mtime',?)`);
  return ({ rowid, id, folder, type = 'image', missing, relative, library }: Fixture) => {
    const [libraryId, ...parts] = folder.split('/');
    const name = `${id}.${type === 'image' ? 'jpg' : type === 'video' ? 'mp4' : 'mp3'}`;
    insert.run(rowid, id, library ?? libraryId, relative ?? [...parts, name].join('/'), folder, name,
      type === 'image' ? 'image/jpeg' : type === 'video' ? 'video/mp4' : 'audio/mpeg', type, missing ? 1 : null);
  };
}

async function setup(app: Awaited<ReturnType<typeof createApp>>) {
  const response = await app.inject({ method: 'POST', url: '/api/v2/auth/setup', payload: { username: 'admin', password: randomUUID() } });
  assert.equal(response.statusCode, 200);
  return (response.headers['set-cookie'] as string).split(';')[0]!;
}

function endpoint(query: Record<string, string> = {}) {
  return `/api/v2/media/discover?${new URLSearchParams({ type: 'all', position: '0.37', seed: '42', limit: '96', pack: 'true', ...query })}`;
}

function ids(window: DiscoverWindow) {
  return window.groups.flatMap(({ items }) => items.map(({ id }) => id));
}

test('探索仅返回当前用户启用库中的完整授权路径，并沿稀疏的目录与类型索引补查', async () => {
  const db = openDatabase(':memory:');
  const app = await createApp({ db, legacyPending: false });
  try {
    db.exec("INSERT INTO libraries (id,name,root,enabled) VALUES ('lib','库','/synthetic/never-read',1),('off','停用库','/synthetic/off',0)");
    const add = fixture(db);
    db.transaction(() => {
      // 大量可见的其他类型，以及不属于授权目录的同类型媒体。
      for (let index = 1; index <= 3000; index++) add({ rowid: index, id: `image-${index}`, folder: 'lib/inside' });
      for (let index = 1; index <= 400; index++) add({ rowid: 100_000 + index, id: `outside-${index}`, folder: 'lib/inside0', type: 'audio' });
      // 稀有媒体不在成片 rowid 探测速读的两端。
      for (let index = 1; index <= 3000; index++) {
        add({ rowid: 200_000 + index, id: `nested-${index}`, folder: 'lib/inside/nested', type: index === 2168 ? 'audio' : 'image' });
      }
      add({ rowid: 512_312, id: 'missing', folder: 'lib/inside', type: 'audio', missing: true });
      add({ rowid: 632_312, id: 'disabled', folder: 'off', type: 'audio' });
      add({ rowid: 9_000_001, id: 'unrelated', folder: 'lib/secret', type: 'audio' });
      add({ rowid: 9_000_002, id: 'traversal', folder: 'lib/inside/../secret', type: 'audio', relative: 'secret/wrong.mp3' });
      add({ rowid: 9_000_003, id: 'mismatch', folder: 'lib/inside', type: 'audio', relative: 'secret/mismatch.mp3' });
    })();
    const admin = await setup(app);
    const password = randomUUID();
    const user = await app.inject({
      method: 'POST', url: '/api/v2/admin/users', headers: { cookie: admin, 'x-luvia-request': '1' },
      payload: { username: 'reader', password, role: 'user', allowedPaths: ['lib/inside', 'off'] },
    });
    assert.equal(user.statusCode, 200);
    const login = await app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: { username: 'reader', password } });
    assert.equal(login.statusCode, 200);
    const cookie = (login.headers['set-cookie'] as string).split(';')[0]!;
    assert.equal((await app.inject({ url: endpoint() })).statusCode, 401);
    assert.equal((await app.inject({ url: endpoint({ limit: '97' }), headers: { cookie } })).statusCode, 400);
    const response = await app.inject({ url: endpoint({ type: 'audio' }), headers: { cookie } });
    assert.equal(response.statusCode, 200);
    const window = DiscoverWindow.parse(response.json());
    assert.deepEqual(ids(window), ['nested-2168']);
    assert.equal(window.position, 0.37);
    assert.deepEqual(Object.keys(response.json()).sort(), ['groups', 'position']);
    assert.equal('rowid' in response.json().groups[0].items[0], false);

    const changed = await app.inject({
      method: 'PATCH', url: `/api/v2/admin/users/${user.json().id}`, headers: { cookie: admin, 'x-luvia-request': '1' },
      payload: { allowedPaths: [] },
    });
    assert.equal(changed.statusCode, 200);
    const revoked = await app.inject({ url: endpoint({ type: 'audio' }), headers: { cookie } });
    assert.deepEqual(revoked.json(), { groups: [], position: 0.37 });

    const created = await app.inject({
      method: 'POST', url: '/api/v2/me/tokens', headers: { cookie: admin, 'x-luvia-request': '1' },
      payload: { name: '壁纸', scope: 'wallpaper' },
    });
    assert.equal(created.statusCode, 200);
    assert.equal((await app.inject({ url: endpoint(), headers: { authorization: `Bearer ${created.json().token}` } })).statusCode, 403);
  } finally {
    await app.close();
    db.close();
  }
});

test('稀疏探索使用有界索引探测，候选查询无需临时排序和深分页', async () => {
  const db = openDatabase(':memory:');
  const statements: Statement[] = [];
  const executor = new QueryExecutor(db);
  const run = executor.run.bind(executor);
  executor.run = (batch, observe, signal) => {
    statements.push(...batch);
    return run(batch, observe, signal);
  };
  try {
    db.exec("INSERT INTO libraries (id,name,root) VALUES ('lib','库','/synthetic/never-read')");
    const add = fixture(db);
    db.transaction(() => {
      for (let index = 1; index <= 1200; index++) {
        add({ rowid: index, id: `image-${index}`, folder: 'lib/inside', type: index === 600 ? 'video' : 'image' });
      }
      add({ rowid: 50_000_000, id: 'outside', folder: 'lib/outside', type: 'video' });
    })();
    const media = new MediaReader(db, executor);
    const query = DiscoverQuery.parse({ type: 'video', seed: 41, position: 1, limit: 48, pack: false });
    const result = await media.discover(query, { id: 'synthetic-user', allowedPaths: ['lib/inside'] });
    assert.deepEqual(ids(result), ['image-600']);
    const plans = statements.flatMap(({ sql, params }) => {
      assert.doesNotMatch(sql, /\bOFFSET\b|ORDER BY\s+random\(/i);
      return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(({ detail }) => detail);
    }).join('\n');
    assert.match(plans, /SEARCH files USING INTEGER PRIMARY KEY/);
    assert.match(plans, /SEARCH files USING COVERING INDEX files_overview/);
    assert.match(plans, /SEARCH files USING COVERING INDEX files_folder/);
    assert.doesNotMatch(plans, /USE TEMP B-TREE|files_type_taken/);

    const controller = new AbortController();
    const before = statements.length;
    const pending = media.discover(query, { id: 'synthetic-user', allowedPaths: ['lib/inside'] }, controller.signal);
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(statements.length, before + 1);

    const context = { id: 'synthetic-user', allowedPaths: ['lib/inside'] };
    const refreshed = await media.discover(query, context, undefined, () => {
      db.prepare("UPDATE files SET missing_at_ms=1 WHERE id='image-600'").run();
      return context;
    });
    assert.deepEqual(ids(refreshed), []);
  } finally {
    await executor.close();
    db.close();
  }
});

test('受限类型窗口可从两种索引首尾都未触及的中段补查稀有交集', async () => {
  const db = openDatabase(':memory:');
  const executor = new QueryExecutor(db);
  const statements: Statement[] = [];
  const run = executor.run.bind(executor);
  executor.run = (batch, observe, signal) => {
    statements.push(...batch);
    return run(batch, observe, signal);
  };
  try {
    db.exec("INSERT INTO libraries (id,name,root) VALUES ('lib','库','/synthetic/never-read')");
    const add = fixture(db);
    db.transaction(() => {
      // 首尾各五千条同日期的不可见音频，授权音频处于类型 rowid 区间中段。
      for (let index = 1; index <= 5000; index++) {
        add({ rowid: index, id: `hidden-first-${index}`, folder: 'lib/hidden', type: 'audio' });
        add({ rowid: 194_999 + index, id: `hidden-last-${index}`, folder: 'lib/hidden', type: 'audio' });
      }
      for (let index = 1; index <= 800; index++) {
        add({ rowid: 70_000 + index, id: `a-${index}`, folder: 'lib/inside' });
        add({ rowid: 130_000 + index, id: `z-${index}`, folder: 'lib/inside' });
      }
      add({ rowid: 100_000, id: 'middle', folder: 'lib/inside', type: 'audio' });
      add({ rowid: 100_000_000, id: 'range-end', folder: 'lib/hidden' });
    })();
    const media = new MediaReader(db, executor);
    for (const [seed, position] of [[0, 0], [41, 0.82], [97, 1]] as const) {
      const query = DiscoverQuery.parse({ type: 'audio', seed, position, limit: 1, pack: false });
      const result = await media.discover(query, { id: 'reader', allowedPaths: ['lib/inside'] });
      assert.deepEqual(ids(result), ['middle'], `seed=${seed} position=${position}`);
    }
    const plans = statements.flatMap(({ sql, params }) =>
      (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(({ detail }) => detail));
    assert.ok(plans.some((detail) => /SEARCH files USING COVERING INDEX files_overview.*rowid[<>]/.test(detail)));
    assert.ok(plans.every((detail) => !/USE TEMP B-TREE|files_type_taken/.test(detail)));
  } finally {
    await executor.close();
    db.close();
  }
});

test('文件型数据库在查询线程执行探索，取消排队和在途请求后仍可继续查询', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'luvia-discover-'));
  const db = openDatabase(path.join(root, 'media.sqlite'));
  const executor = new QueryExecutor(db);
  try {
    db.exec("INSERT INTO libraries (id,name,root) VALUES ('lib','库','/synthetic/never-read')");
    const add = fixture(db);
    for (let index = 1; index <= 12; index++) add({ rowid: index * 100_000, id: `synthetic-${index}`, folder: `lib/scope/folder-${index % 4}` });
    add({ rowid: 1_400_000, id: 'hidden', folder: 'lib/scope0' });
    const media = new MediaReader(db, executor);
    const context = { id: 'reader', allowedPaths: ['lib/scope'] };
    const query = DiscoverQuery.parse({ type: 'all', seed: 13, position: 0.61, limit: 24, pack: false });
    const inFlightController = new AbortController();
    const queuedController = new AbortController();
    const inFlight = media.discover(query, context, inFlightController.signal);
    const keep = media.discover(query, context);
    const queued = media.discover(query, context, queuedController.signal);
    const cancelled = Promise.all([
      assert.rejects(inFlight, { name: 'AbortError' }),
      assert.rejects(queued, { name: 'AbortError' }),
    ]);
    inFlightController.abort();
    queuedController.abort();
    await cancelled;
    const result = await keep;
    assert.equal(result.groups.length, 12);
    assert.ok(result.groups.every(({ items }) => items[0]!.folder.startsWith('lib/scope/')));
    assert.deepEqual(await media.discover(query, context), result);
  } finally {
    await executor.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('精确虚拟路径通过移动后保留的 ID 返回当前媒体，并检查路径权限和启用状态', async () => {
  const db = openDatabase(':memory:');
  const app = await createApp({ db, legacyPending: false });
  try {
    db.exec(`INSERT INTO libraries (id,name,root,enabled) VALUES
      ('lib','库','/synthetic/never-read',1),('off','停用库','/synthetic/off',0)`);
    const add = fixture(db);
    for (let index = 1; index < 150; index++) add({ rowid: index, id: `similar-${index}`, folder: 'lib/inside', relative: `inside/名称 ${index}.jpg` });
    add({ rowid: 1000, id: 'before-move', folder: 'lib/inside', relative: 'inside/新名称.jpg' });
    add({ rowid: 1001, id: 'hidden', folder: 'lib/inside0', relative: 'inside0/新名称.jpg' });
    add({ rowid: 1002, id: 'disabled', folder: 'off', relative: '新名称.jpg' });
    add({ rowid: 1003, id: 'missing', folder: 'lib/inside', relative: 'inside/缺失.jpg', missing: true });
    const cookie = await setup(app);
    db.prepare("UPDATE users SET role='user',allowed_paths=? WHERE username='admin'").run(JSON.stringify(['lib/inside', 'off']));
    const url = (path: string) => `/api/v2/media/resolve?${new URLSearchParams({ path })}`;
    assert.equal((await app.inject({ url: url('lib/inside/新名称.jpg') })).statusCode, 401);
    const find = (path: string) => app.inject({ url: url(path), headers: { cookie } });
    const response = await find('lib/inside/新名称.jpg');
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().id, 'before-move');
    for (const path of ['lib/inside/旧名称.jpg', 'lib/inside0/新名称.jpg', 'off/新名称.jpg', 'lib/inside/缺失.jpg', 'lib/inside/../inside0/新名称.jpg']) {
      assert.equal((await find(path)).statusCode, 404);
    }
  } finally {
    await app.close();
    db.close();
  }
});

test('探索窗口分散目录，可稳定重放位置和种子，逐张与按套均限制组数并去重', async () => {
  const db = openDatabase(':memory:');
  const app = await createApp({ db, legacyPending: false });
  try {
    db.exec("INSERT INTO libraries (id,name,root) VALUES ('lib','库','/synthetic/never-read')");
    const add = fixture(db);
    db.transaction(() => {
      for (let folder = 0; folder < 16; folder++) {
        for (let offset = 0; offset < 48; offset++) {
          add({ rowid: 1 + folder * 60_000 + offset, id: `p-${folder}-${offset}`, folder: `lib/folder-${folder}` });
        }
        add({ rowid: 1 + folder * 60_000 + 49, id: `video-${folder}`, folder: `lib/folder-${folder}`, type: 'video' });
        add({ rowid: 1 + folder * 60_000 + 50, id: `audio-${folder}`, folder: `lib/folder-${folder}`, type: 'audio' });
      }
    })();
    const cookie = await setup(app);
    const read = async (query: Record<string, string> = {}) => {
      const response = await app.inject({ url: endpoint(query), headers: { cookie } });
      assert.equal(response.statusCode, 200);
      return DiscoverWindow.parse(response.json());
    };
    const single = await read({ pack: 'false' });
    assert.equal(single.groups.length, 96);
    assert.ok(single.groups.every(({ items }) => items.length === 1));
    assert.ok(new Set(single.groups.slice(0, 12).map(({ items }) => items[0]!.folder)).size >= 8);
    assert.equal(new Set(ids(single)).size, ids(single).length);
    assert.deepEqual(await read({ pack: 'false' }), single);
    assert.notDeepEqual(ids(await read({ pack: 'false', seed: '43' })), ids(single));
    assert.notDeepEqual(ids(await read({ pack: 'false', position: '0.82' })), ids(single));
    const packs = await read({ limit: '12' });
    assert.equal(packs.groups.length, 12);
    assert.ok(packs.groups.some(({ items }) => items.length === 3));
    assert.ok(packs.groups.every(({ items }) => items.length <= 3 && (items.length === 1
      || items.every((item) => item.mediaType === 'image' && item.folder === items[0]!.folder))));
    assert.equal(new Set(ids(packs)).size, ids(packs).length);
    assert.deepEqual(await read({ limit: '12' }), packs);
    for (const type of ['video', 'audio']) {
      const typed = await read({ type });
      assert.equal(typed.groups.length, 16);
      assert.ok(typed.groups.every(({ items }) => items.length === 1 && items[0]!.mediaType === type));
    }
  } finally {
    await app.close();
    db.close();
  }
});

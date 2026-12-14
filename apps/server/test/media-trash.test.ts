import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { openDatabase } from '../src/core/database.ts';
import { scanLibrary } from '../src/worker/scan.ts';
import { createApp } from '../src/api/app.ts';
import { recoverMediaTrash } from '../src/core/media-trash.ts';

const url = '/api/v2/admin/trash';
type Row = { id: string; relative_path: string; size: number; modified_at: number; cache_generation: number };
const requestItem = (row: Row, operationId: string) => ({
  operationId, mediaId: row.id,
  source: { size: row.size, modifiedAt: row.modified_at, generation: row.cache_generation },
});

async function setup(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'luvia-trash-'));
  const db = openDatabase(':memory:');
  const app = await createApp({ db, legacyPending: false });
  t.after(async () => { await app.close(); db.close(); await rm(root, { recursive: true, force: true }); });
  const admin = await app.inject({ method: 'POST', url: '/api/v2/auth/setup', payload: { username: 'admin', password: randomUUID() } });
  assert.equal(admin.statusCode, 200);
  const cookie = (admin.headers['set-cookie'] as string).split(';')[0]!;
  const headers = { cookie, 'x-luvia-request': '1' };
  await mkdir(path.join(root, 'album'));
  await writeFile(path.join(root, 'album/one.jpg'), 'photo original');
  await writeFile(path.join(root, 'album/two.mp4'), 'video original');
  await writeFile(path.join(root, 'album/three.mp3'), 'audio original');
  // 自定义排除配置为空时，内部目录仍须排除。
  db.prepare("INSERT INTO libraries(id,name,root,exclude) VALUES ('lib','测试',?,'[]')").run(root);
  const scan = () => scanLibrary(db, { id: 'lib', root }, { allowedRoots: [root] });
  await scan();
  const rows = db.prepare('SELECT id,relative_path,size,modified_at,cache_generation FROM files ORDER BY relative_path').all() as Row[];
  const move = (items: ReturnType<typeof requestItem>[]) => app.inject({ method: 'POST', url, headers, payload: { confirm: true, items } });
  const restore = (ids: string[]) => app.inject({ method: 'POST', url: `${url}/restore`, headers, payload: { ids } });
  return { root, db, app, headers, rows, scan, move, restore };
}

test('仅管理员可批量移入，类型分页，回收站文件不进入正常索引', async (t) => {
  const { app, root, db, rows, headers, scan, move } = await setup(t);
  const items = rows.map((row, index) => requestItem(row, `trash-many-${index}`));
  assert.equal((await app.inject({ method: 'GET', url })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url, headers: { cookie: headers.cookie }, payload: { confirm: true, items } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url, headers, payload: { confirm: false, items } })).statusCode, 400);
  const response = await move(items);
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().items.map((item: { status: string }) => item.status), ['trashed', 'trashed', 'trashed']);
  assert.deepEqual(await readdir(path.join(root, 'album')), []);
  await scan();
  assert.equal(db.prepare('SELECT 1 FROM files').get(), undefined);
  assert.deepEqual(db.prepare("SELECT direct_media_count,media_count FROM folders WHERE path='lib/album'").get(), { direct_media_count: 0, media_count: 0 });
  const first = (await app.inject({ method: 'GET', url: `${url}?limit=2`, headers })).json();
  assert.equal(first.total, 3);
  assert.equal(first.items.length, 2);
  assert.ok(first.nextCursor);
  const second = (await app.inject({ method: 'GET', url: `${url}?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`, headers })).json();
  assert.equal(second.items.length, 1);
  assert.equal(second.nextCursor, null);
  const filtered = (await app.inject({ method: 'GET', url: `${url}?type=video`, headers })).json();
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].originalPath, 'album/two.mp4');
  assert.equal(typeof filtered.items[0].trashedAt, 'number');
});

test('普通用户会话和管理员访问令牌均不能调用四个回收站接口', async (t) => {
  const { app, headers, rows, move } = await setup(t);
  const credentials = { username: 'guest', password: randomUUID() };
  const created = await app.inject({ method: 'POST', url: '/api/v2/admin/users', headers, payload: credentials });
  assert.equal(created.statusCode, 200);
  const guest = await app.inject({ method: 'POST', url: '/api/v2/auth/login', payload: credentials });
  assert.equal(guest.statusCode, 200);
  const guestCookie = (guest.headers['set-cookie'] as string).split(';')[0]!;
  const token = await app.inject({ method: 'POST', url: '/api/v2/me/tokens', headers, payload: { name: '回收站权限测试', scope: 'read' } });
  assert.equal(token.statusCode, 200);

  const item = requestItem(rows[0]!, 'trash-auth-check');
  assert.equal((await move([item])).json().items[0].status, 'trashed');
  const routes = [
    { method: 'GET', url },
    { method: 'GET', url: `${url}/${item.operationId}/thumbnail` },
    { method: 'POST', url, payload: { confirm: true, items: [item] } },
    { method: 'POST', url: `${url}/restore`, payload: { ids: [item.operationId] } },
  ] as const;
  for (const caller of [{ cookie: guestCookie, 'x-luvia-request': '1' }, { authorization: `Bearer ${token.json().token}` }]) {
    for (const route of routes) assert.equal((await app.inject({ ...route, headers: caller })).statusCode, 403);
  }
});

test('同名文件拥有新身份并可独立访问，冲突不会覆盖，移走冲突后可恢复身份、元数据与关系', async (t) => {
  const { root, db, rows, scan, move, restore } = await setup(t);
  const photo = rows[0]!;
  const original = path.join(root, photo.relative_path);
  const inode = (await stat(original)).ino;
  const admin = (db.prepare("SELECT id FROM users WHERE role='admin'").get() as { id: string }).id;
  db.prepare("UPDATE files SET width=121,height=97,make='拍摄设备' WHERE id=?").run(photo.id);
  db.prepare("INSERT INTO favorites(user_id,item_id,item_type) VALUES (?,?,'file')").run(admin, photo.id);
  db.prepare("INSERT INTO albums(id,user_id,name,kind,cover_id,created_at,updated_at) VALUES ('test-album',?,'测试相册','manual',?,1,1)").run(admin, photo.id);
  db.prepare("INSERT INTO album_items(album_id,file_id,created_at) VALUES ('test-album',?,1)").run(photo.id);

  const item = requestItem(photo, 'restore-photo-1');
  assert.equal((await move([item])).json().items[0].status, 'trashed');
  await writeFile(original, 'new photo');
  await scan();
  const newPhoto = db.prepare('SELECT id FROM files WHERE relative_path=?').get(photo.relative_path) as { id: string };
  assert.notEqual(newPhoto.id, photo.id);
  assert.equal((await restore([item.operationId])).json().items[0].status, 'conflict');
  assert.equal(await readFile(original, 'utf8'), 'new photo');
  await rename(original, path.join(root, 'album/renamed.jpg'));
  await scan();
  const restored = await restore([item.operationId]);
  assert.equal(restored.json().items[0].status, 'restored', restored.body);
  assert.equal((await stat(original)).ino, inode);
  assert.equal(await readFile(original, 'utf8'), 'photo original');
  assert.deepEqual(db.prepare('SELECT width,height,make FROM files WHERE id=?').get(photo.id), { width: 121, height: 97, make: '拍摄设备' });
  assert.ok(db.prepare('SELECT 1 FROM favorites WHERE item_id=?').get(photo.id));
  assert.ok(db.prepare('SELECT 1 FROM album_items WHERE file_id=?').get(photo.id));
  assert.equal((await restore([item.operationId])).json().items[0].status, 'restored');
});

test('不同源版本与正在扫描逐项失败，其他媒体仍能被移入', async (t) => {
  const { root, db, rows, move } = await setup(t);
  const first = requestItem(rows[0]!, 'source-stale-1');
  first.source.generation++;
  const second = requestItem(rows[1]!, 'second-valid-1');
  const response = await move([first, second]);
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().items[0].error.code, 'MEDIA_CHANGED');
  assert.equal(response.json().items[1].status, 'trashed');
  assert.equal(await readFile(path.join(root, rows[0]!.relative_path), 'utf8'), 'photo original');
  db.prepare("INSERT INTO scan_locks(library_id,owner,acquired_at,lease_expires_at) VALUES ('lib','scan',unixepoch(),unixepoch()+30)").run();
  assert.equal((await move([requestItem(rows[2]!, 'blocked-by-scan')])).json().items[0].error.code, 'LIBRARY_BUSY');
});

test('磁盘已移入但事务中断时，扫描只保护相关媒体，后台恢复可幂等完成', async (t) => {
  const { root, db, rows, scan, move, restore } = await setup(t);
  const photo = rows[0]!;
  const item = requestItem(photo, 'move-crash-1');
  db.exec(`CREATE TRIGGER pause_move BEFORE UPDATE OF phase ON media_trash
    WHEN NEW.phase='trashed' BEGIN SELECT RAISE(ABORT,'模拟中断'); END`);
  const moved = await move([item]);
  assert.equal(moved.json().items[0].error.code, 'OPERATION_PARTIAL');
  await assert.rejects(stat(path.join(root, photo.relative_path)), { code: 'ENOENT' });
  await writeFile(path.join(root, 'unrelated.jpg'), '独立新文件');
  await scan();
  assert.ok(db.prepare("SELECT 1 FROM files WHERE relative_path='unrelated.jpg'").get());
  assert.deepEqual(db.prepare('SELECT missing_at_ms FROM files WHERE id=?').get(photo.id), { missing_at_ms: null });
  db.exec('DROP TRIGGER pause_move; UPDATE media_trash SET last_attempt_at_ms=0');
  recoverMediaTrash(db);
  assert.equal(db.prepare('SELECT 1 FROM files WHERE id=?').get(photo.id), undefined);
  assert.equal((await move([item])).json().items[0].status, 'trashed');

  db.exec(`CREATE TRIGGER pause_restore BEFORE UPDATE OF phase ON media_trash
    WHEN NEW.phase='restored' BEGIN SELECT RAISE(ABORT,'模拟中断'); END`);
  assert.equal((await restore([item.operationId])).json().items[0].error.code, 'OPERATION_PARTIAL');
  assert.equal(await readFile(path.join(root, photo.relative_path), 'utf8'), 'photo original');
  db.exec('DROP TRIGGER pause_restore; UPDATE media_trash SET last_attempt_at_ms=0');
  recoverMediaTrash(db);
  assert.equal((await restore([item.operationId])).json().items[0].status, 'restored');
  assert.equal(await readFile(path.join(root, photo.relative_path), 'utf8'), 'photo original');
  assert.deepEqual(db.prepare('SELECT phase,cleanup_pending FROM media_trash WHERE id=?').get(item.operationId),
    { phase: 'restored', cleanup_pending: 0 });

  const again = requestItem(photo, 'move-again-1');
  assert.equal((await move([again])).json().items[0].status, 'trashed');
  assert.equal((await restore([item.operationId])).json().items[0].status, 'restored');
  await assert.rejects(stat(path.join(root, photo.relative_path)), { code: 'ENOENT' });
  assert.equal((await restore([again.operationId])).json().items[0].status, 'restored');
});

test('文件已暂存后原目录被移走并重建，后台仍完成移入并保留新同名文件', async (t) => {
  const { root, db, app, headers, rows, move } = await setup(t);
  const photo = rows[0]!;
  const item = requestItem(photo, 'move-parent-rebuilt');
  db.exec(`CREATE TRIGGER pause_move BEFORE UPDATE OF phase ON media_trash
    WHEN NEW.phase='trashed' BEGIN SELECT RAISE(ABORT,'模拟中断'); END`);
  assert.equal((await move([item])).json().items[0].error.code, 'OPERATION_PARTIAL');
  const target = path.join(root, photo.relative_path);
  const directory = path.dirname(target);
  await assert.rejects(stat(target), { code: 'ENOENT' });
  await rename(directory, path.join(root, '原目录'));
  await mkdir(directory);
  await writeFile(target, '新同名文件');
  db.exec('DROP TRIGGER pause_move; UPDATE media_trash SET last_attempt_at_ms=0');

  recoverMediaTrash(db);
  assert.equal((await move([item])).json().items[0].status, 'trashed');
  assert.equal(await readFile(target, 'utf8'), '新同名文件');
  assert.equal(db.prepare('SELECT 1 FROM files WHERE id=?').get(photo.id), undefined);
  const listing = (await app.inject({ method: 'GET', url, headers })).json();
  assert.equal(listing.items[0].id, item.operationId);
});

test('尚未移动时原目录被替换，拒绝新文件并释放待处理状态', async (t) => {
  const { root, db, rows, move } = await setup(t);
  const photo = rows[0]!;
  const target = path.join(root, photo.relative_path);
  const directory = path.dirname(target);
  const previous = path.join(root, '原目录');
  const item = requestItem(photo, 'move-parent-replaced');
  db.function('replace_parent', () => {
    renameSync(directory, previous);
    mkdirSync(directory);
    writeFileSync(target, '新同名文件');
    return 1;
  });
  db.exec('CREATE TRIGGER replace_parent_before_move AFTER INSERT ON media_trash BEGIN SELECT replace_parent(); END');

  assert.equal((await move([item])).json().items[0].error.code, 'MEDIA_CHANGED');
  assert.equal(await readFile(target, 'utf8'), '新同名文件');
  assert.equal(await readFile(path.join(previous, path.basename(target)), 'utf8'), 'photo original');
  assert.deepEqual(db.prepare('SELECT phase FROM media_trash WHERE id=?').get(item.operationId), { phase: 'failed' });
});

for (const rebuilt of [false, true]) {
  test(`还原提交中断后原目录${rebuilt ? '已重建' : '暂缺'}，后台退回回收站并保留已被移走的原件链接`, async (t) => {
    const { root, db, rows, move, restore } = await setup(t);
    const photo = rows[0]!;
    const item = requestItem(photo, 'restore-parent-changed');
    const target = path.join(root, photo.relative_path);
    const directory = path.dirname(target);
    const previous = path.join(root, '移走的目录');
    const previousFile = path.join(previous, path.basename(target));
    assert.equal((await move([item])).json().items[0].status, 'trashed');
    db.exec(`CREATE TRIGGER pause_restore BEFORE UPDATE OF phase ON media_trash
      WHEN NEW.phase='restored' BEGIN SELECT RAISE(ABORT,'模拟中断'); END`);
    assert.equal((await restore([item.operationId])).json().items[0].error.code, 'OPERATION_PARTIAL');
    assert.equal(await readFile(target, 'utf8'), 'photo original');
    await rename(directory, previous);
    if (rebuilt) await mkdir(directory);
    db.exec('DROP TRIGGER pause_restore; UPDATE media_trash SET last_attempt_at_ms=0');

    recoverMediaTrash(db);
    assert.deepEqual(db.prepare('SELECT phase FROM media_trash WHERE id=?').get(item.operationId), { phase: 'trashed' });
    assert.equal(db.prepare('SELECT 1 FROM files WHERE id=?').get(photo.id), undefined);
    await assert.rejects(stat(target), { code: 'ENOENT' });
    assert.equal(await readFile(previousFile, 'utf8'), 'photo original');

    if (!rebuilt) await mkdir(directory);
    const restored = await restore([item.operationId]);
    assert.equal(restored.json().items[0].status, 'restored', restored.body);
    assert.equal(await readFile(target, 'utf8'), 'photo original');
    assert.equal(await readFile(previousFile, 'utf8'), 'photo original');
  });
}

test('只读目录可重试，登记后被外部更换的同名文件不会被移走', async (t) => {
  const { root, db, rows, move } = await setup(t);
  const photo = rows[0]!;
  const source = path.join(root, photo.relative_path);
  const item = requestItem(photo, 'source-replaced-1');
  const directory = path.dirname(source);
  await chmod(directory, 0o555);
  try {
    assert.equal((await move([item])).json().items[0].error.code, 'MEDIA_READ_ONLY');
    assert.equal(await readFile(source, 'utf8'), 'photo original');
  } finally { await chmod(directory, 0o755); }

  db.function('replace_source', () => {
    renameSync(source, path.join(directory, 'saved.jpg'));
    writeFileSync(source, 'photo replacement');
    return 1;
  });
  db.exec("CREATE TRIGGER swap_before_move AFTER INSERT ON media_trash BEGIN SELECT replace_source(); END");
  const moved = await move([item]);
  assert.equal(moved.json().items[0].error.code, 'MEDIA_CHANGED');
  assert.equal(await readFile(source, 'utf8'), 'photo replacement');
  assert.equal(await readFile(path.join(directory, 'saved.jpg'), 'utf8'), 'photo original');
});

test('回收站小图需要管理员权限，发送缩小后的 WebP 而非原文件', async (t) => {
  const { root, db, app, headers, scan, move } = await setup(t);
  const image = await sharp({ create: { width: 400, height: 200, channels: 3, background: 'red' } }).jpeg().toBuffer();
  await writeFile(path.join(root, 'picture.jpg'), image);
  await scan();
  const row = db.prepare("SELECT id,relative_path,size,modified_at,cache_generation FROM files WHERE relative_path='picture.jpg'").get() as Row;
  const item = requestItem(row, 'thumb-preview-1');
  assert.equal((await move([item])).json().items[0].status, 'trashed');
  const small = `${url}/${item.operationId}/thumbnail`;
  assert.equal((await app.inject({ method: 'GET', url: small })).statusCode, 401);
  const preview = await app.inject({ method: 'GET', url: small, headers });
  assert.equal(preview.statusCode, 200, preview.body);
  assert.equal(preview.headers['content-type'], 'image/webp');
  assert.equal(preview.headers['cache-control'], 'private, no-store');
  const dimensions = await sharp(preview.rawPayload).metadata();
  assert.equal(dimensions.width, 192);
  assert.equal(dimensions.height, 96);
  assert.equal((await app.inject({ method: 'GET', url: `/api/v2/media/${row.id}/original`, headers })).statusCode, 404);
});

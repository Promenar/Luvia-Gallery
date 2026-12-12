import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { openDatabase } from '../src/core/database.ts';
import { JobQueue } from '../src/core/jobs.ts';
import { recordMediaFailure, recordPartialMediaWarning } from '../src/core/media-failures.ts';
import { cacheKey, cachePath } from '../src/core/media-cache.ts';
import { THUMBNAIL_INTERACTIVE_RESERVE, withThumbnailSlot } from '../src/worker/ffmpeg-slots.ts';
import { runNextJob } from '../src/worker/runner.ts';
import { scanLibrary } from '../src/worker/scan.ts';

const small = { kind: 'thumb', size: 's' } as const;
type Source = { id: string; name: string; size: number; modified_at: number; cache_generation: number; thumb_ready: number };

async function fixture(t: TestContext) {
  const tmp = await mkdtemp(path.join(tmpdir(), 'luvia-auto-thumbnail-'));
  const root = path.join(tmp, 'library'); const cache = path.join(tmp, 'cache');
  await mkdir(root);
  const db = openDatabase(':memory:');
  t.after(async () => { db.close(); await rm(tmp, { recursive: true, force: true }); });
  db.prepare("INSERT INTO libraries(id,name,root) VALUES ('lib','照片',?)").run(root);
  db.prepare("INSERT INTO settings(key,value) VALUES('admin.settings',?)").run(JSON.stringify({ previews: { enabled: false } }));
  const options = { owner: 'worker', allowedRoots: [root], legacyDir: root, systemRoots: [], cacheDir: cache };
  const photo = async (color: string) => sharp({ create: { width: 32, height: 24, channels: 3, background: color } }).jpeg().toBuffer();
  const image = await photo('#123456');
  const add = (name: string, bytes = image) => writeFile(path.join(root, name), bytes);
  const scan = async (id: string) => {
    db.prepare("INSERT INTO jobs(id,type,label,status,trigger,payload,created_at) VALUES (?,'scan','扫描','queued','manual',?,1)")
      .run(id, JSON.stringify({ libraryId: 'lib' }));
    assert.equal(await runNextJob(db, options), true);
    assert.deepEqual(db.prepare('SELECT status FROM jobs WHERE id=?').get(id), { status: 'succeeded' });
  };
  const jobs = () => db.prepare("SELECT id,status,progress_done,payload,result FROM jobs WHERE dedupe_key='thumbnail-auto:lib'").all() as
    { id: string; status: string; progress_done: number; payload: string; result: string | null }[];
  const files = () => db.prepare('SELECT id,name,size,modified_at,cache_generation,thumb_ready FROM files ORDER BY id').all() as Source[];
  const drain = async () => {
    for (let i = 0; i < 12; i++) if (!await runNextJob(db, options)) return;
    assert.fail('作业队列没有排空');
  };
  return { db, root, cache, options, add, photo, scan, jobs, files, drain };
}

test('扫描成功后每库只排一个自动作业，元数据仍先领取，自动作业仅生成缺失小图', async (t) => {
  const { db, options, add, scan, jobs, drain } = await fixture(t);
  await add('photo.jpg');
  await scan('scan-1');
  await scan('scan-2');
  assert.equal(jobs().length, 1);
  assert.equal(jobs()[0]?.status, 'queued');
  assert.equal(JSON.parse(jobs()[0]!.payload).dimensionsOnly, true, '旧工作进程只能按已停用的宽高作业收尾');
  await runNextJob(db, options);
  assert.deepEqual(db.prepare("SELECT status FROM jobs WHERE type='metadata'").get(), { status: 'succeeded' });
  assert.equal(jobs()[0]?.status, 'queued');
  await drain();
  assert.equal(jobs()[0]?.status, 'succeeded');
  assert.equal(JSON.parse(jobs()[0]!.result!).generated, 1);
  assert.deepEqual(db.prepare("SELECT variant FROM cache_entries").all(), [{ variant: 'thumb' }]);
  await scan('scan-3');
  assert.equal(jobs().length, 1);
});

test('自动作业跳过空文件、忽略项及磁盘已有的小图，连续失败仍遵循三次上限', async (t) => {
  const { db, root, cache, add, scan, jobs, files, drain } = await fixture(t);
  await add('source-empty.jpg', Buffer.alloc(0));
  await add('ignored.jpg');
  await add('existing.jpg');
  await add('broken.jpg', Buffer.from('broken'));
  await add('new.jpg');
  await scanLibrary(db, { id: 'lib', root }, { allowedRoots: [root] });
  const source = (name: string) => files().find((file) => file.name === name)!;
  for (let i = 0; i < 3; i++) recordMediaFailure(db, source('ignored.jpg'), small, '测试忽略');
  for (let i = 0; i < 2; i++) recordMediaFailure(db, source('broken.jpg'), small, '测试已有两次失败');
  recordPartialMediaWarning(db, source('new.jpg'), small);
  db.prepare("UPDATE media_failures SET ignored=1 WHERE media_id=? AND operation='thumb:s'").run(source('new.jpg').id);
  const existing = cachePath(cache, source('existing.jpg'), small);
  await mkdir(path.dirname(existing), { recursive: true });
  await writeFile(existing, '已有未登记数据');

  await scan('scan');
  await drain();
  assert.equal(JSON.parse(jobs()[0]!.result!).generated, 1);
  assert.equal(await readFile(existing, 'utf8'), '已有未登记数据');
  assert.deepEqual(db.prepare("SELECT cache_key FROM cache_entries").all(), [{ cache_key: cacheKey(source('new.jpg'), small) }]);
  assert.deepEqual(db.prepare("SELECT f.name,m.failures,m.ignored FROM media_failures m JOIN files f ON f.id=m.media_id WHERE m.operation='thumb:s' ORDER BY f.name").all(), [
    { name: 'broken.jpg', failures: 3, ignored: 1 }, { name: 'ignored.jpg', failures: 3, ignored: 1 }, { name: 'new.jpg', failures: 0, ignored: 1 },
  ]);
});

test('批次断点续跑时合并新扫描，补齐游标之前被修改的文件', async (t) => {
  const { db, options, add, photo, scan, jobs, files, drain } = await fixture(t);
  for (let i = 0; i < 34; i++) await add(`${i}.jpg`);
  await scan('scan-1');
  await runNextJob(db, options);
  db.prepare("UPDATE jobs SET status='paused' WHERE type='metadata' AND status='queued'").run();
  await runNextJob(db, options);
  const [batch] = jobs();
  assert.equal(batch?.status, 'queued');
  assert.ok(batch.progress_done > 0 && batch.progress_done < 34);
  const first = files()[0]!;
  assert.equal(first.thumb_ready, 1);
  await add(first.name, Buffer.concat([await photo('#a7b7c7'), Buffer.from('new source bytes')]));
  await scan('scan-2');
  assert.equal(jobs().length, 1);
  assert.equal(files()[0]?.thumb_ready, 0);
  await drain();
  assert.equal(jobs()[0]?.status, 'succeeded');
  assert.equal(JSON.parse(jobs()[0]!.result!).generated, 35);
  assert.ok(files().every((file) => file.thumb_ready === 1));
});

test('目标库仅有空文件和忽略项时不建自动作业，其它媒体库不参与判断', async (t) => {
  const { db, root, add, scan, jobs, files, photo } = await fixture(t);
  const other = path.join(path.dirname(root), 'other');
  await mkdir(other);
  await writeFile(path.join(other, 'other.jpg'), await photo('#c4b5a6'));
  db.prepare("INSERT INTO libraries(id,name,root) VALUES ('other','另一库',?)").run(other);
  await scanLibrary(db, { id: 'other', root: other }, { allowedRoots: [other] });

  await add('empty.jpg', Buffer.alloc(0));
  await add('ignored.jpg');
  await scanLibrary(db, { id: 'lib', root }, { allowedRoots: [root] });
  const ignored = files().find((file) => file.name === 'ignored.jpg')!;
  for (let i = 0; i < 3; i++) recordMediaFailure(db, ignored, small, '测试忽略');
  await scan('filtered-scan');
  assert.equal(jobs().length, 0);
});

test('多个后台调用共用槽位上限，两个预留槽位可并行处理按需任务', async (t) => {
  const { db } = await fixture(t);
  db.prepare("UPDATE settings SET value=? WHERE key='admin.settings'").run(JSON.stringify({ workers: { thumbnailConcurrency: 4 } }));
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const admitted: string[] = [];
  const useSlot = (owner: string, reserve?: number) => withThumbnailSlot(db, owner, async () => {
    admitted.push(owner);
    await released;
  }, { reserve });
  const calls = ['auto-a', 'auto-b', 'auto-c'].map((owner) => useSlot(owner, THUMBNAIL_INTERACTIVE_RESERVE));
  try {
    assert.deepEqual(admitted, ['auto-a', 'auto-b']);
    calls.push(useSlot('interactive-a'), useSlot('interactive-b'));
    assert.deepEqual(admitted, ['auto-a', 'auto-b', 'interactive-a', 'interactive-b']);
  } finally {
    release();
    await Promise.all(calls);
  }
  assert.deepEqual(admitted, ['auto-a', 'auto-b', 'interactive-a', 'interactive-b', 'auto-c']);
});

test('解码完成时重新检查管理员忽略和其它尺寸就绪，跳过发布及部分解码提示', async (t) => {
  const { db, cache, options, add, scan, jobs, files, drain } = await fixture(t);
  const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#abc' } }).png().toBuffer();
  const idat = png.indexOf('IDAT'); const crc = idat + 4 + png.readUInt32BE(idat - 4);
  png[crc] = png[crc]! ^ 1;
  await add('ignored.png', png);
  await add('ready.jpg');
  await scan('scan');
  await runNextJob(db, options);
  const ignored = files().find((file) => file.name === 'ignored.png')!;
  recordMediaFailure(db, ignored, small, '已有失败说明');
  db.prepare('UPDATE files SET width=NULL,height=NULL').run();
  // 生成器在异步解码和 ThumbHash 计算完成后写宽高；在此精确切入两种并发状态变化。
  db.exec(`CREATE TEMP TRIGGER test_ignore_after_decode AFTER UPDATE OF width ON files WHEN NEW.name='ignored.png' BEGIN
    UPDATE media_failures SET ignored=1 WHERE media_id=NEW.id AND operation='thumb:s';
  END;
  CREATE TEMP TRIGGER test_ready_after_decode AFTER UPDATE OF width ON files WHEN NEW.name='ready.jpg' BEGIN
    UPDATE files SET thumb_ready=1,thumbhash='other-size' WHERE id=NEW.id;
  END;`);

  await drain();
  assert.equal(jobs()[0]?.status, 'succeeded');
  assert.deepEqual(JSON.parse(jobs()[0]!.result!), { total: 2, done: 2, generated: 0, failed: 0 });
  assert.deepEqual(db.prepare("SELECT ignored,failures,error_code,reason FROM media_failures WHERE operation='thumb:s'").get(), {
    ignored: 1, failures: 1, error_code: null, reason: '已有失败说明',
  });
  assert.deepEqual(db.prepare("SELECT thumb_ready,thumbhash FROM files WHERE name='ready.jpg'").get(), { thumb_ready: 1, thumbhash: 'other-size' });
  for (const file of files()) await assert.rejects(access(cachePath(cache, file, small)), { code: 'ENOENT' });
  assert.deepEqual(db.prepare('SELECT cache_key FROM cache_entries').all(), []);
});

test('多个库的自动补齐在作业队列中串行领取，前台作业可并行领取', async (t) => {
  const { db } = await fixture(t);
  const insert = db.prepare("INSERT INTO jobs(id,type,label,status,trigger,dedupe_key,created_at) VALUES (?,'thumbnails','测试','queued','system',?,1)");
  insert.run('auto-a', 'thumbnail-auto:a');
  insert.run('auto-b', 'thumbnail-auto:b');
  const first = new JobQueue(db, 'worker-a'); const second = new JobQueue(db, 'worker-b');
  assert.equal(first.claim()?.id, 'auto-a');
  assert.equal(second.claim(), null);
  insert.run('interactive', 'media:test');
  db.prepare("INSERT INTO media_waiters(id,job_id,lease_expires_at) VALUES ('waiter','interactive',unixepoch()+30)").run();
  assert.equal(second.claim()?.id, 'interactive');
  assert.ok(second.finish('interactive', {}));
  second.settle('interactive');
  assert.ok(first.finish('auto-a', {}));
  first.settle('auto-a');
  assert.equal(second.claim()?.id, 'auto-b');
  second.settle('auto-b');
});

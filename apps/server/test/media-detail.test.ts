import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaDetail } from '@luvia/contracts';
import { openDatabase } from '../src/core/database.ts';
import { createApp } from '../src/api/app.ts';

test('媒体详情返回真实元数据、面包屑及当前用户手动相册，并限制目录权限', async () => {
  const db = openDatabase(':memory:'); const app = await createApp({ db, legacyPending: false });
  try {
    db.prepare("INSERT INTO libraries(id,name,root) VALUES ('lib','摄影','/fixture')").run();
    db.prepare(`INSERT INTO files(id,library_id,relative_path,folder,name,mime,media_type,size,modified_at,taken_at,taken_at_source,make,model,f_number,latitude,longitude,altitude)
      VALUES ('photo','lib','旅途/照片.jpg','lib/旅途','照片.jpg','image/jpeg','image',1,1,2,'metadata','Maker','Camera',2.8,30.5,120,4)`).run();
    const setup = await app.inject({ method: 'POST', url: '/api/v2/auth/setup', headers: { 'x-luvia-request': '1' }, payload: { username: 'admin', password: 'test password' } });
    const cookie = (setup.headers['set-cookie'] as string).split(';')[0]!;
    const headers = { cookie, 'x-luvia-request': '1' };
    const album = await app.inject({ method: 'POST', url: '/api/v2/albums', headers, payload: { name: '旅途', ids: ['photo'] } });
    const response = await app.inject({ method: 'GET', url: '/api/v2/media/photo', headers: { cookie } });
    assert.equal(response.statusCode, 200);
    const detail = MediaDetail.parse(response.json());
    assert.equal(detail.exif?.model, 'Camera'); assert.equal(detail.exif?.fNumber, 2.8);
    assert.deepEqual(detail.location, { lat: 30.5, lon: 120, altitude: 4 });
    assert.equal(detail.video, null); assert.equal(detail.libraryName, '摄影');
    assert.deepEqual(detail.breadcrumbs, [{ name: '摄影', path: 'lib' }, { name: '旅途', path: 'lib/旅途' }]);
    assert.deepEqual(detail.albumIds, [album.json().id]);
    db.prepare("UPDATE users SET role='user',allowed_paths=? WHERE username='admin'").run(JSON.stringify(['lib/private']));
    assert.equal((await app.inject({ method: 'GET', url: '/api/v2/media/photo', headers: { cookie } })).statusCode, 404);
    assert.equal((await app.inject({ method: 'GET', url: '/api/v2/media/photo' })).statusCode, 401);
  } finally { await app.close(); db.close(); }
});

test('即时读取元数据等待期间撤销目录权限、移出授权目录、停用库或撤销会话时拒绝详情', async () => {
  const db = openDatabase(':memory:');
  let duringRead: (() => void) | undefined;
  const intercepted = new Proxy(db, { get(target, key) {
    if (key !== 'prepare') {
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    }
    return (sql: string) => {
      const statement = target.prepare(sql);
      if (!sql.includes('f.metadata_generation,l.root')) return statement;
      return new Proxy(statement, { get(query, method) {
        if (method === 'get') return (...parameters: unknown[]) => {
          const result = query.get(...parameters);
          if (duringRead) queueMicrotask(duringRead);
          return result;
        };
        return Reflect.get(query, method);
      } });
    };
  } });
  const app = await createApp({ db: intercepted, legacyPending: false });
  try {
    db.exec(`INSERT INTO libraries (id,name,root) VALUES ('lib','摄影','/synthetic/nonexistent');
      INSERT INTO files (id,library_id,relative_path,folder,name,mime,media_type,size,modified_at,taken_at,taken_at_source)
      VALUES ('photo','lib','granted/photo.jpg','lib/granted','photo.jpg','image/jpeg','image',1,1,1,'mtime');`);
    const setup = await app.inject({ method: 'POST', url: '/api/v2/auth/setup', payload: { username: 'admin', password: crypto.randomUUID() } });
    assert.equal(setup.statusCode, 200);
    const cookie = (setup.headers['set-cookie'] as string).split(';')[0]!;
    const read = () => app.inject({ url: '/api/v2/media/photo', headers: { cookie } });
    const restrict = (paths: string[]) => db.prepare("UPDATE users SET role='user',allowed_paths=? WHERE username='admin'").run(JSON.stringify(paths));
    const cases = [
      { change: () => restrict([]), status: 404 },
      { change: () => db.prepare("UPDATE files SET relative_path='other/photo.jpg',folder='lib/other' WHERE id='photo'").run(), status: 404 },
      { change: () => db.prepare("UPDATE libraries SET enabled=0 WHERE id='lib'").run(), status: 404 },
      { change: () => db.prepare("UPDATE files SET missing_at_ms=1 WHERE id='photo'").run(), status: 404 },
      { change: () => db.prepare('DELETE FROM sessions').run(), status: 401 },
    ];
    for (const { change, status } of cases) {
      restrict(['lib/granted']);
      db.exec(`UPDATE libraries SET enabled=1 WHERE id='lib';
        UPDATE files SET metadata_status='pending',relative_path='granted/photo.jpg',folder='lib/granted',
          missing_at_ms=NULL,metadata_generation=metadata_generation+1 WHERE id='photo';`);
      let changed = false;
      duringRead = () => {
        duringRead = undefined;
        change();
        changed = true;
      };
      const response = await read();
      assert.equal(changed, true);
      assert.equal(response.statusCode, status);
      assert.equal(response.json().exif, undefined);
    }
  } finally {
    await app.close();
    db.close();
  }
});

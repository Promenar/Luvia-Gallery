import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaListQuery, Preferences, defaultPreferences, PreferencesPatch, endpoints, ThemePreference, RandomQuery, WallpaperConfig, CreateLibraryBody, UpdateLibraryBody, Library, AdminSettings, LibraryChangedEvent, LibraryChange } from '../src/index.ts';

test('列表查询参数解析逗号分隔与默认值', () => {
  const q = MediaListQuery.parse({ types: 'image,video', hasLocation: '1', limit: '50' });
  assert.deepEqual(q.types, ['image', 'video']);
  assert.equal(q.hasLocation, true);
  assert.equal(q.limit, 50);
  assert.equal(q.scope, 'all');
  assert.equal(q.sort, 'taken_desc');
});

test('偏好默认值完整且主题接受预设或自定义色', () => {
  const p = defaultPreferences();
  assert.equal(p.theme.style, 'cinema');
  assert.equal(p.theme.accent, 'dynamic');
  assert.equal(p.theme.viewerBackdrop, 'ambient');
  assert.equal(p.home.heroSource, 'memories');
  assert.equal(p.slideshow.intervalSec, 5);
  assert.equal(p.folderIncludeSubfolders, false);
  assert.equal(p.density, 3);
  assert.equal(p.gridStyle, 'justified');
  assert.equal(ThemePreference.parse({ accent: '#3a7bd5' }).accent, '#3a7bd5');
  assert.throws(() => ThemePreference.parse({ accent: 'red' }));
  assert.deepEqual(Preferences.parse({}), p);
});

test('偏好补丁允许局部主题字段', () => {
  const patch = PreferencesPatch.parse({ theme: { accent: 'teal' } });
  assert.deepEqual(patch, { theme: { accent: 'teal' } });
});

test('旧版主题保留已有字段并补齐默认皮肤', () => {
  const legacy = { theme: { mode: 'dark', accent: '#3a7bd5', viewerBackdrop: 'black' }, gridStyle: 'square' };
  const preferences = Preferences.parse(legacy);
  assert.deepEqual(preferences.theme, { ...defaultPreferences().theme, ...legacy.theme, style: 'cinema' });
  assert.equal(preferences.gridStyle, 'square');
});

test('扩展外观字段可分别解析，补丁只包含提交的字段', () => {
  assert.deepEqual(PreferencesPatch.parse({ theme: { style: 'monograph' } }), { theme: { style: 'monograph' } });
  assert.deepEqual(PreferencesPatch.parse({ theme: { viewerBackdrop: 'gallery' } }), { theme: { viewerBackdrop: 'gallery' } });
  assert.deepEqual(PreferencesPatch.parse({ gridStyle: 'mat' }), { gridStyle: 'mat' });
  const preferences = Preferences.parse({ theme: { style: 'monograph', viewerBackdrop: 'gallery' }, gridStyle: 'mat' });
  assert.equal(preferences.theme.style, 'monograph');
  assert.equal(preferences.theme.viewerBackdrop, 'gallery');
  assert.equal(preferences.gridStyle, 'mat');
});

test('完整偏好与补丁均拒绝非法外观值', () => {
  for (const invalid of [{ theme: { style: 'invalid' } }, { theme: { viewerBackdrop: 'invalid' } }, { gridStyle: 'invalid' }]) {
    assert.equal(Preferences.safeParse(invalid).success, false);
    assert.equal(PreferencesPatch.safeParse(invalid).success, false);
  }
});

test('路由表路径唯一', () => {
  const keys = Object.values(endpoints).map((e) => `${e.method} ${e.path}`);
  assert.equal(new Set(keys).size, keys.length);
});

test('回收站契约强制管理员、确认移入和有界批量', () => {
  const { trashMedia, restoreTrash, listTrash, trashThumbnail } = endpoints;
  assert.deepEqual([trashMedia, restoreTrash, listTrash, trashThumbnail].map((route) => route.auth),
    ['admin', 'admin', 'admin', 'admin']);
  const item = { operationId: 'move-12345', mediaId: 'media-1', source: { size: 1, modifiedAt: 1, generation: 0 } };
  assert.ok(trashMedia.body.safeParse({ confirm: true, items: [item] }).success);
  assert.equal(trashMedia.body.safeParse({ items: [item] }).success, false);
  assert.equal(trashMedia.body.safeParse({ confirm: true, items: Array(101).fill(item) }).success, false);
  assert.equal(restoreTrash.body.safeParse({ ids: [] }).success, false);
  assert.deepEqual(listTrash.query.parse({ type: 'audio', limit: '48' }), { type: 'audio', limit: 48 });
  assert.equal(listTrash.query.safeParse({ type: 'text' }).success, false);
});

test('偏好补丁允许局部首页与幻灯片字段，且不填默认值', () => {
  const patch = PreferencesPatch.parse({ home: { heroSource: 'folder', heroFolder: 'photos/2019' }, slideshow: { intervalSec: 8 } });
  assert.deepEqual(patch, { home: { heroSource: 'folder', heroFolder: 'photos/2019' }, slideshow: { intervalSec: 8 } });
  assert.throws(() => PreferencesPatch.parse({ slideshow: { intervalSec: 1 } }));
});

test('随机查询支持直接子目录、收藏文件夹与排除列表', () => {
  const q = RandomQuery.parse({ folder: 'photos/2019', favorite: '1', favoriteFolders: 'true', exclude: 'a,b' });
  assert.equal(q.folder, 'photos/2019');
  assert.equal(q.favoriteFolders, true);
  assert.deepEqual(q.exclude, ['a', 'b']);
  assert.equal(q.count, 24);
});

test('探索窗口契约解析 URL 参数并拒绝超出采样预算的输入', () => {
  const { query, response } = endpoints.discoverMedia;
  assert.deepEqual(query.parse({ type: 'audio', seed: '2147483647', position: '0.125', limit: '96', pack: '1' }), {
    type: 'audio', seed: 2147483647, position: 0.125, limit: 96, pack: true,
  });
  const valid = { type: 'all', seed: '0', position: '0', limit: '1', pack: 'false' };
  assert.equal(query.safeParse(valid).success, true);
  for (const invalid of [
    { type: 'text' }, { seed: '' }, { seed: '-1' }, { seed: '2147483648' }, { seed: '0.5' },
    { position: '' }, { position: '-0.01' }, { position: '1.01' },
    { limit: '0' }, { limit: '97' }, { pack: 'yes' },
  ]) {
    assert.equal(query.safeParse({ ...valid, ...invalid }).success, false);
  }
  assert.deepEqual(response.parse({ groups: [], position: 1 }), { groups: [], position: 1 });
  assert.equal(response.safeParse({ groups: [{ items: [] }], position: 0 }).success, false);
});

test('壁纸设置默认值与媒体库创建参数', () => {
  assert.deepEqual(WallpaperConfig.parse({}), { source: 'library', folder: null, intervalSec: 30, landscapeOnly: true, includeVideos: false });
  assert.equal(CreateLibraryBody.parse({ name: 'Videos', root: '/media/videos' }).enabled, true);
});

test('媒体库实时监控字段与边界', () => {
  const lib = {
    id: 'l1', name: '照片库', root: '/media/photos', hostRoot: '/mnt/photos', hostRootSource: 'auto', exclude: [],
    status: 'ok', mediaCount: 1, lastScanAt: null, enabled: true,
    watch: { mode: 'auto', pollIntervalSec: 300, state: 'watching', watchedDirs: 15164, lastEventAt: null, lastReconcileAt: null, degradedReason: null },
  };
  assert.equal(Library.parse(lib).watch.state, 'watching');
  assert.throws(() => Library.parse({ ...lib, watch: undefined }));
  assert.equal(UpdateLibraryBody.parse({ watch: { mode: 'poll' } }).watch?.mode, 'poll');
  assert.throws(() => UpdateLibraryBody.parse({ watch: { pollIntervalSec: 30 } }));
  assert.throws(() => UpdateLibraryBody.parse({ watch: { mode: 'inotify' } }));
  assert.equal(CreateLibraryBody.parse({ name: 'V', root: '/media/v' }).watch, undefined);
});

test('全量对账时间与删除宽限期校验', () => {
  const base = {
    siteName: 'Luvia', publicUrl: null,
    libraries: { autoEnableNewMounts: false, missingGraceDays: 7 },
    folders: { exposeHostPaths: true },
    scan: { mode: 'daily', intervalMinutes: 1440, dailyAt: '04:00' },
    workers: { thumbnailConcurrency: 4, ffmpegConcurrency: 2, metadataConcurrency: 8 },
    transcode: { enabled: true, hwaccel: 'auto' }, previews: { enabled: true }, cache: { limitGB: 50 },
  };
  assert.equal(AdminSettings.parse(base).scan.dailyAt, '04:00');
  assert.throws(() => AdminSettings.parse({ ...base, scan: { ...base.scan, dailyAt: '24:00' } }));
  assert.throws(() => AdminSettings.parse({ ...base, libraries: { ...base.libraries, missingGraceDays: -1 } }));
});

test('变更事件与变更记录', () => {
  const ev = LibraryChangedEvent.parse({ libraryId: 'l1', source: 'watch', folders: ['photos/2026'], added: 2, removed: 0, updated: 1, moved: 1 });
  assert.equal(ev.moved, 1);
  assert.throws(() => LibraryChangedEvent.parse({ libraryId: 'l1', source: 'fsnotify', folders: [], added: 0, removed: 0, updated: 0, moved: 0 }));
  const ch = LibraryChange.parse({ ts: '2026-11-05T12:00:00.000Z', kind: 'moved', path: 'b/x.jpg', fromPath: 'a/x.jpg', isDir: false, mediaId: 'm1', source: 'watch' });
  assert.equal(ch.fromPath, 'a/x.jpg');
});

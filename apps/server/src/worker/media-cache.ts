import { mkdir, realpath, stat, unlink } from 'node:fs/promises';
import { linkSync, lstatSync, renameSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import sharp, { type Metadata, type OutputInfo } from 'sharp';
import { rgbaToThumbHash } from 'thumbhash';
import { z } from 'zod';
import { cacheKey, cachePath } from '../core/media-cache.ts';
import { secureMediaPath } from '../core/paths.ts';
import { FfmpegExitError, NoVideoPacketsError, runFfmpeg, withFfmpegSlot } from './ffmpeg-slots.ts';
import { runProcess } from './process-runner.ts';
import { readSettings } from '../core/settings.ts';
import { noteThumbnail } from '../core/folder-covers.ts';
import { isImageDecodeError, isIsoBmffFile, isJpegFile } from './image-decoding.ts';
import { recordPartialMediaWarning } from '../core/media-failures.ts';

const Variant = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('thumb'), size: z.enum(['s', 'm', 'l']) }),
  z.object({ kind: z.literal('display') }),
  z.object({ kind: z.literal('dimensions') }),
  z.object({ kind: z.literal('preview') }),
  z.object({ kind: z.literal('tile'), level: z.number().int().nonnegative(), col: z.number().int().nonnegative(), row: z.number().int().nonnegative() }),
]);
const Task = z.object({ mediaId: z.string().min(1), sourceSize: z.number().int().nonnegative(), sourceModified: z.number().int(), sourceGeneration: z.number().int().nonnegative().default(0), variant: Variant });
const within = (root: string, target: string) => {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
};
/** 1.x 缩略图短边不小于该值时才用来生成小尺寸（256），略低于 256 的横图（约 300×225）显示差别很小。 */
export const LEGACY_MIN_SIDE = 192;

/** 只有探测确认没有视频包时才给出确定的文件诊断。 */
async function rejectEmptyVideo(db: Database.Database, filename: string, options: { owner: string; signal?: AbortSignal; assertLease: () => void }): Promise<void> {
  const result = await withFfmpegSlot(db, options.owner, (signal) => runProcess('ffprobe',
    ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-select_streams', 'v:0', '-read_intervals', '%+#1', '-show_entries', 'packet=stream_index', '-of', 'json', filename],
    { timeoutMs: 15000, maxBuffer: 65536, capture: true, signal }), options);
  options.signal?.throwIfAborted(); options.assertLease();
  if (result.code !== 0 || result.error) return;
  let packets: unknown;
  try { packets = (JSON.parse(result.stdout) as { packets?: unknown }).packets; } catch { return; }
  if (Array.isArray(packets) && packets.length === 0) throw new NoVideoPacketsError();
}

/**
 * 生成缓存文件。legacyInput 为已校验的 1.x 缩略图时，小尺寸缩略图直接从它缩放，不读原文件（原文件只做变化校验）。
 * 发布守卫在写事务中复查任务是否仍需执行，条件变化时丢弃临时输出。
 */
export async function generateMediaCache(db: Database.Database, payload: unknown, options: { owner: string; cacheDir: string; allowedRoots: string[]; assertLease: () => void; signal?: AbortSignal; legacyInput?: string; preserveExisting?: boolean; replaceEmpty?: { dev: bigint; ino: bigint; mtimeNs: bigint }; shouldPublish?: () => boolean }): Promise<{ fromLegacy: boolean; partialDecode: boolean; keptExisting: boolean; skipped?: true }> {
  const task = Task.parse(payload);
  const row = db.prepare(`SELECT f.id,f.size,f.modified_at,f.cache_generation,f.mtime_ms,f.relative_path,f.media_type,f.width,f.height,f.duration_sec,l.root FROM files f
    JOIN libraries l ON l.id=f.library_id WHERE f.id=? AND l.enabled=1 AND f.missing_at_ms IS NULL`).get(task.mediaId) as
    { id: string; size: number; modified_at: number; cache_generation: number; mtime_ms: number | null; relative_path: string; media_type: string; width: number | null; height: number | null; duration_sec: number | null; root: string } | undefined;
  if (!row || !(row.media_type === 'image' && task.variant.kind !== 'preview' || row.media_type === 'video' && (task.variant.kind === 'thumb' || task.variant.kind === 'preview')) || row.size !== task.sourceSize || row.modified_at !== task.sourceModified || row.cache_generation !== task.sourceGeneration) throw new Error('媒体已变化或不支持');
  const realRoot = await realpath(row.root);
  const allowed = await Promise.all(options.allowedRoots.map((root) => realpath(root)));
  if (!allowed.some((root) => within(root, realRoot))) throw new Error('媒体库不在挂载内');
  const filename = await secureMediaPath(realRoot, row.relative_path);
  const info = await stat(filename);
  if (info.size !== row.size || Math.floor(info.mtimeMs / 1000) !== row.modified_at || (row.mtime_ms !== null && info.mtimeMs !== row.mtime_ms)) throw new Error('媒体已变化');
  options.signal?.throwIfAborted(); options.assertLease();
  /** 记录显示方向下的宽高；onlyMissing 时只填补尚无尺寸的文件，不覆盖拍摄信息读取的结果。 */
  const recordDimensions = (metadata: Metadata, onlyMissing: boolean) => {
    if (!metadata.width || !metadata.height) return false;
    const rotated = metadata.orientation !== undefined && metadata.orientation >= 5 && metadata.orientation <= 8;
    options.signal?.throwIfAborted();
    db.transaction(() => {
      options.assertLease();
      db.prepare(`UPDATE files SET width=?,height=?,orientation=COALESCE(?,orientation) WHERE id=? AND size=? AND modified_at=? AND cache_generation=?${onlyMissing ? ' AND (width IS NULL OR height IS NULL)' : ''}`)
        .run(rotated ? metadata.height : metadata.width, rotated ? metadata.width : metadata.height, metadata.orientation ?? null, row.id, row.size, row.modified_at, row.cache_generation);
    }).immediate();
    return true;
  };
  if (task.variant.kind === 'dimensions') {
    if (!recordDimensions(await sharp(filename).metadata(), false)) throw new Error('图片尺寸不可用');
    return { fromLegacy: false, partialDecode: false, keptExisting: false };
  }
  const cacheRoot = path.resolve(options.cacheDir);
  const destination = cachePath(cacheRoot, row, task.variant);
  await mkdir(path.dirname(destination), { recursive: true });
  const temp = `${destination}.${randomUUID()}.tmp`;
  const frame = `${temp}.jpg`;
  const decoded = `${temp}.png`;
  let hash: string | null = null;
  let partialDecode = false;
  try {
    let input = filename;
    let fromLegacy = false;
    if (options.legacyInput && task.variant.kind === 'thumb' && task.variant.size === 's') {
      const legacy = await sharp(options.legacyInput).metadata().catch(() => null);
      if (legacy?.width && legacy.height && Math.min(legacy.width, legacy.height) >= LEGACY_MIN_SIDE) { input = options.legacyInput; fromLegacy = true; }
    }
    if (!fromLegacy && row.media_type === 'image' && ['.heic', '.heif'].includes(path.extname(row.relative_path).toLowerCase())) {
      await runFfmpeg(db, options.owner, ['-n', '-i', filename, '-map', '0:v:0', '-frames:v', '1', '-threads', '1', '-f', 'image2', '-vcodec', 'png', decoded], options);
      input = decoded;
    }
    if (task.variant.kind === 'thumb') {
      if (row.media_type === 'video' && !fromLegacy) {
        const duration = row.duration_sec && Number.isFinite(row.duration_sec) && row.duration_sec > 0 ? row.duration_sec : 0;
        const positions = duration > 1 ? [Math.min(duration * 0.1, 30), duration * 0.5, duration * 0.9]
          .map((position) => ['-ss', String(Math.max(0, Math.min(position, duration - 0.25)))])
          : duration ? [['-ss', '0']] : [['-ss', '0'], ['-sseof', '-1']];
        let selected = false;
        for (let index = 0; index < positions.length; index++) {
          const position = positions[index]!;
          options.signal?.throwIfAborted(); options.assertLease();
          try {
            await runFfmpeg(db, options.owner, ['-n', ...position, '-t', '1', '-i', filename, '-map', '0:v:0',
              '-vf', `fps=${duration > 3 ? 4 : 10},blackframe=amount=0:threshold=32,metadata=mode=select:key=lavfi.blackframe.pblack:value=98:function=less`,
              '-frames:v', '1', '-threads', '1', '-f', 'image2', '-vcodec', 'mjpeg', frame], options);
            selected = !!(await stat(frame).catch(() => null))?.size;
          } catch (error) {
            if (!(error instanceof FfmpegExitError)) throw error;
          }
          if (selected) break;
          await unlink(frame).catch(() => {});
          if (!duration && index === 0) {
            // 缺少时长且片头为黑时，再探测时长以覆盖中间画面；探测失败仍可尝试片尾。
            const estimated = await withFfmpegSlot(db, options.owner, async (signal) => {
              const result = await runProcess('ffprobe', ['-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_entries', 'format=duration:stream=duration', '-of', 'json', filename],
                { timeoutMs: 15000, maxBuffer: 65536, capture: true, signal });
              signal.throwIfAborted();
              if (result.signal && !result.error) throw new Error('媒体信息读取被系统中止');
              if (result.code !== 0 || result.error) return 0;
              try {
                const probe = JSON.parse(result.stdout) as { format?: { duration?: string }; streams?: { duration?: string }[] };
                const values = [probe.format?.duration, ...(probe.streams ?? []).map((stream) => stream.duration)].map(Number);
                return values.find((value) => Number.isFinite(value) && value > 1) ?? 0;
              } catch { return 0; }
            }, options);
            if (estimated) positions.splice(1, 0, ['-ss', String(estimated * 0.5)]);
          }
        }
        // 全黑、极短或缺少可用取样时间戳时保留首帧作为封面。
        if (!selected) {
          try { await runFfmpeg(db, options.owner, ['-n', '-i', filename, '-map', '0:v:0', '-frames:v', '1', '-threads', '1', '-f', 'image2', '-vcodec', 'mjpeg', frame], options); }
          catch (error) {
            if (!(error instanceof FfmpegExitError)) throw error;
            await rejectEmptyVideo(db, filename, options);
            throw error;
          }
          if (!(await stat(frame).catch(() => null))?.size) {
            await rejectEmptyVideo(db, filename, options);
            throw new FfmpegExitError();
          }
        }
        input = frame;
      }
      const dimension = { s: 256, m: 768, l: 1600 }[task.variant.size];
      let lenient = false;
      const render = () => sharp(input, lenient ? { failOn: 'none' } : {}).rotate().resize({ width: dimension, height: dimension, fit: 'outside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(temp);
      let thumbnail: OutputInfo;
      try { thumbnail = await render(); }
      catch (error) {
        if (row.media_type !== 'image' || fromLegacy) throw error;
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code && /^E[A-Z0-9]+$/.test(code)) throw error;
        const jpeg = await isJpegFile(filename);
        const isoBmff = !jpeg && await isIsoBmffFile(filename);
        const warning = error instanceof Error && /^(Warning treated as error due to failOn setting|Unknown error)/.test(error.message);
        const badSeek = error instanceof Error && /bad seek/i.test(error.message);
        if (!isImageDecodeError(error) && !(jpeg && warning) && !(isoBmff && badSeek)) throw error;
        options.signal?.throwIfAborted(); options.assertLease(); await unlink(temp).catch(() => {});
        if (isoBmff || /unsupported image format/i.test(error instanceof Error ? error.message : '')) {
          await runFfmpeg(db, options.owner, ['-n', '-max_pixels', '100000000', '-i', filename, '-map', '0:v:0', '-frames:v', '1', '-threads', '1', '-f', 'image2', '-vcodec', 'png', decoded], options);
          input = decoded; thumbnail = await render();
        } else { lenient = true; thumbnail = await render(); partialDecode = true; }
      }
      // 不透明缩略图复用生成结果；透明图从原图计算，保留透明度和颜色。
      const placeholder = await sharp(thumbnail.hasAlpha ? input : temp, thumbnail.hasAlpha && lenient ? { failOn: 'none' } : {}).rotate().resize({ width: 100, height: 100, fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
      hash = Buffer.from(rgbaToThumbHash(placeholder.info.width, placeholder.info.height, placeholder.data)).toString('base64');
      // 生成缩略图时顺带记录原始宽高，供网格按原始比例排布；视频帧已由 FFmpeg 按显示方向旋转
      if (!fromLegacy && (!row.width || !row.height)) recordDimensions(await sharp(input, lenient ? { failOn: 'none' } : {}).metadata(), true);
    } else if (task.variant.kind === 'preview') {
      if (!readSettings(db).previews.enabled) throw new Error('视频预览已关闭');
      const setting = readSettings(db).transcode.hwaccel;
      const probe = db.prepare("SELECT value FROM settings WHERE key='worker.ffmpeg'").get() as { value: string } | undefined;
      let nvenc = false;
      try { nvenc = (setting === 'auto' || setting === 'nvenc') && !!probe && JSON.parse(probe.value).encoder === 'nvenc'; } catch { nvenc = false; }
      const encode = (hardware: boolean, normalize: boolean) => runFfmpeg(db, options.owner, ['-n', '-i', filename, '-map', '0:v:0', '-t', '5', '-an',
        '-vf', normalize ? 'scale=640:-2,fps=30' : 'scale=640:-2', ...(normalize ? ['-fps_mode', 'cfr'] : []), '-pix_fmt', 'yuv420p',
        ...(hardware ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '30'] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '30']),
        '-movflags', '+faststart', '-f', 'mp4', temp], options);
      const attempt = async (normalize: boolean) => {
        if (nvenc) {
          try { await encode(true, normalize); return; }
          catch (error) { if (!(error instanceof FfmpegExitError)) throw error; options.signal?.throwIfAborted(); options.assertLease(); await unlink(temp).catch(() => {}); }
        }
        await encode(false, normalize);
      };
      try { await attempt(false); }
      catch (error) {
        // 部分视频的帧时间戳无法直接封装 MP4；常规路径失败后才做帧率规范化。
        if (!(error instanceof FfmpegExitError)) throw error;
        options.signal?.throwIfAborted(); options.assertLease(); await unlink(temp).catch(() => {});
        try { await attempt(true); }
        catch (finalError) {
          if (!(finalError instanceof FfmpegExitError)) throw finalError;
          await rejectEmptyVideo(db, filename, options);
          throw finalError;
        }
      }
    } else if (task.variant.kind === 'display') {
      try { await sharp(input).rotate().webp({ quality: 90 }).toFile(temp); }
      catch (error) {
        if (row.media_type !== 'image' || !/unsupported image format/i.test(error instanceof Error ? error.message : '')) throw error;
        options.signal?.throwIfAborted(); options.assertLease(); await unlink(temp).catch(() => {});
        await runFfmpeg(db, options.owner, ['-n', '-max_pixels', '100000000', '-i', filename, '-map', '0:v:0', '-frames:v', '1', '-threads', '1', '-f', 'image2', '-vcodec', 'png', decoded], options);
        await sharp(decoded).rotate().webp({ quality: 90 }).toFile(temp);
      }
    } else {
      if (!row.width || !row.height || Math.max(row.width, row.height) <= 8192) throw new Error('媒体不支持深度缩放');
      const maxLevel = Math.ceil(Math.log2(Math.max(row.width, row.height)));
      if (task.variant.level > maxLevel) throw new Error('瓦片层级无效');
      const scale = 2 ** (maxLevel - task.variant.level);
      const width = Math.ceil(row.width / scale); const height = Math.ceil(row.height / scale);
      const left = task.variant.col * 256; const top = task.variant.row * 256;
      if (left >= width || top >= height) throw new Error('瓦片位置无效');
      await sharp(input).rotate().resize(width, height, { fit: 'fill' }).extract({ left, top, width: Math.min(256, width - left), height: Math.min(256, height - top) }).webp({ quality: 82 }).toFile(temp);
    }
    options.signal?.throwIfAborted(); options.assertLease();
    const sourceAfter = await stat(filename);
    if (sourceAfter.size !== row.size || Math.floor(sourceAfter.mtimeMs / 1000) !== row.modified_at || (row.mtime_ms !== null && sourceAfter.mtimeMs !== row.mtime_ms)) throw new Error('媒体已变化');
    const current = db.prepare('SELECT size,modified_at,cache_generation FROM files WHERE id=? AND missing_at_ms IS NULL').get(row.id) as { size: number; modified_at: number; cache_generation: number } | undefined;
    if (!current || current.size !== row.size || current.modified_at !== row.modified_at || current.cache_generation !== row.cache_generation) throw new Error('媒体已变化');
    const output = await stat(temp);
    const skipped = { fromLegacy, partialDecode, keptExisting: false, skipped: true } as const;
    if (partialDecode && !db.transaction(() => {
      options.signal?.throwIfAborted(); options.assertLease();
      if (options.shouldPublish?.() === false) return false;
      recordPartialMediaWarning(db, row, task.variant);
      return true;
    }).immediate()) return skipped;
    const keptExisting = db.transaction(() => {
      options.signal?.throwIfAborted();
      options.assertLease();
      if (options.shouldPublish?.() === false) return undefined;
      if (!db.prepare('SELECT 1 FROM files WHERE id=? AND size=? AND modified_at=? AND cache_generation=? AND missing_at_ms IS NULL').get(row.id, row.size, row.modified_at, row.cache_generation)) throw new Error('媒体已变化');
      // 写事务阻止其它 worker 在校验租约与发布文件之间接管。
      let sameEmpty = false;
      if (options.replaceEmpty) {
        try {
          const existing = lstatSync(destination, { bigint: true });
          sameEmpty = existing.isFile() && existing.size === 0n && existing.dev === options.replaceEmpty.dev && existing.ino === options.replaceEmpty.ino && existing.mtimeNs === options.replaceEmpty.mtimeNs;
        } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      let existing = false;
      let existingUsable = false;
      if (task.variant.kind === 'thumb' && !sameEmpty) {
        try { const info = lstatSync(destination); existing = true; existingUsable = info.isFile() && info.size > 0; }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      // 浏览可能在生成期间登记已有缓存；已登记的有效缓存直接复用。
      if (existingUsable && db.prepare('SELECT 1 FROM cache_entries WHERE cache_key=?').get(cacheKey(row, task.variant))) return true;
      // 与其它发布者共用写事务；已有文件不能在恢复期间被覆盖。
      const protect = task.variant.kind === 'thumb' && (existing || db.prepare("SELECT 1 FROM jobs WHERE dedupe_key=? AND status IN ('queued','running','paused') AND json_valid(payload) AND json_extract(payload,'$.preserveUnindexed')=1").get(`media:${cacheKey(row, task.variant)}`) ||
        (!sameEmpty && (options.replaceEmpty || db.prepare("SELECT 1 FROM media_failures WHERE media_id=? AND operation=? AND source_size=? AND source_modified=? AND source_generation=? AND error_code IN ('PARTIAL_DECODE','UNINDEXED_CACHE')").get(row.id, `thumb:${task.variant.size}`, row.size, row.modified_at, row.cache_generation))));
      if (options.preserveExisting || protect) linkSync(temp, destination);
      else renameSync(temp, destination);
      db.prepare(`INSERT INTO cache_entries(cache_key,relative_path,bytes,last_access_at,media_id,variant,source_size,source_modified) VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(cache_key) DO UPDATE SET bytes=excluded.bytes,last_access_at=excluded.last_access_at,media_id=excluded.media_id,variant=excluded.variant,source_size=excluded.source_size,source_modified=excluded.source_modified`)
        .run(cacheKey(row, task.variant), path.relative(cacheRoot, destination), output.size, Date.now(), row.id, task.variant.kind, row.size, row.modified_at);
      if (hash) db.prepare('UPDATE files SET thumbhash=?,thumb_ready=1,thumb_version=CASE WHEN thumb_version=0 THEN 1 ELSE thumb_version END WHERE id=? AND size=? AND modified_at=? AND cache_generation=?')
        .run(hash, row.id, row.size, row.modified_at, row.cache_generation);
      if (hash) noteThumbnail(db, row.id);
      if (task.variant.kind === 'preview') db.prepare('UPDATE files SET has_preview=1 WHERE id=? AND size=? AND modified_at=? AND cache_generation=?').run(row.id, row.size, row.modified_at, row.cache_generation);
      return false;
    }).immediate();
    return keptExisting === undefined ? skipped : { fromLegacy, partialDecode, keptExisting };
  } finally { await unlink(temp).catch(() => {}); await unlink(frame).catch(() => {}); await unlink(decoded).catch(() => {}); }
}

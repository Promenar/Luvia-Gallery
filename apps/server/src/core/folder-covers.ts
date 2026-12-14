import type Database from 'better-sqlite3';

/** 移入和还原只修改直接目录及其祖先，避免遍历整个媒体库。 */
export function updateTrashFolderStats(db: Database.Database, folder: string, delta: -1 | 1): void {
  const getFolder = db.prepare('SELECT parent FROM folders WHERE path=? AND missing_at_ms IS NULL');
  const latest = db.prepare(`SELECT max(taken_at) AS value FROM (
    SELECT taken_at FROM (SELECT taken_at FROM files WHERE folder=? AND missing_at_ms IS NULL ORDER BY taken_at DESC LIMIT 1)
    UNION ALL SELECT max(latest_at) FROM folders WHERE parent=? AND missing_at_ms IS NULL
  )`);
  const cover = db.prepare(`SELECT id FROM (
    SELECT id,taken_at FROM (SELECT id,taken_at FROM files WHERE folder=? AND missing_at_ms IS NULL AND thumb_ready=1 ORDER BY taken_at DESC,id LIMIT 1)
    UNION ALL SELECT f.id,f.taken_at FROM folders d JOIN files f ON f.id=d.cover_file_id WHERE d.parent=? AND d.missing_at_ms IS NULL AND f.missing_at_ms IS NULL AND f.thumb_ready=1
    ) ORDER BY taken_at DESC,id LIMIT 1`);
  const update = db.prepare(`UPDATE folders SET media_count=max(0,media_count+?),direct_media_count=max(0,direct_media_count+?),
    latest_at=?,cover_file_id=? WHERE path=?`);
  let current: string | null = folder;
  const seen = new Set<string>();
  while (current && !seen.has(current)) {
    seen.add(current);
    const row = getFolder.get(current) as { parent: string | null } | undefined;
    if (!row) break;
    const time = latest.get(current, current) as { value: number | null };
    const selected = cover.get(current, current) as { id: string } | undefined;
    update.run(delta, current === folder ? delta : 0, time.value, selected?.id ?? null, current);
    current = row.parent;
  }
}

export function noteThumbnail(db: Database.Database, id: string): void {
  const candidate = db.prepare('SELECT folder,taken_at FROM files WHERE id=? AND thumb_ready=1 AND missing_at_ms IS NULL').get(id) as { folder: string; taken_at: number } | undefined;
  if (!candidate) return;
  const folder = db.prepare('SELECT parent,cover_file_id FROM folders WHERE path=? AND missing_at_ms IS NULL');
  const file = db.prepare('SELECT id,taken_at,thumb_ready FROM files WHERE id=? AND missing_at_ms IS NULL');
  const update = db.prepare('UPDATE folders SET cover_file_id=? WHERE path=?');
  const seen = new Set<string>(); let current: string | null = candidate.folder;
  while (current && !seen.has(current)) {
    seen.add(current);
    const row = folder.get(current) as { parent: string | null; cover_file_id: string | null } | undefined;
    if (!row) break;
    const old = row.cover_file_id ? file.get(row.cover_file_id) as { id: string; taken_at: number; thumb_ready: number } | undefined : undefined;
    if (!old || !old.thumb_ready || candidate.taken_at > old.taken_at || candidate.taken_at === old.taken_at && id < old.id) update.run(id, current);
    current = row.parent;
  }
}

export function replaceEvictedThumbnailCovers(db: Database.Database, id: string): void {
  const affected = db.prepare('SELECT path FROM folders WHERE cover_file_id=?').all(id) as { path: string }[];
  const best = db.prepare(`SELECT id FROM files WHERE thumb_ready=1 AND missing_at_ms IS NULL AND (folder=? OR (folder>=? AND folder<?)) ORDER BY taken_at DESC,id ASC LIMIT 1`);
  const update = db.prepare('UPDATE folders SET cover_file_id=? WHERE path=? AND cover_file_id=?');
  for (const folder of affected) {
    const next = best.get(folder.path, `${folder.path}/`, `${folder.path}0`) as { id: string } | undefined;
    update.run(next?.id ?? null, folder.path, id);
  }
}

import type Database from 'better-sqlite3';

/** 回收站条目保存原身份，扫描和其它写入入口不可把该身份分配给新文件。 */
export function reservedMediaId(db: Database.Database, id: string): boolean {
  return !!db.prepare("SELECT 1 FROM media_trash WHERE media_id=? AND phase IN ('moving','trashed','restoring')").get(id);
}

import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

// data_version only compares commits seen by the same connection. Check inode too:
// applications can replace a database without changing its filename.
export class SqliteSnapshot<T> {
  private db?: DatabaseSync;
  private identity?: string;
  private version?: number;
  private value?: T;

  read(file: string, query: (db: DatabaseSync) => T): T {
    const stat = fs.statSync(file, { bigint: true });
    const key = file + ':' + stat.dev + ':' + stat.ino;
    if (!this.db || this.identity !== key) {
      this.close();
      this.db = new DatabaseSync(file, {readOnly: true});
      this.identity = key;
    }
    try {
      const version = Number(this.db.prepare('PRAGMA data_version').get()?.data_version);
      if (version !== this.version || this.value === undefined) {
        this.value = query(this.db);
        this.version = version;
      }
      return this.value;
    } catch (err) { this.close(); throw err; }
  }

  close(): void {
    this.db?.close();
    this.db = undefined;
    this.value = undefined;
    this.version = undefined;
  }
}

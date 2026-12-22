import crypto from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

/**
 * Passage vectors on disk, next to the search index. A vector is keyed by the
 * model and the exact text it was made from, so an edited note only re-embeds
 * its changed passages, and rebuilding the search index loses nothing.
 * Vectors can be recreated at any time; the notes stay the only source.
 */
export class VectorStore {
  private constructor(
    private readonly db: DatabaseSync,
    readonly writable: boolean,
    /** The file was damaged, and this one starts empty. */
    readonly replacedDamaged = false,
  ) {}

  static open(file: string, options: { writable: boolean }): VectorStore | null {
    if (!options.writable && !existsSync(file)) return null;
    try {
      return VectorStore.connect(file, options.writable);
    } catch (error) {
      if (!isDamaged(error)) throw error;
      if (!options.writable) {
        throw new Error('The passage vectors are damaged. Run "gke semantic build" to redo them.');
      }
      // Derived data: start again instead of failing on every search.
      for (const suffix of ["", "-wal", "-shm"]) rmSync(`${file}${suffix}`, { force: true });
      return VectorStore.connect(file, true, true);
    }
  }

  private static connect(file: string, writable: boolean, replaced = false): VectorStore {
    const db = new DatabaseSync(file, { readOnly: !writable });
    try {
      db.exec("PRAGMA busy_timeout = 10000;");
      if (writable) {
        db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
        db.exec("CREATE TABLE IF NOT EXISTS vectors (key BLOB PRIMARY KEY, vector BLOB NOT NULL)");
      } else db.prepare("SELECT key FROM vectors LIMIT 1").get();
      return new VectorStore(db, writable, replaced);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  readAll(): Map<string, Uint8Array> {
    const rows = this.db.prepare("SELECT key, vector FROM vectors").all() as unknown as Array<{
      key: Uint8Array;
      vector: Uint8Array;
    }>;
    return new Map(rows.map((row) => [Buffer.from(row.key).toString("hex"), row.vector]));
  }

  write(entries: readonly { key: string; vector: Float32Array }[]): void {
    const insert = this.db.prepare("INSERT OR REPLACE INTO vectors (key, vector) VALUES (?, ?)");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const { key, vector } of entries) {
        insert.run(
          Buffer.from(key, "hex"),
          new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Drop vectors of text that is no longer in any note. */
  prune(keep: ReadonlySet<string>): number {
    const stale = [...this.readAll().keys()].filter((key) => !keep.has(key));
    const remove = this.db.prepare("DELETE FROM vectors WHERE key = ?");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const key of stale) remove.run(Buffer.from(key, "hex"));
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    // Give the space back once it is worth rewriting the file for.
    if (stale.length > keep.size / 4) this.db.exec("VACUUM");
    return stale.length;
  }

  close(): void {
    this.db.close();
  }
}

/** SQLITE_CORRUPT and SQLITE_NOTADB; a locked or full disk is not damage. */
function isDamaged(error: unknown): boolean {
  const code = Number((error as { errcode?: number })?.errcode) & 0xff;
  return code === 11 || code === 26;
}

export function vectorKey(modelId: string, text: string): string {
  return crypto.createHash("sha256").update(modelId).update("\0").update(text).digest("hex");
}

/** The vector file that belongs to a search index file. */
export function vectorPathFor(indexPath: string): string {
  return `${indexPath.replace(/\.sqlite$/, "")}.vectors.sqlite`;
}

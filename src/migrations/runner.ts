import type { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PACKAGE_ROOT } from "../package-info.js";

export function runMigrations(db: Database, migrationsDir?: string): void {
  const dir = migrationsDir ?? resolve(PACKAGE_ROOT, "migrations");

  let files: string[];
  try {
    files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
  } catch (e) {
    throw new Error(`Cannot read migrations directory ${dir}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (files.length === 0) throw new Error(`No migrations found in ${dir}`);

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  for (const file of files) {
    const id = file.replace(".sql", "");
    const applied = db
      .query<{ id: string }, [string]>(
        "SELECT id FROM schema_migrations WHERE id = ?"
      )
      .get(id);

    if (applied) continue;

    const sql = readFileSync(join(dir, file), "utf-8");
    db.exec(sql);
    db.run("INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)", [
      id,
      new Date().toISOString(),
    ]);
  }
}

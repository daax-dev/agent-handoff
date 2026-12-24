import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openTestDb } from "../db.js";
import { handleGetHandoffContext } from "../mcp-tools/get-handoff-context.js";
import { runMigrations } from "../migrations/runner.js";
import { AgentRoleRegistry } from "../roles/registry.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

// The package must work from any directory, so every case runs from an unrelated one.
describe("bundled assets, from an unrelated working directory", () => {
  const originalCwd = process.cwd();
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "agent-handoff-assets-"));
    process.chdir(dir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    rmSync(dir, { recursive: true, force: true });
  });

  function migrationIds(db: Database): string[] {
    return db
      .query<{ id: string }, []>("SELECT id FROM schema_migrations ORDER BY id")
      .all()
      .map((r) => r.id);
  }

  const bundledIds = readdirSync(join(REPO_ROOT, "migrations"))
    .filter((f) => f.endsWith(".sql"))
    .map((f) => f.replace(".sql", ""))
    .sort();

  test("the bundled schema is applied", () => {
    const db = openTestDb();
    expect(migrationIds(db)).toEqual(bundledIds);
    db.close();
  });

  test("another project's migrations/ directory is not applied", () => {
    mkdirSync(join(dir, "migrations"));
    writeFileSync(join(dir, "migrations", "001_x.sql"), "CREATE TABLE foreign_table (id TEXT);");
    const db = openTestDb();
    const row = db.query("SELECT name FROM sqlite_master WHERE name = 'foreign_table'").get();
    expect(row).toBeNull();
    expect(migrationIds(db)).toEqual(bundledIds);
    db.close();
  });

  test("a missing migrations directory throws", () => {
    const db = new Database(":memory:");
    expect(() => runMigrations(db, join(dir, "does-not-exist"))).toThrow(/does-not-exist/);
    db.close();
  });

  test("a migrations directory without .sql files throws", () => {
    const db = new Database(":memory:");
    expect(() => runMigrations(db, dir)).toThrow(/No migrations/);
    db.close();
  });

  test("the role registry loads", () => {
    expect(new AgentRoleRegistry().listRoles()).toContain("planner");
  });

  test("get_handoff_context finds the roles", async () => {
    const db = openTestDb();
    const res = await handleGetHandoffContext({ changeSetId: "chg_999999", role: "planner" }, db);
    // The ChangeSet does not exist; what matters is that the role files were found.
    expect(res.content[0].text).toContain("chg_999999");
    expect(res.content[0].text).not.toContain("ENOENT");
    db.close();
  });

  test("the CLI reports the version in package.json", () => {
    const { version } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf-8"));
    const cli = join(REPO_ROOT, "src/cli/localsdlc.ts");
    const { stdout } = Bun.spawnSync([process.execPath, cli, "--version"]);
    expect(stdout.toString().trim()).toBe(version);
  });
});

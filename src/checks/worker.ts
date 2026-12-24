// Runs the checks of one submission. Started by review-checks.ts as a separate process.
import { Database } from "bun:sqlite";
import type { CheckRun } from "../domain/check-run.js";
import type { CheckConfig } from "./check-config.js";
import { CheckRunner } from "./runner.js";

export interface WorkerJob {
  dbPath: string;
  repoRoot: string;
  worktree: string;
  commit: string;
  checks: CheckConfig[];
  runs: CheckRun[];
}

const job = JSON.parse(process.argv[2]) as WorkerJob;
const db = new Database(job.dbPath, { readwrite: true, create: false });
db.exec("PRAGMA busy_timeout = 5000;");
await new CheckRunner(db, job.repoRoot, job.checks).execute(job.runs, job.worktree, job.commit);
db.close();

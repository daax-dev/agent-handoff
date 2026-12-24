import type { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { createCheckRun, updateCheckRun, allRequiredPassed, type CheckRun } from "../domain/check-run.js";
import { DEFAULT_CHECKS, DEFAULT_TIMEOUT_SECONDS, type CheckConfig } from "./check-config.js";
import { git, uncommitted } from "./git.js";
import { runCommand } from "./run-command.js";
import type { CheckRunName } from "../domain/check-run.js";

/** Time allowed on top of the checks' own limits before a run counts as lost. */
const GRACE_SECONDS = 60;

export class CheckRunner {
  constructor(
    private readonly db: Database,
    private readonly repoRoot: string = process.cwd(),
    private readonly checks: CheckConfig[] = DEFAULT_CHECKS
  ) {}

  async run(changeSetId: string, worktreePath: string): Promise<void> {
    await this.execute(this.enqueue(changeSetId), worktreePath);
  }

  /** Records every check as pending, so that approval can tell they are on their way. */
  enqueue(changeSetId: string): CheckRun[] {
    let seconds = GRACE_SECONDS;
    return this.checks.map((cfg) => {
      seconds += cfg.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
      return createCheckRun(this.db, changeSetId, cfg.name, {
        command: cfg.command,
        expiresAt: new Date(Date.now() + seconds * 1000).toISOString(),
      });
    });
  }

  /**
   * Runs the checks that enqueue() recorded, one after the other. With `commit`, a check
   * only passes if the worktree still holds exactly that commit when it ends.
   */
  async execute(runs: CheckRun[], worktreePath: string, commit?: string): Promise<void> {
    const logsDir = resolve(this.repoRoot, ".work", "logs");
    mkdirSync(logsDir, { recursive: true });

    for (const [i, cfg] of this.checks.entries()) {
      const run = runs[i];
      // Derive task log path from changeSetId → task_id
      const csRow = this.db
        .query<{ task_id: string }, [string]>("SELECT task_id FROM change_sets WHERE id = ?")
        .get(run.change_set_id);
      const logPath = resolve(logsDir, `${csRow?.task_id ?? run.change_set_id}.log`);

      updateCheckRun(this.db, run.id, { status: "running" });
      appendFileSync(logPath, `[check:${cfg.name}] starting: ${cfg.command}\n`);

      let { exitCode, output } = await runCommand(
        cfg.command,
        worktreePath,
        cfg.timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS
      );
      const changed = commit ? changedSince(worktreePath, commit) : null;
      if (changed) {
        output += `\n[the worktree changed during the check: ${changed}]`;
        exitCode ||= 1;
      }

      appendFileSync(logPath, output);
      appendFileSync(logPath, `[check:${cfg.name}] exit_code=${exitCode}\n`);

      updateCheckRun(this.db, run.id, {
        status: exitCode === 0 ? "passed" : "failed",
        output,
        exitCode,
        completedAt: new Date().toISOString(),
        worktreePath,
        subjectCommit: commit,
      });
    }
  }

  allRequiredPassed(changeSetId: string): boolean {
    const required = this.checks
      .filter((c) => c.required)
      .map((c) => c.name) as CheckRunName[];
    return allRequiredPassed(this.db, changeSetId, required);
  }
}

/** What is different from `commit`, or null. New files are fine: checks write reports. */
function changedSince(worktreePath: string, commit: string): string | null {
  try {
    const head = git(worktreePath, "rev-parse", "HEAD").trim();
    if (head !== commit) return `HEAD is now ${head.slice(0, 12)}`;
    return uncommitted(worktreePath, "no").join(", ") || null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

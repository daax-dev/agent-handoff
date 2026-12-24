import type { Database } from "bun:sqlite";
import { spawn } from "node:child_process";
import { extname, join, resolve } from "node:path";
import { getChangeSet, type ChangeSet } from "../domain/change-set.js";
import { latestCheckRun, listCheckRuns, type CheckRun } from "../domain/check-run.js";
import { FSMEngine } from "../fsm/engine.js";
import type { SSEBroadcaster } from "../api/sse.js";
import { loadChecks, type CheckConfig } from "./check-config.js";
import { git, refCommit, uncommitted } from "./git.js";
import { CheckRunner } from "./runner.js";
import type { WorkerJob } from "./worker.js";

export type StartResult = { started: string[] } | { error: string };

/**
 * Moves a change set to review and starts its checks. If it is in review already, only
 * the checks start again, e.g. after a fix. The checks run in a process of their own,
 * because the server that is asked usually ends together with the agent that asked.
 */
export function submitForReview(
  db: Database,
  changeSetId: string,
  repoRoot: string,
  sse?: SSEBroadcaster
): { status: string; checks: StartResult } {
  const again = getChangeSet(db, changeSetId)?.status === "reviewing";
  if (again && listCheckRuns(db, changeSetId).some(isLive)) {
    throw new Error("checks still running: wait for them before submitting again");
  }
  const status = again ? "reviewing" : new FSMEngine(db, sse).transition(changeSetId, "submit_for_review");
  let checks: StartResult;
  try {
    checks = { started: startChecks(db, getChangeSet(db, changeSetId)!, repoRoot) };
  } catch (e) {
    checks = { error: `checks not started: ${e instanceof Error ? e.message : String(e)}` };
  }
  return { status, checks };
}

function startChecks(db: Database, cs: ChangeSet, repoRoot: string): string[] {
  const { checks, tip } = subject(cs, repoRoot);
  const worktree = resolve(repoRoot, cs.worktree_path);
  if (commonDir(worktree) !== commonDir(repoRoot)) {
    throw new Error(`${worktree} is not a worktree of ${repoRoot}`);
  }
  if (git(worktree, "rev-parse", "HEAD").trim() !== tip) {
    throw new Error(`the worktree is not at the tip of ${cs.source_branch}`);
  }
  const files = uncommitted(worktree, "all");
  if (files.length > 0) {
    throw new Error(`commit or ignore these files, then submit again: ${files.slice(0, 20).join(", ")}`);
  }

  // Immediate, so that of two servers asked at the same time only one starts them.
  const runs = db
    .transaction(() => {
      if (listCheckRuns(db, cs.id).some(isLive)) throw new Error("checks are running already");
      return new CheckRunner(db, repoRoot, checks).enqueue(cs.id);
    })
    .immediate();

  const job: WorkerJob = { dbPath: resolve(db.filename), repoRoot, worktree, commit: tip, checks, runs };
  const worker = join(import.meta.dirname, `worker${extname(import.meta.path)}`);
  spawn(process.execPath, [worker, JSON.stringify(job)], {
    cwd: repoRoot,
    env: process.env,
    detached: true,
    stdio: "ignore",
  }).unref();
  return checks.map((c) => c.name);
}

/** Why the change set may not be approved yet, or null if every required check passed. */
export function approvalBlocker(db: Database, changeSetId: string, repoRoot: string): string | null {
  const cs = getChangeSet(db, changeSetId);
  if (!cs) return `ChangeSet ${changeSetId} not found`;
  let checks: CheckConfig[];
  let tip: string;
  try {
    ({ checks, tip } = subject(cs, repoRoot));
  } catch (e) {
    return `required checks cannot be verified: ${e instanceof Error ? e.message : String(e)}`;
  }

  const latest = checks
    .filter((c) => c.required)
    .map((check) => ({ check, run: latestCheckRun(db, changeSetId, check.name) }));
  const running = latest.filter(({ run }) => run && isLive(run));
  if (running.length > 0) {
    return `checks still running: ${running.map(({ check }) => check.name).join(", ")}. Try again later.`;
  }
  const problems = latest.flatMap(({ check, run }) => {
    const problem = runProblem(check, run, tip);
    return problem ? [`${check.name} (${problem})`] : [];
  });
  if (problems.length === 0) return null;
  return `required checks failed: ${problems.join(", ")}. After a fix, call submit_for_review to run them again.`;
}

function runProblem(check: CheckConfig, run: CheckRun | null, tip: string): string | null {
  if (!run) return "has not run";
  if (run.status === "pending" || run.status === "running") return "did not finish";
  if (run.status !== "passed") return `exit code ${run.exit_code}`;
  if (run.subject_commit !== tip) return "passed on another commit";
  if (run.command !== check.command) return "passed with another command than the target branch has now";
  return null;
}

/** What has to be checked: the target branch's checks, on the tip of the change's branch. */
function subject(cs: ChangeSet, repoRoot: string): { checks: CheckConfig[]; tip: string } {
  if (cs.source_branch === cs.target_branch) {
    throw new Error(`${cs.source_branch} is its own target branch`);
  }
  const checks = loadChecks(repoRoot, cs.target_branch);
  const tip = refCommit(repoRoot, `refs/heads/${cs.source_branch}`);
  if (!tip) throw new Error(`branch ${cs.source_branch} not found in ${repoRoot}`);
  return { checks, tip };
}

/** Pending or running, and its deadline has not passed: after that its process is gone. */
function isLive(run: CheckRun): boolean {
  return (run.status === "pending" || run.status === "running") && (run.expires_at ?? "") > new Date().toISOString();
}

function commonDir(cwd: string): string {
  return git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir").trim();
}

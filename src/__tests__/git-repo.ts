import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A new git repo with one commit on `main`. Tests that create worktrees use it, because
 * the checkout they run from may have no local `main` (CI checks out a detached commit).
 * The caller removes it.
 */
export function createGitRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-handoff-repo-")));
  const git = (...args: string[]) => {
    const { status, stderr } = spawnSync("git", args, { cwd: dir, encoding: "utf-8" });
    if (status !== 0) throw new Error(`git ${args[0]} failed: ${stderr}`);
  };
  git("init", "-q");
  git("symbolic-ref", "HEAD", "refs/heads/main");
  git(
    "-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "-q", "--no-verify", "--allow-empty", "-m", "init"
  );
  return dir;
}

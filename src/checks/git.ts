/** Runs git and returns its output; throws with git's message if it fails. */
export function git(cwd: string, ...args: string[]): string {
  // Replace refs would let one object stand in for another.
  const proc = Bun.spawnSync(["git", "--no-replace-objects", ...args], {
    cwd,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args[0]} failed: ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString();
}

/** The commit a full ref name points to, or null if there is no such ref. */
export function refCommit(cwd: string, ref: string): string | null {
  try {
    return git(cwd, "rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`).trim();
  } catch {
    return null;
  }
}

/** Files that differ from HEAD, as `git status` lists them. Ignored files are left out. */
export function uncommitted(worktree: string, untracked: "all" | "no"): string[] {
  return git(worktree, "status", "--porcelain", `--untracked-files=${untracked}`).split("\n").filter(Boolean);
}

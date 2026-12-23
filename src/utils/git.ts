import { execFile } from "child_process";
import { copyFile, mkdir, mkdtemp, rm, stat, utimes } from "fs/promises";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { promisify } from "util";

const execFileAsync = promisify(execFile);
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

type GitRunner = (args: string[]) => Promise<string>;

function gitIn(cwd: string, env: NodeJS.ProcessEnv = {}, config: string[] = []): GitRunner {
  return async (args) => {
    const { stdout } = await execFileAsync("git", [...config, ...args], {
      cwd,
      env: { ...process.env, ...env },
      maxBuffer: MAX_OUTPUT_BYTES,
    });
    return stdout;
  };
}

const splitNul = (output: string): string[] => output.split("\0").filter(Boolean);

/** Remove the single trailing newline git prints (a path may itself end in whitespace). */
const line = (output: string): string => output.replace(/\n$/, "");

export async function getHeadCommit(cwd?: string): Promise<string | null> {
  try {
    return (await gitIn(cwd ?? process.cwd())(["rev-parse", "HEAD"])).trim() || null;
  } catch {
    return null;
  }
}

export interface WorkingTreeChanges {
  filesChanged: string[];
  diffSummary: string;
}

/**
 * The content of a working tree at one moment, so that a later moment can be
 * compared with it. Comparing with HEAD instead would blame an agent for edits
 * that were already there, and miss the files it created.
 *
 * The content is recorded as a git tree, using a private index and object
 * directory: the repository's own index and object store are never written.
 * Ignored files are not recorded.
 */
export class WorkingTreeSnapshot {
  private constructor(
    private readonly root: string,
    private readonly privateDir: string,
    private readonly headBefore: string | null,
    private readonly git: GitRunner,
    private tree = "",
    private readonly submodules = new Map<string, WorkingTreeSnapshot>(),
  ) {}

  /** Returns null when `cwd` is not in a git working tree, or cannot be recorded. */
  static async take(cwd: string): Promise<WorkingTreeSnapshot | null> {
    let snapshot: WorkingTreeSnapshot | null = null;
    try {
      const repo = gitIn(cwd);
      const root = line(await repo(["rev-parse", "--show-toplevel"]));
      const objects = resolve(cwd, line(await repo(["rev-parse", "--git-path", "objects"])));
      const index = resolve(cwd, line(await repo(["rev-parse", "--git-path", "index"])));

      const privateDir = await mkdtemp(join(tmpdir(), "daax-tree-"));
      const privateIndex = join(privateDir, "index");
      const privateObjects = join(privateDir, "objects");
      const inherited = process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
      snapshot = new WorkingTreeSnapshot(
        root,
        privateDir,
        await getHeadCommit(root),
        gitIn(
          root,
          {
            GIT_INDEX_FILE: privateIndex,
            GIT_OBJECT_DIRECTORY: privateObjects,
            // Quoted, because an unquoted path is split at ":".
            GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objects) + (inherited ? `:${inherited}` : ""),
          },
          // No user hooks or daemons, and no shared index file in the repository.
          // Without sparse checkout, `add` also records files outside the sparse paths.
          ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", "-c", "core.safecrlf=false", "-c", "core.sparseCheckout=false"],
        ),
      );
      await mkdir(privateObjects);
      await copyIndex(index, privateIndex);
      snapshot.tree = await snapshot.record();

      for (const path of await snapshot.submodulePaths()) {
        const submodule = await WorkingTreeSnapshot.take(join(root, path));
        // An uninitialised submodule resolves to the parent repository.
        if (submodule && submodule.root !== root) snapshot.submodules.set(path, submodule);
        else await submodule?.dispose();
      }
      return snapshot;
    } catch {
      await snapshot?.dispose();
      return null;
    }
  }

  /** What changed in the working tree since the snapshot was taken. */
  async changes(): Promise<WorkingTreeChanges> {
    // Files the agent tracked despite an ignore rule, which `add -A` skips.
    if (this.headBefore) {
      const tracked = splitNul(
        await gitIn(this.root)(["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", this.headBefore]),
      );
      for (let i = 0; i < tracked.length; i += 100) {
        await this.git(["--literal-pathspecs", "add", "-f", "--", ...tracked.slice(i, i + 100)]);
      }
    }
    const after = await this.record();
    const diff = ["diff", "--no-ext-diff", "--no-color", "--no-renames"];
    const filesChanged = splitNul(await this.git([...diff, "--name-only", "-z", this.tree, after]));
    const summaries = [(await this.git([...diff, "--stat", this.tree, after])).trimEnd()];

    for (const [path, submodule] of this.submodules) {
      const inner = await submodule.changes();
      filesChanged.push(...inner.filesChanged.map((file) => `${path}/${file}`));
      if (inner.diffSummary) summaries.push(`${path}:\n${inner.diffSummary}`);
    }
    return { filesChanged, diffSummary: summaries.filter(Boolean).join("\n") };
  }

  async dispose(): Promise<void> {
    for (const submodule of this.submodules.values()) await submodule.dispose();
    await rm(this.privateDir, { recursive: true, force: true }).catch(() => {});
  }

  /** Record the current content of the working tree and return its tree id. */
  private async record(): Promise<string> {
    // A nested repository without a commit cannot be added, and would fail the rest.
    const nested = splitNul(await this.git(["ls-files", "--others", "--exclude-standard", "-z"]))
      .filter((path) => path.endsWith("/"));
    const excludes: string[] = [];
    for (const path of nested) {
      if (!(await getHeadCommit(join(this.root, path)))) excludes.push(`:(exclude,top,literal)${path.slice(0, -1)}`);
    }
    try {
      await this.git(["add", "-A", "--ignore-errors", "--", ":(top)", ...excludes]);
    } catch (error) {
      // Exit 1: some files were unreadable and the others were recorded.
      if ((error as { code?: unknown }).code !== 1) throw error;
    }
    return line(await this.git(["write-tree", "--missing-ok"]));
  }

  private async submodulePaths(): Promise<string[]> {
    return splitNul(await gitIn(this.root)(["ls-files", "-s", "-z"]))
      .filter((entry) => entry.startsWith("160000 "))
      .map((entry) => entry.slice(entry.indexOf("\t") + 1));
  }
}

/**
 * Copy the index so that unchanged files need not be read again. Its timestamp
 * is kept (rounded down): git uses it to decide which entries it must re-read.
 */
async function copyIndex(from: string, to: string): Promise<void> {
  try {
    const { mtimeMs } = await stat(from);
    await copyFile(from, to);
    const seconds = Math.floor(mtimeMs / 1000);
    await utimes(to, seconds, seconds);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; // no index yet
  }
}

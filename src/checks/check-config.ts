import { z } from "zod";
import { CheckRunNameSchema, type CheckRunName } from "../domain/check-run.js";
import { git, refCommit } from "./git.js";

export interface CheckConfig {
  name: CheckRunName;
  /** Run with `sh -c` in the worktree. */
  command: string;
  required: boolean;
  timeoutSeconds?: number;
}

export const DEFAULT_TIMEOUT_SECONDS = 600;

export const DEFAULT_CHECKS: CheckConfig[] = [
  { name: "typecheck", command: "bun run typecheck", required: true },
  { name: "lint",      command: "bun run lint",      required: true },
  { name: "test",      command: "bun test",           required: true },
];

export const REQUIRED_CHECK_NAMES: CheckRunName[] = DEFAULT_CHECKS
  .filter((c) => c.required)
  .map((c) => c.name);

export const CHECKS_FILE = "agent-handoff.checks.json";

const Timeout = z.number().positive().max(24 * 60 * 60);

const ChecksFileSchema = z
  .object({
    timeoutSeconds: Timeout.default(DEFAULT_TIMEOUT_SECONDS),
    checks: z.array(
      z
        .object({
          name: CheckRunNameSchema,
          command: z.string().trim().min(1),
          required: z.boolean().default(true),
          timeoutSeconds: Timeout.optional(),
        })
        .strict()
    ),
  })
  .strict()
  .refine((f) => f.checks.some((c) => c.required), "at least one check must be required")
  .refine((f) => new Set(f.checks.map((c) => c.name)).size === f.checks.length, "check names must be unique");

/**
 * The project's checks, from CHECKS_FILE on the target branch, or the defaults if that
 * branch has no such file. Never from the change under review: that would let an agent
 * weaken its own checks. A file that cannot be used is an error, not a reason to fall
 * back to the defaults.
 */
export function loadChecks(repoRoot: string, targetBranch: string): CheckConfig[] {
  const commit =
    refCommit(repoRoot, `refs/heads/${targetBranch}`) ?? refCommit(repoRoot, `refs/remotes/${targetBranch}`);
  if (!commit) throw new Error(`target branch ${targetBranch} not found in ${repoRoot}`);

  // "<mode> <type> <object>\t<path>", or nothing if there is no such file.
  const entry = git(repoRoot, "ls-tree", "-z", "--full-tree", commit, "--", CHECKS_FILE);
  if (!entry) return DEFAULT_CHECKS;

  const where = `${CHECKS_FILE} on ${targetBranch}`;
  const [mode, , object] = entry.split("\t")[0].split(" ");
  // A symlink's content is only the name of its target.
  if (!mode.startsWith("100")) throw new Error(`${where} is not a regular file`);

  let content: unknown;
  try {
    content = JSON.parse(git(repoRoot, "cat-file", "blob", object));
  } catch (e) {
    throw new Error(`${where} cannot be read: ${e instanceof Error ? e.message : String(e)}`);
  }
  const parsed = ChecksFileSchema.safeParse(content);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => [i.path.join("."), i.message].filter(Boolean).join(": "));
    throw new Error(`${where} is not valid: ${problems.join("; ")}`);
  }
  const { checks, timeoutSeconds } = parsed.data;
  return checks.map((c) => ({ ...c, timeoutSeconds: c.timeoutSeconds ?? timeoutSeconds }));
}

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createApiServer } from "../api/server.js";
import { listCheckRuns } from "../domain/check-run.js";
import { disconnectSession, registerSession } from "../domain/agent-session.js";
import { closeDb, getDb } from "../db.js";
import { handleApproveChangeSet } from "../mcp-tools/approve-change-set.js";
import { handleClaimTask } from "../mcp-tools/claim-task.js";
import { handleCreateChangeSet } from "../mcp-tools/create-change-set.js";
import { handleSubmitForReview } from "../mcp-tools/submit-for-review.js";
import { dispatchToSession } from "../orchestrator/dispatcher.js";
import { createGitRepo } from "./git-repo.js";

// Each test has a git repo of its own. The first group uses the real MCP server over
// stdio; the others call the same tool handlers directly, which is much faster.

const SERVER = resolve(import.meta.dirname, "../index.ts");
const CONFIG = "agent-handoff.checks.json";
const LIMIT = 60_000;

let repo: string;
let outside: string; // for files that must not show up in the worktree
let db: Database;
let client: Client | undefined;

function git(cwd: string, ...args: string[]): string {
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false"];
  const { status, stdout, stderr } = spawnSync("git", [...identity, ...args], { cwd, encoding: "utf-8" });
  if (status !== 0) throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

function commit(cwd: string, files: Record<string, string>, message = "change"): void {
  for (const [name, content] of Object.entries(files)) writeFileSync(join(cwd, name), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "--no-verify", "--allow-empty", "-m", message);
}

const config = (checks: unknown, extra = {}) => ({ [CONFIG]: JSON.stringify({ checks, ...extra }) });

async function connect(): Promise<void> {
  const next = new Client({ name: "test", version: "0" });
  await next.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [SERVER],
      cwd: repo,
      env: { ...process.env, DB_PATH: join(outside, "test.db") } as Record<string, string>,
      stderr: "ignore",
    })
  );
  client = next;
}

async function disconnect(): Promise<void> {
  await client?.close();
  client = undefined;
}

const HANDLERS: Record<string, (args: any) => Promise<any>> = {
  create_change_set: (args) => handleCreateChangeSet(args, db, repo),
  claim_task: (args) => handleClaimTask({ ...args, repoRoot: repo }, db),
  submit_for_review: (args) => handleSubmitForReview(args, db, repo),
  approve_change_set: (args) => handleApproveChangeSet(args, db, repo),
};

async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const result = client ? ((await client.callTool({ name, arguments: args })) as any) : await HANDLERS[name](args);
  return { ...JSON.parse(result.content[0].text), isError: result.isError ?? false };
}

/** Queues the change set for a session, as the orchestrator does, and claims it there. */
async function claim(changeSetId: string, role: string): Promise<void> {
  const { id: sessionId } = registerSession(db, "claude-code", [role]);
  expect(dispatchToSession(db, "claude-code", role, changeSetId)).toEqual({ dispatched: true, sessionId });
  expect((await call("claim_task", { sessionId })).claimed).toBe(true);
  disconnectSession(db, sessionId);
}

async function createAndClaim(): Promise<{ id: string; worktree: string }> {
  const created = await call("create_change_set", { taskId: "TSK_000001", title: "A change" });
  await claim(created.changeSetId, "implementer");
  return { id: created.changeSetId, worktree: created.worktreePath };
}

const submit = (id: string) => call("submit_for_review", { changeSetId: id });
const approve = (id: string) => call("approve_change_set", { changeSetId: id, summary: "LGTM" });

/** Approves as soon as the checks are done. */
async function approveWhenDone(id: string): Promise<any> {
  for (;;) {
    const answer = await approve(id);
    if (!answer.error?.includes("checks still running")) return answer;
    await Bun.sleep(50);
  }
}

beforeEach(() => {
  repo = createGitRepo();
  outside = realpathSync(mkdtempSync(join(tmpdir(), "agent-handoff-checks-")));
  commit(repo, { ".gitignore": ".work/\n" });
  closeDb();
  db = getDb(join(outside, "test.db"));
});

afterEach(async () => {
  await disconnect();
  closeDb();
  rmSync(repo, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("required checks, through the MCP tools", () => {
  test("without a config the three default commands run, and a passing change can be approved", async () => {
    await connect();
    commit(repo, {
      "package.json": JSON.stringify({ scripts: { typecheck: "true", lint: "true" } }),
      "a.test.ts": 'import { test } from "bun:test";\ntest("ok", () => {});\n',
    });
    const { id, worktree } = await createAndClaim();
    commit(worktree, { "feature.txt": "done" });

    expect((await submit(id)).status).toBe("reviewing");
    const answer = await approveWhenDone(id);
    expect(answer.error).toBeUndefined();
    expect(answer.status).toBe("awaiting_human_approval");
    expect(listCheckRuns(db, id).map((r) => [r.name, r.command, r.status])).toEqual([
      ["typecheck", "bun run typecheck", "passed"],
      ["lint", "bun run lint", "passed"],
      ["test", "bun test", "passed"],
    ]);
  }, LIMIT);

  test("a failing check blocks approval and is named; optional checks do not block", async () => {
    await connect();
    commit(repo, config([
      { name: "typecheck", command: "true" },
      { name: "lint", command: "echo 'two words' && exit 3" },
      { name: "security", command: "false", required: false },
    ]));
    const { id } = await createAndClaim();
    await submit(id);
    const answer = await approveWhenDone(id);
    expect(answer.isError).toBe(true);
    expect(answer.error).toContain("lint");
    expect(answer.error).not.toContain("typecheck");
    expect(answer.error).not.toContain("security");
    const lint = listCheckRuns(db, id).find((r) => r.name === "lint")!;
    expect([lint.exit_code, lint.output]).toEqual([3, "two words\n"]);
  }, LIMIT);

  test("a pass does not count for later commits, and submitting again runs the checks again", async () => {
    await connect();
    commit(repo, config([{ name: "test", command: "test ! -e broken" }]));
    const { id, worktree } = await createAndClaim();
    commit(worktree, { "feature.txt": "one" });
    await submit(id);
    while (listCheckRuns(db, id).some((r) => r.status !== "passed")) await Bun.sleep(50);

    commit(worktree, { broken: "" });
    const stale = await approve(id);
    expect(stale.isError).toBe(true);
    expect(stale.error).toContain("test");

    await call("add_review_comment", { changeSetId: id, body: "no", severity: "blocking" });
    expect((await call("request_changes", { changeSetId: id, summary: "no" })).status).toBe("changes_requested");
    await claim(id, "fixer");
    expect((await submit(id)).status).toBe("reviewing");
    expect((await approveWhenDone(id)).error).toContain("test");
    expect(listCheckRuns(db, id).map((r) => r.status)).toEqual(["passed", "failed"]);

    // Still in review: a fix needs only another submit.
    rmSync(join(worktree, "broken"));
    commit(worktree, {});
    expect((await submit(id)).status).toBe("reviewing");
    expect((await approveWhenDone(id)).status).toBe("awaiting_human_approval");
  }, LIMIT);

  test("while checks run, approval says so; they finish even if the submitting server is gone", async () => {
    await connect();
    const go = join(outside, "go");
    commit(repo, config([{ name: "test", command: `until [ -e '${go}' ]; do sleep 0.05; done` }]));
    const { id } = await createAndClaim();
    await submit(id);
    const answer = await approve(id);
    expect(answer.isError).toBe(true);
    expect(answer.error).toContain("checks still running");
    expect(answer.error).not.toContain("failed");
    expect((await submit(id)).error).toContain("checks still running");

    await disconnect();
    writeFileSync(go, "");
    await connect();
    expect((await approveWhenDone(id)).status).toBe("awaiting_human_approval");
  }, LIMIT);

  test("a check that hangs is stopped with its children and counts as failed", async () => {
    await connect();
    const pids = join(outside, "pids");
    commit(repo, config([{ name: "test", command: `sleep 300 & echo $! $$ > '${pids}'; wait` }], { timeoutSeconds: 1 }));
    const { id } = await createAndClaim();
    await submit(id);
    expect((await approveWhenDone(id)).error).toContain("test");
    expect(listCheckRuns(db, id)[0].output).toContain("stopped after 1 s");
    for (const pid of readFileSync(pids, "utf-8").trim().split(" ")) {
      expect(spawnSync("ps", ["-p", pid]).status).toBe(1);
    }
  }, LIMIT);

  test("checks do not start on uncommitted changes", async () => {
    await connect();
    commit(repo, config([{ name: "test", command: "true" }]));
    const { id, worktree } = await createAndClaim();
    writeFileSync(join(worktree, "forgotten.txt"), "");
    expect((await submit(id)).checks.error).toContain("forgotten.txt");
    expect((await approve(id)).error).toContain("test");
    expect(listCheckRuns(db, id)).toEqual([]);
  }, LIMIT);

  test("a check fails if the change is edited while it runs", async () => {
    await connect();
    commit(repo, { ...config([{ name: "test", command: "echo x >> code.txt" }]), "code.txt": "" });
    const { id } = await createAndClaim();
    await submit(id);
    expect((await approveWhenDone(id)).error).toContain("test");
    expect(listCheckRuns(db, id)[0].output).toContain("code.txt");
  }, LIMIT);

  test("checks whose process died count as failed after their deadline and can be run again", async () => {
    await connect();
    commit(repo, config([{ name: "test", command: "true" }]));
    const { id } = await createAndClaim();
    await submit(id);
    while (listCheckRuns(db, id)[0].status !== "passed") await Bun.sleep(50);
    db.run("UPDATE check_runs SET status = 'running', expires_at = '2020-01-01T00:00:00.000Z'");
    expect((await approve(id)).error).toContain("did not finish");
    await submit(id);
    expect((await approveWhenDone(id)).status).toBe("awaiting_human_approval");
  }, LIMIT);
});

describe("the check config comes from the target branch", () => {
  const strict = config([{ name: "test", command: "exit 7" }]);
  const weak = JSON.stringify({ checks: [{ name: "test", command: "true" }] });

  const attempts: Record<string, (worktree: string) => void> = {
    "edits it": (w) => writeFileSync(join(w, CONFIG), weak),
    "deletes it": (w) => rmSync(join(w, CONFIG)),
    "renames it": (w) => renameSync(join(w, CONFIG), join(w, "old.json")),
    "renames another file over it": (w) => renameSync(join(w, "weak.json"), join(w, CONFIG)),
    "replaces it with a symlink": (w) => {
      rmSync(join(w, CONFIG));
      symlinkSync("weak.json", join(w, CONFIG));
    },
  };

  for (const [what, attempt] of Object.entries(attempts)) {
    test(`a change that ${what} still gets the target branch's checks`, async () => {
      commit(repo, { ...strict, "weak.json": weak });
      const { id, worktree } = await createAndClaim();
      attempt(worktree);
      commit(worktree, {});
      await submit(id);
      expect((await approveWhenDone(id)).error).toContain("test");
      expect(listCheckRuns(db, id).map((r) => [r.command, r.exit_code])).toEqual([["exit 7", 7]]);
    }, LIMIT);
  }

  test("a change cannot add a config, and one on the target branch applies to changes made before it", async () => {
    const { id, worktree } = await createAndClaim();
    commit(worktree, { [CONFIG]: weak });
    commit(repo, strict);
    await submit(id);
    expect((await approveWhenDone(id)).error).toContain("test");
    expect(listCheckRuns(db, id).map((r) => r.command)).toEqual(["exit 7"]);
  }, LIMIT);

  test("a pass with other commands than the target branch has now does not count", async () => {
    commit(repo, { [CONFIG]: weak });
    const { id } = await createAndClaim();
    await submit(id);
    while (listCheckRuns(db, id)[0].status !== "passed") await Bun.sleep(50);
    commit(repo, strict);
    expect((await approve(id)).error).toContain("test");
  }, LIMIT);

  const unusable: Record<string, () => void> = {
    "is a symlink": () => {
      writeFileSync(join(repo, "weak.json"), weak);
      symlinkSync("weak.json", join(repo, CONFIG));
    },
    "is a directory": () => {
      spawnSync("mkdir", [join(repo, CONFIG)]);
      writeFileSync(join(repo, CONFIG, "x"), weak);
    },
    "is not JSON": () => writeFileSync(join(repo, CONFIG), "{"),
    "requires nothing": () => writeFileSync(join(repo, CONFIG), JSON.stringify({ checks: [] })),
    "has only optional checks": () =>
      writeFileSync(join(repo, CONFIG), JSON.stringify({ checks: [{ name: "test", command: "true", required: false }] })),
    "names a check twice": () =>
      writeFileSync(join(repo, CONFIG), JSON.stringify({ checks: [{ name: "test", command: "false" }, { name: "test", command: "true" }] })),
    "has a misspelt key": () =>
      writeFileSync(join(repo, CONFIG), JSON.stringify({ checks: [{ name: "test", command: "true", requird: true }] })),
  };

  for (const [what, write] of Object.entries(unusable)) {
    test(`a config that ${what} is an error, never the defaults`, async () => {
      write();
      commit(repo, {});
      const { id } = await createAndClaim();
      expect((await submit(id)).checks.error).toContain(CONFIG);
      const answer = await approve(id);
      expect(answer.isError).toBe(true);
      expect(answer.error).toContain(CONFIG);
      expect(listCheckRuns(db, id)).toEqual([]);
    }, LIMIT);
  }

  test("a change set cannot name its own branch as the target", async () => {
    commit(repo, strict);
    const { id, worktree } = await createAndClaim();
    commit(worktree, { [CONFIG]: weak });
    db.run("UPDATE change_sets SET target_branch = source_branch WHERE id = ?", [id]);
    expect((await submit(id)).checks.error).toContain("own target");
    expect((await approve(id)).error).toContain("own target");
    expect(listCheckRuns(db, id)).toEqual([]);
  }, LIMIT);
});

test("submitting through the REST API runs the checks too", async () => {
  commit(repo, config([{ name: "test", command: "exit 7" }]));
  const { id } = await createAndClaim();
  const { server } = createApiServer({ db, port: 0, repoRoot: repo });
  try {
    const res = await fetch(`http://localhost:${server.port}/api/change-sets/${id}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trigger: "submit_for_review" }),
    });
    expect(((await res.json()) as any).status).toBe("reviewing");
    expect((await approveWhenDone(id)).error).toContain("test");
    expect(listCheckRuns(db, id).map((r) => r.exit_code)).toEqual([7]);
  } finally {
    server.stop(true);
  }
}, LIMIT);

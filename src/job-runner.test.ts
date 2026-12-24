import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { execFileSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { getAdapter } from "./cli/registry.js";
import { createHandoffContext, serializeContext } from "./handoff-context.js";
import { cancelJob, finalizeCliJob, finalizeA2AJob, runCliJob } from "./job-runner.js";
import { handleHandoffTask } from "./tools/handoff-task.js";
import type { AgentName } from "./types.js";
import { createJob, getJob, clearJobs } from "./job-store.js";

function newCliJob() {
  return createJob({ transport: "cli", agent: "claude", prompt: "do work" });
}

function newA2AJob() {
  return createJob({ transport: "a2a", agentUrl: "https://agent.example/a2a", prompt: "do work" });
}

describe("finalizeCliJob — output inspection integration", () => {
  beforeEach(() => {
    clearJobs();
  });

  test("secret in output → status secret-blocked with findings", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: "here is the key AKIAIOSFODNN7EXAMPLE leaked" },
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("secret-blocked");
    expect(stored.findings && stored.findings.length).toBeGreaterThan(0);
  });

  test("secret on stderr (clean stdout) → status secret-blocked", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: "all good, build passed" },
      stderr: "debug: AKIAIOSFODNN7EXAMPLE",
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("secret-blocked");
    expect(stored.findings && stored.findings.length).toBeGreaterThan(0);
  });

  test("secret-blocked job redacts the secret from stored stdout/stderr", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: "leak AKIAIOSFODNN7EXAMPLE here" },
      stderr: "also AKIAIOSFODNN7EXAMPLE",
      base: { stdout: "leak AKIAIOSFODNN7EXAMPLE here", stderr: "also AKIAIOSFODNN7EXAMPLE" },
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("secret-blocked");
    expect(stored.stdout ?? "").not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(stored.stderr ?? "").not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  test("stored findings are redacted and never contain the raw secret", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: "leak AKIAIOSFODNN7EXAMPLE here" },
      base: { stdout: "leak AKIAIOSFODNN7EXAMPLE here" },
    });
    const stored = getJob(job.id)!;
    expect(JSON.stringify(stored.findings)).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(stored.findings![0]!.matchRedacted).toContain("AKIA");
  });

  test("completion phrase on stderr does NOT trigger verification-required", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: "build output, all green" },
      stderr: "tool log: Done!",
      base: { stdout: "build output, all green", stderr: "tool log: Done!" },
    });
    expect(getJob(job.id)!.status).toBe("completed");
  });

  test("self-reported completion on exit 0 → verification-required", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: "I've completed the task" },
    });
    expect(getJob(job.id)!.status).toBe("verification-required");
  });

  test("clean output on exit 0 → completed (regression)", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: "The build passed all checks" },
    });
    expect(getJob(job.id)!.status).toBe("completed");
  });

  test("tmux: echoed prompt containing a forbidden phrase does not trip the gate", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      // Captured tmux pane echoes the prompt; agent's own output is clean.
      parsed: { text: "$ echo 'I've completed the task' | agent\nresult: build is green" },
      spawnMode: "tmux",
      prompt: "I've completed the task",
    });
    expect(getJob(job.id)!.status).toBe("completed");
  });

  test("tmux: a secret in the echoed prompt is still detected and redacted from stdout", () => {
    const job = newCliJob();
    const secret = "AKIAIOSFODNN7EXAMPLE";
    const pane = `$ echo '${secret}' | agent\nagent: build is green`;
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: pane },
      spawnMode: "tmux",
      prompt: secret,
      base: { stdout: pane },
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("secret-blocked");
    expect(stored.stdout ?? "").not.toContain(secret);
  });

  test("token usage is persisted on verification-required (gated) status", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 0,
      parsed: { text: "I've completed the task", structured: { usage: { input_tokens: 10, output_tokens: 5 } } },
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("verification-required");
    expect(stored.inputTokens).toBe(10);
    expect(stored.outputTokens).toBe(5);
  });

  test("phrase gate does not fire on non-zero exit → failed", () => {
    const job = newCliJob();
    finalizeCliJob(job.id, {
      exitCode: 1,
      parsed: { text: "I've completed the task" },
    });
    expect(getJob(job.id)!.status).toBe("failed");
  });
});

describe("finalizeA2AJob — output inspection integration", () => {
  beforeEach(() => {
    clearJobs();
  });

  test("secret in an A2A message → secret-blocked, stdout redacted", () => {
    const job = newA2AJob();
    finalizeA2AJob(job.id, {
      text: "result: AKIAIOSFODNN7EXAMPLE",
      artifacts: [],
      succeeded: true,
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("secret-blocked");
    expect(stored.stdout ?? "").not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(stored.findings && stored.findings.length).toBeGreaterThan(0);
  });

  test("secret in an A2A artifact → secret-blocked, artifact text redacted", () => {
    const job = newA2AJob();
    finalizeA2AJob(job.id, {
      text: "clean message",
      artifacts: [{ name: "out.txt", text: "key AKIAIOSFODNN7EXAMPLE" }],
      succeeded: true,
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("secret-blocked");
    expect(stored.artifacts![0]!.text ?? "").not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  test("secret in A2A artifact name/description → secret-blocked, metadata redacted", () => {
    const job = newA2AJob();
    finalizeA2AJob(job.id, {
      text: "clean message",
      artifacts: [{ name: "AKIAIOSFODNN7EXAMPLE.txt", description: "leak AKIAIOSFODNN7EXAMPLE", text: "ok" }],
      succeeded: true,
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("secret-blocked");
    expect(stored.artifacts![0]!.name ?? "").not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(stored.artifacts![0]!.description ?? "").not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  test("secret in A2A error message → secret-blocked, error redacted", () => {
    const job = newA2AJob();
    finalizeA2AJob(job.id, {
      text: "clean message",
      artifacts: [],
      succeeded: false,
      base: { error: "remote failed: AKIAIOSFODNN7EXAMPLE" },
    });
    const stored = getJob(job.id)!;
    expect(stored.status).toBe("secret-blocked");
    expect(stored.error ?? "").not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  test("clean A2A success → completed", () => {
    const job = newA2AJob();
    finalizeA2AJob(job.id, { text: "all good", artifacts: [], succeeded: true });
    expect(getJob(job.id)!.status).toBe("completed");
  });

  test("self-reported completion in A2A message → verification-required", () => {
    const job = newA2AJob();
    finalizeA2AJob(job.id, { text: "I've completed the task", artifacts: [], succeeded: true });
    expect(getJob(job.id)!.status).toBe("verification-required");
  });
});

describe("runCliJob with stub agents", () => {
  let dir: string;
  const originalCommands = new Map<AgentName, string>();

  beforeEach(() => {
    clearJobs();
    dir = mkdtempSync(join(tmpdir(), "handoff-runner-"));
  });
  afterEach(() => {
    for (const [name, command] of originalCommands) setCommand(name, command);
    originalCommands.clear();
    rmSync(dir, { recursive: true, force: true });
  });

  function setCommand(name: AgentName, command: string) {
    (getAdapter(name) as { command: string }).command = command;
  }

  /** Point an adapter at a stub by absolute path, so a real agent CLI can never be started. */
  function stub(name: AgentName, body: string) {
    const path = join(dir, `stub-${name}`);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    if (!originalCommands.has(name)) originalCommands.set(name, getAdapter(name).command);
    setCommand(name, path);
    expect(getAdapter(name).command).toBe(path);
  }

  async function waitFor(condition: () => boolean, what: string) {
    const deadline = Date.now() + 10_000;
    while (!condition()) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf-8" });

  function makeRepo(files: Record<string, string>): string {
    const repo = join(dir, "repo");
    mkdirSync(repo);
    git(repo, "init", "-q");
    for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    return repo;
  }

  for (const [agent, capture] of [
    ["claude", 'printf %s "$2"'],
    ["codex", "cat"],
  ] as const) {
    test(`${agent} receives the handoff context and DoD descriptions`, async () => {
      stub(agent, capture);
      const { jobId } = JSON.parse((await handleHandoffTask({
        agent,
        prompt: "continue",
        workingDirectory: dir,
        contextPayload: serializeContext(createHandoffContext({
          decisions: [{ description: "Use HMAC for signing", decidedAt: "2026-01-01T00:00:00Z" }],
        })),
        dodCriteria: [{ id: "tests_pass", description: "Every test passes" }],
      })).content[0].text);
      await waitFor(() => getJob(jobId)!.completedAt !== undefined, "job to finish");
      const received = getJob(jobId)!.stdout!;
      expect(received.startsWith("continue")).toBe(true);
      expect(received).toContain("Use HMAC for signing");
      expect(received).toContain("Every test passes");
    });

    test(`${agent} receives a plain prompt byte-for-byte`, async () => {
      const out = join(dir, "received");
      stub(agent, `${capture} > '${out}'`);
      const prompt = "  it's \"quoted\" $HOME `x` \\n \t\u00e9\n\n";
      await runCliJob(createJob({ transport: "cli", agent, prompt, workingDirectory: dir }));
      expect(readFileSync(out, "utf-8")).toBe(prompt);
    });
  }

  const openCodeEvent = (type: string, data: object) => JSON.stringify({ type, timestamp: 1, sessionID: "ses_1", ...data });

  test("an opencode job stores the reply text, not the events", async () => {
    writeFileSync(join(dir, "events"), [
      openCodeEvent("step_start", { part: { messageID: "msg_1", type: "step-start" } }),
      openCodeEvent("text", { part: { messageID: "msg_1", type: "text", text: "All fixed." } }),
    ].join("\n") + "\n");
    stub("opencode", `cat '${join(dir, "events")}'`);
    const job = createJob({ transport: "cli", agent: "opencode", prompt: "x", workingDirectory: dir });
    await runCliJob(job);
    expect(getJob(job.id)!.status).toBe("completed");
    expect(getJob(job.id)!.stdout).toBe("All fixed.");
  });

  test("an opencode error event fails the job even with exit code 0", async () => {
    writeFileSync(join(dir, "events"), openCodeEvent("error", { error: { type: "unknown", message: "no such model" } }) + "\n");
    stub("opencode", `cat '${join(dir, "events")}'`);
    const job = createJob({ transport: "cli", agent: "opencode", prompt: "x", workingDirectory: dir });
    await runCliJob(job);
    expect(getJob(job.id)!.status).toBe("failed");
    expect(getJob(job.id)!.error).toBe("no such model");
  });

  test("a secret in a reported error is blocked and redacted", () => {
    const job = createJob({ transport: "cli", agent: "opencode", prompt: "x" });
    finalizeCliJob(job.id, { exitCode: 1, parsed: { text: "", error: "bad key AKIAIOSFODNN7EXAMPLE" } });
    expect(getJob(job.id)!.status).toBe("secret-blocked");
    expect(getJob(job.id)!.error).not.toContain("AKIAIOSFODNN7EXAMPLE");
  });

  test("an agent that reads stdin to EOF completes", async () => {
    stub("claude", "cat >/dev/null; echo ok");
    const job = createJob({ transport: "cli", agent: "claude", prompt: "x", workingDirectory: dir, timeoutMs: 3000 });
    await runCliJob(job);
    expect(getJob(job.id)!.status).toBe("completed");
  });

  test("an agent that exits without reading a large stdin prompt does not crash the server", async () => {
    stub("codex", "exec 0<&-; echo bye; exit 4");
    const job = createJob({ transport: "cli", agent: "codex", prompt: "x".repeat(2_000_000), workingDirectory: dir });
    await runCliJob(job);
    expect(getJob(job.id)!.status).toBe("failed");
    expect(getJob(job.id)!.exitCode).toBe(4);
  });

  test("cancelling a running job leaves it cancelled after the process exits", async () => {
    const started = join(dir, "started");
    stub("claude", `touch '${started}'; exec sleep 30`);
    const job = createJob({ transport: "cli", agent: "claude", prompt: "x", workingDirectory: dir });
    const run = runCliJob(job);
    await waitFor(() => existsSync(started), "stub to start");
    expect(await cancelJob(job.id)).toBe(true);
    const cancelledAt = getJob(job.id)!.completedAt;
    await run;
    expect(getJob(job.id)!.status).toBe("cancelled");
    expect(getJob(job.id)!.completedAt).toBe(cancelledAt);
  });

  test("a job cancelled before its process starts never starts it", async () => {
    const started = join(dir, "started");
    stub("claude", `touch '${started}'`);
    const job = createJob({ transport: "cli", agent: "claude", prompt: "x", workingDirectory: dir });
    const run = runCliJob(job);
    await cancelJob(job.id);
    await run;
    expect(getJob(job.id)!.status).toBe("cancelled");
    expect(existsSync(started)).toBe(false);
  });

  test("filesChanged lists exactly what the agent changed", async () => {
    const repo = makeRepo({
      ".gitignore": "ignored.txt\n", "clean.txt": "a\n", "dirty.txt": "a\n", "dirty2.txt": "a\n",
      "gone.txt": "a\n", "committed.txt": "a\n",
    });
    writeFileSync(join(repo, "dirty.txt"), "user edit\n");
    writeFileSync(join(repo, "dirty2.txt"), "user edit\n");
    writeFileSync(join(repo, "untracked.txt"), "user file\n");
    writeFileSync(join(repo, "untracked2.txt"), "user file\n");
    const statusBefore = git(repo, "status", "--porcelain");
    stub("claude", [
      "echo b > clean.txt", "echo new > created.txt", "echo b >> dirty2.txt", "echo b >> untracked2.txt",
      "rm gone.txt", "echo i > ignored.txt", "mkdir sub", "echo n > 'sub/na\u00efve file.txt'",
      "echo b > committed.txt", "git add committed.txt",
      "git -c user.name=t -c user.email=t@example.com commit -qm agent committed.txt",
    ].join("\n"));
    const job = createJob({ transport: "cli", agent: "claude", prompt: "x", workingDirectory: repo });
    await runCliJob(job);
    const { filesChanged, diffSummary, status } = getJob(job.id)!;
    expect(status).toBe("completed");
    expect([...filesChanged!].sort()).toEqual([
      "clean.txt", "committed.txt", "created.txt", "dirty2.txt", "gone.txt", "sub/na\u00efve file.txt", "untracked2.txt",
    ]);
    expect(diffSummary).toContain("created.txt");
    expect(diffSummary).toContain("7 files changed");
    expect(diffSummary).not.toContain(" dirty.txt");
    // The user's index and dirty state are not disturbed by the measurement.
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("");
    expect(statusBefore).toContain("?? untracked.txt");
    expect(git(repo, "status", "--porcelain")).toContain("?? untracked.txt");
  });

  test("an agent that changes nothing in a dirty repo reports no files", async () => {
    const repo = makeRepo({ "dirty.txt": "a\n" });
    writeFileSync(join(repo, "dirty.txt"), "user edit\n");
    writeFileSync(join(repo, "untracked.txt"), "user file\n");
    stub("claude", "true");
    const job = createJob({ transport: "cli", agent: "claude", prompt: "x", workingDirectory: repo });
    await runCliJob(job);
    expect(getJob(job.id)!.filesChanged).toEqual([]);
    expect(getJob(job.id)!.diffSummary).toBe("");
  });

  test("filesChanged includes files outside a sparse checkout, but not the files it leaves out", async () => {
    const repo = makeRepo({ "top.txt": "a\n" });
    mkdirSync(join(repo, "in"));
    mkdirSync(join(repo, "out"));
    writeFileSync(join(repo, "in", "a.txt"), "a\n");
    writeFileSync(join(repo, "out", "a.txt"), "a\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "dirs");
    git(repo, "sparse-checkout", "set", "in");
    expect(existsSync(join(repo, "out", "a.txt"))).toBe(false);
    stub("claude", "mkdir -p out; echo n > out/new.txt; echo n > in/new.txt");
    const job = createJob({ transport: "cli", agent: "claude", prompt: "x", workingDirectory: repo });
    await runCliJob(job);
    expect([...getJob(job.id)!.filesChanged!].sort()).toEqual(["in/new.txt", "out/new.txt"]);
  });
});

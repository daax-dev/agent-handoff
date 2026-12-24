// smoke-pack.sh must leave no process and no file behind, however it ends.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dirname, "smoke-pack.sh");
const TIMEOUT_MS = 300_000;

describe("smoke-pack.sh cleans up", () => {
  let dir: string;
  let scratchParent: string;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "agent-handoff-cleanup-")));
    scratchParent = join(dir, "tmp");
    mkdirSync(scratchParent);
    mkdirSync(join(dir, "bin"));
  });

  afterEach(() => {
    for (const { pid } of processes()) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  });

  /** Processes started from this run's scratch directory. */
  function processes(): { pid: number; command: string }[] {
    const { stdout } = Bun.spawnSync(["ps", "-axww", "-o", "pid=,command="]);
    return stdout
      .toString()
      .split("\n")
      .filter((line) => line.includes(scratchParent))
      .map((line) => ({ pid: parseInt(line, 10), command: line.trim() }));
  }

  /** Runs the script; once its output contains `marker`, calls `then`. */
  async function run(marker: string, then: (proc: Bun.Subprocess) => void) {
    const proc = Bun.spawn(["bash", SCRIPT], {
      env: { ...process.env, TMPDIR: scratchParent, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = new Response(proc.stderr).text();
    let output = "";
    let seen = false;
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      output += decoder.decode(chunk, { stream: true });
      if (!seen && output.includes(marker)) {
        seen = true;
        then(proc);
      }
    }
    const exitCode = await proc.exited;
    if (!seen) throw new Error(`"${marker}" not printed:\n${output}\n${await stderr}`);
    return { exitCode, stderr: await stderr };
  }

  function expectNothingLeft(): void {
    expect(processes()).toEqual([]);
    expect(readdirSync(scratchParent)).toEqual([]);
  }

  const SERVER_UP = "GET /api/change-sets is 200";
  const MCP_UP = "MCP: serverInfo.version";

  test.each([
    ["SIGINT", 130, SERVER_UP, "agent-handoff-server"],
    ["SIGTERM", 143, MCP_UP, "agent-handoff-mcp"],
    ["SIGHUP", 129, MCP_UP, "agent-handoff-mcp"],
  ] as const)(
    "after %s",
    async (signal, code, marker, running) => {
      let before = "";
      const { exitCode } = await run(marker, (proc) => {
        before = processes().map((p) => p.command).join("\n");
        proc.kill(signal);
      });
      expect(before).toContain("agent-handoff-server");
      expect(before).toContain(running);
      expect(exitCode).toBe(code);
      expectNothingLeft();
    },
    TIMEOUT_MS
  );

  test(
    "after a failed check",
    async () => {
      // A curl that reports the wrong status for the POST made once the server is up.
      const curl = Bun.which("curl")!;
      const shim = join(dir, "bin", "curl");
      writeFileSync(shim, `#!/bin/sh\ncase "$*" in *quick-create*) printf 500; exit 0;; esac\nexec "${curl}" "$@"\n`);
      chmodSync(shim, 0o755);

      const { exitCode, stderr } = await run(SERVER_UP, () => {});
      expect(stderr).toContain("returned 500, expected 201");
      expect(exitCode).toBe(1);
      expectNothingLeft();
    },
    TIMEOUT_MS
  );
});

import { execFileSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { describe, test, expect, beforeAll, afterAll } from "./test-compat.js";
import { ClaudeAdapter } from "../src/cli/claude.js";
import { CodexAdapter } from "../src/cli/codex.js";
import { OpenCodeAdapter } from "../src/cli/opencode.js";
import type { BaseAdapter } from "../src/cli/base-adapter.js";
import { isTmuxAvailable, spawnInTmux } from "../src/cli/tmux-spawner.js";

// These tests need tmux and fail, rather than skip, when it is missing. They may
// be run from inside a tmux session, so every call must name the private socket:
// changing process.env is not enough, because Bun starts child processes with the
// environment it was itself started with.
const ENV_KEYS = ["TMUX", "TMUX_PANE", "TMUX_TMPDIR", "TMPDIR", "SHELL", "PATH"] as const;
const savedEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
let dir: string;
let socket: string;

/** Run tmux on the private server, never on the one the tests run in. */
function privateTmux(...args: string[]) {
  execFileSync("tmux", ["-S", socket, ...args], { stdio: "pipe", env: { ...process.env } });
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "htmux-"));
  socket = join(dir, "socket");
  delete process.env.TMUX_PANE;
  process.env.TMUX = `${socket},0,0`; // spawnInTmux takes the socket from here
  process.env.TMUX_TMPDIR = dir;
  process.env.TMPDIR = dir;
  process.env.SHELL = "/bin/sh";
  privateTmux("-f", "/dev/null", "new-session", "-d", "-s", "test", "-x", "200", "-y", "50");
});

afterAll(() => {
  try { privateTmux("kill-server"); } catch {}
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(dir, { recursive: true, force: true });
});

/** Adapter whose command is a stub at an absolute path, so PATH is never consulted. */
function stubAdapter(adapter: BaseAdapter, name: string, body: string): BaseAdapter {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  (adapter as { command: string }).command = path;
  return adapter;
}

const options = () => ({ workingDirectory: dir, timeoutMs: 15_000 });

describe("tmux-spawner", () => {
  test("sees the private tmux server", async () => {
    expect(await isTmuxAvailable()).toBe(true);
  });

  test("reports exit code 0 as 0", async () => {
    const result = await spawnInTmux(stubAdapter(new ClaudeAdapter(), "ok", "echo fine; exit 0"), "x", options());
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("fine");
  }, 20_000);

  test("reports exit code 3 as 3", async () => {
    const result = await spawnInTmux(stubAdapter(new ClaudeAdapter(), "three", "exit 3"), "x", options());
    expect(result.exitCode).toBe(3);
  }, 20_000);

  test("reports an unparsable exit file as a failure", async () => {
    const pending = spawnInTmux(stubAdapter(new ClaudeAdapter(), "slow", "sleep 8"), "x", options());
    const workDir = () => readdirSync(dir).find((entry) => entry.startsWith("daax-tmux-"));
    for (let i = 0; i < 100 && !workDir(); i++) await new Promise((r) => setTimeout(r, 20));
    writeFileSync(join(dir, workDir()!, "exit"), "garbage\n");
    expect((await pending).exitCode).not.toBe(0);
  }, 20_000);

  // Longer than a terminal input line and than one tmux message, with characters
  // that an interactive shell would otherwise interpret.
  const prompt = `  it's $HOME \`x\` \\n !!\t"q"\n\n${"long line ".repeat(3000)}\n`;

  test("delivers an argv prompt byte-for-byte", async () => {
    const out = join(dir, "argv-received");
    const result = await spawnInTmux(stubAdapter(new ClaudeAdapter(), "argv", `printf %s "$2" > '${out}'`), prompt, options());
    expect(result.exitCode).toBe(0);
    expect(readFileSync(out, "utf-8")).toBe(prompt);
  }, 20_000);

  test("delivers a codex stdin prompt byte-for-byte and cleans up", async () => {
    const out = join(dir, "stdin-received");
    const result = await spawnInTmux(stubAdapter(new CodexAdapter(), "stdin", `cat > '${out}'`), prompt, options());
    expect(result.exitCode).toBe(0);
    expect(existsSync(out) && readFileSync(out, "utf-8")).toBe(prompt);
    expect(readdirSync(dir).filter((entry) => entry.startsWith("daax-"))).toEqual([]);
  }, 20_000);

  test("captures an opencode event wider than the pane as one line", async () => {
    const text = "word ".repeat(200).trim();
    writeFileSync(join(dir, "events"), JSON.stringify({ type: "text", sessionID: "s", part: { messageID: "m", text } }) + "\n");
    const adapter = stubAdapter(new OpenCodeAdapter(), "events-stub", `cat '${join(dir, "events")}'`);
    const result = await spawnInTmux(adapter, "x", options());
    expect(adapter.parseOutput(result.stdout)).toEqual({ text });
  }, 20_000);

  test("starts the output on its own line when the shell prompt appears late", async () => {
    // A shell that shows its prompt only after the command has been typed
    const shell = join(dir, "late-shell");
    writeFileSync(shell, "#!/bin/sh\nread -r line\nprintf 'prompt> '\neval \"$line\"\nsleep 5\n");
    chmodSync(shell, 0o755);
    privateTmux("set-option", "-g", "default-shell", shell);
    try {
      const result = await spawnInTmux(stubAdapter(new ClaudeAdapter(), "late", "echo first"), "x", options());
      expect(result.stdout.split("\n")).toContain("first");
    } finally {
      privateTmux("set-option", "-g", "default-shell", "/bin/sh");
    }
  }, 20_000);

  // CI installs tcsh; macOS includes it.
  const tcsh = ["/bin/tcsh", "/usr/bin/tcsh"].find((path) => existsSync(path));
  (tcsh ? test : test.skip)("runs in a pane whose shell is not a POSIX shell", async () => {
    privateTmux("set-option", "-g", "default-shell", tcsh!);
    try {
      const runs = join(dir, "tcsh-runs");
      const result = await spawnInTmux(stubAdapter(new ClaudeAdapter(), "tcsh", `echo run >> '${runs}'; exit 3`), "x", options());
      expect(result.exitCode).toBe(3);
      expect(readFileSync(runs, "utf-8")).toBe("run\n");
    } finally {
      privateTmux("set-option", "-g", "default-shell", "/bin/sh");
    }
  }, 20_000);

  test("names the socket from TMUX on every call", async () => {
    const bin = join(dir, "bin");
    const log = join(dir, "tmux-calls");
    mkdirSync(bin);
    // Records its arguments, and plays the pane by running what is typed into it.
    writeFileSync(join(bin, "tmux"), [
      "#!/bin/sh",
      `echo "$TMUX $*" >> '${log}'`,
      'case "$3" in new-window) echo %1 ;; send-keys) eval "$6" ;; esac',
    ].join("\n") + "\n");
    chmodSync(join(bin, "tmux"), 0o755);
    const saved = { TMUX: process.env.TMUX, PATH: process.env.PATH };
    process.env.TMUX = "/nonexistent/other,1,2";
    process.env.PATH = `${bin}:${saved.PATH}`;
    try {
      expect(await isTmuxAvailable()).toBe(true);
      await spawnInTmux(stubAdapter(new ClaudeAdapter(), "named", "exit 0"), "x", options());
    } finally {
      Object.assign(process.env, saved);
    }
    const calls = readFileSync(log, "utf-8").trim().split("\n");
    expect(calls.map((call) => call.split(" ")[3])).toEqual(["list-sessions", "new-window", "send-keys", "capture-pane"]);
    for (const call of calls) {
      expect(call.startsWith("/nonexistent/other,1,2 -S /nonexistent/other ")).toBe(true);
    }
  }, 20_000);
});

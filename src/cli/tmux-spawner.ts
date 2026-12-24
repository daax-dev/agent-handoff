import { tmpdir } from "os";
import { join } from "path";
import { execFile } from "child_process";
import { promisify } from "util";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import type { AgentName, SpawnResult, SpawnOptions } from "../types.js";
import type { BaseAdapter } from "./base-adapter.js";

const execFileAsync = promisify(execFile);

/**
 * Run a tmux command on the server this process belongs to. The socket and the
 * environment are passed explicitly: some runtimes give a child process the
 * environment they started with, so a changed TMUX would silently be ignored.
 */
async function tmux(args: string[], cwd?: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const socket = process.env.TMUX?.split(",")[0]; // "<socket>,<pid>,<session>"
  try {
    const { stdout, stderr } = await execFileAsync("tmux", socket ? ["-S", socket, ...args] : args, {
      cwd: cwd ?? process.cwd(),
      env: { ...process.env },
      encoding: "utf-8",
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string };
    return {
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
}

export async function isTmuxAvailable(): Promise<boolean> {
  const result = await tmux(["list-sessions"]);
  return result.exitCode === 0;
}

export async function spawnInTmux(
  adapter: BaseAdapter,
  prompt: string,
  options?: SpawnOptions,
): Promise<SpawnResult & { paneId: string }> {
  const cwd = options?.workingDirectory ?? process.cwd();
  const windowName = `daax-${adapter.name}`;
  const args = adapter.buildArgs(prompt, options);
  const fullCommand = [adapter.command, ...args].map(shellEscape).join(" ");

  // Private directory (0700, random name) for the command, its stdin and its exit code
  const workDir = mkdtempSync(join(tmpdir(), "daax-tmux-"));
  try {
    return await runInPane(adapter, prompt, fullCommand, windowName, cwd, workDir, options?.timeoutMs ?? 300_000);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

async function runInPane(
  adapter: BaseAdapter,
  prompt: string,
  fullCommand: string,
  windowName: string,
  cwd: string,
  workDir: string,
  timeoutMs: number,
): Promise<SpawnResult & { paneId: string }> {
  const exitCodeFile = join(workDir, "exit");
  const scriptFile = join(workDir, "run.sh");

  // Codex reads the prompt from stdin
  let stdin = "";
  if (adapter.name === "codex") {
    const promptFile = join(workDir, "prompt");
    writeFileSync(promptFile, prompt);
    stdin = ` < ${shellEscape(promptFile)}`;
  }
  // The leading newline separates the output from a shell prompt that appears late.
  // The exit code is moved into place so that it is never read half-written. The
  // script itself always succeeds: see the fallback below.
  const partialFile = `${exitCodeFile}.partial`;
  writeFileSync(
    scriptFile,
    `echo\n${fullCommand}${stdin}\necho $? > ${shellEscape(partialFile)} && mv -f ${shellEscape(partialFile)} ${shellEscape(exitCodeFile)}\n:\n`,
  );

  // Create new tmux window and get pane ID
  const paneResult = await tmux(["new-window", "-n", windowName, "-P", "-F", "#{pane_id}", "-d"], cwd);
  const paneId = paneResult.stdout.trim();

  if (!paneId) {
    throw new Error("Failed to create tmux window");
  }

  // Typing the command itself would truncate a long prompt and let the shell
  // interpret its tabs and newlines. Sourcing keeps the pane's own aliases and PATH.
  // A shell that is not a POSIX shell cannot source it, and runs it with sh.
  const script = shellEscape(scriptFile);
  await tmux(["send-keys", "-t", paneId, `. ${script} || /bin/sh ${script}`, "Enter"], cwd);

  // Poll until the exit code file appears (command finished)
  const startTime = Date.now();

  while (true) {
    await new Promise((resolve) => setTimeout(resolve, 1000));

    if (existsSync(exitCodeFile)) {
      break;
    }

    if (Date.now() - startTime > timeoutMs) {
      // Kill the pane on timeout
      await tmux(["kill-pane", "-t", paneId], cwd);
      throw new Error("timed_out");
    }
  }

  // Anything but a plain number means the outcome is unknown, which is not success
  const exitCodeStr = readFileSync(exitCodeFile, "utf-8").trim();
  const exitCode = /^\d+$/.test(exitCodeStr) ? parseInt(exitCodeStr, 10) : 1;

  // Capture pane output; -J joins lines that were wrapped at the width of the pane
  const captureResult = await tmux(["capture-pane", "-t", paneId, "-p", "-J", "-S", "-"], cwd);
  const stdout = captureResult.stdout;

  return {
    stdout: stdout.trim(),
    stderr: "",
    exitCode,
    pid: 0, // tmux doesn't expose PID directly
    paneId,
  };
}

function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

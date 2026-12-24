import { spawn } from "node:child_process";

const MAX_OUTPUT_BYTES = 50 * 1024; // 50 KB

export interface CommandResult {
  exitCode: number;
  output: string;
}

/**
 * Runs a shell command in a process group of its own. The whole group is killed at the
 * time limit, and also when the command itself ends, so nothing it started stays behind.
 */
export function runCommand(command: string, cwd: string, timeoutSeconds: number): Promise<CommandResult> {
  return new Promise((done) => {
    const proc = spawn("/bin/sh", ["-c", command], {
      cwd,
      env: process.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const chunks: Buffer[] = [];
    let size = 0;
    const collect = (chunk: Buffer) => {
      if (size <= MAX_OUTPUT_BYTES) chunks.push(chunk);
      size += chunk.length;
    };
    proc.stdout.on("data", collect);
    proc.stderr.on("data", collect);

    const killGroup = () => {
      try {
        process.kill(-proc.pid!, "SIGKILL");
      } catch {
        // Already gone.
      }
    };
    let timedOut = false;
    const limit = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutSeconds * 1000);

    let finished = false;
    const finish = (exitCode: number, note = "") => {
      if (finished) return;
      finished = true;
      clearTimeout(limit);
      proc.stdout.destroy();
      proc.stderr.destroy();
      const all = Buffer.concat(chunks);
      const text =
        size > MAX_OUTPUT_BYTES ? all.subarray(0, MAX_OUTPUT_BYTES).toString("utf-8") + "\n[truncated]" : all.toString("utf-8");
      done({ exitCode, output: text + note });
    };

    proc.on("error", (e) => finish(1, e.message));
    proc.on("exit", (code) => {
      killGroup();
      const result = (): void =>
        timedOut ? finish(code || 1, `\n[stopped after ${timeoutSeconds} s]`) : finish(code ?? 1);
      proc.on("close", result);
      // A process that left the group can hold the output open; do not wait for it.
      setTimeout(result, 1000);
    });
  });
}

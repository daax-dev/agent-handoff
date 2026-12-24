import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Keeps tests from starting a real agent CLI. fake-agents/ goes first on PATH; its
 * programs record the call, and teardown() then fails the run.
 *
 * Bun: agent-guard.preload.ts. Vitest: setup() and teardown() as globalSetup.
 *
 * Under Bun, a child started without `env` gets the PATH Bun itself started with, which
 * setup() cannot change. The package scripts therefore also set PATH.
 */
export const FAKE_AGENTS_DIR = join(dirname(fileURLToPath(import.meta.url)), "fake-agents");
const LOG = join(FAKE_AGENTS_DIR, "calls.log");

export function setup(): void {
  rmSync(LOG, { force: true });
  process.env.PATH = [FAKE_AGENTS_DIR, process.env.PATH].join(delimiter);
}

/** Agents are started without waiting for them, so a fake may not have written its line yet. */
async function waitForFakes(): Promise<void> {
  for (;;) {
    const { status, stdout } = spawnSync("ps", ["-axww", "-o", "command="], { encoding: "utf-8" });
    if (status !== 0) {
      // No ps here, e.g. in a sandbox. A call logged after this wait is reported by the
      // check after the next test file.
      await new Promise((r) => setTimeout(r, 300));
      return;
    }
    if (!stdout.split("\n").some((line) => line.startsWith(`/bin/sh ${FAKE_AGENTS_DIR}/`))) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Returns the recorded calls and forgets them. */
export async function takeAgentCalls(): Promise<string[]> {
  await waitForFakes();
  if (!existsSync(LOG)) return [];
  const calls = readFileSync(LOG, "utf-8").trimEnd().split("\n");
  rmSync(LOG);
  return calls;
}

export async function teardown(): Promise<void> {
  const calls = await takeAgentCalls();
  if (calls.length > 0) throw new Error(`Tests tried to start a real agent:\n${calls.join("\n")}`);
}

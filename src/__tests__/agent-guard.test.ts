import { describe, expect, test } from "bun:test";
import { delimiter } from "node:path";
import { FAKE_AGENTS_DIR, takeAgentCalls, teardown } from "./agent-guard.js";

const AGENTS = [["claude"], ["codex"], ["gemini"], ["opencode"], ["copilot"], ["cursor"], ["gh", "copilot"]];

describe("agent guard", () => {
  // Checked first: the tests below must never reach a real program.
  test.each(AGENTS)("%s resolves to the fake", (name) => {
    expect(Bun.which(name, { PATH: process.env.PATH })).toBe(`${FAKE_AGENTS_DIR}/${name}`);
  });

  test("starting an agent is recorded and fails teardown", async () => {
    const env = { ...process.env, PATH: [FAKE_AGENTS_DIR, process.env.PATH].join(delimiter) };
    for (const command of AGENTS) Bun.spawn([...command, "guard-check"], { env, stderr: "ignore" });
    const calls = await takeAgentCalls();
    expect(calls.sort()).toEqual(AGENTS.map((c) => [...c, "guard-check"].join(" ")).sort());

    Bun.spawn(["claude", "guard-check"], { env, stderr: "ignore" });
    await expect(teardown()).rejects.toThrow("claude guard-check");
    await teardown(); // reported once
  });

  test("other gh commands are passed on", async () => {
    Bun.spawnSync(["gh", "--version"], { env: process.env });
    expect(await takeAgentCalls()).toEqual([]);
  });
});

import { describe, test, expect } from "./test-compat.js";
import { ClaudeAdapter } from "../src/cli/claude.js";
import { CodexAdapter } from "../src/cli/codex.js";
import { GeminiAdapter } from "../src/cli/gemini.js";
import { CopilotAdapter } from "../src/cli/copilot.js";
import { OpenCodeAdapter } from "../src/cli/opencode.js";
import { getAdapter, listCliAgents } from "../src/cli/registry.js";

describe("CLI Adapters", () => {
  describe("ClaudeAdapter", () => {
    const adapter = new ClaudeAdapter();

    test("has correct name and command", () => {
      expect(adapter.name).toBe("claude");
      expect(adapter.command).toBe("claude");
    });

    test("builds args without model", () => {
      const args = adapter.buildArgs("refactor auth");
      expect(args).toEqual(["-p", "refactor auth", "--output-format", "json"]);
    });

    test("builds args with model", () => {
      const args = adapter.buildArgs("refactor auth", { model: "opus" });
      expect(args).toEqual(["-p", "refactor auth", "--output-format", "json", "--model", "opus"]);
    });

    test("parseOutput handles valid JSON", () => {
      const result = adapter.parseOutput('{"result": "done"}');
      expect(result.text).toBe("done");
      expect(result.structured).toEqual({ result: "done" });
    });

    test("parseOutput handles invalid JSON", () => {
      const result = adapter.parseOutput("plain text output");
      expect(result.text).toBe("plain text output");
      expect(result.structured).toBeUndefined();
    });
  });

  describe("CodexAdapter", () => {
    const adapter = new CodexAdapter();

    test("has correct name and command", () => {
      expect(adapter.name).toBe("codex");
      expect(adapter.command).toBe("codex");
    });

    test("builds args", () => {
      const args = adapter.buildArgs("refactor auth");
      expect(args).toEqual(["exec", "--json"]);
    });

    test("builds args with model", () => {
      const args = adapter.buildArgs("refactor auth", { model: "gpt-5.5" });
      expect(args).toEqual(["exec", "--json", "-c", 'model="gpt-5.5"']);
    });

    test("parseOutput handles JSONL (last line)", () => {
      const result = adapter.parseOutput('{"type":"log"}\n{"message":"done"}');
      expect(result.text).toBe("done");
    });

    test("parseOutput handles invalid output", () => {
      const result = adapter.parseOutput("not json");
      expect(result.text).toBe("not json");
    });
  });

  describe("GeminiAdapter", () => {
    const adapter = new GeminiAdapter();

    test("has correct name and command", () => {
      expect(adapter.name).toBe("gemini");
      expect(adapter.command).toBe("gemini");
    });

    test("builds args", () => {
      expect(adapter.buildArgs("test")).toEqual(["-p", "test", "--output-format", "json"]);
    });

    test("parseOutput handles JSON with response field", () => {
      const result = adapter.parseOutput('{"response": "hello"}');
      expect(result.text).toBe("hello");
    });
  });

  describe("CopilotAdapter", () => {
    const adapter = new CopilotAdapter();

    test("has correct name and command", () => {
      expect(adapter.name).toBe("copilot");
      expect(adapter.command).toBe("copilot");
    });

    test("builds args (text only, no json flag)", () => {
      expect(adapter.buildArgs("test")).toEqual(["-p", "test"]);
    });

    test("parseOutput returns raw text", () => {
      const result = adapter.parseOutput("raw output here");
      expect(result.text).toBe("raw output here");
      expect(result.structured).toBeUndefined();
    });
  });

  describe("OpenCodeAdapter", () => {
    const adapter = new OpenCodeAdapter();

    test("has correct name and command", () => {
      expect(adapter.name).toBe("opencode");
      expect(adapter.command).toBe("opencode");
    });

    test("builds args for `opencode run`", () => {
      expect(adapter.buildArgs("test")).toEqual(["run", "--format", "json", "test"]);
    });

    test("builds args with model", () => {
      expect(adapter.buildArgs("test", { model: "anthropic/opus" })).toEqual([
        "run", "--format", "json", "--model", "anthropic/opus", "test",
      ]);
    });

    test("ends flag parsing before a prompt that starts with a dash", () => {
      expect(adapter.buildArgs("--auto fix it")).toEqual([
        "run", "--format", "json", "--", "--auto fix it",
      ]);
    });

    // Events as printed by `opencode run --format json` in OpenCode v2.2.3
    // (packages/cli/src/run/noninteractive.ts).
    const event = (type: string, data: Record<string, unknown>) =>
      JSON.stringify({ type, timestamp: 1767225600000, sessionID: "ses_1", ...data });
    const part = (type: string, messageID: string, data: Record<string, unknown> = {}) => ({
      part: { id: `prt_${messageID}_${type}`, sessionID: "ses_1", messageID, type, ...data },
    });
    const time = { start: 1767225600000, end: 1767225600001 };
    const tokens = { input: 3, output: 5, reasoning: 0, cache: { read: 0, write: 0 } };
    const stream = [
      event("step_start", part("step-start", "msg_1")),
      event("text", part("text", "msg_1", { text: "Let me look at the file.", time })),
      event("tool_use", part("tool", "msg_1", {
        id: "call_1", tool: "read",
        state: { status: "completed", input: { path: "a.ts" }, output: "{\"type\":\"error\"}", title: "read", metadata: {}, time },
      })),
      event("step_finish", part("step-finish", "msg_1", { reason: "tool-calls", cost: 0.1, tokens })),
      event("step_start", part("step-start", "msg_2")),
      event("text", part("text", "msg_2", { text: "The bug is fixed:\n\n- \"a.ts\" now closes the file.", time })),
      event("text", part("text", "msg_2", { text: "Tests pass.", time })),
      event("step_finish", part("step-finish", "msg_2", { reason: "stop", cost: 0.1, tokens })),
    ];
    const reply = "The bug is fixed:\n\n- \"a.ts\" now closes the file.\nTests pass.";

    test("parseOutput returns the final reply of an event stream", () => {
      expect(adapter.parseOutput(stream.join("\n") + "\n")).toEqual({ text: reply });
    });

    test("parseOutput ignores a last line cut off after the reply", () => {
      expect(adapter.parseOutput(stream.join("\n").slice(0, -20))).toEqual({ text: reply });
    });

    test("parseOutput reports a reply that was cut off", () => {
      const parsed = adapter.parseOutput(stream.slice(0, 6).join("\n").slice(0, -20));
      expect(parsed.error).toContain("incomplete");
    });

    test("parseOutput reports an error event", () => {
      const parsed = adapter.parseOutput([
        ...stream.slice(0, 2),
        event("error", { error: { type: "provider.transport", message: "Provider request failed" } }),
      ].join("\n") + "\n");
      expect(parsed).toEqual({ text: "Let me look at the file.", error: "Provider request failed" });
    });

    test("parseOutput returns output that is not an event stream unchanged", () => {
      for (const output of ["plain text\noutput\n", "", "{\"result\": 1}", "null\n[1]"]) {
        expect(adapter.parseOutput(output)).toEqual({ text: output });
      }
    });
  });

  describe("Registry", () => {
    test("getAdapter returns correct adapter", () => {
      expect(getAdapter("claude").name).toBe("claude");
      expect(getAdapter("codex").name).toBe("codex");
    });

    test("getAdapter throws for unknown agent", () => {
      expect(() => getAdapter("unknown" as any)).toThrow("Unknown agent");
    });

    test("listCliAgents returns all 5 agents", () => {
      const agents = listCliAgents();
      expect(agents).toHaveLength(5);
      const names = agents.map((a) => a.name);
      expect(names).toContain("claude");
      expect(names).toContain("codex");
      expect(names).toContain("gemini");
      expect(names).toContain("copilot");
      expect(names).toContain("opencode");
      // Each agent has name, available (boolean), command (string)
      for (const agent of agents) {
        expect(typeof agent.available).toBe("boolean");
        expect(typeof agent.command).toBe("string");
      }
    });
  });
});

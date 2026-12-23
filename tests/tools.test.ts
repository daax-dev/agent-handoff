import { describe, test, expect, beforeEach, afterEach } from "./test-compat.js";
import { handleCheckStatus } from "../src/tools/check-status.js";
import { handleGetResult } from "../src/tools/get-result.js";
import { handleListAgents } from "../src/tools/list-agents.js";
import { handleCancelTask } from "../src/tools/cancel-task.js";
import { handleHandoffTask } from "../src/tools/handoff-task.js";
import { handlePullTask } from "../src/tools/pull-task.js";
import { handleRegisterWorker } from "../src/tools/register-worker.js";
import { handleSubmitResult } from "../src/tools/submit-result.js";
import { createHandoffContext, serializeContext } from "../src/handoff-context.js";
import { createJob, getJob, updateJob, clearJobs } from "../src/job-store.js";
import { clearQueue } from "../src/pool/job-queue.js";
import { clearWorkers } from "../src/pool/worker-registry.js";
import { clearRegisteredAgents } from "../src/a2a/agent-card.js";

describe("Tool Handlers", () => {
  beforeEach(() => {
    clearJobs();
    clearQueue();
    clearWorkers();
    clearRegisteredAgents();
  });

  describe("check_status", () => {
    test("returns status for existing job", async () => {
      const job = createJob({ transport: "cli", agent: "claude", prompt: "test" });
      const result = await handleCheckStatus({ jobId: job.id });
      const data = JSON.parse(result.content[0].text);
      expect(data.jobId).toBe(job.id);
      expect(data.status).toBe("queued");
      expect(data.transport).toBe("cli");
    });

    test("throws for missing job", async () => {
      await expect(handleCheckStatus({ jobId: "hnd_missing12345" })).rejects.toThrow("Job not found");
    });
  });

  describe("get_result", () => {
    test("returns in-progress message for queued job", async () => {
      const job = createJob({ transport: "cli", agent: "claude", prompt: "test" });
      const result = await handleGetResult({ jobId: job.id });
      const data = JSON.parse(result.content[0].text);
      expect(data.status).toBe("queued");
      expect(data.message).toContain("still in progress");
    });

    test("returns full result for completed CLI job", async () => {
      const job = createJob({ transport: "cli", agent: "claude", prompt: "test" });
      updateJob(job.id, {
        status: "completed",
        exitCode: 0,
        stdout: "done",
        stderr: "",
        filesChanged: ["src/auth.ts"],
        diffSummary: "1 file changed",
      });
      const result = await handleGetResult({ jobId: job.id });
      const data = JSON.parse(result.content[0].text);
      expect(data.status).toBe("completed");
      expect(data.exitCode).toBe(0);
      expect(data.stdout).toBe("done");
      expect(data.filesChanged).toEqual(["src/auth.ts"]);
    });

    test("returns artifacts for completed A2A job", async () => {
      const job = createJob({ transport: "a2a", agentUrl: "https://example.com", prompt: "research" });
      updateJob(job.id, {
        status: "completed",
        stdout: "research results",
        artifacts: [{ name: "report", text: "findings..." }],
      });
      const result = await handleGetResult({ jobId: job.id });
      const data = JSON.parse(result.content[0].text);
      expect(data.artifacts).toHaveLength(1);
      expect(data.artifacts[0].name).toBe("report");
    });

    test("throws for missing job", async () => {
      await expect(handleGetResult({ jobId: "hnd_nope12345ab" })).rejects.toThrow("Job not found");
    });
  });

  describe("list_agents", () => {
    // Look for tmux on a socket that does not exist, never on the server the tests run in.
    const savedTmux = process.env.TMUX;
    beforeEach(() => {
      process.env.TMUX = "/nonexistent/tmux,0,0";
    });
    afterEach(() => {
      if (savedTmux === undefined) delete process.env.TMUX;
      else process.env.TMUX = savedTmux;
    });

    test("returns cli and a2a arrays", async () => {
      const result = await handleListAgents();
      const data = JSON.parse(result.content[0].text);
      expect(Array.isArray(data.cli)).toBe(true);
      expect(Array.isArray(data.a2a)).toBe(true);
      expect(data.cli.length).toBe(5);
      expect(data.tmuxAvailable).toBe(false);
      // Each CLI agent has name, available, command
      for (const agent of data.cli) {
        expect(agent).toHaveProperty("name");
        expect(agent).toHaveProperty("available");
        expect(agent).toHaveProperty("command");
      }
    });
  });

  describe("cancel_task", () => {
    test("throws for missing job", async () => {
      await expect(handleCancelTask({ jobId: "hnd_gone12345ab" })).rejects.toThrow("Job not found");
    });

    test("cannot cancel completed job", async () => {
      const job = createJob({ transport: "cli", agent: "claude", prompt: "done" });
      updateJob(job.id, { status: "completed" });
      const result = await handleCancelTask({ jobId: job.id });
      const data = JSON.parse(result.content[0].text);
      expect(data.success).toBe(false);
      expect(data.message).toContain("Cannot cancel");
    });

    test("cancels queued job", async () => {
      const job = createJob({ transport: "cli", agent: "claude", prompt: "cancel me" });
      const result = await handleCancelTask({ jobId: job.id });
      const data = JSON.parse(result.content[0].text);
      expect(data.success).toBe(true);
      expect(data.status).toBe("cancelled");
    });
  });

  describe("handoff_task context and Definition of Done", () => {
    const savedCapabilities = process.env.RECEIVER_CAPABILITIES;
    const context = createHandoffContext({
      decisions: [{ description: "Use HMAC for signing", decidedAt: "2026-01-01T00:00:00Z" }],
    });
    const dodCriteria = [
      { id: "tests_pass", description: "Every test passes" },
      { id: "docs", description: "Docs are updated", required: false },
    ];
    // A pool job never spawns an agent; agentUrl avoids needing a CLI on PATH.
    const poolTask = { pool: true, agentUrl: "https://agent.example/a2a" };

    beforeEach(() => {
      delete process.env.RECEIVER_CAPABILITIES;
    });
    afterEach(() => {
      if (savedCapabilities === undefined) delete process.env.RECEIVER_CAPABILITIES;
      else process.env.RECEIVER_CAPABILITIES = savedCapabilities;
    });

    async function pull() {
      const worker = JSON.parse((await handleRegisterWorker({ name: "w" })).content[0].text);
      const pulled = JSON.parse((await handlePullTask({ workerId: worker.workerId })).content[0].text);
      return { workerId: worker.workerId as string, pulled };
    }

    test("pull_task returns the decoded context and DoD criteria", async () => {
      await handleHandoffTask({
        ...poolTask, prompt: "continue", contextPayload: serializeContext(context), dodCriteria,
      });
      const { pulled } = await pull();
      expect(pulled.context.decisions[0].description).toBe("Use HMAC for signing");
      expect(pulled.dodCriteria).toEqual([
        { id: "tests_pass", description: "Every test passes", required: true },
        { id: "docs", description: "Docs are updated", required: false },
      ]);
      expect(pulled.prompt.startsWith("continue")).toBe(true);
      expect(pulled.prompt).toContain("Use HMAC for signing");
      expect(pulled.prompt).toContain("Every test passes");
    });

    test("pull_task leaves the prompt unchanged without the optional fields", async () => {
      const prompt = "  fix 'it' \n\t$HOME \\n\n";
      await handleHandoffTask({ ...poolTask, prompt });
      const { pulled } = await pull();
      expect(pulled.prompt).toBe(prompt);
      expect(pulled).not.toHaveProperty("context");
      expect(pulled).not.toHaveProperty("dodCriteria");
    });

    test("DoD that no receiver evaluated is reported as unverified, not accepted", async () => {
      const result = JSON.parse(
        (await handleHandoffTask({ ...poolTask, prompt: "x", dodCriteria })).content[0].text,
      );
      expect(getJob(result.jobId)!.handshakeStatus).toBe("unverified");
      expect(result.handshakeStatus).toBe("unverified");
      const status = JSON.parse((await handleCheckStatus({ jobId: result.jobId })).content[0].text);
      expect(status.handshakeStatus).toBe("unverified");
    });

    test("DoD evaluated against RECEIVER_CAPABILITIES is still accepted", async () => {
      process.env.RECEIVER_CAPABILITIES = "tests_pass";
      const result = JSON.parse(
        (await handleHandoffTask({ ...poolTask, prompt: "x", dodCriteria })).content[0].text,
      );
      expect(getJob(result.jobId)!.handshakeStatus).toBe("accepted");
    });

    test("a worker's late result does not overwrite a cancelled pool job", async () => {
      const { jobId } = JSON.parse(
        (await handleHandoffTask({ ...poolTask, prompt: "x" })).content[0].text,
      );
      const { workerId } = await pull();
      await handleCancelTask({ jobId });
      await handleSubmitResult({ workerId, jobId, status: "completed", output: "late" });
      expect(getJob(jobId)!.status).toBe("cancelled");
    });
  });
});

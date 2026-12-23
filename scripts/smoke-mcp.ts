// Drives an installed agent-handoff-mcp over stdio. Called by smoke-pack.sh.
const [command, version, changeSetId] = process.argv.slice(2);

const proc = Bun.spawn([command], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
process.on("SIGTERM", () => {
  proc.kill();
  process.exit(143);
});
const deadline = setTimeout(() => {
  console.error("✗ MCP server did not finish in 60s");
  proc.kill();
  process.exit(1);
}, 60_000);

const pending = new Map<number, (message: any) => void>();
void (async () => {
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const chunk of proc.stdout) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines.filter(Boolean)) {
      const message = JSON.parse(line);
      pending.get(message.id)?.(message);
    }
  }
})();

let nextId = 0;
function send(message: Record<string, unknown>): void {
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  proc.stdin.flush();
}

async function request(method: string, params: unknown): Promise<any> {
  const id = ++nextId;
  const reply = new Promise<any>((resolve) => pending.set(id, resolve));
  send({ id, method, params });
  const message = await reply;
  if (message.error) throw new Error(`${method}: ${JSON.stringify(message.error)}`);
  return message.result;
}

async function call(name: string, args: Record<string, unknown>): Promise<any> {
  const result = await request("tools/call", { name, arguments: args });
  const text = result.content[0].text;
  if (result.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

function check(ok: unknown, label: string): void {
  if (!ok) throw new Error(label);
  console.log(`✓ MCP: ${label}`);
}

try {
  const { serverInfo } = await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  });
  check(serverInfo.version === version, `serverInfo.version is ${version} (got ${serverInfo.version})`);
  send({ method: "notifications/initialized" });

  const { sessionId } = await call("register_session", { tool: "claude-code" });
  check(sessionId, "register_session returns a sessionId");

  const { context } = await call("get_handoff_context", { changeSetId, role: "planner" });
  check(context, "get_handoff_context returns a context");

  const { jobId } = await call("handoff_task", { agent: "claude", prompt: "smoke" });
  let job: any;
  do {
    await Bun.sleep(200);
    job = await call("check_status", { jobId });
  } while (["queued", "pending", "running"].includes(job.status));
  const result = JSON.stringify(await call("get_result", { jobId }));
  check(
    job.status === "completed" && result.includes("stub agent output"),
    `handoff_task runs the stub agent (${job.status})`
  );
} catch (e) {
  console.error(`✗ MCP: ${e instanceof Error ? e.message : String(e)}`);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
  proc.kill();
}

import type { Database } from "bun:sqlite";
import { SSEBroadcaster, broadcaster as defaultBroadcaster } from "./sse.js";
import { changeSetRoutes } from "./routes/change-sets.js";
import { taskRoutes } from "./routes/tasks.js";
import { eventsRoute } from "./routes/events.js";
import { reviewCommentRoutes } from "./routes/review-comments.js";
import { checkRunRoutes } from "./routes/check-runs.js";
import { decisionRoutes } from "./routes/decisions.js";
import { approvalRoutes } from "./routes/approvals.js";
import { agentAssignmentRoutes } from "./routes/agent-assignments.js";
import { agentSessionRoutes } from "./routes/agent-sessions.js";
import { fsmMetaRoute } from "./routes/fsm-meta.js";
import { fsmWorkflowRoute } from "./routes/fsm-workflow.js";
import { mcpServersRoute } from "./routes/mcp-servers.js";
import { skillsRoute } from "./routes/skills.js";
import { rolesRoute } from "./routes/roles.js";
import { json, notFound } from "./response.js";
import {
  assertBindAllowed,
  checkHost,
  checkWrite,
  isAllowedOrigin,
  resolveHostname,
  tokenMatches,
} from "./request-policy.js";

// Narrower predicate used only for bearer-auth exemption when
// API_TOKEN_ALLOW_UI_ORIGIN_BYPASS=1 is explicitly set.
function isUiOrigin(origin: string | null): boolean {
  if (!origin) return false;
  return /^http:\/\/(localhost|127\.0\.0\.1):(517[3-9]|518[0-2])$/.test(origin);
}

// Guard that ensures the TCP connection is from a loopback address.
// Used together with isUiOrigin when the bypass flag is enabled.
function isLoopbackRequest(server: ReturnType<typeof Bun.serve>, req: Request): boolean {
  const ip = server.requestIP(req);
  if (!ip) return false;
  return ip.address === "127.0.0.1" || ip.address === "::1";
}

function corsHeaders(origin: string | null): Record<string, string> {
  const allowed = isAllowedOrigin(origin) ? origin! : "http://localhost:5173";
  return {
    "Access-Control-Allow-Origin": allowed,
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
  };
}

function addCors(response: Response, origin: string | null): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(corsHeaders(origin))) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export interface ServerOptions {
  port?: number;
  /** Address to bind. Defaults to HOST, then 127.0.0.1. */
  hostname?: string;
  db: Database;
  sse?: SSEBroadcaster;
  repoRoot?: string;
}

export function createApiServer(options: ServerOptions) {
  const { db } = options;
  const sse = options.sse ?? defaultBroadcaster;
  const repoRoot = options.repoRoot;
  const port = options.port ?? parseInt(process.env.PORT ?? "4000", 10);
  const apiToken = process.env.API_TOKEN || "";
  const allowUiOriginBypass = process.env.API_TOKEN_ALLOW_UI_ORIGIN_BYPASS === "1";
  const hostname = resolveHostname(options.hostname);
  assertBindAllowed(hostname, apiToken);

  const server = Bun.serve({
    port,
    hostname,
    async fetch(req) {
      const hostRejection = checkHost(req, hostname);
      if (hostRejection) return hostRejection;

      const url = new URL(req.url);
      const path = url.pathname;
      const origin = req.headers.get("Origin");

      // Preflight
      if (req.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: corsHeaders(origin) });
      }

      // Health — always exempt from auth
      if (req.method === "GET" && path === "/api/health") {
        return addCors(json({ ok: true, ts: new Date().toISOString() }), origin);
      }

      const writeRejection = checkWrite(req);
      if (writeRejection) return addCors(writeRejection, origin);

      // Bearer token auth — opt-in when API_TOKEN is set.
      // By default ALL routes (except health and OPTIONS) require the token.
      // Set API_TOKEN_ALLOW_UI_ORIGIN_BYPASS=1 to also exempt Vite UI dev-server
      // origins (5173-5182) on loopback connections — useful for local dev but
      // should NOT be enabled behind a reverse proxy because the proxy forwards
      // traffic as loopback, allowing remote clients to spoof the Origin header.
      if (apiToken && !(allowUiOriginBypass && isUiOrigin(origin) && isLoopbackRequest(server, req))) {
        const authHeader = req.headers.get("Authorization") ?? "";
        const parts = authHeader.trim().split(/\s+/);
        const scheme = parts[0] ?? "";
        const token = parts[1] ?? "";
        if (scheme.toLowerCase() !== "bearer" || !tokenMatches(token, apiToken)) {
          const unauth = new Response(
            JSON.stringify({ error: "Unauthorized", code: "UNAUTHORIZED" }),
            {
              status: 401,
              headers: {
                "Content-Type": "application/json",
                "WWW-Authenticate": 'Bearer realm="agent-handoff"',
              },
            }
          );
          return addCors(unauth, origin);
        }
      }

      // SSE events stream
      const eventsResponse = eventsRoute(sse, path, req);
      if (eventsResponse) return addCors(eventsResponse, origin);

      // ChangeSet routes
      const csResponse = changeSetRoutes(db, sse, path, req, repoRoot);
      if (csResponse instanceof Promise) {
        return csResponse.then((r) => addCors(r, origin));
      }
      if (csResponse) return addCors(csResponse, origin);

      // Task routes
      const taskResponse = taskRoutes(db, sse, path, req);
      if (taskResponse instanceof Promise) {
        return taskResponse.then((r) => addCors(r, origin));
      }
      if (taskResponse) return addCors(taskResponse, origin);

      // Review comment routes
      const commentResponse = reviewCommentRoutes(db, path, req);
      if (commentResponse instanceof Promise) {
        return commentResponse.then((r) => addCors(r, origin));
      }
      if (commentResponse) return addCors(commentResponse, origin);

      // Check run routes
      const checkResponse = checkRunRoutes(db, path, req);
      if (checkResponse) return addCors(checkResponse, origin);

      // Decision routes
      const decisionResponse = decisionRoutes(db, path, req);
      if (decisionResponse instanceof Promise) {
        return decisionResponse.then((r) => addCors(r, origin));
      }
      if (decisionResponse) return addCors(decisionResponse, origin);

      // MCP servers, skills, roles (PRD-023)
      const mcpResponse = mcpServersRoute(path, req);
      if (mcpResponse) return addCors(mcpResponse, origin);

      const skillsResponse = skillsRoute(path, req);
      if (skillsResponse) return addCors(skillsResponse, origin);

      const rolesResponse = rolesRoute(path, req);
      if (rolesResponse) return addCors(rolesResponse, origin);

      // Agent assignment + session routes (PRD-020)
      const assignResponse = await agentAssignmentRoutes(db, path, req);
      if (assignResponse) return addCors(assignResponse, origin);

      const sessionResponse = agentSessionRoutes(db, path, req);
      if (sessionResponse instanceof Promise) return sessionResponse.then((r) => addCors(r, origin));
      if (sessionResponse) return addCors(sessionResponse, origin);

      // FSM meta (transitions + role models)
      const fsmMetaResponse = fsmMetaRoute(path, req);
      if (fsmMetaResponse) return addCors(fsmMetaResponse, origin);

      // FSM workflow config (editable transitions + HITL config + layout)
      const fsmWorkflowResponse = fsmWorkflowRoute(path, req);
      if (fsmWorkflowResponse instanceof Promise) {
        return fsmWorkflowResponse.then((r) => addCors(r, origin));
      }
      if (fsmWorkflowResponse) return addCors(fsmWorkflowResponse, origin);

      // Approval routes (HITL)
      const approvalResponse = approvalRoutes(db, sse, path, req);
      if (approvalResponse instanceof Promise) {
        return approvalResponse.then((r) => addCors(r, origin));
      }
      if (approvalResponse) return addCors(approvalResponse, origin);

      return addCors(notFound(), origin);
    },
  });

  return { server, sse };
}

// Entrypoint when run directly: bun run src/api/server.ts
if (import.meta.main) {
  const { getDb } = await import("../db.js");
  const db = getDb();
  try {
    const { server } = createApiServer({ db });
    const { hostname = "localhost" } = server;
    const host = hostname.includes(":") ? `[${hostname}]` : hostname;
    console.log(`API server listening on http://${host}:${server.port}`);
  } catch (e) {
    console.error(`Error: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}

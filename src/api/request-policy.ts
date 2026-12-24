import { createHash, timingSafeEqual } from "node:crypto";
import { json } from "./response.js";

const DEFAULT_HOSTNAME = "127.0.0.1";
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return false;
  // API server ports (4000-4009), Vite dev server (5173-5182), Vite preview (4173)
  return /^http:\/\/(localhost|127\.0\.0\.1):(400[0-9]|4173|517[3-9]|518[0-2])$/.test(origin);
}

export function isLoopbackHostname(hostname: string): boolean {
  const name = hostname.toLowerCase();
  return name === "localhost" || name === "::1" || /^127(\.\d{1,3}){3}$/.test(name);
}

/** Address to bind: explicit option, then HOST, then loopback. */
export function resolveHostname(option?: string): string {
  const hostname = (option ?? process.env.HOST ?? "").trim() || DEFAULT_HOSTNAME;
  return hostname.replace(/^\[(.*)\]$/, "$1");
}

export function assertBindAllowed(hostname: string, apiToken: string): void {
  if (apiToken || isLoopbackHostname(hostname)) return;
  throw new Error(
    `HOST=${hostname} is not a loopback address, so API_TOKEN must be set. ` +
      `Set API_TOKEN, or unset HOST to listen on ${DEFAULT_HOSTNAME} only.`
  );
}

function hostHeaderName(header: string | null): string {
  const match = header?.trim().match(/^(?:\[([^\]]+)\]|([^:]+))(?::\d+)?$/);
  return match?.[1] ?? match?.[2] ?? "";
}

/** On a loopback bind, only Host values that name this machine are served. */
export function checkHost(req: Request, boundHostname: string): Response | null {
  if (!isLoopbackHostname(boundHostname)) return null;
  if (isLoopbackHostname(hostHeaderName(req.headers.get("Host")))) return null;
  return json({ error: "Host not allowed", code: "FORBIDDEN" }, 403);
}

function hasBody(req: Request): boolean {
  if (req.headers.has("Transfer-Encoding")) return true;
  return Number(req.headers.get("Content-Length") ?? "0") !== 0;
}

/** Writes must come from a listed Origin (or none, e.g. the CLI), and any body must be JSON. */
export function checkWrite(req: Request): Response | null {
  if (READ_METHODS.has(req.method)) return null;

  const origin = req.headers.get("Origin");
  if (origin !== null && !isAllowedOrigin(origin)) {
    return json({ error: "Origin not allowed", code: "FORBIDDEN" }, 403);
  }

  if (!hasBody(req)) return null;
  const contentType = req.headers.get("Content-Type");
  if (contentType?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return json(
      { error: "Content-Type must be application/json", code: "UNSUPPORTED_MEDIA_TYPE" },
      415
    );
  }
  return null;
}

/** Compare fixed-length digests so timing does not depend on the token. */
export function tokenMatches(candidate: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(candidate), digest(expected));
}

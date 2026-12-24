import type { Database } from "bun:sqlite";
import { submitForReview } from "../checks/review-checks.js";

import { mcpText, mcpError } from "./response.js";

interface Input { changeSetId: string }

export async function handleSubmitForReview(args: Input, db: Database, repoRoot = process.cwd()) {
  try {
    return mcpText({ changeSetId: args.changeSetId, ...submitForReview(db, args.changeSetId, repoRoot) });
  } catch (e) {
    return mcpError({ error: e instanceof Error ? e.message : String(e), changeSetId: args.changeSetId });
  }
}

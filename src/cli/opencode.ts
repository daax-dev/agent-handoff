import { BaseAdapter } from "./base-adapter.js";
import type { AgentName, ParsedOutput, SpawnOptions } from "../types.js";

export class OpenCodeAdapter extends BaseAdapter {
  readonly name: AgentName = "opencode";
  readonly command = "opencode";

  buildArgs(prompt: string, options?: SpawnOptions): string[] {
    const args = ["run", "--format", "json"];
    if (options?.model) args.push("--model", options.model);
    // The prompt is positional: "--" keeps one that starts with a dash from being read as a flag.
    if (prompt.startsWith("-")) args.push("--");
    args.push(prompt);
    return args;
  }

  /**
   * `opencode run --format json` prints one JSON event per line:
   *   {"type":"text","timestamp":…,"sessionID":…,"part":{"messageID":…,"type":"text","text":…}}
   *   {"type":"error","timestamp":…,"sessionID":…,"error":{"type":…,"message":…}}
   * plus step_start, step_finish, tool_use and others. The reply is the text of
   * the last message that has any; earlier messages comment on the work.
   * Format: packages/cli/src/run/noninteractive.ts in OpenCode v2.2.3.
   */
  parseOutput(stdout: string): ParsedOutput {
    let isEventStream = false;
    let messageID: unknown;
    let reply: string[] = [];
    let error: string | undefined;

    for (const line of stdout.split("\n")) {
      const event = parseEvent(line);
      if (!event) {
        // A cut-off event of another type loses nothing that is reported.
        if (/^\s*\{"type":"(text|error)"/.test(line)) error ??= "OpenCode output is incomplete: an event was cut off";
        continue;
      }
      isEventStream = true;
      if (event.type === "error") {
        error = event.error?.message ?? JSON.stringify(event.error) ?? "OpenCode reported an error";
      } else if (event.type === "text" && event.part?.text?.trim()) {
        if (event.part.messageID !== messageID) reply = [];
        messageID = event.part.messageID;
        reply.push(event.part.text);
      }
    }

    return {
      text: isEventStream ? reply.join("\n") : stdout,
      ...(error === undefined ? {} : { error }),
    };
  }
}

interface OpenCodeEvent {
  type: string;
  part?: { messageID?: string; text?: string };
  error?: { message?: string };
}

/** Returns null for a line that is not an event. */
function parseEvent(line: string): OpenCodeEvent | null {
  try {
    const value = JSON.parse(line);
    return typeof value?.type === "string" && "sessionID" in value ? value : null;
  } catch {
    return null;
  }
}

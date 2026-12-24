import { deserializeContext, type HandoffContext } from "./handoff-context.js";
import type { DodCriterion } from "./a2a/handshake.js";
import type { Job } from "./types.js";

export interface HandoffDetails {
  context?: HandoffContext;
  dodCriteria?: DodCriterion[];
}

/** The optional handoff fields of a job, decoded; absent fields are omitted. */
export function getHandoffDetails(job: Job): HandoffDetails {
  return {
    ...(job.contextPayload ? { context: deserializeContext(job.contextPayload) } : {}),
    ...(job.dodCriteria?.length ? { dodCriteria: job.dodCriteria } : {}),
  };
}

/**
 * The prompt the receiving agent sees: the caller's prompt, followed by the
 * decoded handoff context and the Definition of Done when they were provided.
 * Without them the caller's prompt is returned unchanged.
 */
export function renderAgentPrompt(job: Job): string {
  const { context, dodCriteria } = getHandoffDetails(job);
  const sections = [job.prompt];

  if (context) {
    sections.push(
      "## Handoff context\n\nState handed over by the previous agent, as JSON:\n\n" +
        JSON.stringify(context, null, 2),
    );
  }
  if (dodCriteria) {
    const lines = dodCriteria.map(
      (c) => `- [${c.required ? "required" : "optional"}] ${c.id}: ${c.description}`,
    );
    sections.push(
      "## Definition of Done\n\nMeet every required criterion, and report any that cannot be met:\n\n" +
        lines.join("\n"),
    );
  }

  return sections.join("\n\n");
}

/**
 * MCP server usage notes, announced in the conversation as an attachment
 * (aligned with Claude Code's mcp_instructions_delta attachment).
 *
 * A server's initialize.instructions is the one channel for "you need to know
 * this without calling anything" content. It cannot ride in a tool description
 * and must not ride in the system prompt: it appears only when a connection
 * happens, and a connection that happens mid-session would rewrite the cached
 * prefix.
 *
 * So each server's notes are announced once, as a persisted meta attachment
 * appended at the tail. Two consequences are deliberate:
 *  - History is not rewritten, so a disconnection cannot take the prose back out
 *    of the context. It gets a "no longer applies" notice instead.
 *  - The announced set is derived from the history itself (attachment payloads),
 *    not from process state: if the attachment is no longer there (compaction,
 *    rewind), the next turn announces the server again. A duplicate is better
 *    than a loss.
 */

import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type { AttachmentDraft, Message } from "../types/messaging.js";
import { isAttachmentBlock } from "./attachmentBlocks.js";

/**
 * Per-server cap on announced notes, in characters. Borrowed from Claude Code's
 * MAX_MCP_DESCRIPTION_LENGTH, which caps both MCP tool descriptions and server
 * instructions at this value. Counted in characters like CC, not CJK-aware.
 */
export const MCP_INSTRUCTIONS_MAX_CHARS = 2048;

/** What one announcement carries: who appeared, who went away. */
export interface McpInstructionsDelta {
  added: Array<{ name: string; instructions: string }>;
  removed: string[];
}

/**
 * Bound a server's notes to the cap, marking the cut so the model knows it is
 * reading an incomplete copy rather than a short one.
 */
export function truncateMcpInstructions(
  raw: string | undefined,
): string | undefined {
  if (raw === undefined || raw.length <= MCP_INSTRUCTIONS_MAX_CHARS) {
    return raw;
  }
  return raw.slice(0, MCP_INSTRUCTIONS_MAX_CHARS) + "… [truncated]";
}

function parseDeltaPayload(value: unknown): McpInstructionsDelta | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const candidate = value as { added?: unknown; removed?: unknown };
  if (!Array.isArray(candidate.added) || !Array.isArray(candidate.removed)) {
    return null;
  }
  if (!candidate.removed.every((name) => typeof name === "string")) return null;
  const added: Array<{ name: string; instructions: string }> = [];
  for (const entry of candidate.added) {
    if (typeof entry !== "object" || entry === null) return null;
    const server = entry as { name?: unknown; instructions?: unknown };
    if (
      typeof server.name !== "string" ||
      typeof server.instructions !== "string"
    ) {
      return null;
    }
    added.push({ name: server.name, instructions: server.instructions });
  }
  return { added, removed: [...(candidate.removed as string[])] };
}

/**
 * Servers whose notes the history already contains: attachments are folded in
 * message order, so an announced server that later went away stops counting as
 * announced (and is announced again if it comes back).
 *
 * Only meta attachments are read. Text that merely resembles an announcement
 * (a reply explaining the mechanism, a hook echoing one) is not a statement of
 * connection state.
 */
export function collectAnnouncedServers(messages: Message[]): Set<string> {
  const announced = new Set<string>();
  for (const message of messages) {
    if (message.isMeta !== true) continue;
    for (const block of message.blocks) {
      if (!isAttachmentBlock(block, "mcp_instructions")) continue;
      const delta = parseDeltaPayload(block.payload);
      if (!delta) continue;
      for (const server of delta.added) announced.add(server.name);
      for (const name of delta.removed) announced.delete(name);
    }
  }
  return announced;
}

function renderEnvelope(
  servers: Array<{ name: string; instructions: string }>,
): string {
  return [
    "<mcp_instructions>",
    ...servers.flatMap((server) => [
      '  <server name="' + server.name + '">',
      ...server.instructions.split("\n").map((line) => "    " + line),
      "  </server>",
    ]),
    "</mcp_instructions>",
  ].join("\n");
}

function renderBody(delta: McpInstructionsDelta): string {
  const parts: string[] = [];

  if (delta.added.length > 0) {
    parts.push(
      "The following MCP servers have provided instructions for how to use their tools and resources:",
      "",
      renderEnvelope(delta.added),
    );
  }

  if (delta.removed.length > 0) {
    parts.push(
      "The following MCP servers have disconnected. Their instructions above no longer apply:",
      ...delta.removed,
    );
  }

  return parts.join("\n");
}

/** Renderer fallback for a stored mcp_instructions attachment. */
export function renderMcpInstructionsPayload(payload: unknown): string | null {
  const delta = parseDeltaPayload(payload);
  if (!delta) return null;
  if (delta.added.length === 0 && delta.removed.length === 0) return null;
  return wrapInSystemReminder(renderBody(delta));
}

/**
 * Render one announcement draft, or null when there is nothing to say.
 * Structured server names and notes live in the payload; the rendered text
 * keeps opencode's mcp_instructions envelope so notes stay distinguishable per
 * server and verbatim per line.
 */
export function buildMcpInstructionsAnnouncement(
  delta: McpInstructionsDelta,
): AttachmentDraft<"mcp_instructions", McpInstructionsDelta> | null {
  if (delta.added.length === 0 && delta.removed.length === 0) return null;

  const payload: McpInstructionsDelta = {
    added: delta.added.map((server) => ({
      name: server.name,
      instructions: server.instructions,
    })),
    removed: [...delta.removed],
  };

  return {
    kind: "mcp_instructions",
    payload,
    rendered: wrapInSystemReminder(renderBody(payload)),
  };
}

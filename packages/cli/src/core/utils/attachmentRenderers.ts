/**
 * Pure renderer registry for attachment kinds.
 *
 * Producers normally freeze the rendered text into the block at creation time;
 * this table is the single dispatch point used by that production path and the
 * converter's fallback when a stored block has no rendered text.
 */
import { renderReplCatalogPayload } from "../repl/catalogAnnouncement.js";
import { renderAgentListingPayload } from "./agentListing.js";
import {
  renderNestedMemoryPayload,
  renderRulePayload,
} from "./attachmentPayloads.js";
import { renderEnvironmentPayload } from "./environmentContext.js";
import { renderEditedTextFilePayload } from "./fileChangeReminder.js";
import { renderHookAdditionalContextPayload } from "./hookAdditionalContext.js";
import { renderMcpInstructionsPayload } from "./mcpInstructions.js";
import { renderSkillListingPayload } from "./skillListing.js";
import { renderTaskReminderPayload } from "./taskReminder.js";

type AttachmentRenderer = (payload: unknown) => string | null;

const RENDERERS: Record<string, AttachmentRenderer> = {
  environment: renderEnvironmentPayload,
  hook_additional_context: renderHookAdditionalContextPayload,
  edited_text_file: renderEditedTextFilePayload,
  mcp_instructions: renderMcpInstructionsPayload,
  skill_listing: renderSkillListingPayload,
  agent_listing: renderAgentListingPayload,
  repl_catalog: renderReplCatalogPayload,
  task_reminder: renderTaskReminderPayload,
  rule: renderRulePayload,
  nested_memory: renderNestedMemoryPayload,
};

export function renderAttachment(
  kind: string,
  payload: unknown,
): string | null {
  const renderer = RENDERERS[kind];
  if (!renderer) return null;
  try {
    return renderer(payload);
  } catch {
    return null;
  }
}

export function hasAttachmentRenderer(kind: string): boolean {
  return Object.prototype.hasOwnProperty.call(RENDERERS, kind);
}

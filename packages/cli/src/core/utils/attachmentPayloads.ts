/**
 * Payload types, builders and fallback renderers for the small context
 * attachments that previously carried a hidden marker or were produced inline
 * in the main loop: conditional rules and nested memory files.
 */
import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type { AttachmentDraft } from "../types/messaging.js";

export interface RuleAttachmentPayload {
  ruleId: string;
  content: string;
}

export function buildRuleAttachmentDraft(rule: {
  id: string;
  content: string;
}): AttachmentDraft<"rule", RuleAttachmentPayload> {
  const payload: RuleAttachmentPayload = {
    ruleId: rule.id,
    content: rule.content,
  };
  return {
    kind: "rule",
    payload,
    rendered: renderRulePayload(payload)!,
  };
}

export function renderRulePayload(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const candidate = payload as { ruleId?: unknown; content?: unknown };
  if (typeof candidate.ruleId !== "string" || typeof candidate.content !== "string") {
    return null;
  }
  return wrapInSystemReminder(
    "The following rules from .lewis/rules apply to your work. Be sure to adhere to these instructions.\n\n" +
      candidate.content,
  );
}

export interface NestedMemoryAttachmentPayload {
  path: string;
  content: string;
}

export function buildNestedMemoryAttachmentDraft(memory: {
  path: string;
  content: string;
}): AttachmentDraft<"nested_memory", NestedMemoryAttachmentPayload> {
  const payload: NestedMemoryAttachmentPayload = {
    path: memory.path,
    content: memory.content,
  };
  return {
    kind: "nested_memory",
    payload,
    rendered: renderNestedMemoryPayload(payload)!,
  };
}

export function renderNestedMemoryPayload(payload: unknown): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const candidate = payload as { path?: unknown; content?: unknown };
  if (typeof candidate.path !== "string" || typeof candidate.content !== "string") {
    return null;
  }
  return wrapInSystemReminder(
    "Contents of " + candidate.path + ":\n\n" + candidate.content,
  );
}

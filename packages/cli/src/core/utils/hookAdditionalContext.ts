/**
 * Hook additionalContext attachments (aligned with Claude Code's
 * hook_additional_context payload: hookName / hookEvent / content).
 */
import { wrapInSystemReminder } from "../prompts/planModeReminders.js";
import type { AttachmentDraft } from "../types/messaging.js";

export interface HookAdditionalContextPayload {
  hookName: string;
  hookEvent: string;
  content: string;
}

export const SESSION_START_HOOK_NAME = "SessionStart";

function renderBody(payload: HookAdditionalContextPayload): string {
  return payload.hookEvent === "SessionStart"
    ? "SessionStart hook additional context: " + payload.content
    : payload.content;
}

export function buildHookAdditionalContextDraft(params: {
  hookName: string;
  hookEvent: string;
  content: string;
}): AttachmentDraft<"hook_additional_context", HookAdditionalContextPayload> {
  const payload: HookAdditionalContextPayload = {
    hookName: params.hookName,
    hookEvent: params.hookEvent,
    content: params.content,
  };
  return {
    kind: "hook_additional_context",
    payload,
    rendered: wrapInSystemReminder(renderBody(payload)),
  };
}

export function buildSessionStartContextDraft(
  content: string,
): AttachmentDraft<"hook_additional_context", HookAdditionalContextPayload> {
  return buildHookAdditionalContextDraft({
    hookName: SESSION_START_HOOK_NAME,
    hookEvent: SESSION_START_HOOK_NAME,
    content,
  });
}

export function renderHookAdditionalContextPayload(
  payload: unknown,
): string | null {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return null;
  }
  const candidate = payload as {
    hookName?: unknown;
    hookEvent?: unknown;
    content?: unknown;
  };
  if (
    typeof candidate.hookName !== "string" ||
    typeof candidate.hookEvent !== "string" ||
    typeof candidate.content !== "string"
  ) {
    return null;
  }
  return wrapInSystemReminder(
    renderBody({
      hookName: candidate.hookName,
      hookEvent: candidate.hookEvent,
      content: candidate.content,
    }),
  );
}

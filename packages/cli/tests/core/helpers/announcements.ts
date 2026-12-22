import type { Message } from "@core/types/index.js";
import { isAttachmentBlock } from "@core/utils/attachmentBlocks.js";

const HOST_ANNOUNCEMENT_KINDS = new Set([
  "skill_listing",
  "agent_listing",
  "repl_catalog",
  "mcp_instructions",
  "environment",
]);

/**
 * Drop the host's own per-turn announcements from a message list.
 *
 * The skill list, the subagent list, the on-demand tool catalog, MCP usage notes
 * and the environment snapshot are user-role meta attachment messages appended
 * before a request, so a test pinning the *conversation*
 * contract ("which hook output ended up where") has to look past them —
 * otherwise every new announcement rewrites its counts and indexes. What the
 * model actually receives is asserted where that is the subject
 * (`tests/agent/agent.toolLoop.test.ts`).
 */
export function withoutAnnouncements(messages: Message[]): Message[] {
  return messages.filter(
    (message) =>
      !(
        message.isMeta === true &&
        message.blocks.some(
          (block) =>
            isAttachmentBlock(block) && HOST_ANNOUNCEMENT_KINDS.has(block.kind),
        )
      ),
  );
}

// Pure rendering helpers shared by the bridge turn renderer. Kept free of any
// channel- or daemon-specific imports.

export const REPLY_CHUNK_SIZE = 3500;

export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function parseToolParameters(parameters: unknown): Record<string, unknown> | undefined {
  if (typeof parameters !== "string") return undefined;
  const raw = parameters.trim();
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function describeToolInput(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const description = (input as { description?: unknown }).description;
  return typeof description === "string" ? collapseWhitespace(description) : "";
}

/**
 * Tool line format preserved from the original spike bridge: only the tool
 * name and the `description` argument, e.g. `**Bash** list files`.
 */
export function formatToolLine(name?: string, parametersOrInput?: unknown): string {
  const tool = typeof name === "string" && name.trim() ? name.trim() : "Tool";
  const input =
    typeof parametersOrInput === "string"
      ? parseToolParameters(parametersOrInput)
      : parametersOrInput;
  const description = describeToolInput(input);
  return description ? `**${tool}** ${description}` : `**${tool}**`;
}

export function chunkText(text: string, size = REPLY_CHUNK_SIZE): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += size) {
    chunks.push(text.slice(i, i + size));
  }
  return chunks.length > 0 ? chunks : [""];
}

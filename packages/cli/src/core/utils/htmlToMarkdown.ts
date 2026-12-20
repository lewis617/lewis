import TurndownService from "turndown";
import { logger } from "./globalLogger.js";

const MAX_HTML_FOR_MARKDOWN = 1_048_576;

let markdownService: TurndownService | undefined;

function getMarkdownService(): TurndownService {
  if (markdownService) return markdownService;
  const service = new TurndownService();
  service.remove(["style", "script", "noscript", "iframe"]);
  markdownService = service;
  return service;
}

/** Convert HTML to markdown (the summary path feeds text, not markup). */
export function htmlToMarkdown(html: string): string {
  const overLimit = html.length > MAX_HTML_FOR_MARKDOWN;
  const source = overLimit ? html.slice(0, MAX_HTML_FOR_MARKDOWN) : html;

  let markdown: string;
  try {
    markdown = getMarkdownService().turndown(source);
  } catch (error) {
    logger.error(
      `Turndown failed, falling back to raw HTML: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return html;
  }

  return overLimit
    ? `${markdown}\n\n[Content truncated due to length...]`
    : markdown;
}

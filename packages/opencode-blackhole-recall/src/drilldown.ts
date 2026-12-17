// `#N` entry expansion and `#N:path` file drill-down.
//
// Ported from dsh-blackhole/src/recall/drilldown.ts. SECURITY: file content is
// ONLY the tool-call input already stored in the entry's own message — the requested path is used purely as a key into that in-memory
// content and never touches the filesystem. A path not referenced by the
// entry's own content-bearing tool calls is rejected with the list of
// referenced files (no arbitrary filesystem traversal is possible).

import type { EntryToolCall, RecallEntry } from "./types.ts";
import { DRILL_MAX } from "./types.ts";

export interface DrillDownSpec {
  index: number;
  pathPattern: string;
  full: boolean;
  offset?: number;
  limit?: number;
}

/** Parse `#N:path`, `#N:path:full`, `#N:path:OFFSET`, or `#N:path:OFFSET:LIMIT`. */
const DRILLDOWN_PATTERN = /^#(\d+):(.+?)(?::(full|\d+(?::\d+)?))?$/;

export function parseDrillDown(query: string): DrillDownSpec | null {
  const match = query.match(DRILLDOWN_PATTERN);
  if (!match) return null;
  const index = parseInt(match[1], 10);
  const pathPattern = match[2];
  const suffix = match[3];

  if (suffix === "full") {
    return { index, pathPattern, full: true };
  }
  if (suffix !== undefined) {
    const parts = suffix.split(":");
    const offset = parseInt(parts[0], 10);
    const limit = parts[1] !== undefined ? parseInt(parts[1], 10) : undefined;
    if (!Number.isNaN(offset)) {
      return { index, pathPattern, full: false, offset, limit };
    }
  }
  return { index, pathPattern, full: false };
}

/** Content-bearing calls of an entry (path + file content in the tool args). */
function contentBearingCalls(entry: RecallEntry): EntryToolCall[] {
  return entry.calls.filter((c) => c.contentBearing && c.path !== undefined);
}

/** Drill into a file referenced by the tool calls of entry `#N` (no filesystem access). */
export function expandEntryFile(
  entry: RecallEntry | undefined,
  spec: DrillDownSpec,
): string {
  if (!entry) {
    return `Entry #${spec.index} not found in the recalled history. Re-run recall to see valid #N indices.`;
  }
  const calls = contentBearingCalls(entry);
  const referenced = calls.map((c) => c.path as string);

  // Special keyword: `#N:file` lists / auto-selects the entry's referenced files.
  if (spec.pathPattern === "file") {
    if (calls.length === 0) {
      return `Entry #${spec.index} has no file operations, so nothing to drill into.`;
    }
    if (calls.length === 1) {
      return formatToolCallContent(calls[0], spec.index, spec);
    }
    const items = calls
      .map((c) => `  [#${spec.index}:${c.path}] ${c.name}(${c.path})`)
      .join("\n");
    return `Entry #${spec.index} has ${calls.length} file operations:\n${items}\n\nUse #${spec.index}:<more-specific-path> to drill into one.`;
  }

  // SECURITY: only paths the entry's own tool calls referenced may be drilled.
  // The path is a key into in-memory tool-call arguments — never a filesystem read.
  const matched = calls.filter((c) => (c.path as string).includes(spec.pathPattern));

  if (matched.length === 0) {
    const list = referenced.length > 0 ? referenced.join(", ") : "(none)";
    return `Refused: "${spec.pathPattern}" is not a file referenced by entry #${spec.index}. Referenced files: ${list}`;
  }

  if (matched.length > 1) {
    const items = matched
      .map((c) => `  [#${spec.index}:${c.path}] ${c.name}(${c.path})`)
      .join("\n");
    return `Entry #${spec.index} has ${matched.length} file operations matching "${spec.pathPattern}":\n${items}\n\nUse #${spec.index}:<more-specific-path> to drill into one.`;
  }

  return formatToolCallContent(matched[0], spec.index, spec);
}

/** Format stored tool-call content with preview / offset-window / full modes. */
function formatToolCallContent(
  call: EntryToolCall,
  entryIndex: number,
  spec: DrillDownSpec,
): string {
  const body = contentBody(call);
  const requiresTotal = `#${entryIndex}:${call.path}`;
  const previewLimit = 30;

  if (spec.full) {
    // Cap full output at DRILL_MAX (content is already truncated at store time).
    if (body.length > DRILL_MAX) {
      const truncated = body.slice(0, DRILL_MAX);
      return `File: ${call.path}\nTool: ${call.name}\n\n${truncated}\n\n... (${body.length - DRILL_MAX} more chars — file exceeds the ${DRILL_MAX}-char display cap; use #${entryIndex}:${call.path} for the first page)`;
    }
    return `File: ${call.path}\nTool: ${call.name}\n\n${body}`;
  }

  const allLines = body.split("\n");
  const totalLines = call.content ? call.content.totalLines : allLines.length;

  if (spec.offset !== undefined) {
    const startLine = Math.max(0, spec.offset);
    const maxLines = spec.limit ?? previewLimit;
    const endLine = Math.min(startLine + maxLines, totalLines);
    if (startLine >= totalLines) {
      return `Offset ${startLine} is beyond the file length (${totalLines} lines). Use #${requiresTotal} for the first ${previewLimit} lines.`;
    }
    const visible = allLines.slice(startLine, endLine);
    const displayStart = startLine + 1;
    let result = `File: ${call.path}\nTool: ${call.name}\nLines ${displayStart}-${endLine} (of ${totalLines}):\n\n`;
    result += visible.join("\n");
    if (endLine < totalLines) {
      result += `\n\n--- Use #${entryIndex}:${call.path}:${endLine} or #${entryIndex}:${call.path}:${endLine}:${maxLines} for the next ${maxLines} lines, or #${entryIndex}:${call.path}:full for everything ---`;
    } else if (spec.offset > 0) {
      result += "\n\n(End of file)";
    }
    return result;
  }

  if (totalLines > previewLimit) {
    const preview = allLines.slice(0, previewLimit).join("\n");
    return `File: ${call.path}\nTool: ${call.name}\n\n${preview}\n\n...(${totalLines - previewLimit} more lines — use #${entryIndex}:${call.path}:full for complete content, or #${entryIndex}:${call.path}:${previewLimit} for the next ${previewLimit} lines)`;
  }
  return `File: ${call.path}\nTool: ${call.name}\n\n${body}`;
}

/** The display body of a call: full write content, edit diffs, or old/new text. */
function contentBody(call: EntryToolCall): string {
  if (call.content) {
    return call.content.text;
  }
  if (call.edits && call.edits.length > 0) {
    return call.edits
      .map((e, i) => `--- edit ${i + 1} ---\n${e.oldText ?? ""}\n--- becomes ---\n${e.newText ?? ""}`)
      .join("\n\n");
  }
  if (call.oldText !== undefined && call.newText !== undefined) {
    return `--- old ---\n${call.oldText}\n--- new ---\n${call.newText}`;
  }
  return "(no file content found in tool call arguments)";
}

/** Number of displayable lines in a call's content (write content or diff body). */
export function callLineCount(call: EntryToolCall): number {
  if (call.content) return call.content.totalLines;
  return contentBody(call).split("\n").length;
}
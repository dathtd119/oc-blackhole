// Tool-history pruning for the deterministic compaction summary (port of DSH dsh-blackhole src/prune.ts, adapted to the
// OpenCode v2 compaction-hook transcript: LLM messages `{role: user|assistant|tool, content: part[]}` with parts
// `text`, `reasoning`, `media`, `tool-call {id,name,input}` and `tool-result {id,name,result:{type:"text"|"content"|"error",value}}`).
// Pure: no I/O, never mutates its input.

export const FAILED_TOOL_INPUT_PLACEHOLDER = "[older failed tool input omitted]";

export interface LlmPart {
  type: string;
  [key: string]: unknown;
}

export interface LlmMessage {
  id?: string;
  role: string;
  content: readonly LlmPart[] | string;
  [key: string]: unknown;
}

const DEDUP_TOOLS = new Set(["read", "grep", "glob"]);

const partsOf = (message: LlmMessage): readonly LlmPart[] => (Array.isArray(message.content) ? message.content : []);

const stable = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return String(value);
  }
};

const callKey = (part: LlmPart): string => `${String(part.name)}\u0000${stable(part.input)}`;

/** True when a tool-result part is a failure (result.type "error" or an explicit isError flag). */
export function isErrorResult(part: LlmPart): boolean {
  const r = part.result as { type?: unknown } | undefined;
  return part.isError === true || r?.type === "error";
}

/**
 * Remove redundant read/grep/glob calls (the same name+input appearing again later: only the newest call and its result
 * stay) and stub the input of older failed read/grep/glob calls. Sibling calls and their results are preserved; a message
 * left without content is dropped.
 */
export function pruneToolHistory(messages: readonly LlmMessage[], options: { failedInputAfterTurns?: number } = {}): LlmMessage[] {
  const threshold = options.failedInputAfterTurns ?? 3;

  const resultById = new Map<string, { message: number; isError: boolean }>();
  messages.forEach((message, i) => {
    for (const part of partsOf(message)) {
      if (part.type === "tool-result") resultById.set(String(part.id), { message: i, isError: isErrorResult(part) });
    }
  });

  // newest-first scan: the first sighting of a key is kept, older ones are removed with their results
  const newest = new Set<string>();
  const removed = new Set<LlmPart>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const calls = partsOf(messages[i]).filter((p) => p.type === "tool-call");
    for (const call of calls.reverse()) {
      if (!DEDUP_TOOLS.has(String(call.name))) continue;
      const key = callKey(call);
      if (!newest.has(key)) {
        newest.add(key);
        continue;
      }
      removed.add(call);
      const ref = resultById.get(String(call.id));
      if (ref) for (const part of partsOf(messages[ref.message])) if (part.type === "tool-result" && String(part.id) === String(call.id)) removed.add(part);
    }
  }

  const out: LlmMessage[] = [];
  messages.forEach((message, index) => {
    if (!Array.isArray(message.content)) {
      out.push(message);
      return;
    }
    const newerTurns = messages.slice(index + 1).filter((m) => m.role === "assistant").length;
    const content = message.content
      .filter((part) => !removed.has(part))
      .map((part) => {
        if (part.type !== "tool-call" || !DEDUP_TOOLS.has(String(part.name))) return part;
        if (!resultById.get(String(part.id))?.isError || newerTurns < threshold) return part;
        return { ...part, input: FAILED_TOOL_INPUT_PLACEHOLDER };
      });
    if (content.length > 0) out.push({ ...message, content });
  });
  return out;
}

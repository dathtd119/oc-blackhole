// Pure heuristic signal detector for the smart early-fire band (no I/O, no model calls).
// Input: labeled lines as rendered by history.ts (`[label #seq @ time] text`).

export const SIGNAL_NAMES = ["remember", "correction", "decision", "plan", "tool-failure", "file-change"] as const;
export type SignalName = (typeof SIGNAL_NAMES)[number];

const LINE_RE = /^\[([^\]#]+?) #\d+ @ [^\]]*\] ([\s\S]*)$/;

const REMEMBER = /\b(remember|keep in mind|don'?t forget|note that|always|never|from now on|going forward)\b/i;
const CORRECTION =
  /\b(that'?s (not|wrong|incorrect)|no,? (that|it|this)|not what i|wrong|incorrect|you (misunderstood|forgot|missed)|i (said|meant|asked)|actually,|instead of|stop (doing|using))\b/i;
const DECISION = /\b(let'?s (go with|use|switch|do)|we (decided|will use|should use|agreed)|i (decided|prefer|want you to)|go with|decision:|use .{1,40} instead|switch(ing)? to)\b/i;
const PLAN = /\b(plan:|the plan is|here'?s the plan|my plan|decision:|i('ll| will) (go with|use|implement|create|add)|next steps?:|approach:|we('ll| will) (use|go with))\b/i;
const FAILURE = /\b(error|failed|failure|exception|traceback|enoent|eacces|permission denied|not found|exit code [1-9]\d*|non-zero)\b/i;
const FILE_TOOL = /^(write|create\w*|delete\w*|remove\w*|rm|unlink|mkdir|touch)\b/i;
const FILE_SHELL = /^(bash|shell|sh)\b.*\b(rm|rmdir|mkdir|touch|unlink|git rm|git mv|mv)\s/i;
const FILE_RESULT = /\b(created|deleted|removed)\b.{0,60}\b(file|directory|folder)\b|\b(file|directory|folder)\b.{0,60}\b(created|deleted|removed)\b/i;

/** Distinct signals found in the lines, ordered by SIGNAL_NAMES priority. */
export function detectSignals(lines: readonly string[]): SignalName[] {
  const found = new Set<SignalName>();
  for (const raw of lines) {
    const m = LINE_RE.exec(raw);
    if (!m) continue;
    const label = m[1]!.trim().toLowerCase();
    const text = m[2]!;
    if (label === "user") {
      if (REMEMBER.test(text)) found.add("remember");
      if (CORRECTION.test(text)) found.add("correction");
      if (DECISION.test(text)) found.add("decision");
    } else if (label === "assistant") {
      if (PLAN.test(text)) found.add("plan");
    } else if (label === "tool call") {
      if (FILE_TOOL.test(text) || FILE_SHELL.test(text)) found.add("file-change");
    } else if (label.startsWith("tool result")) {
      if (FAILURE.test(text.slice(0, 600))) found.add("tool-failure");
      if (FILE_RESULT.test(text.slice(0, 600))) found.add("file-change");
    }
  }
  return SIGNAL_NAMES.filter((n) => found.has(n));
}

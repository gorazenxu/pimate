/** Shared by the account list, direct API summaries, CLI usage and top bar. */
export function agyQuotaPool(hint: string): "gemini" | "claude" | null {
  if (/claude|anthropic|gpt|(?:^|[^a-z])oss(?:$|[^a-z])|3p/i.test(hint)) return "claude";
  if (/gemini|neon|hydrogen|helium|carbon|argon|orchestrator|flash/i.test(hint)) return "gemini";
  return null;
}

export function agyQuotaWindow(hint: string): "5h" | "7d" | null {
  if (/(?:^|\D)(?:7\s*d|168\s*h)|week|7天|每周/i.test(hint)) return "7d";
  if (/(?:^|\D)5\s*h|five[ _-]*hour|5小时/i.test(hint)) return "5h";
  return null;
}

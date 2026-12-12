import { execFile } from "child_process";
import * as fs from "fs";
import * as path from "path";

export function skillsArgs(action: "add" | "find", input: string, global = false): string[] {
  const value = input.trim();
  if (!value || value.length > 2048 || /[\x00-\x1f\x7f]/.test(value) || value.startsWith("-")) {
    throw new Error("Invalid skill source or search query");
  }
  // Sources are repository/URL identifiers; query text may contain spaces and
  // quotes, which are safe as a single argv value (never interpreted by Shell).
  if (action === "add" && !/^[A-Za-z0-9@][A-Za-z0-9@._:/#?=+%~-]*$/.test(value)) {
    throw new Error("Invalid skill source");
  }
  return action === "find" ? ["skills", "find", value]
    : ["skills", "add", value, "-y", "--agent", "pi", ...(global ? ["-g"] : [])];
}

export function resolveSkillsRunner(options: {
  platform?: string;
  pathValue?: string;
  homeDir?: string;
  exists?: (candidate: string) => boolean;
} = {}): { cmd: string; prefix: string[]; envPathDir?: string } {
  const exists = options.exists || fs.existsSync;
  if ((options.platform || process.platform) !== "win32") {
    const homeDir = options.homeDir ?? process.env.HOME;
    const dirs = [
      ...(options.pathValue ?? process.env.PATH ?? "").split(":"),
      homeDir ? path.posix.join(homeDir, ".local", "bin") : "",
      "/opt/homebrew/bin",
      "/usr/local/bin",
    ];
    const seen = new Set<string>();
    for (const dir of dirs) {
      if (!path.posix.isAbsolute(dir) || seen.has(dir)) continue;
      seen.add(dir);
      const candidate = path.posix.join(dir, "npx");
      if (exists(candidate)) {
        return { cmd: candidate, prefix: [], envPathDir: dir };
      }
    }
    return { cmd: "npx", prefix: [] };
  }
  const dirs = (options.pathValue ?? process.env.PATH ?? process.env.Path ?? "").split(";").map(d => d.trim().replace(/^"|"$/g, "")).filter(Boolean);
  const node = dirs.map(d => path.win32.join(d, "node.exe")).find(exists);
  const script = dirs.map(d => path.win32.join(d, "node_modules", "npm", "bin", "npx-cli.js")).find(exists);
  if (!node || !script) throw new Error("Cannot locate Node.js and npm npx-cli.js in PATH; reinstall npm or configure PATH");
  return { cmd: node, prefix: [script] };
}

export function runSkillsCommand(action: "add" | "find", input: string,
  options: { global?: boolean; cwd?: string; env?: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string, stderr: string) => void): void {
  try {
    const args = skillsArgs(action, input, options.global);
    const runner = resolveSkillsRunner();
    const baseEnv = options.env ?? process.env;
    const pathValue = baseEnv.PATH ?? process.env.PATH ?? "";
    const env = runner.envPathDir
      ? {
          ...baseEnv,
          PATH: [
            runner.envPathDir,
            ...pathValue.split(":").filter(dir => dir && dir !== runner.envPathDir),
          ].join(":"),
        }
      : baseEnv;
    execFile(runner.cmd, [...runner.prefix, ...args], {
      cwd: options.cwd, env, shell: false, windowsHide: true,
      timeout: action === "add" ? 120_000 : 15_000, maxBuffer: 2 * 1024 * 1024,
    }, callback);
  } catch (error) {
    callback(error instanceof Error ? error : new Error("Skills command failed"), "", "");
  }
}

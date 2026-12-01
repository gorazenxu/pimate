import { execFile } from "child_process";
import { existsSync } from "fs";

export interface AgentCliInstallation {
  state: "ready" | "missing" | "failed";
  path: string;
  version?: string;
  failure?: "timeout" | "execution";
}

export function inspectAgentCli(
  command: string,
  scriptArgs: string[],
  env: NodeJS.ProcessEnv = process.env
): Promise<AgentCliInstallation> {
  const path = scriptArgs[0] || command;
  if (scriptArgs.length > 0 && !existsSync(path)) {
    return Promise.resolve({ state: "missing", path });
  }
  return new Promise((resolve) => {
    try {
      execFile(command, [...scriptArgs, "--version"], {
        env,
        timeout: 5000,
        killSignal: "SIGKILL",
        maxBuffer: 32 * 1024,
        windowsHide: true,
      }, (error, stdout) => {
        if (!error) {
          const version = stdout.match(/\bv?(\d+\.\d+\.\d+(?:[-+][a-z\d.-]{1,50})?)(?![\w.])/i)?.[1];
          resolve({ state: "ready", path, version });
          return;
        }
        if (error.code === "ENOENT" && !existsSync(path)) {
          resolve({ state: "missing", path });
          return;
        }
        resolve({ state: "failed", path, failure: error.killed ? "timeout" : "execution" });
      });
    } catch {
      resolve({ state: "failed", path, failure: "execution" });
    }
  });
}

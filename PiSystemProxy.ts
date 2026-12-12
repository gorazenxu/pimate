import { execFile } from "child_process";
import { promises as fs } from "fs";
import { homedir } from "os";
import { join } from "path";

// Only use a fixed local HTTP proxy. PAC and SOCKS need different routing logic.
export function localHttpsProxy(output: string): string | undefined {
  const fields = new Map<string, string>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\w+)\s*:\s*(\S+)\s*$/.exec(line);
    if (match) fields.set(match[1], match[2]);
  }
  if (fields.get("HTTPSEnable") !== "1" || fields.get("ProxyAutoConfigEnable") === "1" ||
      fields.get("ProxyAutoDiscoveryEnable") === "1") return;
  const host = fields.get("HTTPSProxy");
  const port = fields.get("HTTPSPort") ?? "";
  if (!host || !["127.0.0.1", "localhost", "::1", "[::1]"].includes(host)) return;
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return;
  return `http://${host === "::1" ? "[::1]" : host}:${port}`;
}

async function hasProxySetting(file: string): Promise<boolean> {
  try {
    const info = await fs.lstat(file);
    if (!info.isFile() || info.size > 1024 * 1024) return true;
    return JSON.parse(await fs.readFile(file, "utf8"))?.httpProxy !== undefined;
  } catch (error) {
    // If settings cannot be inspected safely, leave proxy selection to Pi.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export async function applyPiSystemProxy(env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  if (process.platform !== "darwin" || env.PI_CODING_AGENT_DIR ||
      Object.keys(env).some(key => /^(https?|all)_proxy$/i.test(key))) return;
  const proxy = await new Promise<string | undefined>(resolve => {
    execFile("/usr/sbin/scutil", ["--proxy"], { timeout: 1200, maxBuffer: 65536, encoding: "utf8" },
      (error, output) => resolve(error ? undefined : localHttpsProxy(output)));
  });
  if (!proxy) return;
  const configured = await Promise.all([
    hasProxySetting(join(homedir(), ".pi", "agent", "settings.json")),
    hasProxySetting(join(cwd, ".pi", "settings.json")),
  ]);
  if (!configured.some(Boolean)) env.HTTPS_PROXY = proxy;
}

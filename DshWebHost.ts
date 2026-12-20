import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { DshWebTransport } from "./DshWebTransport";

type Launch = Parameters<DshWebTransport["start"]>[0];
type Client = {
  sessionId: () => string | undefined;
  event: (event: any) => void;
  disconnect: () => void;
};

type Host = ReturnType<typeof startHost>;
const hosts = new Map<string, Host>();

// Stdin belongs to the plugin and closes when its private Web process should exit.
const LIFECYCLE = `
export const name = "pimate-stdio-lifetime";
export function apply() {
  process.stdin.once("end", () => process.emit("SIGTERM")).resume();
}
`;

function startHost(launch: Launch, cwd: string, management: boolean) {
  const clients = new Set<Client>();
  let directory: string | undefined;
  let closing: Promise<void> | undefined;
  const web = new DshWebTransport(() => {
    for (const client of [...clients]) {
      try { client.disconnect(); } catch { /* Notify every owner. */ }
    }
  });
  const ready = (async () => {
    directory = await mkdtemp(join(tmpdir(), "pimate-dsh-"));
    const lifecycle = join(directory, "lifecycle.mjs");
    const patch = join(directory, "web.patch.json");
    await writeFile(lifecycle, LIFECYCLE, { mode: 0o600 });
    await writeFile(patch, JSON.stringify([
      ...["session-title-llm", "schedule", ...(management ? [] : ["config-editor", "settings", "hmr"])]
        .map(id => ({ id, disabled: true })),
      { insert: [{ id: "pimate-stdio-lifetime", name: lifecycle }] },
    ]), { mode: 0o600 });
    if (closing) throw new Error("DSH startup cancelled.");
    await web.start(launch, cwd, patch, management ? undefined : event => {
      if (typeof event?.eventId !== "string") return;
      if (event.type === "cancel") {
        for (const client of clients) client.event(event);
      } else if (event.type === "waterfall") {
        const owner = [...clients].find(client => client.sessionId() === event.agentId);
        if (owner) owner.event(event);
        else if (event.event === "approval/request" || event.event === "user-questions/request") {
          void web.answer(event.eventId, event.event === "approval/request" ? "rejected" : { cancelled: true }).catch(() => {});
        }
      }
    });
    return web;
  })();
  ready.catch(() => {});
  return {
    clients, ready,
    get closing() { return closing; },
    close() {
      closing ??= Promise.resolve().then(async () => {
        try {
          await web.close();
        } finally {
          await ready.catch(() => {});
          if (directory) await rm(directory, { recursive: true, force: true });
        }
      });
      return closing;
    },
  };
}

export async function acquireDshWeb(launch: Launch, cwd: string, client: Client, management = false) {
  const key = JSON.stringify([cwd, launch.cmd, launch.args, management]);
  let host = hosts.get(key);
  while (host?.closing) {
    await host.closing.catch(() => {});
    if (hosts.get(key) === host) hosts.delete(key);
    host = hosts.get(key);
  }
  if (!host) {
    host = startHost(launch, cwd, management);
    hosts.set(key, host);
  }
  const shared = host;
  shared.clients.add(client);
  return {
    ready: shared.ready,
    assertAvailable(sessionId: string) {
      if ([...shared.clients].some(other => other !== client && other.sessionId() === sessionId)) {
        throw new Error("This DSH session is already open in another tab.");
      }
    },
    async release() {
      shared.clients.delete(client);
      if (shared.clients.size) return;
      try { await shared.close(); }
      finally { if (hosts.get(key) === shared) hosts.delete(key); }
    },
  };
}

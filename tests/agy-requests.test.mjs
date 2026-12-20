import assert from "node:assert/strict";
import { test } from "node:test";
import { Module } from "node:module";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../", import.meta.url));
const tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "pimate-agy-requests-"));
const previousHome = process.env.HOME;
process.env.HOME = tempHome;

const bundle = await build({
  stdin: {
    contents: 'export * from "./AgyRequestStore"; export * from "./AgyUsageStore";',
    resolveDir: root,
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  logLevel: "silent",
});
const compiled = new Module(`${root}agy-requests-test.cjs`);
compiled.paths = Module._nodeModulePaths(root);
compiled._compile(bundle.outputFiles[0].text, `${root}agy-requests-test.cjs`);
const { AgyRequestStore, getAgyRequestStorePath, AgyUsageStore, getAgyUsageStorePath } = compiled.exports;

test.after(async () => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  await fs.rm(tempHome, { recursive: true, force: true });
});

test("AGY request ledger keeps prompt count separate from usage snapshots", async () => {
  const observedAt = Date.now();
  AgyRequestStore.record({ conversationId: "same-conversation", model: "gemini-test", observedAt });
  AgyRequestStore.record({ conversationId: "same-conversation", model: "gemini-test", observedAt });
  await AgyRequestStore.flush();

  const records = await AgyRequestStore.readAll();
  assert.equal(records.length, 2);
  assert.ok(records.every((record) => !("prompt" in record)));

  const raw = await fs.readFile(getAgyRequestStorePath(), "utf8");
  assert.equal(raw.trim().split(/\r?\n/).length, 2);
  assert.ok(raw.includes('"version":1'));
});

test("AGY readers see another window's journal updates, including a lower turn count after a reset", async () => {
  const record = { conversationId: "external", model: "model", observedAt: 500 };
  const requestFile = getAgyRequestStorePath();
  await AgyRequestStore.readAll();
  await fs.appendFile(requestFile, JSON.stringify({ version: 1, record }) + "\n");
  assert.equal((await AgyRequestStore.readAll()).filter(r => r.conversationId === "external").length, 1);

  const make = (numTurns, observedAt, total) => ({
    ...record, numTurns, observedAt, cwd: "/", origin: "pimate",
    cumulative: { input: total, output: 0, cacheRead: 0, thinking: 0, total },
  });
  AgyUsageStore.record(make(8, 100, 5000));
  await AgyUsageStore.flush();
  const usageFile = getAgyUsageStorePath();
  const other = [make(1, 200, 40), make(2, 300, 0)];
  await fs.appendFile(usageFile, other.map(snapshot => JSON.stringify({ version: 1, snapshot })).join("\n") + "\n");
  assert.equal((await AgyUsageStore.getLatest("external")).cumulative.total, 40);
  AgyUsageStore.record(make(undefined, 400, 65));
  assert.equal((await AgyUsageStore.getLatest("external")).cumulative.total, 65);
  await AgyUsageStore.flush();
  assert.equal((await AgyUsageStore.getLatest("external")).observedAt, 400);
});

test("AGY journals preserve the next valid record after a truncated tail", async () => {
  const file = getAgyRequestStorePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, '{"version":1,"record":{');
  AgyRequestStore.record({ conversationId: "after-partial", model: "model", observedAt: 600 });
  await AgyRequestStore.flush();
  const lines = (await fs.readFile(file, "utf8")).trimEnd().split("\n");
  assert.equal(JSON.parse(lines.at(-1)).record.conversationId, "after-partial");
});

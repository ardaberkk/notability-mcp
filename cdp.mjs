import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { LAUNCH_ARGUMENTS } from "./patch/patch.mjs";

const PORT = Number(process.env.NOTABILITY_DEBUG_PORT ?? 9222);
const APP_PATH = process.env.NOTABILITY_PATH ?? `${process.env.LOCALAPPDATA}\\Programs\\notability-desktop\\Notability.exe`;
const APP_URL_PREFIX = "notability://bundle/app";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const run = promisify(execFile);
const WINDOW_SCRIPT = fileURLToPath(new URL("./window.ps1", import.meta.url));

export async function windowState(action = "state") {
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", WINDOW_SCRIPT, action]);
  return stdout.trim();
}

async function listTargets() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    return await response.json();
  } catch {
    return null;
  }
}

async function relaunchApp() {
  await run("taskkill", ["/IM", "Notability.exe"]).catch(() => {});
  await sleep(4000);
  await run("taskkill", ["/IM", "Notability.exe", "/F"]).catch(() => {});
  await sleep(1500);
  spawn(APP_PATH, LAUNCH_ARGUMENTS, { detached: true, stdio: "ignore" }).unref();
}

async function findAppTarget() {
  if (!(await listTargets())) await relaunchApp();
  for (let attempt = 0; attempt < 40; attempt++) {
    const targets = await listTargets();
    const app = targets?.find((t) => t.type === "page" && t.url.startsWith(APP_URL_PREFIX));
    if (app) return app;
    await sleep(1000);
  }
  throw new Error(`Notability did not open with its debug port on ${PORT}.`);
}

async function connect() {
  const target = await findAppTarget();
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error("Could not connect to Notability.")), { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    const handlers = pending.get(message.id);
    if (!handlers) return;
    pending.delete(message.id);
    if (message.error) handlers.reject(new Error(message.error.message));
    else handlers.resolve(message.result);
  });
  socket.addEventListener("close", () => {
    session = null;
    for (const handlers of pending.values()) handlers.reject(new Error("Notability closed the connection."));
    pending.clear();
  });
  return {
    send: (method, params = {}) => new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    }),
  };
}

let session = null;

export function startHeartbeat(intervalMs = 3000) {
  const beat = async () => {
    if (!(await listTargets())?.some((t) => t.type === "page" && t.url.startsWith(APP_URL_PREFIX))) return;
    await cdp("Runtime.evaluate", { expression: "window.__notabilityMcpHeartbeat = Date.now()" }).catch(() => {});
  };
  beat();
  return setInterval(beat, intervalMs).unref();
}

export async function cdp(method, params) {
  session ??= connect().catch((error) => {
    session = null;
    throw error;
  });
  return (await session).send(method, params);
}

function pageDb() {
  const request = (r) => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const open = async (prefix) => {
    const info = (await indexedDB.databases()).find((d) => d.name.startsWith(`${prefix}.`));
    if (!info) throw new Error(`No ${prefix} database found. Is anyone signed in to Notability?`);
    return request(indexedDB.open(info.name));
  };
  const query = async (prefix, store, op) => {
    const db = await open(prefix);
    try {
      return await request(op(db.transaction(store).objectStore(store)));
    } finally {
      db.close();
    }
  };
  return {
    all: (prefix, store) => query(prefix, store, (s) => s.getAll()),
    get: (prefix, store, key) => query(prefix, store, (s) => s.get(key)),
    hasKey: async (prefix, store, key) => (await query(prefix, store, (s) => s.count(key))) > 0,
  };
}

export async function inPage(fn, arg) {
  const expression = `(async () => (${fn})((${pageDb})(), ${JSON.stringify(arg ?? null)}))()`;
  const result = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) {
    throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
  }
  return result.result.value;
}

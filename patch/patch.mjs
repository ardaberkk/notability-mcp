import { readFile, writeFile, copyFile, rm, access, mkdir } from "node:fs/promises";
import { DATA_DIR, SETUP_MARKER } from "../config.mjs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const APP_DIST = join(process.env.LOCALAPPDATA, "Programs", "notability-desktop", "resources", "app-dist");
const INDEX = join(APP_DIST, "index.html");
const BACKUP = join(APP_DIST, "index.html.mcp-backup");
const SCRIPT_NAME = "mcp-indicator.js";
const SCRIPT_SOURCE = fileURLToPath(new URL(`./${SCRIPT_NAME}`, import.meta.url));
const SHORTCUTS_SCRIPT = fileURLToPath(new URL("./shortcuts.ps1", import.meta.url));
const TAG = `<script data-notability-mcp src="/app/${SCRIPT_NAME}" defer></script>`;
export const LAUNCH_ARGUMENTS = [
  `--remote-debugging-port=${process.env.NOTABILITY_DEBUG_PORT ?? 9222}`,
  "--disable-features=CalculateNativeWinOcclusion",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
];

const run = promisify(execFile);
const exists = (path) => access(path).then(() => true, () => false);

async function shortcuts(action) {
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SHORTCUTS_SCRIPT, action], {
    env: { ...process.env, NOTABILITY_LAUNCH_ARGS: LAUNCH_ARGUMENTS.join(" ") },
  });
  const parsed = stdout.trim() ? JSON.parse(stdout) : [];
  return Array.isArray(parsed) ? parsed : [parsed];
}

export async function status() {
  const html = await readFile(INDEX, "utf8");
  return {
    patched: html.includes("data-notability-mcp"),
    scriptPresent: await exists(join(APP_DIST, SCRIPT_NAME)),
    backup: await exists(BACKUP),
    shortcuts: await shortcuts("status"),
  };
}

export async function apply() {
  const html = await readFile(INDEX, "utf8");
  await copyFile(SCRIPT_SOURCE, join(APP_DIST, SCRIPT_NAME));
  let page = "already patched; indicator script refreshed";
  if (!html.includes("data-notability-mcp")) {
    if (!html.includes("</head>")) throw new Error("index.html has an unexpected shape; not patching.");
    await writeFile(BACKUP, html);
    await writeFile(INDEX, html.replace("</head>", `  ${TAG}\n  </head>`));
    page = "patched";
  }
  await mkdir(DATA_DIR, { recursive: true });
  await writeFile(SETUP_MARKER, JSON.stringify({ setupAt: new Date().toISOString() }));
  return { page, shortcuts: await shortcuts("apply") };
}

export async function revert() {
  if (await exists(BACKUP)) {
    const original = await readFile(BACKUP, "utf8");
    if (original.includes("data-notability-mcp")) throw new Error("The backup is already patched; not restoring it.");
    await writeFile(INDEX, original);
    await rm(BACKUP);
  } else {
    const html = await readFile(INDEX, "utf8");
    await writeFile(INDEX, html.split("\n").filter((line) => !line.includes("data-notability-mcp")).join("\n"));
  }
  await rm(join(APP_DIST, SCRIPT_NAME), { force: true });
  await rm(SETUP_MARKER, { force: true });
  return { page: "reverted", shortcuts: await shortcuts("revert") };
}

export async function ensurePatched() {
  if (!(await exists(SETUP_MARKER))) return "setup not run; badge and launch flags left alone";
  const html = await readFile(INDEX, "utf8").catch(() => null);
  if (html === null) return "Notability not installed";
  const current = await readFile(join(APP_DIST, SCRIPT_NAME), "utf8").catch(() => null);
  const wanted = await readFile(SCRIPT_SOURCE, "utf8");
  const links = await shortcuts("status");
  const linksOk = links.every((l) => l.after === LAUNCH_ARGUMENTS.join(" "));
  if (html.includes("data-notability-mcp") && current === wanted && linksOk) return "ok";
  return apply();
}


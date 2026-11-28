import { readdir, rm, appendFile, mkdir, stat } from "node:fs/promises";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = process.env.NOTABILITY_BACKUP_DIR ?? join(homedir(), "Documents", "Notability Backups");
const KEEP = Number(process.env.NOTABILITY_BACKUP_KEEP ?? 3);
const LOG = join(ROOT, "backup.log");
const SERVER = join(dirname(fileURLToPath(import.meta.url)), "server.mjs");

const safe = (s) => (s || "Untitled").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim().slice(0, 100) || "Untitled";
const log = async (line) => {
  await mkdir(ROOT, { recursive: true });
  await appendFile(LOG, `${new Date().toISOString()} ${line}\n`);
  console.log(line);
};

const now = new Date();
const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
const target = join(ROOT, stamp);
const client = new Client({ name: "notability-backup", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER] }));
const call = async (name, args) => {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 180000 });
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
};

const { notes } = await call("list_notes", { limit: 5000 });
await log(`backup ${stamp}: ${notes.length} notes -> ${target}`);
const used = new Set();
let ok = 0;
let failed = 0;
let bytes = 0;
for (const note of notes) {
  const folder = join(target, ...(note.location ?? "Unfiled").split(" / ").map(safe));
  let file = join(folder, `${safe(note.title)}.note`);
  if (used.has(file.toLowerCase())) file = join(folder, `${safe(note.title)} (${note.id.slice(0, 8)}).note`);
  used.add(file.toLowerCase());
  try {
    const result = await call("export_note", { id: note.id, path: file });
    bytes += result.bytes;
    ok++;
  } catch (error) {
    failed++;
    await log(`FAIL ${note.title}: ${error.message.slice(0, 200)}`);
  }
}
await client.close();
await log(`backup ${stamp}: ${ok} exported, ${failed} failed, ${(bytes / 1e6).toFixed(0)} MB`);

if (failed === 0) {
  const backups = (await readdir(ROOT, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(e.name))
    .map((e) => e.name)
    .sort();
  for (const old of backups.slice(0, Math.max(0, backups.length - KEEP))) {
    await rm(join(ROOT, old), { recursive: true, force: true });
    await log(`removed old backup ${old} (keeping the newest ${KEEP})`);
  }
}
const size = await stat(target).then(() => "ok", () => "missing");
process.exit(failed === 0 && size === "ok" ? 0 : 1);

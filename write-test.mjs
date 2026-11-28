import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { callApp } from "./bridge.mjs";

const workDir = mkdtempSync(join(tmpdir(), "notability-mcp-test-"));
const client = new Client({ name: "write-test", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: "node", args: ["server.mjs"] }));

const results = [];
const createdNotes = new Set();
const createdFolders = [];

async function step(name, args, check) {
  const started = Date.now();
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content.find((c) => c.type === "text")?.text ?? "";
    if (result.isError) throw new Error(text);
    const parsed = text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : text;
    const problem = check?.(parsed, result.content);
    if (problem) throw new Error(problem);
    results.push(`PASS ${name} (${Date.now() - started} ms)`);
    return parsed;
  } catch (error) {
    results.push(`FAIL ${name}: ${error.message.slice(0, 300)}`);
    return null;
  }
}

async function expectError(name, args) {
  const result = await client.callTool({ name, arguments: args });
  results.push(result.isError ? `PASS ${name} errors as expected` : `FAIL ${name} should have errored`);
}

const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, "");
const parentTitle = `MCP Test ${stamp}`;
const childTitle = `MCP Test Child ${stamp}`;

const parent = await step("create_folder", { title: parentTitle }, (r) => (r.created?.title === parentTitle ? null : "wrong title"));
if (parent) createdFolders.push(parent.created.id);
const child = await step("create_folder", { title: childTitle, parent: parent?.created.id, color: "#2E7D32" }, (r) => (r.created?.parentId === parent?.created.id && r.created.color === "#2E7D32" ? null : "not nested or wrong color"));
if (child) createdFolders.unshift(child.created.id);

const note = await step("create_note", { title: "MCP test note", folder: parent?.created.id }, (r) => (r.created?.location === parentTitle ? null : `wrong location ${r.created?.location}`));
const noteId = note?.created.id;
if (noteId) createdNotes.add(noteId);

await step("rename_note", { id: noteId, title: "MCP test note renamed" }, (r) => (r.renamed?.title === "MCP test note renamed" ? null : "title not updated"));
await step("set_favorite", { id: noteId, favorite: true }, (r) => (r.updated?.favorite === true ? null : "not favorited"));
await step("list_notes", { favorites_only: true, limit: 500 }, (r) => (r.notes.some((n) => n.id === noteId) ? null : "missing from favorites"));
await step("set_favorite", { id: noteId, favorite: false }, (r) => (r.updated?.favorite === false ? null : "still favorited"));
await step("get_note_text", { id: noteId }, (r) => (r.pages >= 1 && r.title === "MCP test note renamed" ? null : JSON.stringify(r)));
await step("read_note", { id: noteId, max_views: 1 }, (r) => (String(r).includes("is empty") ? null : `expected an empty-note message, got ${String(r).slice(0, 80)}`));

await step("move_note", { id: noteId, folder: child?.created.id }, (r) => (r.moved?.location === `${parentTitle} / ${childTitle}` ? null : `location ${r.moved?.location}`));
await step("move_note", { id: noteId }, (r) => (r.moved?.location === null ? null : `still filed in ${r.moved?.location}`));
await step("move_note", { id: noteId, folder: parent?.created.id }, (r) => (r.moved?.location === parentTitle ? null : "not moved back"));

const copy = await step("duplicate_note", { id: noteId, title: "MCP test copy" }, (r) => (r.created?.title === "MCP test copy" && r.created.location === parentTitle ? null : JSON.stringify(r.created)));
if (copy) createdNotes.add(copy.created.id);

const exported = await step("export_note", { id: noteId, path: workDir }, (r) => (r.bytes > 0 ? null : "empty export"));
if (exported) {
  const imported = await step("import_note", { path: exported.exported, title: "MCP test imported", folder: child?.created.id }, (r) => (r.created?.title === "MCP test imported" && r.created.location === `${parentTitle} / ${childTitle}` ? null : JSON.stringify(r.created)));
  if (imported) createdNotes.add(imported.created.id);
}

const pdfPath = join(process.cwd(), "test-fixtures", "sample.pdf");
const pdfNote = await step("import_pdf", { path: pdfPath, title: "MCP test PDF", folder: parent?.created.id }, (r) => (r.created?.title === "MCP test PDF" ? null : JSON.stringify(r.created)));
if (pdfNote) {
  createdNotes.add(pdfNote.created.id);
  await step("read_note", { id: pdfNote.created.id, max_views: 1 }, (r, content) => {
    const image = content.find((c) => c.type === "image");
    if (image && process.env.SAVE_IMAGES) writeFileSync(join(process.env.SAVE_IMAGES, "pdf-read-check.jpeg"), Buffer.from(image.data, "base64"));
    if (!image) return "no image of the PDF page";
    return String(r).includes("still loading") ? "PDF pages never finished loading" : null;
  });
}

const batchFolder = `MCP Batch ${stamp}`;
await step("import_files", { paths: [workDir, pdfPath], folder: batchFolder, create_folder: true, dry_run: true }, (r) => (r.wouldImport?.length === 2 ? null : `expected 2 files, got ${JSON.stringify(r.wouldImport)}`));
await expectError("import_files", { paths: [join(workDir, "missing.pdf")], folder: batchFolder, create_folder: true });
const batchRun = await step("import_files", { paths: [workDir, pdfPath], folder: batchFolder, create_folder: true }, (r) => (r.imported === 2 && r.failed === 0 && r.folder?.title === batchFolder ? null : JSON.stringify(r)));
if (batchRun) {
  createdFolders.unshift(batchRun.folder.id);
  batchRun.results.forEach((r) => r.ok && createdNotes.add(r.id));
  await step("list_notes", { folder: batchRun.folder.id }, (r) => (r.total === 2 ? null : `folder holds ${r.total} notes`));
}
await expectError("import_files", { paths: [join(workDir, "nothing-here")] });

await step("trash_note", { id: noteId }, (r) => (r.trashed?.deleted ? null : "not trashed"));
await step("list_notes", { deleted_only: true, limit: 500 }, (r) => (r.notes.some((n) => n.id === noteId) ? null : "missing from Recently Deleted"));
await step("restore_note", { id: noteId }, (r) => (!r.restored?.deleted ? null : "still deleted"));

await step("rename_folder", { folder: child?.created.id, title: `${childTitle} renamed` }, (r) => (r.renamed?.title === `${childTitle} renamed` ? null : "not renamed"));
await step("set_folder_color", { folder: child?.created.id, color: "#1565C0" }, (r) => (r.updated?.color === "#1565C0" ? null : `color ${r.updated?.color}`));
await step("move_folder", { folder: child?.created.id }, (r) => (r.moved?.parentId === null ? null : "still nested"));
await step("move_folder", { folder: child?.created.id, parent: parent?.created.id }, (r) => (r.moved?.parentId === parent?.created.id ? null : "not nested again"));
await step("list_folders", {}, (r) => {
  const node = r.folders.find((f) => f.id === parent?.created.id);
  return node?.children.some((c) => c.id === child?.created.id) ? null : "tree missing the test folders";
});

const blocked = await client.callTool({ name: "delete_folder", arguments: { folder: parent?.created.id } });
results.push(blocked.isError ? "PASS delete_folder refuses a non-empty folder" : "FAIL delete_folder deleted a non-empty folder");

await callApp(async (db, ids) => {
  const manager = window.__notabilityMcp.collab.metadataManager;
  for (const id of ids) {
    await manager.deleteNote(id);
    await manager.permanentlyDeleteNote(id);
  }
}, [...createdNotes]);
const waitGone = async () => {
  for (let i = 0; i < 40; i++) {
    const remaining = await callApp(async (db, ids) => {
      const notes = await db.all("metadata", "note");
      return notes.filter((n) => ids.includes(n.id)).length;
    }, [...createdNotes]);
    if (remaining === 0) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
};
results.push((await waitGone()) ? "PASS cleanup removed the test notes" : "FAIL cleanup left test notes behind");

for (const id of createdFolders) await step("delete_folder", { folder: id }, (r) => (r.deleted ? null : "not deleted"));

await client.close();
rmSync(workDir, { recursive: true, force: true });
console.log(results.join("\n"));
const failed = results.filter((r) => r.startsWith("FAIL")).length;
console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);

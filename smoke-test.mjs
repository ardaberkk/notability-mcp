import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const imageDir = process.argv[2] ?? join(process.cwd(), "smoke-images");
mkdirSync(imageDir, { recursive: true });

const client = new Client({ name: "smoke-test", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: "node", args: ["server.mjs"] }));

const failures = [];

async function call(name, args, check) {
  const started = Date.now();
  try {
    const result = await client.callTool({ name, arguments: args });
    const text = result.content.find((c) => c.type === "text")?.text ?? "";
    const images = result.content.filter((c) => c.type === "image");
    images.forEach((image, index) => writeFileSync(join(imageDir, `${name}-${index + 1}.${image.mimeType.split("/")[1]}`), Buffer.from(image.data, "base64")));
    if (result.isError) throw new Error(text);
    const problem = check(text, images);
    if (problem) throw new Error(problem);
    console.log(`PASS ${name} ${JSON.stringify(args)} (${Date.now() - started} ms, ${images.length} images)`);
    return text;
  } catch (error) {
    failures.push(name);
    console.log(`FAIL ${name} ${JSON.stringify(args)}: ${error.message.slice(0, 300)}`);
    return null;
  }
}

async function expectError(name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) return console.log(`PASS ${name} ${JSON.stringify(args)} errors as expected`);
  failures.push(name);
  console.log(`FAIL ${name} ${JSON.stringify(args)}: expected an error`);
}

const tools = (await client.listTools()).tools.map((t) => t.name);
console.log(`tools: ${tools.join(", ")}`);

const foldersText = await call("list_folders", {}, (text) => (JSON.parse(text).folders.length ? null : "no folders"));
const firstSubject = foldersText && JSON.parse(foldersText).folders.find((s) => s.totalNotes > 0);

const notesText = await call("list_notes", { limit: 5 }, (text) => (JSON.parse(text).notes.length === 5 ? null : "expected 5 notes"));
const recent = notesText && JSON.parse(notesText).notes;

if (firstSubject) {
  await call("list_notes", { folder: firstSubject.title, limit: 500 }, (text) => {
    const parsed = JSON.parse(text);
    return parsed.total === firstSubject.totalNotes && parsed.notes.every((n) => n.location?.startsWith(firstSubject.title)) ? null : `folder filter mismatch: ${parsed.total} vs ${firstSubject.totalNotes}`;
  });
}
await call("list_notes", { unfiled_only: true, limit: 500 }, (text) => (JSON.parse(text).notes.every((n) => n.location === null) ? null : "filed note in unfiled list"));
await expectError("list_notes", { folder: "no such folder xyz" });
await expectError("get_note", { id: "00000000-0000-0000-0000-000000000000" });
await call("list_notes", { favorites_only: true, sort: "title" }, (text) => (JSON.parse(text).notes.every((n) => n.favorite) ? null : "non-favorite returned"));
await call("list_notes", { include_deleted: true, limit: 500 }, (text) => (JSON.parse(text).notes.some((n) => n.deleted) ? null : "no deleted notes listed"));

if (recent) {
  const word = recent[0].title.split(/\s+/)[0];
  await call("search_notes", { query: word }, (text) => (JSON.parse(text).notes.some((n) => n.id === recent[0].id) ? null : "search missed the note"));
  await call("get_note", { id: recent[0].id }, (text) => (JSON.parse(text).id === recent[0].id ? null : "wrong note"));
  await call("read_note", { id: recent[0].id, max_views: 2 }, (text, images) => (images.length >= 1 ? null : "no images"));
}

await client.close();
console.log(failures.length ? `\n${failures.length} failed: ${failures.join(", ")}` : "\nall passed");
process.exit(failures.length ? 1 : 0);

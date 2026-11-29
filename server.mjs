import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { cdp, inPage, sleep, windowState, startHeartbeat } from "./cdp.mjs";
import { registerWriteTools } from "./writeTools.mjs";
import { registerSearchTools } from "./searchTools.mjs";
import { ensureBridge } from "./bridge.mjs";
import { exportNotePdf, readPdfPages, savePdfCopy } from "./pdfRead.mjs";
import { ensurePatched } from "./patch/patch.mjs";

const json = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });
const isoDate = (ms) => (ms ? new Date(ms).toISOString() : null);
const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0);

async function loadLibrary() {
  return inPage(async (db) => {
    const organizers = await db.all("metadata", "organizer");
    const notes = await db.all("metadata", "note");
    const library = await db.get("metadata", "library", "library");
    return {
      privateWorkspaceId: library?.privateWorkspaceId,
      organizers: organizers.map((o) => ({
        id: o.id,
        title: o.title,
        type: o.organizerType,
        parentId: o.parentId ?? null,
        order: o.siblingOrder,
        workspaceId: o.workspaceId,
        color: o.subjectHexColor ?? null,
        emoji: o.subjectEmoji ?? null,
        isLocked: Boolean(o.subjectIsLocked),
      })),
      notes: notes.map((n) => ({
        id: n.id,
        title: n.title,
        workspaceId: n.workspaceId,
        subjectId: n.subjectId ?? null,
        folderId: n.folderId ?? null,
        createdAt: n.createdAt,
        updatedAt: n.updatedAt,
        lastOpened: n.lastOpened,
        isFavorited: n.isFavorited,
        hasRecordings: n.hasRecordings,
        deletedAt: n.deletedAt ?? null,
      })),
    };
  });
}

function describeNote(note, organizersById) {
  const location = folderPath(organizersById, note.folderId ?? note.subjectId);
  return {
    id: note.id,
    title: note.title,
    location: location || null,
    created: isoDate(note.createdAt),
    updated: isoDate(note.updatedAt),
    lastOpened: isoDate(note.lastOpened),
    favorite: note.isFavorited,
    hasRecordings: note.hasRecordings,
    ...(note.deletedAt ? { deleted: isoDate(note.deletedAt) } : {}),
  };
}

function resolveOrganizers(library, nameOrId) {
  const needle = nameOrId.toLowerCase();
  const matches = library.organizers.filter((o) => o.id === nameOrId || o.title.toLowerCase() === needle);
  if (matches.length === 0) throw new Error(`No subject or folder named "${nameOrId}". Use list_folders to see them.`);
  return matches;
}

function resolveOrganizer(library, nameOrId) {
  const matches = resolveOrganizers(library, nameOrId);
  if (matches.length > 1) throw new Error(`Several folders are named "${nameOrId}". Use its id instead: ${matches.map((o) => o.id).join(", ")}`);
  return matches[0];
}

function descendantIds(library, roots) {
  const ids = new Set(roots.map((o) => o.id));
  let grew = true;
  while (grew) {
    grew = false;
    for (const o of library.organizers) {
      if (ids.has(o.parentId) && !ids.has(o.id)) {
        ids.add(o.id);
        grew = true;
      }
    }
  }
  return ids;
}

function folderPath(organizersById, id) {
  const parts = [];
  for (let o = organizersById.get(id); o; o = organizersById.get(o.parentId)) parts.unshift(o.title);
  return parts.join(" / ");
}

function findNote(library, id) {
  const note = library.notes.find((n) => n.id === id);
  if (!note) throw new Error(`No note with id ${id}. Use list_notes or search_notes to find ids.`);
  return note;
}

const SORTS = {
  lastOpened: (a, b) => (b.lastOpened ?? 0) - (a.lastOpened ?? 0),
  updated: (a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0),
  created: (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
  title: (a, b) => a.title.localeCompare(b.title),
};

let queue = Promise.resolve();
function exclusive(task) {
  const result = queue.then(task, task);
  queue = result.catch(() => {});
  return result;
}

async function navigate(path) {
  await inPage(async (db, p) => {
    history.pushState({}, "", p);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

async function waitFor(check, arg, timeoutMs, failure) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await inPage(check, arg)) return;
    await sleep(400);
  }
  throw new Error(failure);
}

const SCROLL_SETTLE_MS = 900;
const PDF_RENDER_TIMEOUT_MS = 25000;

async function openNote(note) {
  await ensureBridge();
  await navigate(`/app/note/${note.id}`);
  await waitFor(async (db, id) => {
    if (!location.pathname.includes(id)) return false;
    const session = window.__notabilityMcp.collab.noteManager._sessionStorage?.get(id);
    if (!session) return false;
    if (session.isVoidOfContent()) return true;
    return [...document.querySelectorAll("canvas")].some((c) => c.getBoundingClientRect().width > 300);
  }, note.id, 20000, `"${note.title}" did not finish loading in Notability.`);
  await sleep(SCROLL_SETTLE_MS);
}

async function measureScroller() {
  return inPage(async () => {
    const area = (e) => e.getBoundingClientRect().width * e.getBoundingClientRect().height;
    const canvas = [...document.querySelectorAll("canvas")].sort((a, b) => area(b) - area(a))[0];
    const contentLeft = canvas ? Math.max(0, canvas.getBoundingClientRect().left) : 0;
    const scroller = [...document.querySelectorAll("div")]
      .filter((e) => /scroll|auto/.test(getComputedStyle(e).overflowY) && e.getBoundingClientRect().height > 300)
      .filter((e) => e.getBoundingClientRect().right > contentLeft + 1)
      .sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
    if (!scroller) {
      const top = canvas ? Math.max(0, canvas.getBoundingClientRect().top) : 0;
      return { scrolls: false, x: contentLeft, y: top, width: innerWidth - contentLeft, height: innerHeight - top, scrollHeight: innerHeight - top };
    }
    const rect = scroller.getBoundingClientRect();
    return { scrolls: true, x: contentLeft, y: rect.top, width: rect.right - contentLeft, height: scroller.clientHeight, scrollHeight: scroller.scrollHeight };
  });
}

async function captureViews(note, startView, maxViews) {
  let box = await measureScroller();
  for (let attempt = 0; attempt < 8 && !box.scrolls; attempt++) {
    await sleep(400);
    box = await measureScroller();
  }
  const step = Math.round(box.height * 0.85);
  const totalViews = 1 + Math.max(0, Math.ceil((box.scrollHeight - box.height) / step));
  if (startView > totalViews) throw new Error(`"${note.title}" only has ${totalViews} views.`);
  const endView = Math.min(totalViews, startView + maxViews - 1);
  const center = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const wheel = (deltaY) => inPage(async (db, { x, y, deltaY }) => {
    document.elementFromPoint(x, y)?.dispatchEvent(new WheelEvent("wheel", { deltaY, clientX: x, clientY: y, bubbles: true, cancelable: true }));
  }, { ...center, deltaY });
  await wheel(-box.scrollHeight * 2);
  if (startView > 1) await wheel((startView - 1) * step);
  await sleep(SCROLL_SETTLE_MS);
  const images = [];
  let pendingPdf = false;
  for (let view = startView; view <= endView; view++) {
    if (view > startView) {
      await wheel(step);
      await sleep(SCROLL_SETTLE_MS);
    }
    if (!(await waitForPdfPages())) pendingPdf = true;
    const shot = await cdp("Page.captureScreenshot", {
      format: "jpeg",
      quality: 85,
      clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 },
    });
    images.push({ type: "image", data: shot.data, mimeType: "image/jpeg" });
  }
  const more = endView < totalViews ? ` Call read_note again with start_view=${endView + 1} for the rest.` : "";
  const warning = pendingPdf ? " Some PDF pages were still loading and may show as blank." : "";
  return { text: `"${note.title}": views ${startView} to ${endView} of ${totalViews}, top to bottom. Consecutive views overlap slightly.${more}${warning}`, images };
}

async function waitForPdfPages() {
  const deadline = Date.now() + PDF_RENDER_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const loading = await inPage(async () => [...document.querySelectorAll("[class*=PdfPageSpinner]")].some((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.bottom > 0 && r.top < innerHeight;
    }));
    if (!loading) return true;
    await sleep(500);
  }
  return false;
}

async function ensureRenderable() {
  if (await inPage(async () => document.visibilityState === "visible")) return { restored: false };
  const restored = (await windowState()) === "minimized";
  if (restored) await windowState("restore");
  await sleep(800);
  if (await inPage(async () => document.visibilityState === "visible")) return { restored };
  if (restored) await windowState("minimize");
  throw new Error("Notability's window is covered by other windows, so it won't draw pages. Quit Notability and call read_note again: the server reopens it with settings that keep it drawing in the background.");
}

async function withNoteOpen(note, task) {
  const { restored } = await ensureRenderable();
  const previousPath = await inPage(async () => location.pathname);
  try {
    await openNote(note);
    return await task();
  } finally {
    await navigate(previousPath).catch(() => {});
    if (restored) await windowState("minimize").catch(() => {});
  }
}

export const server = new McpServer({ name: "notability", version: "1.0.0" });

server.registerTool("list_folders", {
  description: "List Notability subjects and folders as a tree. Each node shows notes directly inside it and notes including subfolders.",
  inputSchema: {},
}, async () => {
  const library = await loadLibrary();
  const live = library.notes.filter((n) => !n.deletedAt);
  const ids = new Set(library.organizers.map((o) => o.id));
  const toNode = (o) => {
    const children = library.organizers.filter((c) => c.parentId === o.id).sort(byOrder).map(toNode);
    const notes = live.filter((n) => n.subjectId === o.id || n.folderId === o.id).length;
    return { id: o.id, title: o.title, notes, totalNotes: notes + children.reduce((sum, c) => sum + c.totalNotes, 0), children };
  };
  const roots = library.organizers.filter((o) => !ids.has(o.parentId)).sort(byOrder);
  return json({
    folders: roots.map(toNode),
    unfiledNotes: live.filter((n) => !ids.has(n.subjectId) && !ids.has(n.folderId)).length,
    totalNotes: live.length,
  });
});

server.registerTool("list_notes", {
  description: "List Notability notes with their subject or folder, dates, favorite and recording flags.",
  inputSchema: {
    folder: z.string().optional().describe("Subject or folder name (case-insensitive) or id. Includes its subfolders."),
    unfiled_only: z.boolean().optional().describe("Only notes outside any folder"),
    favorites_only: z.boolean().optional(),
    with_recordings_only: z.boolean().optional(),
    include_deleted: z.boolean().optional().describe("Include notes in Recently Deleted"),
    deleted_only: z.boolean().optional().describe("Only notes in Recently Deleted"),
    sort: z.enum(["lastOpened", "updated", "created", "title"]).optional().describe("Default lastOpened"),
    limit: z.number().int().min(1).max(5000).optional().describe("Default 50"),
  },
}, async ({ folder, unfiled_only, favorites_only, with_recordings_only, include_deleted, deleted_only, sort, limit }) => {
  const library = await loadLibrary();
  const organizersById = new Map(library.organizers.map((o) => [o.id, o]));
  let notes = library.notes.filter((n) => (deleted_only ? n.deletedAt : include_deleted || !n.deletedAt));
  if (folder) {
    const ids = descendantIds(library, resolveOrganizers(library, folder));
    notes = notes.filter((n) => ids.has(n.subjectId) || ids.has(n.folderId));
  }
  if (unfiled_only) notes = notes.filter((n) => !organizersById.has(n.subjectId) && !organizersById.has(n.folderId));
  if (favorites_only) notes = notes.filter((n) => n.isFavorited);
  if (with_recordings_only) notes = notes.filter((n) => n.hasRecordings);
  notes.sort(SORTS[sort ?? "lastOpened"]);
  const shown = notes.slice(0, limit ?? 50);
  return json({ total: notes.length, shown: shown.length, notes: shown.map((n) => describeNote(n, organizersById)) });
});

server.registerTool("search_notes", {
  description: "Find Notability notes whose title, subject or folder contains the query (case-insensitive). Does not search handwriting.",
  inputSchema: {
    query: z.string().min(1),
    limit: z.number().int().min(1).max(200).optional().describe("Default 25"),
  },
}, async ({ query, limit }) => {
  const library = await loadLibrary();
  const organizersById = new Map(library.organizers.map((o) => [o.id, o]));
  const needle = query.toLowerCase();
  const matches = library.notes
    .filter((n) => !n.deletedAt)
    .sort(SORTS.lastOpened)
    .map((n) => describeNote(n, organizersById))
    .filter((n) => n.title.toLowerCase().includes(needle) || (n.location ?? "").toLowerCase().includes(needle));
  return json({ total: matches.length, notes: matches.slice(0, limit ?? 25) });
});

server.registerTool("get_note", {
  description: "Get one Notability note's details and its thumbnail image, if one is cached.",
  inputSchema: { id: z.string() },
}, async ({ id }) => {
  const library = await loadLibrary();
  const note = findNote(library, id);
  const organizersById = new Map(library.organizers.map((o) => [o.id, o]));
  const thumbnail = await inPage(async (db, noteId) => {
    const record = await db.get("note", "thumbnail", noteId);
    if (!record?.bytes) return null;
    const bytes = new Uint8Array(await record.bytes.arrayBuffer());
    let binary = "";
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return { data: btoa(binary), mimeType: record.bytes.type || "image/png" };
  }, id);
  const content = [{ type: "text", text: JSON.stringify(describeNote(note, organizersById), null, 2) }];
  if (thumbnail) content.push({ type: "image", ...thumbnail });
  return { content };
});

async function readNoteScreen(note, startView, maxViews) {
  return withNoteOpen(note, async () => {
    const empty = await inPage(async (db, noteId) => window.__notabilityMcp.collab.noteManager._sessionStorage.get(noteId).isVoidOfContent(), note.id);
    return empty ? { text: `"${note.title}" is empty.`, images: [] } : captureViews(note, startView, maxViews);
  });
}

async function readNotePdf(note, startPage, maxPages, images, savePath) {
  const { pages: total } = await exportNotePdf(note.id, note.updatedAt);
  if (startPage > total) throw new Error(`"${note.title}" only has ${total} pages.`);
  const saved = savePath ? await savePdfCopy(savePath) : null;
  const result = await readPdfPages(startPage, maxPages, images);
  const end = result.pages.at(-1)?.number ?? startPage;
  const content = [];
  const header = `"${note.title}": pages ${startPage}–${end} of ${total} (exported by Notability as PDF, kept in memory only).`
    + (end < total ? ` Call read_note again with start_page=${end + 1} for the rest.` : "")
    + (saved ? ` Saved a copy to ${savePath} (${(saved / 1e6).toFixed(1)} MB).` : "");
  content.push({ type: "text", text: header });
  for (const page of result.pages) {
    content.push({ type: "text", text: `--- Page ${page.number} ---\n${page.text || (page.image ? "(no text layer: handwriting or drawing, see image)" : "(blank)")}` });
    if (page.image) content.push({ type: "image", data: page.image, mimeType: "image/jpeg" });
  }
  return content;
}

server.registerTool("read_note", {
  description: "Read a Notability note. By default Notability exports it as a PDF in memory (nothing is saved to disk); you get each page's text, plus a page image where there is handwriting, drawings or no text. mode \"screen\" instead captures the note from the app window. Long notes come back in batches.",
  inputSchema: {
    id: z.string(),
    mode: z.enum(["pdf", "screen"]).optional().describe("Default pdf. Falls back to screen if the PDF export fails."),
    start_page: z.number().int().min(1).optional().describe("pdf mode: 1-based page to start from. Default 1"),
    max_pages: z.number().int().min(1).max(30).optional().describe("pdf mode: default 10"),
    images: z.enum(["auto", "all", "none"]).optional().describe("pdf mode: auto (default) = images only for pages with handwriting, drawings or little text"),
    save_pdf: z.string().optional().describe("pdf mode: optional file path to also save the exported PDF. Omit to keep nothing on disk."),
    start_view: z.number().int().min(1).optional().describe("screen mode: 1-based view to start from. Default 1"),
    max_views: z.number().int().min(1).max(20).optional().describe("screen mode: default 8"),
  },
}, async ({ id, mode, start_page, max_pages, images, save_pdf, start_view, max_views }) => exclusive(async () => {
  const library = await loadLibrary();
  const note = findNote(library, id);
  if (mode !== "screen") {
    try {
      return { content: await readNotePdf(note, start_page ?? 1, max_pages ?? 10, images ?? "auto", save_pdf) };
    } catch (error) {
      const { text, images: shots } = await readNoteScreen(note, start_view ?? 1, max_views ?? 8);
      return { content: [{ type: "text", text: `PDF export failed (${error.message}); showing the note from the app window instead.\n${text}` }, ...shots] };
    }
  }
  const { text, images: shots } = await readNoteScreen(note, start_view ?? 1, max_views ?? 8);
  return { content: [{ type: "text", text }, ...shots] };
}));

registerWriteTools(server, { loadLibrary, findNote, resolveOrganizer, descendantIds, describeNote, exclusive });
registerSearchTools(server, { loadLibrary, findNote, describeNote, exclusive });

export async function startServer() {
  await server.connect(new StdioServerTransport());
  startHeartbeat();
  ensurePatched().then(
    (result) => console.error(`notability-mcp setup: ${typeof result === "string" ? result : JSON.stringify(result)}`),
    (error) => console.error(`notability-mcp setup failed: ${error.message}`),
  );
}

if (process.argv[1]?.endsWith("server.mjs")) await startServer();

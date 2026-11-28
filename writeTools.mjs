import { readFile, writeFile, mkdir, readdir, stat } from "node:fs/promises";
import { basename, dirname, join, extname } from "node:path";
import { homedir } from "node:os";
import { z } from "zod";
import { callApp } from "./bridge.mjs";
import { inPage, sleep } from "./cdp.mjs";

const SYNC_TIMEOUT_MS = 20000;
const CONFIRM_DELAY_MS = 1500;
const TRANSFER_CHUNK = 4 * 1024 * 1024;
const DEFAULT_EXPORT_DIR = join(homedir(), "Documents", "Notability Exports");
const HEX_COLOR = /^#[0-9A-Fa-f]{6}$/;

const json = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

async function pendingMutations() {
  return inPage(async (db) => (await db.all("metadata", "mutation")).length);
}

async function recordMatches(store, id, expect) {
  return inPage(async (db, { store, id, expect }) => {
    const record = await db.get("metadata", store, id);
    if (expect === null) return !record;
    if (!record) return false;
    return Object.entries(expect).every(([key, value]) => {
      if (value === "__set__") return record[key] != null;
      if (value === "__unset__") return record[key] == null;
      return record[key] === value;
    });
  }, { store, id, expect });
}

async function waitForSync(store, id, expect, label) {
  const deadline = Date.now() + SYNC_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await pendingMutations()) === 0 && (await recordMatches(store, id, expect))) {
      await sleep(CONFIRM_DELAY_MS);
      if (await recordMatches(store, id, expect)) return;
      throw new Error(`${label} was undone by Notability's server. The change was rejected.`);
    }
    await sleep(300);
  }
  throw new Error(`${label} was sent to Notability but hasn't synced after ${SYNC_TIMEOUT_MS / 1000}s. Check the app's connection.`);
}

function bottomOrder(siblings) {
  return siblings.length ? Math.max(...siblings.map((o) => o.order ?? 0)) + 500 : 500;
}

function safeFileName(title) {
  return (title || "Untitled").replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").trim().slice(0, 120) || "Untitled";
}

export function registerWriteTools(server, { loadLibrary, findNote, resolveOrganizer, descendantIds, describeNote, exclusive }) {
  const describe = async (id) => {
    const library = await loadLibrary();
    const organizersById = new Map(library.organizers.map((o) => [o.id, o]));
    return describeNote(findNote(library, id), organizersById);
  };
  const describeFolder = async (id) => {
    const library = await loadLibrary();
    const folder = library.organizers.find((o) => o.id === id);
    return folder && { id: folder.id, title: folder.title, parentId: folder.parentId, color: folder.color };
  };
  const targetFolder = (library, folder) => (folder ? resolveOrganizer(library, folder) : null);
  const workspaceFor = (library, folder) => folder?.workspaceId ?? library.privateWorkspaceId;

  server.registerTool("create_folder", {
    description: "Create a Notability subject (top level) or a folder inside another folder.",
    inputSchema: {
      title: z.string().min(1),
      parent: z.string().optional().describe("Parent folder name or id. Omit for a top-level subject."),
      color: z.string().regex(HEX_COLOR).optional().describe("Hex color like #ED5E00. Defaults to the parent's color."),
    },
  }, async ({ title, parent, color }) => exclusive(async () => {
    const library = await loadLibrary();
    const parentFolder = targetFolder(library, parent);
    const siblings = library.organizers.filter((o) => (o.parentId ?? null) === (parentFolder?.id ?? null));
    const id = crypto.randomUUID();
    const hexColor = color ?? parentFolder?.color ?? siblings[0]?.color ?? "#ED5E00";
    const placement = parentFolder ? { parentId: parentFolder.id } : { workspaceId: library.privateWorkspaceId };
    await callApp(async (db, args) => {
      await window.__notabilityMcp.collab.metadataManager.createFolder({ id: args.id, title: args.title, hexColor: args.hexColor, isLocked: false, siblingOrder: args.order, ...args.placement });
    }, { id, title, hexColor, order: bottomOrder(siblings), placement });
    await waitForSync("organizer", id, { title }, "Creating the folder");
    return json({ created: await describeFolder(id) });
  }));

  server.registerTool("rename_folder", {
    description: "Rename a Notability subject or folder.",
    inputSchema: { folder: z.string().describe("Folder name or id"), title: z.string().min(1) },
  }, async ({ folder, title }) => exclusive(async () => {
    const target = resolveOrganizer(await loadLibrary(), folder);
    await callApp(async (db, args) => window.__notabilityMcp.collab.metadataManager.setFolderTitle(args.id, args.title), { id: target.id, title });
    await waitForSync("organizer", target.id, { title }, "Renaming the folder");
    return json({ renamed: await describeFolder(target.id) });
  }));

  server.registerTool("set_folder_color", {
    description: "Change a Notability subject or folder's color.",
    inputSchema: { folder: z.string().describe("Folder name or id"), color: z.string().regex(HEX_COLOR).describe("Hex color like #2E7D32") },
  }, async ({ folder, color }) => exclusive(async () => {
    const target = resolveOrganizer(await loadLibrary(), folder);
    await callApp(async (db, args) => window.__notabilityMcp.collab.metadataManager.editFolder(args.id, args.title, args.color, args.isLocked, args.emoji ?? undefined), { ...target, color });
    await waitForSync("organizer", target.id, { subjectHexColor: color }, "Changing the folder color");
    return json({ updated: await describeFolder(target.id) });
  }));

  server.registerTool("move_folder", {
    description: "Move a Notability folder inside another folder, or to the top level.",
    inputSchema: {
      folder: z.string().describe("Folder name or id to move"),
      parent: z.string().optional().describe("New parent folder name or id. Omit to make it a top-level subject."),
    },
  }, async ({ folder, parent }) => exclusive(async () => {
    const library = await loadLibrary();
    const moving = resolveOrganizer(library, folder);
    const destination = targetFolder(library, parent);
    if (destination && descendantIds(library, [moving]).has(destination.id)) throw new Error("A folder can't be moved into itself or one of its subfolders.");
    const siblings = library.organizers.filter((o) => (o.parentId ?? null) === (destination?.id ?? null) && o.id !== moving.id);
    await callApp(async (db, args) => window.__notabilityMcp.collab.metadataManager.moveFolderToParent(args.id, args.order, args.parentId, args.workspaceId), {
      id: moving.id,
      order: bottomOrder(siblings),
      parentId: destination?.id ?? null,
      workspaceId: workspaceFor(library, destination),
    });
    await waitForSync("organizer", moving.id, { parentId: destination?.id ?? "__unset__" }, "Moving the folder");
    return json({ moved: await describeFolder(moving.id) });
  }));

  server.registerTool("reorder_folders", {
    description: "Set the order of folders that share a parent. Listed folders come first, in the given order; any others keep their relative order after them.",
    inputSchema: {
      parent: z.string().optional().describe("Parent folder name or id. Omit for the top level."),
      order: z.array(z.string()).min(1).describe("Folder titles (case-insensitive) or ids, in the wanted order"),
    },
  }, async ({ parent, order }) => exclusive(async () => {
    const library = await loadLibrary();
    const parentFolder = targetFolder(library, parent);
    const siblings = library.organizers
      .filter((o) => (o.parentId ?? null) === (parentFolder?.id ?? null) || (!parentFolder && !library.organizers.some((p) => p.id === o.parentId)))
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    const pick = (key) => siblings.find((s) => s.id === key || s.title.trim().toLowerCase() === key.trim().toLowerCase());
    const listed = order.map((key) => {
      const found = pick(key);
      if (!found) throw new Error(`"${key}" isn't a folder ${parentFolder ? `inside "${parentFolder.title}"` : "at the top level"}.`);
      return found;
    });
    const final = [...new Set([...listed, ...siblings])];
    for (const [index, folder] of final.entries()) {
      const siblingOrder = (index + 1) * 100;
      if (folder.order === siblingOrder) continue;
      await callApp(async (db, args) => window.__notabilityMcp.collab.metadataManager.setFolderSiblingOrder(args.id, args.order), { id: folder.id, order: siblingOrder });
      await waitForSync("organizer", folder.id, { siblingOrder }, `Reordering "${folder.title}"`);
    }
    return json({ parent: parentFolder?.title ?? "(top level)", order: final.map((f) => f.title) });
  }));

  server.registerTool("delete_folder", {
    description: "Delete an empty Notability folder. Move or trash its notes and subfolders first.",
    inputSchema: { folder: z.string().describe("Folder name or id") },
  }, async ({ folder }) => exclusive(async () => {
    const library = await loadLibrary();
    const target = resolveOrganizer(library, folder);
    const subfolders = library.organizers.filter((o) => o.parentId === target.id).length;
    const notes = library.notes.filter((n) => n.folderId === target.id || n.subjectId === target.id).length;
    if (subfolders || notes) throw new Error(`"${target.title}" still holds ${notes} notes (including trashed ones) and ${subfolders} subfolders. Move them out first.`);
    await callApp(async (db, id) => window.__notabilityMcp.collab.metadataManager.deleteFolder(id), target.id);
    await waitForSync("organizer", target.id, null, "Deleting the folder");
    return json({ deleted: { id: target.id, title: target.title } });
  }));

  server.registerTool("move_note", {
    description: "Move a Notability note into a folder, or out of all folders (Unfiled).",
    inputSchema: { id: z.string(), folder: z.string().optional().describe("Folder name or id. Omit to make the note unfiled.") },
  }, async ({ id, folder }) => exclusive(async () => {
    const library = await loadLibrary();
    const note = findNote(library, id);
    const destination = targetFolder(library, folder);
    await callApp(async (db, args) => window.__notabilityMcp.collab.metadataManager.moveNoteToFolder(args.id, args.folderId, args.workspaceId), {
      id: note.id,
      folderId: destination?.id ?? null,
      workspaceId: workspaceFor(library, destination),
    });
    await waitForSync("note", note.id, { folderId: destination?.id ?? "__unset__" }, "Moving the note");
    return json({ moved: await describe(note.id) });
  }));

  server.registerTool("rename_note", {
    description: "Rename a Notability note.",
    inputSchema: { id: z.string(), title: z.string().min(1) },
  }, async ({ id, title }) => exclusive(async () => {
    const note = findNote(await loadLibrary(), id);
    await callApp(async (db, args) => {
      const { collab, titleType } = window.__notabilityMcp;
      const manager = collab.noteManager;
      const wasOpen = manager._sessionStorage?.get(args.id) !== undefined;
      const session = await manager.openNote(args.id);
      try {
        session.play([session.setMetadata({ title: titleType.init(args.title) })]);
      } finally {
        if (!wasOpen) await manager.closeNote(args.id);
      }
    }, { id: note.id, title });
    await waitForSync("note", note.id, { title }, "Renaming the note");
    return json({ renamed: await describe(note.id) });
  }));

  server.registerTool("set_favorite", {
    description: "Mark or unmark a Notability note as a favorite.",
    inputSchema: { id: z.string(), favorite: z.boolean() },
  }, async ({ id, favorite }) => exclusive(async () => {
    const note = findNote(await loadLibrary(), id);
    await callApp(async (db, args) => window.__notabilityMcp.collab.metadataManager.setNoteIsFavorited(args.id, args.favorite), { id: note.id, favorite });
    await waitForSync("note", note.id, { isFavorited: favorite }, "Updating the favorite");
    return json({ updated: await describe(note.id) });
  }));

  server.registerTool("trash_note", {
    description: "Move a Notability note to Recently Deleted. It can be brought back with restore_note.",
    inputSchema: { id: z.string() },
  }, async ({ id }) => exclusive(async () => {
    const note = findNote(await loadLibrary(), id);
    await callApp(async (db, noteId) => window.__notabilityMcp.collab.metadataManager.deleteNote(noteId), note.id);
    await waitForSync("note", note.id, { deletedAt: "__set__" }, "Trashing the note");
    return json({ trashed: await describe(note.id) });
  }));

  server.registerTool("restore_note", {
    description: "Bring a Notability note back from Recently Deleted.",
    inputSchema: { id: z.string() },
  }, async ({ id }) => exclusive(async () => {
    const note = findNote(await loadLibrary(), id);
    await callApp(async (db, noteId) => window.__notabilityMcp.collab.metadataManager.undeleteNote(noteId), note.id);
    await waitForSync("note", note.id, { deletedAt: "__unset__" }, "Restoring the note");
    return json({ restored: await describe(note.id) });
  }));

  server.registerTool("duplicate_note", {
    description: "Duplicate a Notability note, with all its pages and content.",
    inputSchema: {
      id: z.string(),
      title: z.string().optional().describe("Title for the copy. Default is the original title plus (copy)."),
      folder: z.string().optional().describe("Folder for the copy. Default is the original's folder."),
    },
  }, async ({ id, title, folder }) => exclusive(async () => {
    const library = await loadLibrary();
    const note = findNote(library, id);
    const destination = folder ? resolveOrganizer(library, folder) : library.organizers.find((o) => o.id === note.folderId) ?? null;
    const copyTitle = title ?? `${note.title} (copy)`;
    const newId = await callApp(async (db, args) => {
      const { collab } = window.__notabilityMcp;
      const copy = await collab.noteManager.duplicateNote(args.id, args.title, args.workspaceId);
      const copyId = copy.getNoteId();
      if (args.folderId) await collab.metadataManager.moveNoteToFolder(copyId, args.folderId, args.workspaceId);
      return copyId;
    }, { id: note.id, title: copyTitle, folderId: destination?.id ?? null, workspaceId: workspaceFor(library, destination) });
    await waitForSync("note", newId, { title: copyTitle, ...(destination ? { folderId: destination.id } : {}) }, "Duplicating the note");
    return json({ created: await describe(newId) });
  }));

  server.registerTool("create_note", {
    description: "Create a new, empty Notability note.",
    inputSchema: { title: z.string().min(1), folder: z.string().optional().describe("Folder name or id. Omit for Unfiled.") },
  }, async ({ title, folder }) => exclusive(async () => {
    const library = await loadLibrary();
    const destination = targetFolder(library, folder);
    const newId = await callApp(async (db, args) => {
      const { collab, titleType } = window.__notabilityMcp;
      const session = await collab.noteManager.createNewNote(crypto.randomUUID(), args.workspaceId);
      session.play([session.setMetadata({ title: titleType.init(args.title) })]);
      const noteId = session.getNoteId();
      if (args.folderId) await collab.metadataManager.moveNoteToFolder(noteId, args.folderId, args.workspaceId);
      return noteId;
    }, { title, folderId: destination?.id ?? null, workspaceId: workspaceFor(library, destination) });
    await waitForSync("note", newId, { title, ...(destination ? { folderId: destination.id } : {}) }, "Creating the note");
    return json({ created: await describe(newId) });
  }));

  server.registerTool("get_note_text", {
    description: "Get a Notability note's typed text and page count without opening it on screen. Handwriting isn't included; use read_note for that.",
    inputSchema: { id: z.string() },
  }, async ({ id }) => exclusive(async () => {
    const note = findNote(await loadLibrary(), id);
    const result = await callApp(async (db, noteId) => {
      const manager = window.__notabilityMcp.collab.noteManager;
      const wasOpen = manager._sessionStorage?.get(noteId) !== undefined;
      const session = await manager.openNote(noteId);
      try {
        const model = session.model();
        return { title: session.getTitle(), pages: model.pages().length, text: model.text() };
      } finally {
        if (!wasOpen) await manager.closeNote(noteId);
      }
    }, note.id);
    return json({ id: note.id, ...result, hasTypedText: result.text.trim().length > 0 });
  }));

  server.registerTool("export_note", {
    description: "Export a Notability note as a .note file that Notability can import again.",
    inputSchema: {
      id: z.string(),
      path: z.string().optional().describe(`File or folder to save to. Default is ${DEFAULT_EXPORT_DIR}`),
    },
  }, async ({ id, path }) => exclusive(async () => {
    const note = findNote(await loadLibrary(), id);
    const size = await callApp(async (db, noteId) => {
      const exported = await window.__notabilityMcp.collab.noteManager.exportNoteToNtb(noteId);
      const blob = exported instanceof Blob ? exported : new Blob([exported]);
      window.__notabilityMcpDownload = new Uint8Array(await blob.arrayBuffer());
      return window.__notabilityMcpDownload.length;
    }, note.id);
    const parts = [];
    try {
      for (let offset = 0; offset < size; offset += TRANSFER_CHUNK) {
        const chunk = await inPage(async (db, { offset, length }) => {
          const bytes = window.__notabilityMcpDownload.subarray(offset, offset + length);
          let binary = "";
          for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          return btoa(binary);
        }, { offset, length: TRANSFER_CHUNK });
        parts.push(Buffer.from(chunk, "base64"));
      }
    } finally {
      await inPage(async () => { delete window.__notabilityMcpDownload; }).catch(() => {});
    }
    const bytes = Buffer.concat(parts);
    if (bytes.length !== size) throw new Error(`Export of "${note.title}" was incomplete (${bytes.length} of ${size} bytes).`);
    const fileName = `${safeFileName(note.title)}.note`;
    const target = !path ? join(DEFAULT_EXPORT_DIR, fileName) : extname(path).toLowerCase() === ".note" ? path : join(path, fileName);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes);
    return json({ exported: target, bytes: bytes.length });
  }));

  const importFile = async (path, kind) => {
    const bytes = await readFile(path);
    await callApp(async () => { window.__notabilityMcpUpload = []; });
    for (let offset = 0; offset < bytes.length; offset += TRANSFER_CHUNK) {
      await inPage(async (db, chunk) => { window.__notabilityMcpUpload.push(chunk); }, bytes.subarray(offset, offset + TRANSFER_CHUNK).toString("base64"));
    }
    return { name: basename(path), size: bytes.length, type: kind === "pdf" ? "application/pdf" : "application/octet-stream" };
  };

  const finishImport = async (library, newId, title, destination) => {
    if (title) {
      await callApp(async (db, args) => {
        const { collab, titleType } = window.__notabilityMcp;
        const session = await collab.noteManager.openNote(args.id);
        session.play([session.setMetadata({ title: titleType.init(args.title) })]);
      }, { id: newId, title });
    }
    if (destination) {
      await callApp(async (db, args) => window.__notabilityMcp.collab.metadataManager.moveNoteToFolder(args.id, args.folderId, args.workspaceId), {
        id: newId,
        folderId: destination.id,
        workspaceId: workspaceFor(library, destination),
      });
    }
    await waitForSync("note", newId, { ...(title ? { title } : { title: "__set__" }), ...(destination ? { folderId: destination.id } : {}) }, "Importing");
    return describe(newId);
  };

  server.registerTool("import_pdf", {
    description: "Import a PDF from disk as a new Notability note.",
    inputSchema: {
      path: z.string().describe("Path to a .pdf file"),
      title: z.string().optional().describe("Default is the file name"),
      folder: z.string().optional().describe("Folder name or id. Omit for Unfiled."),
    },
  }, async ({ path, title, folder }) => exclusive(async () => {
    const library = await loadLibrary();
    return json({ created: await importOne(library, path, title, targetFolder(library, folder)) });
  }));

  server.registerTool("import_note", {
    description: "Import a .note file (for example one made by export_note) as a new Notability note.",
    inputSchema: {
      path: z.string().describe("Path to a .note file"),
      title: z.string().optional(),
      folder: z.string().optional().describe("Folder name or id. Omit for Unfiled."),
    },
  }, async ({ path, title, folder }) => exclusive(async () => {
    const library = await loadLibrary();
    return json({ created: await importOne(library, path, title, targetFolder(library, folder)) });
  }));

  server.registerTool("import_files", {
    description: "Import many PDF and .note files at once. Pass files and/or directories; each directory's PDF and .note files are imported. Files are imported one at a time, and one failure doesn't stop the rest.",
    inputSchema: {
      paths: z.array(z.string()).min(1).describe("Files and/or directories"),
      recursive: z.boolean().optional().describe("Also look in subdirectories. Default false."),
      folder: z.string().optional().describe("Notability folder name or id to import into. Omit for Unfiled."),
      create_folder: z.boolean().optional().describe("Create the folder as a top-level subject if it doesn't exist. Default false."),
      dry_run: z.boolean().optional().describe("Only list what would be imported"),
    },
  }, async ({ paths, recursive, folder, create_folder, dry_run }) => exclusive(async () => {
    const files = await collectImportFiles(paths, recursive ?? false);
    if (files.length === 0) throw new Error("No .pdf or .note files found in those paths.");
    if (files.length > MAX_BATCH) throw new Error(`Found ${files.length} files. Import at most ${MAX_BATCH} at a time.`);
    if (dry_run) return json({ wouldImport: files });
    let library = await loadLibrary();
    let destination = null;
    if (folder) {
      const existing = library.organizers.filter((o) => o.id === folder || o.title.toLowerCase() === folder.toLowerCase());
      if (existing.length === 0 && create_folder) {
        destination = await createTopLevelFolder(library, folder);
        library = await loadLibrary();
      } else {
        destination = resolveOrganizer(library, folder);
      }
    }
    const results = [];
    for (const path of files) {
      try {
        const created = await importOne(library, path, undefined, destination);
        results.push({ path, ok: true, id: created.id, title: created.title });
      } catch (error) {
        results.push({ path, ok: false, error: error.message });
      }
    }
    return json({
      folder: destination ? { id: destination.id, title: destination.title } : null,
      imported: results.filter((r) => r.ok).length,
      failed: results.filter((r) => !r.ok).length,
      results,
    });
  }));

  async function importOne(library, path, title, destination) {
    const kind = importKind(path);
    if (!kind) throw new Error(`${basename(path)} isn't a .pdf or .note file.`);
    const file = await importFile(path, kind);
    const newId = await callApp(async (db, args) => {
      const parts = window.__notabilityMcpUpload.map((chunk) => Uint8Array.from(atob(chunk), (c) => c.charCodeAt(0)));
      delete window.__notabilityMcpUpload;
      const upload = new File(parts, args.file.name, { type: args.file.type });
      if (upload.size !== args.file.size) throw new Error(`Upload of ${args.file.name} was incomplete (${upload.size} of ${args.file.size} bytes).`);
      const manager = window.__notabilityMcp.collab.noteManager;
      const session = args.kind === "pdf"
        ? await manager.createNoteFromPDF(upload, args.workspaceId)
        : await manager.createNoteFromNtb(upload, args.workspaceId, args.title ?? undefined);
      return session.getNoteId();
    }, { file, kind, title: title ?? null, workspaceId: workspaceFor(library, destination) });
    return finishImport(library, newId, kind === "pdf" ? title : null, destination);
  }

  async function createTopLevelFolder(library, title) {
    const siblings = library.organizers.filter((o) => !o.parentId);
    const id = crypto.randomUUID();
    await callApp(async (db, args) => {
      await window.__notabilityMcp.collab.metadataManager.createFolder({ id: args.id, title: args.title, hexColor: args.hexColor, isLocked: false, siblingOrder: args.order, workspaceId: args.workspaceId });
    }, { id, title, hexColor: siblings[0]?.color ?? "#ED5E00", order: bottomOrder(siblings), workspaceId: library.privateWorkspaceId });
    await waitForSync("organizer", id, { title }, "Creating the folder");
    return { id, title, workspaceId: library.privateWorkspaceId, color: siblings[0]?.color ?? "#ED5E00" };
  }
}

const MAX_BATCH = 200;

function importKind(path) {
  const extension = extname(path).toLowerCase();
  if (extension === ".pdf") return "pdf";
  if (extension === ".note" || extension === ".ntb") return "note";
  return null;
}

async function collectImportFiles(paths, recursive) {
  const found = [];
  const visit = async (path, depth) => {
    const info = await stat(path);
    if (info.isFile()) {
      if (importKind(path)) found.push(path);
      return;
    }
    if (!info.isDirectory() || (depth > 0 && !recursive)) return;
    const entries = await readdir(path, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) await visit(child, depth + 1);
      else if (importKind(entry.name)) found.push(child);
    }
  };
  for (const path of paths) await visit(path, 0);
  return [...new Set(found)];
}

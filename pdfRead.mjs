import { writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { ensurePdfExporter } from "./bridge.mjs";
import { inPage } from "./cdp.mjs";

const RENDER_SCALE = 1.5;
const LOW_TEXT_CHARS = 80;
const TRANSFER_CHUNK = 4 * 1024 * 1024;

export async function exportNotePdf(noteId, updatedAt) {
  await ensurePdfExporter();
  return inPage(async (db, { noteId, updatedAt }) => {
    const bridge = window.__notabilityMcp;
    if (bridge.pdfCache?.noteId === noteId && bridge.pdfCache.updatedAt === updatedAt) return { pages: bridge.pdfCache.pages, cached: true };
    if (bridge.pdfCache) {
      await bridge.pdfCache.doc.destroy().catch(() => {});
      bridge.pdfCache = null;
    }
    const manager = bridge.collab.noteManager;
    const wasOpen = manager._sessionStorage?.get(noteId) !== undefined;
    const session = await manager.openNote(noteId);
    let captured = null;
    try {
      const handle = {
        createWritable: async () => ({
          write: async (data) => { captured = data instanceof Blob ? data : new Blob([data]); },
          close: async () => {},
          abort: async () => {},
        }),
      };
      const result = await bridge.store.dispatch(bridge.pdfExport({ session, destination: { kind: "handle", handle } })).unwrap();
      if (result?.kind !== "completed" || !captured) throw new Error(`Notability's PDF export failed${result?.phase ? ` while ${result.phase === "render" ? "rendering" : "saving"}` : ""}.`);
      const inkPages = new Set();
      try {
        session.getModel().getRawNote().enumerateInk((ink) => {
          const index = ink.page()?.index?.();
          if (typeof index === "number") inkPages.add(index);
        });
      } catch {}
      const bytes = new Uint8Array(await captured.arrayBuffer());
      const doc = await window.pdfjsLib.getDocument({ data: bytes.slice() }).promise;
      bridge.pdfCache = { noteId, updatedAt, doc, bytes, inkPages: [...inkPages], pages: doc.numPages };
      return { pages: doc.numPages, cached: false };
    } finally {
      if (!wasOpen) await manager.closeNote(noteId);
    }
  }, { noteId, updatedAt });
}

export async function readPdfPages(startPage, maxPages, images) {
  return inPage(async (db, { startPage, maxPages, images, scale, lowText }) => {
    const { doc, inkPages } = window.__notabilityMcp.pdfCache;
    const ink = new Set(inkPages);
    const end = Math.min(doc.numPages, startPage + maxPages - 1);
    const pages = [];
    for (let number = startPage; number <= end; number++) {
      const page = await doc.getPage(number);
      const content = await page.getTextContent();
      const text = content.items.map((item) => item.str).join(" ").replace(/\s+/g, " ").trim();
      const wantImage = images === "all" || (images === "auto" && (ink.has(number - 1) || text.length < lowText));
      let image = null;
      if (wantImage) {
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement("canvas");
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        const context = canvas.getContext("2d");
        context.fillStyle = "#fff";
        context.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: context, viewport }).promise;
        image = canvas.toDataURL("image/jpeg", 0.8).split(",")[1];
        canvas.width = 0;
        canvas.height = 0;
      }
      page.cleanup();
      pages.push({ number, text, image });
    }
    return { pages, total: doc.numPages };
  }, { startPage, maxPages, images, scale: RENDER_SCALE, lowText: LOW_TEXT_CHARS });
}

export async function savePdfCopy(path) {
  const size = await inPage(async () => window.__notabilityMcp.pdfCache.bytes.length);
  const parts = [];
  for (let offset = 0; offset < size; offset += TRANSFER_CHUNK) {
    const chunk = await inPage(async (db, { offset, length }) => {
      const bytes = window.__notabilityMcp.pdfCache.bytes.subarray(offset, offset + length);
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    }, { offset, length: TRANSFER_CHUNK });
    parts.push(Buffer.from(chunk, "base64"));
  }
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, Buffer.concat(parts));
  return size;
}

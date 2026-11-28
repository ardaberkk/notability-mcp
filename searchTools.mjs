import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { callApp } from "./bridge.mjs";
import { INDEX_PATH } from "./config.mjs";

const INDEX_VERSION = 1;
const REFRESH_BUDGET_MS = 40000;
const MIN_INK_FOR_TRANSCRIPT = 20;
const MAX_TEXT_PER_NOTE = 2_000_000;

const json = (value) => ({ content: [{ type: "text", text: JSON.stringify(value, null, 2) }] });

let cache = null;

async function loadIndex() {
  if (cache) return cache;
  try {
    cache = JSON.parse(await readFile(INDEX_PATH, "utf8"));
  } catch {
    cache = { version: INDEX_VERSION, notes: {} };
  }
  return cache;
}

async function saveIndex(index) {
  await mkdir(dirname(INDEX_PATH), { recursive: true });
  const temporary = `${INDEX_PATH}.tmp`;
  await writeFile(temporary, JSON.stringify(index));
  await rename(temporary, INDEX_PATH);
}

const fold = (text) => text
  .toLocaleLowerCase("tr")
  .replace(/ı/g, "i")
  .normalize("NFD")
  .replace(/[̀-ͯ]/g, "");

async function extractNote(id, maxChars) {
  return callApp(async (db, { id, maxChars }) => {
    const { collab } = window.__notabilityMcp;
    const manager = collab.noteManager;
    const wasOpen = manager._sessionStorage?.get(id) !== undefined;
    const session = await manager.openNote(id);
    try {
      const raw = session.getModel().getRawNote();
      let ink = 0;
      raw.enumerateInk(() => { ink++; });
      const pdfPages = [];
      let total = 0;
      for (const hash of raw.assets().keys()) {
        if (total >= maxChars) break;
        let blob;
        try { blob = await collab.assetManager.getAsset(hash); } catch { continue; }
        if (!blob || blob.size < 5) continue;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        if (String.fromCharCode(...bytes.subarray(0, 4)) !== "%PDF") continue;
        const doc = await window.pdfjsLib.getDocument({ data: bytes }).promise;
        try {
          for (let p = 1; p <= doc.numPages && total < maxChars; p++) {
            const content = await (await doc.getPage(p)).getTextContent();
            const text = content.items.map((item) => item.str).join(" ").replace(/\s+/g, " ").trim();
            pdfPages.push(text);
            total += text.length;
          }
        } finally {
          await doc.destroy();
        }
      }
      return { typed: session.model().text().slice(0, maxChars), pdfPages, ink };
    } finally {
      if (!wasOpen) await manager.closeNote(id);
    }
  }, { id, maxChars });
}

function snippet(text, position, length) {
  const start = Math.max(0, position - 70);
  return `${start > 0 ? "…" : ""}${text.slice(start, position + length + 90).replace(/\s+/g, " ").trim()}…`;
}

export function registerSearchTools(server, { loadLibrary, findNote, describeNote, exclusive }) {
  server.registerTool("refresh_index", {
    description: `Update the local search index (typed text, PDF text and ink counts) for notes that changed. Works in batches of about ${REFRESH_BUDGET_MS / 1000}s; call again while "remaining" is above 0.`,
    inputSchema: {},
  }, async () => exclusive(async () => {
    const library = await loadLibrary();
    const organizersById = new Map(library.organizers.map((o) => [o.id, o]));
    const index = await loadIndex();
    const live = library.notes.filter((n) => !n.deletedAt);
    const liveIds = new Set(live.map((n) => n.id));
    let removed = 0;
    for (const id of Object.keys(index.notes)) {
      if (!liveIds.has(id)) {
        delete index.notes[id];
        removed++;
      }
    }
    const stale = live.filter((n) => index.notes[n.id]?.updatedAt !== n.updatedAt || index.notes[n.id]?.version !== INDEX_VERSION);
    const started = Date.now();
    let refreshed = 0;
    const failures = [];
    for (const note of stale) {
      if (Date.now() - started > REFRESH_BUDGET_MS) break;
      try {
        const extracted = await extractNote(note.id, MAX_TEXT_PER_NOTE);
        const previous = index.notes[note.id];
        index.notes[note.id] = {
          version: INDEX_VERSION,
          updatedAt: note.updatedAt,
          ...extracted,
          transcript: previous?.transcript ?? null,
          transcriptFor: previous?.transcriptFor ?? null,
        };
        refreshed++;
      } catch (error) {
        failures.push({ id: note.id, title: note.title, error: error.message.slice(0, 120) });
        index.notes[note.id] = { ...(index.notes[note.id] ?? {}), version: INDEX_VERSION, updatedAt: note.updatedAt, failed: true };
      }
    }
    for (const note of live) {
      const entry = index.notes[note.id];
      if (entry) Object.assign(entry, { title: note.title, location: describeNote(note, organizersById).location });
    }
    await saveIndex(index);
    return json({ refreshed, removed, remaining: stale.length - refreshed - failures.length, failures, indexedNotes: Object.keys(index.notes).length });
  }));

  server.registerTool("search_content", {
    description: "Search inside notes: titles, typed text, PDF text (with page numbers) and handwriting transcripts. All words must appear in the note. Accents and Turkish letters are ignored. Run refresh_index first if notes changed recently.",
    inputSchema: {
      query: z.string().min(2),
      folder: z.string().optional().describe("Only notes whose location contains this text"),
      limit: z.number().int().min(1).max(50).optional().describe("Default 10"),
    },
  }, async ({ query, folder, limit }) => {
    const index = await loadIndex();
    const words = fold(query).split(/\s+/).filter(Boolean);
    const results = [];
    for (const [id, entry] of Object.entries(index.notes)) {
      if (folder && !(entry.location ?? "").toLowerCase().includes(folder.toLowerCase())) continue;
      const sources = [
        { source: "title", text: entry.title ?? "" },
        { source: "typed", text: entry.typed ?? "" },
        { source: "handwriting", text: entry.transcript ?? "" },
        ...(entry.pdfPages ?? []).map((text, i) => ({ source: `pdf page ${i + 1}`, text })),
      ];
      const folded = sources.map((s) => ({ ...s, folded: fold(s.text) }));
      const all = folded.map((s) => s.folded).join(" ");
      if (!words.every((w) => all.includes(w))) continue;
      let score = 0;
      const hits = [];
      for (const s of folded) {
        let count = 0;
        for (const w of words) {
          let at = s.folded.indexOf(w);
          if (at >= 0 && hits.length < 3) hits.push({ source: s.source, snippet: snippet(s.text, at, w.length) });
          while (at >= 0) {
            count++;
            at = s.folded.indexOf(w, at + w.length);
          }
        }
        score += count * (s.source === "title" ? 5 : 1);
      }
      results.push({ id, title: entry.title, location: entry.location, score, hits });
    }
    results.sort((a, b) => b.score - a.score);
    const notIndexed = Object.values(index.notes).length === 0 ? " The index is empty; run refresh_index first." : "";
    return json({ query, total: results.length, results: results.slice(0, limit ?? 10), note: `Searched ${Object.keys(index.notes).length} indexed notes.${notIndexed}` });
  });

  server.registerTool("list_untranscribed", {
    description: `List handwritten notes (at least ${MIN_INK_FOR_TRANSCRIPT} ink strokes) whose handwriting has no up-to-date transcript. Read each with read_note, then store the text with set_note_transcript.`,
    inputSchema: { limit: z.number().int().min(1).max(200).optional().describe("Default 20") },
  }, async ({ limit }) => {
    const index = await loadIndex();
    const pending = Object.entries(index.notes)
      .filter(([, e]) => (e.ink ?? 0) >= MIN_INK_FOR_TRANSCRIPT && e.transcriptFor !== e.updatedAt)
      .sort(([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .map(([id, e]) => ({ id, title: e.title, location: e.location, ink: e.ink, hasOldTranscript: Boolean(e.transcript) }));
    return json({ total: pending.length, notes: pending.slice(0, limit ?? 20) });
  });

  server.registerTool("set_note_transcript", {
    description: "Store a plain-text transcription of a note's handwriting in the search index, so search_content can find it. Replaces any earlier transcript.",
    inputSchema: { id: z.string(), text: z.string().min(1) },
  }, async ({ id, text }) => exclusive(async () => {
    const library = await loadLibrary();
    const note = findNote(library, id);
    const index = await loadIndex();
    const entry = index.notes[id];
    if (!entry) throw new Error("This note isn't in the index yet. Run refresh_index first.");
    entry.transcript = text.slice(0, MAX_TEXT_PER_NOTE);
    entry.transcriptFor = note.updatedAt;
    await saveIndex(index);
    return json({ id, title: note.title, chars: entry.transcript.length });
  }));
}

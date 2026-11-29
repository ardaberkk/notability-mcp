import { cdp, inPage } from "./cdp.mjs";

async function heapSearch(prototypeExpression, functionDeclaration) {
  const prototype = await cdp("Runtime.evaluate", { expression: prototypeExpression });
  const { objects } = await cdp("Runtime.queryObjects", { prototypeObjectId: prototype.result.objectId });
  try {
    const result = await cdp("Runtime.callFunctionOn", { objectId: objects.objectId, functionDeclaration, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text);
    return result.result.value;
  } finally {
    await cdp("Runtime.releaseObject", { objectId: objects.objectId }).catch(() => {});
  }
}

export async function ensureBridge() {
  const ready = await inPage(async () => Boolean(window.__notabilityMcp?.collab && window.__notabilityMcp?.titleType));
  if (ready) return;
  let managerFound = false;
  for (let attempt = 0; attempt < 4 && !managerFound; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2000));
    managerFound = await heapSearch("Function.prototype", `function () {
      const managerClass = this.find((f) => { try { return f.prototype && typeof f.prototype.moveNoteToFolder === "function" && typeof f.prototype.createFolder === "function"; } catch { return false; } });
      window.__notabilityMcp = { managerClass };
      return Boolean(managerClass);
    }`);
  }
  if (!managerFound) throw new Error("Could not find Notability's library manager. The app may have changed.");
  const found = await heapSearch("Object.prototype", `function () {
    const bridge = window.__notabilityMcp;
    const isTitleType = (o) => {
      try {
        return typeof o.init === "function" && typeof o.serializeTo === "function" && /createSetString/.test(o.serializeTo.toString()) && /createString/.test(o.serializeTo.toString());
      } catch {
        return false;
      }
    };
    for (const o of this) {
      try {
        if (!bridge.collab && o && o.metadataManager instanceof bridge.managerClass && o.noteManager) bridge.collab = o;
        if (!bridge.titleType && o && isTitleType(o)) bridge.titleType = o;
      } catch {}
      if (bridge.collab && bridge.titleType) break;
    }
    return { collab: Boolean(bridge.collab), titleType: Boolean(bridge.titleType) };
  }`);
  if (!found.collab) throw new Error("Could not find Notability's services. Is anyone signed in?");
  if (!found.titleType) throw new Error("Could not find Notability's title type. The app may have changed.");
}

export async function ensurePdfExporter() {
  await ensureBridge();
  const ready = await inPage(async () => Boolean(window.__notabilityMcp.pdfExport && window.__notabilityMcp.store));
  if (ready) return;
  const storeFound = await inPage(async () => {
    const element = [...document.querySelectorAll("body *")].find((e) => Object.keys(e).some((k) => k.startsWith("__reactFiber")));
    if (!element) return false;
    for (let fiber = element[Object.keys(element).find((k) => k.startsWith("__reactFiber"))]; fiber; fiber = fiber.return) {
      const store = fiber.memoizedProps?.value?.store;
      if (store?.dispatch && store?.getState) {
        window.__notabilityMcp.store = store;
        return true;
      }
    }
    return false;
  });
  if (!storeFound) throw new Error("Could not find Notability's app store. The app may have changed.");
  const exporterFound = await heapSearch("Function.prototype", `function () {
    const thunk = this.find((f) => { try { return f.typePrefix === "export/runPdfExport"; } catch { return false; } });
    if (thunk) window.__notabilityMcp.pdfExport = thunk;
    return Boolean(thunk);
  }`);
  if (!exporterFound) throw new Error("Could not find Notability's PDF exporter. The app may have changed.");
}

export async function callApp(fn, arg) {
  await ensureBridge();
  return inPage(fn, arg);
}

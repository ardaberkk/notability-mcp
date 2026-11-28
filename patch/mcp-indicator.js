(() => {
  const INDICATOR_ID = "notability-mcp-indicator";
  const TOOLTIP_ID = "notability-mcp-tooltip";
  const STALE_AFTER_MS = 8000;
  const SHOW_DELAY_MS = 500;
  const CONNECTED_COLOR = "#22A06B";
  const DISCONNECTED_COLOR = "#E5484D";
  const TOOLTIP_BG = "rgb(68, 79, 96)";

  const isConnected = () => Date.now() - (window.__notabilityMcpHeartbeat ?? 0) < STALE_AFTER_MS;
  const statusText = () => (isConnected() ? "MCP client connected" : "No MCP client connected");

  const findRecordButton = () => {
    for (const label of document.querySelectorAll("button span")) {
      if (label.textContent.trim() === "Record") return label.closest("button");
    }
    return null;
  };

  const buildTooltip = () => {
    const tip = document.createElement("div");
    tip.id = TOOLTIP_ID;
    tip.setAttribute("role", "tooltip");
    Object.assign(tip.style, {
      position: "fixed",
      zIndex: "2147483647",
      display: "flex",
      alignItems: "center",
      gap: "4px",
      padding: "8px 16px",
      borderRadius: "8px",
      background: TOOLTIP_BG,
      color: "#fff",
      whiteSpace: "nowrap",
      pointerEvents: "none",
      userSelect: "none",
      opacity: "0",
      transition: "opacity 120ms ease-out",
    });
    const title = document.createElement("div");
    title.dataset.role = "title";
    Object.assign(title.style, { font: "700 15px ProximaSoftBold, ProximaSoft, sans-serif" });
    const caption = document.createElement("div");
    caption.textContent = "Notability MCP";
    Object.assign(caption.style, { font: "400 12px ProximaSoft, sans-serif" });
    const nubbin = document.createElement("span");
    nubbin.dataset.role = "nubbin";
    Object.assign(nubbin.style, {
      position: "absolute",
      top: "-6px",
      width: "0",
      height: "0",
      borderLeft: "6px solid transparent",
      borderRight: "6px solid transparent",
      borderBottom: `6px solid ${TOOLTIP_BG}`,
    });
    tip.append(title, caption, nubbin);
    return tip;
  };

  let showTimer = null;

  const showTooltip = (indicator) => {
    const tip = document.getElementById(TOOLTIP_ID) ?? document.body.appendChild(buildTooltip());
    tip.querySelector("[data-role=title]").textContent = statusText();
    const button = indicator.getBoundingClientRect();
    const width = tip.offsetWidth;
    const left = Math.min(Math.max(8, button.left + button.width / 2 - width / 2), innerWidth - width - 8);
    tip.style.left = `${left}px`;
    tip.style.top = `${button.bottom + 6}px`;
    tip.querySelector("[data-role=nubbin]").style.left = `${button.left + button.width / 2 - left - 6}px`;
    tip.style.opacity = "1";
  };

  const hideTooltip = () => {
    clearTimeout(showTimer);
    const tip = document.getElementById(TOOLTIP_ID);
    if (tip) tip.style.opacity = "0";
  };

  const buildIndicator = (recordButton) => {
    const indicator = recordButton.cloneNode(true);
    indicator.id = INDICATOR_ID;
    indicator.type = "button";
    indicator.removeAttribute("data-state");
    indicator.setAttribute("aria-disabled", "false");
    indicator.removeAttribute("title");
    const icon = indicator.querySelector("svg");
    const dot = document.createElement("span");
    dot.dataset.role = "dot";
    Object.assign(dot.style, { width: "8px", height: "8px", borderRadius: "50%", flexShrink: "0", margin: "0 2px" });
    icon?.replaceWith(dot);
    const label = indicator.querySelector("span:not([data-role])");
    if (label) label.textContent = "MCP";
    indicator.addEventListener("pointerenter", () => {
      indicator.dataset.forceHover = "true";
      clearTimeout(showTimer);
      showTimer = setTimeout(() => showTooltip(indicator), SHOW_DELAY_MS);
    });
    indicator.addEventListener("pointerleave", () => {
      delete indicator.dataset.forceHover;
      hideTooltip();
    });
    indicator.addEventListener("click", (event) => event.preventDefault());
    return indicator;
  };

  const render = (indicator) => {
    const color = isConnected() ? CONNECTED_COLOR : DISCONNECTED_COLOR;
    const dot = indicator.querySelector("[data-role=dot]");
    if (dot.dataset.color !== color) {
      dot.dataset.color = color;
      dot.style.backgroundColor = color;
    }
    const text = statusText();
    if (indicator.getAttribute("aria-label") !== text) indicator.setAttribute("aria-label", text);
    const title = document.getElementById(TOOLTIP_ID)?.querySelector("[data-role=title]");
    if (title && title.textContent !== text) title.textContent = text;
  };

  const sync = () => {
    const recordButton = findRecordButton();
    let indicator = document.getElementById(INDICATOR_ID);
    if (!recordButton) {
      hideTooltip();
      return;
    }
    if (!indicator || indicator.nextElementSibling !== recordButton) {
      indicator?.remove();
      hideTooltip();
      indicator = buildIndicator(recordButton);
      recordButton.before(indicator);
    }
    render(indicator);
  };

  const isOwn = (node) => node instanceof Element && (node.id === INDICATOR_ID || node.id === TOOLTIP_ID || node.closest?.(`#${INDICATOR_ID}, #${TOOLTIP_ID}`));
  let pending = false;
  const schedule = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      sync();
    }, 150);
  };
  new MutationObserver((records) => {
    if (records.every((r) => isOwn(r.target) || [...r.addedNodes, ...r.removedNodes].every(isOwn))) return;
    schedule();
  }).observe(document.body, { childList: true, subtree: true });
  setInterval(sync, 1000);
  sync();
})();

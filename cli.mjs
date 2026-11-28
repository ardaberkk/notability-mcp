#!/usr/bin/env node
import { fileURLToPath } from "node:url";

const HELP = `notability-mcp — unofficial MCP server for the Notability desktop app (Windows)

Usage:
  notability-mcp            Start the MCP server on stdio (this is what MCP clients run)
  notability-mcp setup      Add the MCP badge to Notability and launch flags to its shortcuts
  notability-mcp uninstall  Undo setup (restores Notability's files and shortcuts)
  notability-mcp status     Show whether setup is applied
  notability-mcp backup     Export every note as .note files to Documents\\Notability Backups
  notability-mcp help       Show this help`;

const command = process.argv[2];

if (!command) {
  const { startServer } = await import("./server.mjs");
  await startServer();
} else if (command === "setup" || command === "uninstall" || command === "status") {
  const patch = await import("./patch/patch.mjs");
  const run = { setup: patch.apply, uninstall: patch.revert, status: patch.status }[command];
  try {
    console.log(JSON.stringify(await run(), null, 2));
    if (command === "setup") console.log("\nDone. Restart Notability from its Start menu or Desktop shortcut to see the MCP badge.");
  } catch (error) {
    console.error(`${command} failed: ${error.message}`);
    process.exit(1);
  }
} else if (command === "backup") {
  process.argv[1] = fileURLToPath(new URL("./backup.mjs", import.meta.url));
  await import("./backup.mjs");
} else {
  console.log(HELP);
  process.exit(command === "help" || command === "--help" || command === "-h" ? 0 : 1);
}

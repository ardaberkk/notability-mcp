import { join } from "node:path";
import { homedir } from "node:os";

export const DATA_DIR = process.env.NOTABILITY_MCP_DATA ?? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "notability-mcp");
export const INDEX_PATH = process.env.NOTABILITY_INDEX ?? join(DATA_DIR, "index.json");
export const SETUP_MARKER = join(DATA_DIR, "setup.json");

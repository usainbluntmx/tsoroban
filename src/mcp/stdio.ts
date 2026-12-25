#!/usr/bin/env node
// Entry point for MCP clients: `tsoroban-mcp` (or `npx tsoroban mcp`).
// stdout carries the MCP protocol; diagnostic output goes to stderr.
import { startStdioServer } from "./server.js";

startStdioServer().catch((error: unknown) => {
  console.error(
    `tsoroban-mcp: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});

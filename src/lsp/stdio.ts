#!/usr/bin/env node
// Entry point for editor LSP clients: `tsoroban-lsp` (or `npx tsoroban lsp`).
// stdout carries the LSP protocol; diagnostic output goes to stderr.
import { startLspServer } from "./server.js";

try {
  startLspServer();
} catch (error: unknown) {
  console.error(`tsoroban-lsp: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}

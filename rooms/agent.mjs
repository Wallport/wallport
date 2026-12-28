#!/usr/bin/env node
/** Starts the MCP server that lets a coding agent join a room. See docs/agents.md. */
import { register } from "tsx/esm/api";

register();
await import("./src/agent-mcp.ts");

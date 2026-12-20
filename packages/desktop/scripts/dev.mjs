#!/usr/bin/env node
/**
 * dev — cross-platform launcher for the local Electron app.
 *
 * Unsetting ELECTRON_RUN_AS_NODE in-process keeps Electron in app mode even
 * when the parent shell exported it for Node tooling; POSIX `env -u` does not
 * exist in Windows cmd.
 */
import { spawn } from "node:child_process";
import electron from "electron";

delete process.env.ELECTRON_RUN_AS_NODE;

const child = spawn(electron, [".", "--no-sandbox"], { stdio: "inherit" });

child.on("exit", (code) => process.exit(code ?? 0));

import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createSocket } from "node:dgram";
import { mkdir, open } from "node:fs/promises";
import path from "node:path";
import type { BrowserWindow } from "electron";
import type { LaunchResult } from "../../src/types.js";
import { nativeCommand, retroArchCommand } from "./emulators.js";
import { ikemenCommand } from "./ikemen.js";
import type { StateStore } from "./store.js";
let active: ChildProcess | undefined;
let activeRetroArch = false;
export function hasActiveGame() {
  return Boolean(active && !active.killed);
}
export async function launchGame(
  id: string,
  store: StateStore,
  window: BrowserWindow,
  onExit?: () => void,
): Promise<LaunchResult> {
  if (active) return { ok: false, error: "A game is already running" };
  const state = await store.load();
  const game = state.games.find((g) => g.id === id);
  if (!game?.installed) return { ok: false, error: "Game is not installed" };
  let spec;
  try {
    spec =
      game.emulator === "ikemen"
        ? await ikemenCommand(game, state.settings, store.dataRoot())
        : game.emulator === "native"
          ? await nativeCommand(game)
          : await retroArchCommand(game, state.settings, store.dataRoot());
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : "Invalid launch configuration",
    };
  }
  const logs = path.join(store.dataRoot(), "logs");
  await mkdir(logs, { recursive: true });
  const logPath = path.join(
    logs,
    `${Date.now()}-${game.id.replace(/[^a-z0-9]/gi, "_")}.log`,
  );
  const log = await open(logPath, "a");
  window.show();
  window.setKiosk(true);
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, {
      shell: false,
      detached: process.platform !== "win32",
      stdio: ["ignore", log.fd, log.fd],
      cwd: spec.workingDirectory,
      env: { ...process.env },
    });
    active = child;
    activeRetroArch = game.emulator === "retroarch";
    let settled = false;
    child.once("spawn", async () => {
      settled = true;
      await store.played(id);
      resolve({ ok: true, pid: child.pid, logPath });
    });
    child.once("error", (e) => {
      active = undefined;
      activeRetroArch = false;
      void log.close();
      window.show();
      window.setKiosk(true);
      window.focus();
      if (!settled) resolve({ ok: false, error: e.message, logPath });
    });
    child.once("exit", async () => {
      active = undefined;
      activeRetroArch = false;
    onExit?.();
      await log.close();
      window.show();
      window.setKiosk(true);
      window.setFullScreen(true);
      window.moveTop();
      window.focus();
      window.webContents.send("game-exited", id);
    });
  });
}
export function commandActive(command: "SAVE_STATE" | "LOAD_STATE" | "RESET") {
  if (!active || !activeRetroArch) return false;
  const socket = createSocket("udp4");
  const cleanup = setTimeout(() => socket.close(), 500);
  cleanup.unref();
  socket.send(Buffer.from(command), 55355, "127.0.0.1", () => {
    clearTimeout(cleanup);
    socket.close();
  });
  return true;
}
function signalTree(child: ChildProcess, signal: NodeJS.Signals) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    if (signal === "SIGKILL")
      execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], () => {});
    else child.kill("SIGTERM");
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      /* already exited */
    }
  }
}
export function pauseActive() {
  if (!active || process.platform === "win32") return false;
  signalTree(active, "SIGSTOP");
  return true;
}
export function resumeActive() {
  if (!active || process.platform === "win32") return false;
  signalTree(active, "SIGCONT");
  return true;
}
export function stopActive() {
  const child = active;
  if (!child) return false;
  signalTree(child, "SIGTERM");
  const force = setTimeout(() => {
    if (active === child) signalTree(child, "SIGKILL");
  }, 1500);
  force.unref();
  return true;
}

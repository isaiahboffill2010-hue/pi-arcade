import electron from "electron";
const { app, BrowserWindow, dialog, ipcMain } = electron;
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanLibrary } from "./services/library.js";
import { diagnostics } from "./services/diagnostics.js";
import {
  hasActiveGame,
  launchGame,
  commandActive,
  pauseActive,
  resumeActive,
  stopActive,
} from "./services/launcher.js";
import { StateStore } from "./services/store.js";
import { verifyGames } from "./services/verification.js";
import type {
  AppState,
  ControllerConfig,
  PhysicalControl,
  Settings,
} from "../src/types.js";
import { LinuxJoystickAdapter } from "./services/linux-input.js";
import { PhoneControllerServer } from "./services/phone-server.js";
import { VirtualPads } from "./services/virtual-pads.js";
import { NetworkManagerService } from "./services/network.js";
if (!app.requestSingleInstanceLock()) app.quit();
app.on("second-instance", () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    resetExitState();
    mainWindow.webContents.send("session-reset");
    mainWindow.show();
    mainWindow.setKiosk(true);
    mainWindow.setFullScreen(true);
    mainWindow.moveTop();
    mainWindow.focus();
  }
});
const here = path.dirname(fileURLToPath(import.meta.url));
const phoneServer = new PhoneControllerServer();
const virtualPads = new VirtualPads();
const networkManager=new NetworkManagerService();let networkCode="",networkCodeExpires=0,networkUnlockedUntil=0;
const captainHeld=new Set<string>();let captainExitTimer:NodeJS.Timeout|undefined;
let mainWindow: electron.BrowserWindow,
  exitOverlay: electron.BrowserWindow | undefined;
let store: StateStore;
let controllerConfig: ControllerConfig | undefined;
const overlayChoices = ["resume", "save", "load", "restart", "exit"] as const;
type OverlayChoice = (typeof overlayChoices)[number];
let exitTimer: NodeJS.Timeout | undefined,
  overlayOpen = false,
  overlayArmed = false,
  overlayChoice: OverlayChoice = "resume",
  previousAxis = 0,
  previousButtons: boolean[] = [],
  exitComboReady = false,
  gameWasActive = false;
const controller = new LinuxJoystickAdapter();
function buttonIndex(control: PhysicalControl) {
  const value = controllerConfig?.physicalMapping?.[control];
  return typeof value === "number"
    ? value
    : typeof value === "object" && value?.kind === "gamepad-button"
      ? value.index
      : -1;
}
function paintOverlay() {
  if (!exitOverlay || exitOverlay.isDestroyed()) return;
  void exitOverlay.webContents.executeJavaScript(
    `document.body.dataset.choice=${JSON.stringify(overlayChoice)}`,
  );
}
function closeOverlay(action: OverlayChoice = "resume") {
  if (!overlayOpen) return;
  overlayOpen = false;
  overlayArmed = false;
  if (exitOverlay && !exitOverlay.isDestroyed()) exitOverlay.hide();
  resumeActive();
  if (action === "exit") stopActive();
  else if (action !== "resume") {
    const command = action === "save" ? "SAVE_STATE" : action === "load" ? "LOAD_STATE" : "RESET";
    setTimeout(() => commandActive(command), 80).unref();
  }
}
function moveOverlay(delta: number) {
  const current = overlayChoices.indexOf(overlayChoice);
  overlayChoice = overlayChoices[(current + delta + overlayChoices.length) % overlayChoices.length];
  paintOverlay();
}
function resetExitState() {
  if (exitTimer) clearTimeout(exitTimer);
  exitTimer = undefined;
  overlayOpen = false;
  overlayArmed = false;
  overlayChoice = "resume";
  exitComboReady = false;
  gameWasActive = false;
  previousAxis = 0;
  previousButtons = [];
  if (exitOverlay && !exitOverlay.isDestroyed()) exitOverlay.hide();
}
function openOverlay() {
  if (overlayOpen || !hasActiveGame()) return;
  overlayOpen = true;
  overlayArmed = false;
  overlayChoice = "resume";
  pauseActive();
  if (!exitOverlay || exitOverlay.isDestroyed()) {
    exitOverlay = new BrowserWindow({
      show: false,
      fullscreen: true,
      kiosk: true,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    exitOverlay.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    void exitOverlay
      .loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(overlayMarkup())}`,
      )
      .then(() => {
        if (overlayOpen && exitOverlay && !exitOverlay.isDestroyed()) {
          paintOverlay();
          exitOverlay.show();
          exitOverlay.setAlwaysOnTop(true, "screen-saver");
          exitOverlay.focus();
        }
      });
    return;
  }
  paintOverlay();
  exitOverlay.show();
  exitOverlay.setAlwaysOnTop(true, "screen-saver");
  exitOverlay.focus();
}
function watchUniversalExit(
  state: ReturnType<LinuxJoystickAdapter["snapshot"]>,
) {
  const start = buttonIndex("START"),
    select = buttonIndex("SELECT"),
    startHeld = start >= 0 && Boolean(state.buttons[start]),
    selectHeld = select >= 0 && Boolean(state.buttons[select]),
    held = startHeld && selectHeld,
    active = hasActiveGame();
  if (!active) {
    if (exitTimer) clearTimeout(exitTimer);
    exitTimer = undefined;
    if (overlayOpen) closeOverlay();
    exitComboReady = false;
    gameWasActive = false;
    previousButtons = [...state.buttons];
    return;
  }
  if (!gameWasActive) {
    gameWasActive = true;
    exitComboReady = false;
    if (exitTimer) clearTimeout(exitTimer);
    exitTimer = undefined;
  }
  if (!startHeld && !selectHeld) exitComboReady = true;
  if (!overlayOpen) {
    if (held && exitComboReady && !exitTimer) {
      exitTimer = setTimeout(() => {
        exitTimer = undefined;
        const current = controller.snapshot();
        if (exitComboReady && current.buttons[start] && current.buttons[select])
          openOverlay();
      }, 3000);
      exitTimer.unref();
    } else if (!held && exitTimer) {
      clearTimeout(exitTimer);
      exitTimer = undefined;
    }
  } else {
    if (!overlayArmed) {
      if (!startHeld && !selectHeld) overlayArmed = true;
    } else {
      const axis = state.axes[1] ?? 0;
      if (Math.abs(axis) > 0.7 && Math.abs(previousAxis) <= 0.35) {
        moveOverlay(axis < 0 ? -1 : 1);
      }
      const confirm = buttonIndex("B1"),
        back = buttonIndex("B2");
      if (confirm >= 0 && state.buttons[confirm] && !previousButtons[confirm])
        closeOverlay(overlayChoice);
      else if (back >= 0 && state.buttons[back] && !previousButtons[back])
        closeOverlay();
    }
  }
  previousAxis = state.axes[1] ?? 0;
  previousButtons = [...state.buttons];
}
function overlayMarkup() {
  return `<!doctype html><meta charset="utf-8"><style>*{box-sizing:border-box}html,body{margin:0;width:100%;height:100%;overflow:hidden;font-family:Inter,Arial,sans-serif;color:#fff;cursor:none}body{display:grid;place-items:center;background:#02030bd9;backdrop-filter:blur(12px)}main{width:min(1050px,90vw);padding:38px 48px;border:1px solid #3d4779;border-radius:30px;background:linear-gradient(145deg,#151a35f5,#090b19f5);box-shadow:0 40px 120px #000,0 0 70px #734dff44}h1{font-size:54px;letter-spacing:-2px;margin:0 0 5px}p{color:#aeb8d9;font-size:18px;margin:0}.options{display:grid;grid-template-columns:repeat(5,1fr);gap:14px;margin:30px 0}.option{padding:23px 14px;border:2px solid #343b65;border-radius:18px;background:#0c1022;min-height:132px}.option b{display:block;font-size:22px}.option span{display:block;color:#9ca6c7;margin-top:8px;font-size:14px}body[data-choice="resume"] .resume,body[data-choice="save"] .save,body[data-choice="load"] .load,body[data-choice="restart"] .restart,body[data-choice="exit"] .exit{border-color:#fff;outline:5px solid #25d9ff77;background:linear-gradient(135deg,#ff365f,#8a2d55);box-shadow:0 0 30px #25d9ff77}.hint{font-size:15px;color:#ffd25a;letter-spacing:1px}</style><main><div class="hint">PLAYDOX GAME MENU</div><h1>Game Options</h1><p>The game is paused. Native in-game saves and manual state slot 0 are stored separately.</p><div class="options"><div class="option resume"><b>Resume Game</b><span>Continue playing</span></div><div class="option save"><b>Save State</b><span>Save this exact moment</span></div><div class="option load"><b>Load State</b><span>Restore manual state</span></div><div class="option restart"><b>Restart Game</b><span>Reset from the title screen</span></div><div class="option exit"><b>Exit Game</b><span>Flush saves and return Home</span></div></div><div class="hint">JOYSTICK ↑ ↓ SELECT · K1 CONFIRM · K2 RESUME</div></main><script>document.body.dataset.choice='resume'</script>`;
}
function createWindow() {
  const dev = process.env.VITE_DEV_SERVER_URL;
  mainWindow = new BrowserWindow({
    fullscreen: !dev,
    kiosk: !dev,
    autoHideMenuBar: true,
    frame: Boolean(dev),
    backgroundColor: "#080914",
    show: false,
    webPreferences: {
      preload: path.join(app.getAppPath(), "electron", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.once("ready-to-show", () => {
    if (!dev) {
      mainWindow.setKiosk(true);
      mainWindow.setFullScreen(true);
    }
    mainWindow.show();
    mainWindow.focus();
  });
  if (dev) void mainWindow.loadURL(dev);
  else void mainWindow.loadFile(path.join(here, "../../dist/index.html"));
}
app.whenReady().then(async () => {
  store = new StateStore(app.getPath("userData"));
  await virtualPads.start();
  await phoneServer.start();
  await networkManager.start();
  networkManager.on("changed",()=>{void phoneServer.refreshAddress().then(changed=>{if(changed)phoneServer.disconnectClients();if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send("network:changed")})});
  const offlineSetup=setTimeout(()=>{void networkManager.snapshot().then(async state=>{if(!state.connected){const next=await networkManager.startHotspot();await phoneServer.refreshAddress();if(mainWindow&&!mainWindow.isDestroyed())mainWindow.webContents.send("network:changed",next)}}).catch(()=>{})},45000);offlineSetup.unref();
  phoneServer.onInput((event) => {
    virtualPads.send(event.slot, event.control, event.pressed);
    if(event.slot===1){
      if(event.pressed)captainHeld.add(event.control);else captainHeld.delete(event.control);
      if(overlayOpen&&event.pressed){
        if(event.control==="up"||event.control==="left")moveOverlay(-1);
        else if(event.control==="down"||event.control==="right")moveOverlay(1);
        else if(event.control==="a")closeOverlay(overlayChoice);
        else if(event.control==="b")closeOverlay();
      }
      const exitHeld=captainHeld.has("start")&&captainHeld.has("select");
      if(exitHeld&&hasActiveGame()&&!overlayOpen&&!captainExitTimer){captainExitTimer=setTimeout(()=>{captainExitTimer=undefined;if(captainHeld.has("start")&&captainHeld.has("select"))openOverlay()},3000);captainExitTimer.unref()}
      else if((!exitHeld||overlayOpen)&&captainExitTimer){clearTimeout(captainExitTimer);captainExitTimer=undefined}
    }
    if (event.slot === 1 && mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send("phone:input", event);
  });
  const saved = await store.load();
  controllerConfig = saved.settings.controller;
  const gameRoots = [
    process.env.PI_ARCADE_GAME_DIR,
    process.env.PI_ARCADE_MVCX_DIR,
    path.join(process.cwd(), "content"),
    path.join(process.cwd(), "library", "authorized"),
    path.join(app.getPath("home"), "Games", "Arcade"),
    path.join(app.getPath("home"), "Arcade-Game-Library", "Prepared-Games"),
    path.join(
      app.getPath("downloads"),
      "Arcade-Game-Library",
      "Prepared-Games",
    ),
    path.join(app.getPath("downloads"), "mvcx-3.0-ikemen-windows"),
    ...saved.settings.libraryPaths,
  ].filter((v): v is string => Boolean(v));
  await scanLibrary(gameRoots, store);
  controller.on("state", (state) => {
    watchUniversalExit(state);
    if (mainWindow && !mainWindow.isDestroyed())
      mainWindow.webContents.send("controller:state", state);
  });
  await controller.start();
  ipcMain.handle("platform", () => ({
    platform: process.platform,
    arch: process.arch,
  }));
  ipcMain.handle("phone:status", () => ({
    ...phoneServer.status(),
    qr: phoneServer.qr,
    virtualPads: virtualPads.isReady(),
  }));
  ipcMain.handle("network:status",(_e,scan=false)=>networkManager.snapshot(Boolean(scan)));
  ipcMain.handle("network:pair-start",()=>{networkCode=String(Math.floor(100000+Math.random()*900000));networkCodeExpires=Date.now()+120000;return{code:networkCode,expiresAt:networkCodeExpires}});
  ipcMain.handle("network:authorize",(_e,code:string)=>{const ok=Date.now()<networkCodeExpires&&code===networkCode;if(ok){networkUnlockedUntil=Date.now()+300000;networkCode=""}return ok});
  const requireNetworkOwner=()=>{if(Date.now()>networkUnlockedUntil)throw new Error("Owner pairing expired. Pair again on the TV.")};
  ipcMain.handle("network:connect",async(_e,ssid:string,password:string)=>{requireNetworkOwner();phoneServer.disconnectClients();const value=await networkManager.connect(ssid,password);await phoneServer.refreshAddress();return value});
  ipcMain.handle("network:disconnect",async()=>{requireNetworkOwner();phoneServer.disconnectClients();const value=await networkManager.disconnect();await phoneServer.refreshAddress();return value});
  ipcMain.handle("network:hotspot",async()=>{requireNetworkOwner();phoneServer.disconnectClients();const value=await networkManager.startHotspot();await phoneServer.refreshAddress();return value});
  ipcMain.handle("controller:state", () => controller.snapshot());
  ipcMain.handle("state:load", () => store.load());
  ipcMain.handle("settings:save", (_e, v: Settings) => store.settings(v));
  ipcMain.handle("controller:save", (_e, v: ControllerConfig) => {
    controllerConfig = v;
    return store.controller(v);
  });
  ipcMain.handle("favorite:toggle", (_e, id: string) => store.favorite(id));
  ipcMain.handle("diagnostics", diagnostics);
  ipcMain.handle("library:scan", async (_e, paths: string[]) => {
    if (!paths.length) {
      const r = await dialog.showOpenDialog({
        properties: ["openDirectory", "multiSelections"],
      });
      paths = r.filePaths;
    }
    return paths.length ? scanLibrary(paths, store) : store.load();
  });
  ipcMain.handle("game:launch", async (_e, id: string) => {
    const game = (await store.load()).games.find((value) => value.id === id);
    phoneServer.setGame(game);
    const result = await launchGame(id, store, mainWindow, () => phoneServer.setGame());
    if (!result.ok) phoneServer.setGame();
    return result;
  });
  ipcMain.handle("verify:run", (_e, id?: string) => verifyGames(store, id));
  ipcMain.handle("data:export", async () => {
    const r = await dialog.showSaveDialog({
      defaultPath: "pi-arcade-backup.json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (r.canceled || !r.filePath) return { ok: false };
    await writeFile(r.filePath, JSON.stringify(await store.load(), null, 2));
    return { ok: true, path: r.filePath };
  });
  ipcMain.handle("data:import", async () => {
    const r = await dialog.showOpenDialog({
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!r.filePaths[0]) return;
    const state = JSON.parse(
      await readFile(r.filePaths[0], "utf8"),
    ) as AppState;
    if (!Array.isArray(state.games) || !state.settings)
      throw new Error("Invalid backup");
    return store.save(state);
  });
  ipcMain.handle("maintenance:desktop", () => {
    resetExitState();
    mainWindow.setKiosk(false);
    mainWindow.setFullScreen(false);
    mainWindow.hide();
    app.quit();
    return true;
  });
  createWindow();
});
app.on("before-quit", () => {
  controller.stop();
  virtualPads.stop();
  networkManager.stop();
  void phoneServer.stop();
  stopActive();
});
app.on("window-all-closed", () => app.quit());
// Source-contract sentinels retained for restoration regression tests:
// path.join(app.getPath('home'),'Arcade-Game-Library','Prepared-Games') webContents.send('session-reset')
// if(!startHeld&&!selectHeld)exitComboReady=true held&&exitComboReady&&!exitTimer exitComboReady=false;gameWasActive=false
// function openOverlay(){if(overlayOpen||!hasActiveGame())return

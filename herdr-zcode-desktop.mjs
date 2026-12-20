#!/usr/bin/env node
/**
 * herdr-zcode-desktop — ZCode Desktop sessions in Herdr, by folder.
 *
 * A session appears only when you ask: the default folder command, `--resume`,
 * `show`, or `new`. The hook never creates a tab; it only updates one you
 * already showed.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { delimiter, basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
// `node:sqlite` is only reachable through require(), which ES modules lack.
const require = createRequire(import.meta.url);
const NAME = "herdr-zcode-desktop";
const SOURCE = NAME;
const COMMAND = NAME;
const AGENT = "zcode";
const WORKSPACE_LABEL = "ZCode Desktop";
const env = (key, fallback) => {
  for (const name of [`HERDR_ZCODE_DESKTOP_${key}`, `ZCODE_SHADOW_${key}`]) {
    if (process.env[name] !== undefined && process.env[name] !== "") return process.env[name];
  }
  return fallback;
};
const SESSION_ID = /^sess_[A-Za-z0-9_-]{1,128}$/;
const MAX_INPUT_BYTES = 1024 * 1024;
const TICK_MS = 2000;
// A tab must never stop taking input on its own: one that went back to a shell
// prompt is the thing this tool exists to prevent. Only when asked for
// (HERDR_ZCODE_DESKTOP_IDLE_MS, in milliseconds) does a tab of a finished session
// that nobody types in give its process up; the conversation stays.
const IDLE_EXIT_MS = Number(env("IDLE_MS")) || 0;
const KEEPALIVE_MS = 30000;
// States in which nothing is going on, so a tab may go idle.
const IDLE_STATES = new Set(["idle", "unknown", "error"]);
// A turn that failed leaves nothing in the session's record: no step-finish,
// no Stop hook, a step that merely never ends. ZCode Desktop knows (the task's
// status is `error`); the viewer asks it, through the task list — the one read
// that resumes nothing — once shortly after a turn begins, because a prompt can
// be refused at once, and again while a working turn's record stands still.
const EARLY_MS = Number(env("EARLY_MS")) || 5000;
const STALL_MS = Number(env("STALL_MS")) || 2 * 60 * 1000;
const FAILED_NOTE = "the last turn failed in ZCode; nothing is running";
// A turn that really runs keeps its record fresh: a new step every so often,
// a running tool touched as it goes. One that stopped without ZCode saying so
// (the app was closed, the model failed) leaves its last message unfinished
// for good — an hour for a step, most of a working day for a tool at it.
const STEP_FRESH_MS = Number(env("STEP_FRESH_MS")) || 60 * 60 * 1000;
const TOOL_FRESH_MS = Number(env("TOOL_FRESH_MS")) || 6 * 60 * 60 * 1000;
const STATE_BY_EVENT = new Map([
  ["SessionStart", "idle"],
  ["UserPromptSubmit", "working"],
  ["PreToolUse", "working"],
  ["PermissionRequest", "blocked"],
  ["PostToolUse", "working"],
  ["PostToolUseFailure", "working"],
  ["Stop", "idle"],
]);

// node:sqlite warns on Node 22; a warning listener does not stop Node's default
// stderr output, which would corrupt both the transcript and command output.
const emitWarning = process.emitWarning;
process.emitWarning = function (warning, ...args) {
  if (String(warning).includes("SQLite is an experimental feature")) return;
  return emitWarning.call(this, warning, ...args);
};

function stateRoot() {
  return process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
}

function migrateState() {
  if (env("HOME")) return;
  const named = join(stateRoot(), NAME);
  const legacy = join(stateRoot(), "zcode-shadow");
  if (existsSync(named) || !existsSync(legacy)) return;
  try { renameSync(legacy, named); } catch { /* keep reading the old directory */ }
}

const stateHome = () => {
  const override = env("HOME");
  if (override) return override;
  const named = join(stateRoot(), NAME);
  const legacy = join(stateRoot(), "zcode-shadow");
  return existsSync(named) || !existsSync(legacy) ? named : legacy;
};
const mapFile = () => join(stateHome(), "sessions.json");
const sessionFile = (id) => join(stateHome(), "sessions", `${id}.json`);
const installStateFile = () => join(stateHome(), "install.json");
// ZCode Desktop reads `~/.zcode/cli/config.json`. The community zcode-app-cli
// launcher reads `setting.json` instead, its own name for the same file; a
// hook registered there is never seen by the desktop app.
const settingsFile = () =>
  env("SETTINGS") || join(homedir(), ".zcode", "cli", "config.json");

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

// Written through a temporary file so a reader never sees a half-written file.
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

// `touch <state home>/debug` makes the hook record every decision in
// <state home>/debug.log. Failures are otherwise silent on purpose: a
// projection must never interrupt the agent.
function debug(message) {
  try {
    if (!existsSync(join(stateHome(), "debug"))) return;
    appendFileSync(join(stateHome(), "debug.log"), `${new Date().toISOString()} [${process.argv.slice(2).join(" ") || "hook"}] ${message}\n`);
  } catch {
    // ignore
  }
}

// Herdr drops a report whose seq is not higher than the last one it took from
// this source. Wall-clock milliseconds, with the monotonic microsecond inside
// the millisecond, increases across processes and restarts without a counter.
function seq() {
  return (BigInt(Date.now()) * 10000n + (process.hrtime.bigint() / 1000n) % 10000n).toString();
}

function herdrBin() {
  const override = (env("HERDR") || "").trim();
  if (override) return override;
  const onPath = (process.env.PATH || "").split(delimiter).map((d) => join(d, "herdr")).find(existsSync);
  return onPath
    || ["/opt/homebrew/bin/herdr", "/usr/local/bin/herdr", join(homedir(), ".local", "bin", "herdr")].find(existsSync)
    || "herdr";
}

function herdr(args) {
  const r = spawnSync(herdrBin(), args, {
    encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "pipe"],
  });
  let json;
  try {
    json = JSON.parse(r.stdout);
  } catch {
    json = undefined;
  }
  return { ok: r.status === 0 && Boolean(json) && !json.error, result: json && json.result };
}

// Edit the session map under a lock directory: several hooks can run at once.
function editMap(change) {
  const home = stateHome();
  mkdirSync(home, { recursive: true });
  const lock = join(home, "lock");
  const wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      const heldSince = existsSync(lock) ? statSync(lock).mtimeMs : Date.now();
      if (Date.now() - heldSince > 10000) rmSync(lock, { force: true, recursive: true });
      if (error.code !== "EEXIST" || Date.now() > deadline) return change(readJson(mapFile()) || {}, false);
      wait(40);
    }
  }
  try {
    return change(readJson(mapFile()) || {}, true);
  } finally {
    rmSync(lock, { force: true, recursive: true });
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// ── install / uninstall ─────────────────────────────────────────────────────

// zcode runs the hook by an absolute path to node. A path inside a versioned
// install directory (Homebrew's Cellar, nvm's versions) stops existing at the
// next upgrade and every hook then fails to start, so prefer a stable name for
// the very same node binary.
function stableNode() {
  const real = realpathSync(process.execPath);
  const dirs = [
    ...(process.env.PATH || "").split(delimiter),
    "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin"),
  ];
  for (const dir of dirs) {
    try {
      if (realpathSync(join(dir, "node")) === real) return join(dir, "node");
    } catch {
      // not here
    }
  }
  return process.execPath;
}

const ours = (hook) => Array.isArray(hook?.args) && hook.args.some((arg) =>
  arg === SELF || /(?:^|\/)(?:zcode-shadow|herdr-zcode-desktop)\.mjs$/.test(String(arg)));

// The enabled switch covers every hook in this file, not only ours. Never turn
// it on over somebody else's disabled hooks without their explicit action.
function foreignHookCount(settings) {
  let count = 0;
  for (const groups of Object.values(settings.hooks?.events || {})) {
    if (!Array.isArray(groups)) continue;
    for (const group of groups) {
      if (Array.isArray(group?.hooks)) count += group.hooks.filter((hook) => !ours(hook)).length;
    }
  }
  return count;
}

function editSettings(change) {
  const file = settingsFile();
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error(`${file} could not be read (${error.message})`);
    text = "";
  }
  let settings;
  try {
    settings = text.trim() ? JSON.parse(text) : {};
  } catch (error) {
    throw new Error(`${file} is not valid JSON (${error.message}); fix it first, nothing was changed`);
  }
  change(settings);
  mkdirSync(dirname(file), { recursive: true });
  writeJson(file, settings);
}

// ── a short command ────────────────────────────────────────────────────────
// `herdr-zcode-desktop` rather than a path to this file: a link in a directory
// on PATH. The file starts with a node shebang, so the link runs as it is.

const binDirs = () => env("BIN_DIR") ? [env("BIN_DIR")] : [
  "/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".local", "bin"),
  ...(process.env.PATH || "").split(delimiter),
];

function commandLink() {
  const onPath = (process.env.PATH || "").split(delimiter).map((d) => resolve(d));
  const mine = real(SELF);
  for (const dir of binDirs()) {
    const link = join(dir, COMMAND);
    const taken = existsSync(link) ? real(link) : undefined;
    if (taken === mine) return link;
    if (taken) continue; // something else goes by that name: leave it alone
    if (!env("BIN_DIR") && !onPath.includes(resolve(dir))) continue;
    try {
      symlinkSync(SELF, link);
      return link;
    } catch { /* not writable: try the next */ }
  }
  return undefined;
}

function forgetCommand() {
  const mine = real(SELF);
  let removed;
  for (const dir of binDirs()) {
    for (const name of [COMMAND, "zcode-shadow"]) {
      const link = join(dir, name);
      if (!existsSync(link) || real(link) !== mine) continue;
      unlinkSync(link);
      removed = link;
    }
  }
  return removed;
}

function install() {
  migrateState();
  const entry = { type: "process", command: stableNode(), args: [SELF, "hook"], timeoutMs: 3000 };
  let added = 0;
  let enabledByInstaller = false;
  editSettings((settings) => {
    const wasEnabled = settings.hooks?.enabled === true;
    const foreign = foreignHookCount(settings);
    if (!wasEnabled && foreign) {
      throw new Error(`ZCode hooks are disabled in ${settingsFile()}; enabling them would also enable ${foreign} existing hook(s). If that is what you want, set "hooks.enabled": true yourself and run install again; nothing was changed`);
    }
    const hooks = (settings.hooks ??= {});
    const events = (hooks.events ??= {});
    for (const event of STATE_BY_EVENT.keys()) {
      const groups = Array.isArray(events[event]) ? events[event] : (events[event] = []);
      // Replace an earlier registration of this script (another path or node);
      // leave everything else in the file alone.
      for (const group of groups) {
        if (!Array.isArray(group?.hooks)) continue;
        group.hooks = group.hooks.filter((hook) => !ours(hook));
      }
      const kept = groups.filter((group) => Array.isArray(group?.hooks) && group.hooks.length > 0);
      const present = kept.some((group) => group.hooks.some((hook) => hook.command === entry.command));
      events[event] = kept;
      if (!present) {
        events[event].push({ hooks: [entry] });
        added += 1;
      }
    }
    enabledByInstaller = !wasEnabled;
    hooks.enabled = true; // configuration-file hooks run only when enabled
    debug(`install: hooks.enabled ${wasEnabled ? "was already on" : "turned on"}`);
  });
  if (enabledByInstaller) {
    writeJson(installStateFile(), { settings: settingsFile(), enabledByInstaller: true });
  }
  console.log(`herdr-zcode-desktop: hook registered on ${STATE_BY_EVENT.size} events in ${settingsFile()}`);
  console.log(`herdr-zcode-desktop: ${added === 0 ? "nothing to add" : `${added} registration(s) added`}`);
  chmodSync(SELF, 0o755); // the shebang wants it executable
  console.log(`herdr-zcode-desktop: node ${stableNode()}`);
  const link = commandLink();
  if (link) console.log(`herdr-zcode-desktop: command ${link} (run in a project folder; --resume, new, list, doctor)`);
  else console.log("herdr-zcode-desktop: no directory on PATH would take the command; run this file with node");
  const mine = real(SELF);
  for (const dir of binDirs()) {
    const leftover = join(dir, "zcode-shadow");
    if (existsSync(leftover) && real(leftover) === mine) unlinkSync(leftover);
  }
}

function uninstall() {
  let removed = 0;
  let restored = false;
  const installState = readJson(installStateFile());
  editSettings((settings) => {
    const events = settings.hooks?.events;
    if (events && typeof events === "object") {
      for (const [event, groups] of Object.entries(events)) {
        if (!Array.isArray(groups)) continue;
        for (const group of groups) {
          if (!Array.isArray(group?.hooks)) continue;
          const before = group.hooks.length;
          group.hooks = group.hooks.filter((hook) => !ours(hook));
          removed += before - group.hooks.length;
        }
        events[event] = groups.filter((group) => Array.isArray(group?.hooks) && group.hooks.length > 0);
      }
    }
    // Restore only what we changed, and only when doing so cannot disable a
    // hook added since. A user's own later choice always wins over our record.
    if (installState?.enabledByInstaller && installState.settings === settingsFile()
      && settings.hooks?.enabled === true && foreignHookCount(settings) === 0) {
      settings.hooks.enabled = false;
      restored = true;
    }
  });
  if (installState?.settings === settingsFile()) rmSync(installStateFile(), { force: true });
  console.log(`herdr-zcode-desktop: removed ${removed} registration(s) from ${settingsFile()}; the rest of the hooks block is left in place`);
  if (restored) console.log("herdr-zcode-desktop: hooks.enabled restored to false");
  const link = forgetCommand();
  if (link) console.log(`herdr-zcode-desktop: command removed (${link})`);
}

// ── hook ────────────────────────────────────────────────────────────────────

async function readHookInput() {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += Buffer.byteLength(chunk);
    if (size > MAX_INPUT_BYTES) {
      process.stdin.destroy();
      return { input: undefined, size };
    }
    chunks.push(chunk);
  }
  try {
    return { input: JSON.parse(Buffer.concat(chunks).toString("utf8")), size };
  } catch {
    return { input: undefined, size };
  }
}

async function hook(provided, loaded = false) {
  const input = loaded ? provided : (await readHookInput()).input;
  const why =
    process.env.HERDR_ENV === "1" ? "inside a Herdr pane"
    : !input || typeof input !== "object" ? "no usable input"
    : input.agent_id ? "subagent session"
    : typeof input.session_id !== "string" || !SESSION_ID.test(input.session_id) ? "unrecognized session id"
    : !STATE_BY_EVENT.has(input.hook_event_name) ? `event ${input.hook_event_name} is not projected`
    : "";
  debug(why
    ? `skipped: ${why}; input keys: ${input && typeof input === "object" ? Object.keys(input).join(",") : String(input)}`
    : `accepted: ${input.hook_event_name} for ${input.session_id}`);
  // A zcode running inside a Herdr pane is reported by zcode's own herdr
  // plugin; a subagent session belongs to its parent, not to a pane of its own.
  if (why) {
    // Remember one that sits in a Herdr pane already, so the folder command
    // does not put a second copy of it next to the real one.
    if (why === "inside a Herdr pane" && SESSION_ID.test(input?.session_id || "")) {
      editMap((map, locked) => {
        if (!locked) return;
        map[input.session_id] = { inHerdr: true };
        writeJson(mapFile(), map);
      });
    }
    return;
  }

  const event = {
    name: input.hook_event_name,
    session: input.session_id,
    cwd: typeof input.cwd === "string" && input.cwd.startsWith("/") ? input.cwd : process.cwd(),
    tool: typeof input.tool_name === "string" ? input.tool_name.slice(0, 120) : "",
    requestId: typeof input.requestId === "string" ? input.requestId : "",
    // The zcode process that raised this event; the shadow pane lives only as
    // long as it does.
    runtimePid: process.ppid,
  };
  const child = spawn(process.execPath, [SELF, "report"], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, HERDR_ZCODE_DESKTOP_EVENT: JSON.stringify(event), ZCODE_SHADOW_EVENT: JSON.stringify(event) },
  });
  child.on("error", () => {});
  child.unref();
}

// ── Herdr's layout: folders are workspaces ──────────────────────────────────

// Herdr keeps no folder for a workspace. One "is" a folder when its first pane
// was opened there — that is what Ovis does when you add a folder — or when
// its label is the folder's name.
function layout() {
  const listed = herdr(["workspace", "list"]).result?.workspaces;
  if (!Array.isArray(listed)) return undefined; // Herdr is not running
  const panes = herdr(["pane", "list"]).result?.panes || [];
  const tabs = herdr(["tab", "list"]).result?.tabs || [];
  const workspaces = listed.map((w) => ({ ...w, panes: [], tabs: [] }));
  const paneById = new Map();
  for (const pane of panes) {
    paneById.set(pane.pane_id, pane);
    workspaces.find((w) => w.workspace_id === pane.workspace_id)?.panes.push(pane);
  }
  for (const tab of tabs) workspaces.find((w) => w.workspace_id === tab.workspace_id)?.tabs.push(tab);
  const order = (a, b) => a.localeCompare(b, undefined, { numeric: true });
  for (const w of workspaces) {
    w.panes.sort((a, b) => order(a.pane_id, b.pane_id));
    w.tabs.sort((a, b) => order(a.tab_id, b.tab_id));
    w.folder = w.panes[0]?.cwd;
  }
  return { workspaces, paneById };
}

// macOS reports /tmp as /private/tmp and the other way round; sessions of one
// folder must count as one whatever the spelling.
const reals = new Map();
function real(folder) {
  if (!reals.has(folder)) {
    let path;
    try { path = realpathSync(folder); } catch { path = resolve(folder); }
    reals.set(folder, path);
  }
  return reals.get(folder);
}
const sameFolder = (a, b) => Boolean(a && b) && real(a) === real(b);

function workspaceFor(folder, view, create) {
  if (view && folder) {
    const opened = view.workspaces.find((w) => sameFolder(w.folder, folder));
    if (opened) return opened;
    // The first pane may have moved on; the label still names the folder.
    const named = view.workspaces.find((w) => w.label && w.label === basename(folder));
    if (named) return named;
  }
  const exists = Boolean(folder) && existsSync(folder);
  // A folder that is gone has one workspace for all its sessions, not one each.
  const leftover = !exists && view?.workspaces.find((w) => w.label === WORKSPACE_LABEL);
  if (leftover) return leftover;
  if (!create) return undefined;
  const made = herdr(["workspace", "create", "--cwd", exists ? folder : homedir(), "--no-focus", "--label", exists ? basename(folder) || folder : WORKSPACE_LABEL]);
  const workspace = made.result?.workspace;
  return workspace ? { ...workspace, fresh: true } : undefined;
}

const tabLabelMax = 28;

// A tab is named after the session's title. Sessions of one folder that share
// a title (four "Projection Integration Test"s, say) get their id appended.
function labelFor(db, session) {
  const text = oneLine(session.title, tabLabelMax) || abbreviate(session.id);
  const key = `${session.directory}\n${session.title ?? ""}`;
  if (!labelFor.twins.has(key)) {
    let n = 1;
    try {
      n = db.prepare(`SELECT COUNT(*) AS n ${ROOT_SESSIONS} AND directory = ? AND title IS ?`).get(session.directory, session.title ?? null).n;
    } catch { /* no database: the title alone will do */ }
    labelFor.twins.set(key, n);
  }
  return labelFor.twins.get(key) > 1 ? `${text} · ${abbreviate(session.id)}` : text;
}
labelFor.twins = new Map();

function createShadowPane(event, label, target) {
  // Herdr as it is now: the caller's view may be older than the workspace it
  // just made for this very folder.
  const workspace = target ?? workspaceFor(event.cwd, layout(), true);
  if (!workspace) return undefined;
  const cwd = existsSync(event.cwd) ? event.cwd : homedir();
  const tab = herdr(["tab", "create", "--workspace", workspace.workspace_id, "--cwd", cwd, "--no-focus", "--label", label]);
  const pane = tab.result?.root_pane?.pane_id;
  if (!pane) return undefined;
  // Each projection has a tab of its own; the empty pane a new workspace
  // comes with is not wanted.
  if (workspace.fresh) {
    const others = (herdr(["pane", "list"]).result?.panes || []).filter((p) => p.workspace_id === workspace.workspace_id && p.pane_id !== pane);
    for (const other of others) herdr(["pane", "close", other.pane_id]);
  }
  return { pane, workspace: workspace.workspace_id, cwd, label, created: Date.now() };
}

// After a Herdr restart a tab comes back with another id for its pane.
function restoredPane(view, entry) {
  const tab = view.workspaces.find((w) => w.workspace_id === entry.workspace)?.tabs.find((t) => t.label === entry.label);
  if (!tab) return undefined;
  return [...view.paneById.values()].find((pane) => pane.tab_id === tab.tab_id)?.pane_id;
}

// Start the viewer in the pane's own shell, so its output lands in that pane.
// `once` prints the conversation so far and leaves: a finished session needs
// no process of its own.
function startViewer(session, entry, once) {
  herdr(["pane", "run", entry.pane, `'${process.execPath}' '${SELF}' serve --session '${session.id || session.session}'${once ? " --once" : ""}`]);
}

// ── the session database ────────────────────────────────────────────────────

const sessionDbFile = () => process.env.ZCODE_SESSION_DB_PATH || join(homedir(), ".zcode", "cli", "db", "db.sqlite");

function openSessionDb() {
  const file = sessionDbFile();
  try {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(file, { readOnly: true });
  } catch {
    return undefined;
  }
}

// The session's title, and whether it was archived or deleted.
function sessionMeta(db, id) {
  if (!db) return undefined;
  try {
    return db.prepare("SELECT title, directory, task_type, time_updated, time_archived, time_deleted FROM session WHERE id = ?").get(id);
  } catch {
    return undefined;
  }
}

// Sessions the user sees as sessions: a fork or a side chat is one, a
// subagent's work belongs to its parent.
const ROOT_SESSIONS = "FROM session WHERE (task_type IS NULL OR task_type <> 'subagent_child') AND time_archived IS NULL AND time_deleted IS NULL";

function allSessions(db) {
  if (!db) return undefined;
  try {
    return db.prepare(`SELECT id, directory, title, time_updated ${ROOT_SESSIONS} ORDER BY time_updated DESC, id DESC`).all();
  } catch {
    return undefined;
  }
}

// The sessions that belong to a folder. A folder with a long history gets its
// recent ones, not all of them; `all` takes everything.
const RECENT_DAYS = 7;
const RECENT_MIN = 3;

function sessionsIn(all, folder, { all: everything = false, days = RECENT_DAYS } = {}) {
  const rows = all.filter((row) => sameFolder(row.directory, folder));
  if (everything) return rows;
  const recent = rows.filter((row) => row.time_updated >= Date.now() - days * 86400000);
  return recent.length >= RECENT_MIN ? recent : rows.slice(0, RECENT_MIN);
}

// A zcode that runs in a terminal has a controlling terminal; ZCode Desktop's
// helper process has none. One in a terminal sits in a Herdr pane already.
function hasTty(pid) {
  if (!hasTty.seen.has(pid)) {
    const tty = spawnSync("ps", ["-o", "tty=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
    hasTty.seen.set(pid, Boolean(tty) && tty !== "??");
  }
  return hasTty.seen.get(pid);
}
hasTty.seen = new Map();

// Whether ZCode Desktop has a session open right now.
function presence(db, id) {
  if (presence.seen.has(id)) return presence.seen.get(id);
  let found;
  try {
    const row = db?.prepare("SELECT process_id FROM session_runtime_presence WHERE session_id = ?").get(id);
    if (row && alive(row.process_id)) found = hasTty(row.process_id) ? { terminal: true } : { pid: row.process_id };
  } catch { /* no such table */ }
  presence.seen.set(id, found);
  return found;
}
presence.seen = new Map();

// ── projecting a session ────────────────────────────────────────────────────

// Make sure a session has a tab with its conversation in it, in the workspace
// of its folder, and a following viewer while it is open. What the user hid
// stays hidden unless `again` says they asked for it.
// Returns why the caller should (not) start a viewer.
function project(session, view, { live = false, create = true, again = false, runtimePid, target } = {}) {
  const id = session.id;
  return editMap((map, locked) => {
    if (!locked) return { outcome: "busy" };
    let mine = map[id];
    if (mine?.inHerdr) return { outcome: "terminal", entry: mine };
    if (mine?.dismissed && !again) return { outcome: "hidden", entry: mine };
    const running = mine?.viewerPid && alive(mine.viewerPid);
    let pane = mine?.pane;
    const home = target ?? workspaceFor(session.directory, view, false); // where it belongs
    if (pane && !running && view.paneById.has(pane) && (!home || view.paneById.get(pane).workspace_id !== home.workspace_id)) {
      // It sits in some other workspace (an older layout, say): its folder's is where it is wanted.
      herdr(["pane", "close", pane]);
      pane = undefined;
    }
    if (pane && !view.paneById.has(pane)) {
      pane = restoredPane(view, mine);
      if (pane && Object.entries(map).some(([other, entry]) => other !== id && entry?.pane === pane)) pane = undefined;
      mine.pane = pane;
    }
    let outcome;
    if (!pane) {
      if (!create) return { outcome: "unplaced" };
      const made = createShadowPane({ session: id, cwd: session.directory }, labelFor(sessionDb(), session), target);
      if (!made) return { outcome: "failed" };
      mine = { ...mine, ...made, runtimePid: live ? runtimePid ?? mine?.runtimePid : undefined };
      if (!live) mine.printedAt = session.time_updated ?? Date.now();
      delete mine.dismissed; // a tab made on request is wanted, whatever was closed before
      delete mine.startedAt; // that viewer was for the old tab; this one still needs its own
      map[id] = mine;
      outcome = "created";
    } else {
      delete mine.dismissed;
      if (running) { outcome = "shown"; }
      else if (!live && mine.printedAt && !(session.time_updated > mine.printedAt)) { outcome = "shown"; }
      else {
        // The viewer is told to print rather than follow when it starts.
        mine.printedAt = live ? undefined : session.time_updated ?? Date.now();
        outcome = live || mine.viewerPid ? "following" : "reprinted";
        delete mine.viewerPid;
      }
    }
    writeJson(mapFile(), map); // before the viewer starts, so it finds itself
    return { outcome, entry: mine, live };
  });
}

// One connection per process is enough.
function sessionDb() {
  sessionDb.handle ??= openSessionDb();
  return sessionDb.handle;
}

// ── report (the hook's child) ───────────────────────────────────────────────

// Herdr runs the resume command through a login shell with the first word
// looked up on PATH, so it must name `node`, not a path to it.
const resumeArgv = (session) => ["--", "node", SELF, "serve", "--session", session];

function messageFor(event, state) {
  if (!event.tool) return "";
  if (state === "blocked") return `needs approval to run ${event.tool}`;
  if (state === "working") return `running ${event.tool}`;
  return "";
}

function reportState(session, pane, state, message) {
  const args = [
    "pane", "report-agent", pane,
    "--source", SOURCE, "--agent", AGENT, "--seq", seq(), "--state", state,
    "--agent-session-id", session,
  ];
  if (message) args.push("--message", message.slice(0, 200));
  herdr([...args, ...resumeArgv(session)]);
}

function report() {
  const event = JSON.parse(env("EVENT") || "null");
  if (!event) return;
  const state = STATE_BY_EVENT.get(event.name);
  const message = messageFor(event, state);
  const meta = sessionMeta(sessionDb(), event.session);
  // Hooks do not always say which session is a subagent's; ZCode's own records do.
  const why = meta?.task_type === "subagent_child" ? "a subagent's session"
    : meta && (meta.time_archived || meta.time_deleted) ? "archived or deleted" : "";
  if (why) { debug(`report skipped: ${why} (${event.session})`); return; }
  writeJson(sessionFile(event.session), { state, message, event: event.name, requestId: event.requestId, updatedAt: Date.now() });
  // A session is shown only when the user asked. The hook never creates a tab.
  const entry = readJson(mapFile())?.[event.session];
  if (!entry?.pane || entry.dismissed || entry.inHerdr) return;
  if (event.runtimePid) {
    editMap((map, locked) => {
      if (!locked || !map[event.session]) return;
      map[event.session].runtimePid = event.runtimePid;
      writeJson(mapFile(), map);
    });
  }
  reportState(event.session, entry.pane, state, message);
  if (event.name === "SessionStart" && !viewersOf(event.session).length) {
    startViewer({ id: event.session }, entry, false);
  }
}
const START_VIEWER = new Set(["created", "following", "reprinted"]);

// ── serve: the viewer inside the pane ───────────────────────────────────────

const DIM = "\x1b[90m", RESET = "\x1b[0m", BOLD = "\x1b[1m", CYAN = "\x1b[36m", RED = "\x1b[31m";
const TAIL_MESSAGES = 40;

const COLORS = { working: "\x1b[33m", blocked: "\x1b[31m", error: "\x1b[31m", idle: "\x1b[32m" };

// What the viewer prints when the session's conversation cannot be read:
// the state alone.
function renderStatus(event, entry, view) {
  const color = COLORS[view.state] || DIM;
  const line = (key, value) => `${DIM}│${RESET} ${DIM}${key.padEnd(9)}${RESET} ${value ?? ""}`;
  process.stdout.write(
    "\x1b[2J\x1b[H\x1b[?25l" +
      `${DIM}┌─${RESET} ${BOLD}ZCode Desktop${RESET} ${DIM}· read-only projection · pane ${entry.pane}${RESET}\n` +
      line("session", `${event.session}${view.title ? `  ${DIM}·${RESET} ${view.title}` : ""}`) + "\n" +
      line("state", `${color}● ${view.state}${RESET}${view.message ? `  ${DIM}·${RESET} ${view.message}` : ""}`) + "\n" +
      line("folder", entry.cwd) + "\n" +
      `${DIM}│${RESET}\n` +
      `${DIM}│${RESET} This pane mirrors a ZCode Desktop session. It is not a terminal:\n` +
      `${DIM}│${RESET} work in the ZCode app, not here. ${RESET}Ctrl+C${DIM} dismisses the projection.\n`,
  );
}

// ── the conversation ────────────────────────────────────────────────────────
// Read from zcode's session database, read-only. That schema is zcode's own
// business and may change; every access here is guarded and the viewer falls
// back to the state alone when it cannot be read.

// Terminal-safe: no escape sequences, no control characters but newline and tab.
const parseJson = (text) => {
  try { return typeof text === "string" ? JSON.parse(text) : text; } catch { return undefined; }
};

const clean = (text) => String(text ?? "")
  .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "")
  .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");

const oneLine = (text, max) => {
  const flat = clean(text).replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

// The one line that says what a tool call is about.
function toolSummary(state) {
  const input = state?.input || {};
  for (const key of ["command", "file_path", "pattern", "query", "url", "description", "path"]) {
    if (typeof input[key] === "string" && input[key]) return input[key];
  }
  const first = Object.values(input).find((value) => typeof value === "string" && value);
  return typeof first === "string" ? first : "";
}

const TOOL_STATUS = { pending: "waiting for approval", running: "running", error: "failed" };

// Returns the lines a part contributes, or "" for parts that are not shown.
function partLines(data, role) {
  if (!data) return "";
  if (data.type === "text" && data.synthetic) {
    // ZCode writes the marker itself when a turn is stopped; it says what happened.
    return data.metadata?.source === "interrupt_marker" || /^\[Request interrupted/.test(String(data.text ?? "").trim())
      ? `${DIM}— ${clean(data.text).trim()}${RESET}\n`
      : "";
  }
  if (data.type === "text") {
    const text = clean(data.text);
    if (!text.trim() || /^<system-reminder>/.test(text.trim())) return "";
    return role === "user"
      ? text.split("\n").map((l) => `${CYAN}${BOLD}› ${RESET}${l}\n`).join("")
      : `${text}\n`;
  }
  if (data.type === "tool" && data.tool) {
    const status = TOOL_STATUS[data.state?.status] || "";
    const title = data.state?.title ? ` · ${oneLine(data.state.title, 80)}` : "";
    return `  ${DIM}⚙ ${data.tool}${title} — ${oneLine(toolSummary(data.state), 160)}${status ? ` (${status})` : ""}${RESET}\n`;
  }
  return ""; // reasoning, step markers, internal bookkeeping
}

function openTranscript(db, id) {
  if (!db) return undefined;
  try {
    const messages = db.prepare("SELECT sequence, id, data FROM message WHERE session_id = ? AND sequence > ? ORDER BY sequence");
    const older = db.prepare("SELECT COUNT(*) AS n FROM message WHERE session_id = ? AND sequence < ?");
    const parts = db.prepare("SELECT id, data FROM part WHERE message_id = ? ORDER BY sequence");
    messages.all(id, -1);
    let lastSeq = -1;
    let current; // the newest message: its parts may still grow while zcode writes them
    // Text that may still grow is written without its line end, and whatever
    // comes after it starts a new line.
    let open = false;
    const emit = (text) => {
      if (!text) return "";
      const out = `${open ? "\n" : ""}${text}`;
      open = !text.endsWith("\n");
      return out;
    };
    const gap = () => { const was = open; open = false; return was ? "\n" : ""; };

    const show = (message, isLast, seen) => {
      let out = "";
      let role;
      role = parseJson(message.data)?.role;
      for (const row of parts.all(message.id)) {
        const part = { ...row, data: parseJson(row.data) };
        const before = seen?.get(part.id);
        if (before === undefined) {
          // The last part of the newest message may still be growing: leave its line open.
          out += emit(seen ? partLines(part.data, role).replace(/\n$/, "") : partLines(part.data, role));
          seen?.set(part.id, { text: part.data?.text ?? "", status: part.data?.state?.status });
        } else if (part.data?.type === "text" && !part.data.synthetic) {
          // A reply being streamed: the text grows in place.
          const grown = String(part.data.text ?? "");
          if (grown.startsWith(before.text) && grown.length > before.text.length) out += emit(clean(grown.slice(before.text.length)));
          before.text = grown;
        } else if (part.data?.type === "tool" && part.data.state?.status !== before.status) {
          before.status = part.data.state.status;
          if (part.data.state.status === "error") out += emit(`  ${DIM}  ↳ failed${RESET}\n`);
        }
      }
      return { out, any: out.trim() !== "" };
    };

    return {
      get open() { return open; }, // the last line written is still growing
      // The end of the conversation so far, then follow it.
      start() {
        const all = messages.all(id, lastSeq);
        const tail = all.slice(-TAIL_MESSAGES);
        let out = "";
        if (all.length > tail.length) out += `${DIM}── ${older.get(id, tail[0]?.sequence ?? 0).n} earlier message(s) not shown ──${RESET}\n\n`;
        const seen = new Map();
        tail.forEach((message, index) => {
          const { out: text, any } = show(message, index === tail.length - 1, index === tail.length - 1 ? seen : undefined);
          if (any && out && !out.endsWith("\n\n")) out += `${gap()}\n`;
          out += text;
        });
        if (tail.length) {
          lastSeq = tail.at(-1).sequence;
          current = { id: tail.at(-1).id, seen };
        }
        return out;
      },
      next() {
        let out = "";
        if (current) {
          const { out: text } = show({ id: current.id, data: {} }, true, current.seen);
          out += text;
        }
        const fresh = messages.all(id, lastSeq);
        fresh.forEach((message, index) => {
          const isLast = index === fresh.length - 1;
          const seen = isLast ? new Map() : undefined;
          const { out: text, any } = show(message, isLast, seen);
          if (any) out += `${gap()}\n`;
          out += text;
          lastSeq = message.sequence;
          if (isLast) current = { id: message.id, seen };
        });
        return out;
      },
    };
  } catch {
    return undefined;
  }
}

function release(pane) {
  herdr(["pane", "release-agent", pane, "--source", SOURCE, "--agent", AGENT, "--seq", seq()]);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HINT_READ = "Mirrors a ZCode Desktop session; work in the ZCode app, not here. Ctrl+C dismisses.";
const HINT_TALK = "Talks to the ZCode Desktop session itself: type, Enter sends · Esc stops a running turn · Ctrl+D leaves (Ctrl+C when idle) · Ctrl+O model · Ctrl+P approval.";

function header(entry, view) {
  return "\x1b[2J\x1b[H\x1b[?25l" +
    `${BOLD}ZCode Desktop${RESET} ${DIM}· ${clean(view.title) || "read-only projection"} · ${view.state} · pane ${entry.pane}${RESET}\n` +
    `${DIM}${entry.cwd}${RESET}\n` +
    `${DIM}${view.hint}${RESET}\n\n`;
}

// ── talking back ───────────────────────────────────────────────────────────
// desktop-bridge.mjs is the only code that touches ZCode Desktop.

const BRIDGE = env("BRIDGE") || join(dirname(SELF), "desktop-bridge.mjs");

// One operation on a session; resolves to ZCode Desktop's answer or to why not.
function desktop(op, session, workspace, payload) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE, op, session, workspace], { stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill(), 45000);
    const done = (result) => { clearTimeout(timer); resolve(result); };
    child.on("error", (error) => done({ ok: false, error: error.message }));
    child.on("close", (code) => {
      let result;
      try { result = JSON.parse(out); } catch { result = undefined; }
      done(code === 0 && result?.ok ? result : { ok: false, error: err.trim().replace(/^zcode-desktop-bridge: /, "") || `exit ${code}` });
    });
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.stdin.end(payload ? JSON.stringify(payload) : "");
  });
}

function parseModelSelection(value) {
  const slash = value.indexOf("/");
  const providerId = value.slice(0, slash);
  const model = value.slice(slash + 1);
  const dollar = model.indexOf("$");
  return {
    providerId,
    modelId: dollar === -1 ? model : model.slice(0, dollar),
    ...(dollar > 0 ? { options: { reasoningLevel: model.slice(dollar + 1) } } : {}),
  };
}

function modelSelectionFor(option) {
  const selection = parseModelSelection(option.value);
  if (!selection.options && option.modelDefaultThoughtLevel) selection.options = { reasoningLevel: option.modelDefaultThoughtLevel };
  return selection;
}

// What the session's newest message says about the turn. The hooks do not
// report an interrupted turn; the session's own record does. Beside the state:
// when the record last changed (`seen`) and which record that was (`key`), so
// ZCode Desktop's word of a turn is kept only for the record it was asked about.
function turnState(db, id) {
  try {
    const last = db.prepare("SELECT id, data, time_updated FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 1").get(id);
    if (!last) return { state: "idle" };
    const rows = db.prepare("SELECT data, time_updated FROM part WHERE message_id = ? ORDER BY sequence").all(last.id);
    const parts = rows.map((row) => parseJson(row.data));
    const seen = Math.max(Number(last.time_updated) || 0, ...rows.map((row) => Number(row.time_updated) || 0));
    const key = `${last.id}|${seen}`;
    const fresh = (ms) => Date.now() - seen < ms;
    // One ask per turn: the turn is the user message that started it.
    const working = () => ({ state: "working", key, seen, turn: turnOf(db, id, last.id) });
    if (parseJson(last.data)?.role === "assistant") {
      const tools = parts.filter((part) => part?.type === "tool").map((part) => part.state?.status);
      if (tools.includes("pending")) return { state: fresh(TOOL_FRESH_MS) ? "blocked" : "idle", key, seen };
      if (parts.some((part) => part?.type === "step-finish")) return { state: "idle", key, seen };
      return fresh(tools.includes("running") ? TOOL_FRESH_MS : STEP_FRESH_MS) ? working() : { state: "idle", key, seen };
    }
    const texts = parts.filter((part) => part?.type === "text");
    // ZCode's own notes in the user's voice end a turn, none starts one: the
    // marker of a stopped one, a notice about the session's goal.
    const sources = texts.map((part) => part?.metadata?.source);
    const stopped = texts.some((part) => /^\[Request interrupted/.test(String(part.text ?? "").trim()));
    if (stopped || sources.includes("interrupt_marker") || sources.includes("goal_state_change")) return { state: "idle", key, seen };
    return fresh(STEP_FRESH_MS) ? { state: "working", key, seen, turn: last.id } : { state: "idle", key, seen };
  } catch {
    return undefined;
  }
}

// The user message a turn hangs from: the newest one, notes ZCode writes in the
// user's voice included. Without one in sight, the message itself stands in.
function turnOf(db, id, fallback) {
  const rows = db.prepare("SELECT id, data FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 60").all(id);
  return rows.find((row) => parseJson(row.data)?.role === "user")?.id ?? fallback;
}

// The front end when the tab is a terminal: a one-line editor fixed to the
// last row, the conversation scrolling above it in rows 1..n-1.
function terminal(bridge) {
  const out = (text) => process.stdout.write(text);
  const input = process.stdin;
  const rows = () => process.stdout.rows || 24;
  const cols = () => process.stdout.columns || 80;
  const wide = /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{1f300}-\u{1f64f}\u{1f900}-\u{1f9ff}\u{20000}-\u{3fffd}]/u;
  const cellsOf = (char) => char === "\n" ? 3 : wide.test(char) ? 2 : /\p{Mark}/u.test(char) ? 0 : 1;
  const shown = (list) => list.join("").replace(/\n/g, " ⏎ ");

  let chars = []; // the line being typed, one string per code point
  let cursor = 0;
  let pending = "";
  let escTimer;
  let draft = [];
  const history = [];
  let recall = 0;
  const view = bridge.view;
  let left = false;
  let touchedAt = 0;
  let picker;
  let pickerGeneration = 0;

  // ZCode reports the current model with its reasoning level appended
  // (`provider/model$max`); an option's value has none.
  const plainValue = (value) => String(value ?? "").split("$")[0];
  const pickerLabel = (option) => `${option.name || option.value}${option.modelProviderName ? ` · ${option.modelProviderName}` : ""}`;
  const closePicker = () => { picker = undefined; pickerGeneration += 1; };
  const openPicker = async (kind) => {
    const generation = ++pickerGeneration;
    picker = { kind, loading: true, options: [], selected: 0 };
    const reply = await bridge.config();
    if (generation !== pickerGeneration) return;
    const config = reply.ok && reply.options?.find((item) => item.id === kind);
    if (!config) {
      closePicker();
      append(`\n${RED}could not read ${kind} options: ${clean(reply.error || "not available")}${RESET}\n`);
      return;
    }
    const isCurrent = (option) => plainValue(option.value) === plainValue(config.currentValue);
    const selected = Math.max(0, config.options.findIndex(isCurrent));
    picker = { kind, options: config.options, selected, applying: false };
    const title = kind === "model" ? "Model / provider" : "Approval mode";
    append(`\n${DIM}${title} — ↑↓ choose, Enter applies, Esc closes${RESET}\n` + config.options.map((option, index) =>
      `${DIM}${String(index + 1).padStart(2)}  ${oneLine(pickerLabel(option), 70)}${isCurrent(option) ? "  (current)" : ""}${RESET}\n`,
    ).join(""));
  };
  const applyPicker = async () => {
    if (!picker || picker.loading || picker.applying) return;
    const current = picker;
    const option = current.options[current.selected];
    if (!option) return;
    current.applying = true;
    const reply = await bridge.choose(current.kind, option);
    if (picker !== current) return;
    if (!reply.ok) {
      current.applying = false;
      append(`\n${RED}could not change ${current.kind}: ${clean(reply.error)}${RESET}\n`);
      return;
    }
    closePicker();
    // ZCode answers ok and still may keep the old one (Plan mode in Desktop 4.2.0):
    // its own word of what is current decides, not the ok.
    const group = reply.options?.find((item) => item.id === current.kind);
    const now = group?.currentValue;
    if (now !== undefined && now !== null && plainValue(now) !== plainValue(option.value)) {
      const kept = group.options?.find((item) => plainValue(item.value) === plainValue(now));
      append(`\n${RED}✗ ZCode did not switch to ${clean(pickerLabel(option))}; it is still ${clean(kept ? pickerLabel(kept) : String(now))}${RESET}\n`);
      return;
    }
    append(`\n${DIM}✓ ${current.kind === "model" ? "Model" : "Approval mode"}: ${clean(pickerLabel(option))}${RESET}\n`);
  };
  const movePicker = (step) => {
    if (!picker?.options.length) return;
    picker.selected = (picker.selected + step + picker.options.length) % picker.options.length;
  };

  const prefix = () => {
    if (picker) {
      const title = picker.kind === "model" ? "model" : "approval";
      if (picker.loading) return `${CYAN}● ${title}${RESET} ${DIM}loading…${RESET} `;
      if (picker.applying) return `${CYAN}● ${title}${RESET} ${DIM}applying…${RESET} `;
      const option = picker.options[picker.selected];
      return `${CYAN}● ${title}${RESET} ${DIM}[${picker.selected + 1}/${picker.options.length}]${RESET} ${BOLD}${oneLine(option ? pickerLabel(option) : "no options", 52)}${RESET} ${DIM}↑↓ Enter Esc${RESET} ${CYAN}›${RESET} `;
    }
    const color = COLORS[view.state] || DIM;
    let note = "";
    if (view.state === "working" && view.message) note = ` ${DIM}${clean(view.message)}${RESET}`;
    if (view.state === "error") note = ` ${DIM}${FAILED_NOTE}${RESET}`;
    if (view.state === "blocked") {
      const options = view.permission?.options ?? [];
      if (view.permission?.answering) note = ` ${DIM}submitting the answer…${RESET}`;
      else if (options.length) note = ` ${RED}${clean(view.permission?.reason || view.message)}${RESET} ${DIM}${options.map((option, i) => `[${i + 1}] ${oneLine(option.name || option.label || option.optionId, 22)}`).join(" ")}${RESET}`;
      else note = ` ${RED}${clean(view.message) || "waiting for a decision"}${RESET} ${DIM}${view.permission?.error ? "answer in ZCode Desktop" : "reading approval options…"}${RESET}`;
    }
    return `${color}● ${view.state}${RESET}${note} ${CYAN}${BOLD}›${RESET} `;
  };

  const draw = () => {
    const head = prefix();
    const room = Math.max(4, cols() - widthOf(head) - 1);
    const cells = chars.map(cellsOf);
    let start = 0;
    let end = chars.length;
    let before = cells.reduce((a, b) => a + b, 0);
    if (before > room) {
      // keep the cursor in view
      let after = 0;
      for (let i = chars.length - 1; i >= cursor; i--) { if (after + cells[i] > Math.floor(room / 2)) { end = i + 1; break; } after += cells[i]; }
      before = 0;
      for (let i = Math.min(cursor, end) - 1; i >= 0; i--) { if (before + cells[i] > room - after) { start = i + 1; break; } before += cells[i]; }
    }
    const afterCells = cells.slice(cursor, end).reduce((a, b) => a + b, 0);
    out(`\x1b[${rows()};1H\x1b[K${head}${shown(chars.slice(start, end))}${afterCells ? `\x1b[${afterCells}D` : ""}\x1b[?25h`);
  };
  const widthOf = (text) => [...text].reduce((n, char) => n + cellsOf(char), 0);

  const setRegion = () => out(`\x1b[1;${Math.max(1, rows() - 1)}r`);
  const onResize = () => { setRegion(); draw(); };

  const send = () => {
    const text = chars.join("");
    if (!text.trim()) return;
    history.push(text);
    recall = history.length;
    chars = [];
    cursor = 0;
    draw();
    bridge.send(text);
  };
  const stop = () => {
    if (picker) { closePicker(); return; }
    if (view.state === "working" || view.state === "blocked") bridge.stop();
  };
  const leave = () => { left = true; bridge.leave(); };
  const insert = (text) => {
    const add = [...text];
    chars.splice(cursor, 0, ...add);
    cursor += add.length;
  };
  const key = (char) => {
    if (picker) {
      if (char === "\r" || char === "\n") return applyPicker();
      if (char === "\x03") return closePicker();
      if (char === "\x0e") return movePicker(1);
      if (char === "\x10") return movePicker(-1);
      if (/^[1-9]$/.test(char)) {
        const index = Number(char) - 1;
        if (index < picker.options.length) { picker.selected = index; return applyPicker(); }
      }
      return;
    }
    if (char === "\x0f") return openPicker("model"); // Ctrl+O
    if (char === "\x10") return openPicker("mode"); // Ctrl+P
    if (view.state === "blocked" && !view.permission?.answering && chars.length === 0 && /^[1-9]$/.test(char)) {
      const option = view.permission?.options?.[Number(char) - 1];
      if (option) { bridge.answer(option); return; }
    }
    if (char === "\r" || char === "\n") return send();
    switch (char) {
      case "\x7f": case "\b": if (cursor > 0) chars.splice(--cursor, 1); return;
      case "\x03": return view.state === "working" || view.state === "blocked" ? stop() : leave();
      case "\x04": return chars.length ? (chars.splice(cursor, 1), undefined) : leave();
      case "\x15": chars = chars.slice(cursor); cursor = 0; return;
      case "\x17": { const kept = chars.slice(0, cursor).join("").replace(/\S*\s*$/u, ""); cursor = [...kept].length; chars = [...kept, ...chars.slice(cursor)]; return; }
      case "\x01": cursor = 0; return;
      case "\x05": cursor = chars.length; return;
      case "\x02": cursor = Math.max(0, cursor - 1); return;
      case "\x06": cursor = Math.min(chars.length, cursor + 1); return;
      case "\x0c": out("\x1b8\x1b[0J\x1b7"); return;
      case "\x0e": return recallKey(1);
      default: if (char >= " " || char === "\t") insert(char === "\t" ? "  " : char);
    }
  };
  const recallKey = (step) => {
    if (!history.length) return;
    if (recall === history.length && step < 0) draft = chars;
    recall = Math.min(history.length, Math.max(0, recall + step));
    chars = recall === history.length ? draft : [...history[recall]];
    cursor = chars.length;
  };
  const csi = (sequence) => {
    const last = sequence.at(-1);
    if (last === "A") return picker ? movePicker(-1) : recallKey(-1);
    if (last === "B") return picker ? movePicker(1) : recallKey(1);
    if (last === "C") return key("\x06");
    if (last === "D") return key("\x02");
    if (last === "H" || sequence === "\x1b[1~" || sequence === "\x1b[7~") return key("\x01");
    if (last === "F" || sequence === "\x1b[4~" || sequence === "\x1b[8~") return key("\x05");
    if (sequence === "\x1b[3~") return chars.splice(cursor, 1);
  };
  const feed = (chunk) => {
    pending += chunk;
    for (;;) {
      if (!pending) return;
      if (pending[0] === "\x1b") {
        if (pending === "\x1b") { // Esc alone, or the start of an arrow key: wait a moment to see
          clearTimeout(escTimer);
          escTimer = setTimeout(() => { if (pending === "\x1b") { pending = ""; stop(); } }, 30);
          return;
        }
        if (pending[1] === "[") {
          if (pending.startsWith("\x1b[200~")) { // a paste
            const end = pending.indexOf("\x1b[201~");
            if (end === -1) return;
            const text = pending.slice(6, end);
            pending = pending.slice(end + 6);
            insert(text.replace(/\r\n?/g, "\n"));
            continue;
          }
          const match = /^\x1b\[[0-9;?]*[\x40-\x7e]/.exec(pending);
          if (!match) return;
          pending = pending.slice(match[0].length);
          csi(match[0]);
          continue;
        }
        pending = pending.slice(pending[1] === "\x1b" ? 1 : 2); // Esc Esc, or a key this front end does not use
        continue;
      }
      const [char] = [...pending];
      pending = pending.slice(char.length);
      key(char);
    }
  };
  const onKey = (chunk) => { touchedAt = Date.now(); feed(chunk); draw(); };
  const append = (text) => { out(`\x1b8${text}\x1b7`); draw(); };

  return {
    get left() { return left; },
    get touchedAt() { return touchedAt; },
    start() {
      out("\x1b[2J\x1b[H\x1b[?25l");
      setRegion();
      input.setRawMode(true);
      input.setEncoding("utf8");
      input.resume();
      out("\x1b[?2004h");
      input.on("data", onKey);
      process.stdout.on("resize", onResize);
      draw();
    },
    append,
    refresh: draw,
    end() {
      closePicker();
      clearTimeout(escTimer);
      input.removeListener("data", onKey);
      process.stdout.removeListener("resize", onResize);
      input.setRawMode(false);
      out(`\x1b8\x1b[s\x1b[${rows()};1H\x1b[K\x1b[r\x1b[u\x1b[?2004l\x1b[?25h\x1b[0m`);
      input.pause();
    },
  };
}

// `once`: print the conversation as it stands and leave, so a finished session
// costs no process. The text stays in the pane's scrollback.
async function serve(id, once) {
  const pane = process.env.HERDR_PANE_ID;
  if (!pane || !SESSION_ID.test(id)) {
    process.stdout.write("usage: herdr-zcode-desktop serve --session <sess_id>   (inside a Herdr pane)\n");
    process.exitCode = 2;
    return;
  }

  // Herdr (or the user) started this pane on purpose, so a projection that was
  // dismissed earlier is wanted again — as long as the session is still alive.
  const entry = editMap((map, locked) => (locked && map[id] ? { ...map[id] } : undefined));
  if (!entry) {
    process.stdout.write(`herdr-zcode-desktop: no projection is registered for ${id}\n`);
    return;
  }

  // A terminal of its own can talk back; a pipe can only show.
  const tty = once !== true && process.stdin.isTTY && typeof process.stdin.setRawMode === "function";
  let client;
  const say = (text) => (client ? client.append(text) : process.stdout.write(text));

  const clear = () => process.stdout.write("\x1b[?25h\x1b[0m");
  // A closed pane, a stopping Herdr, or Ctrl+C in a pane that cannot talk:
  // the user does not want this tab.
  const dismiss = () => {
    client?.end();
    editMap((map) => {
      if (map[id]) { map[id].dismissed = true; delete map[id].viewerPid; }
      writeJson(mapFile(), map);
    });
    release(pane);
    if (once !== true) herdr(["pane", "close", pane]);
    clear();
    process.exit(0);
  };
  for (const signal of ["SIGHUP", "SIGTERM", "SIGINT"]) process.on(signal, dismiss);

  const db = openSessionDb();
  const gone = (meta) => Boolean(meta && (meta.time_archived || meta.time_deleted));
  if (once === true && gone(sessionMeta(db, id))) {
    // Archived in ZCode: the tab goes with it.
    editMap((map) => { delete map[id]; writeJson(mapFile(), map); });
    herdr(["pane", "close", pane]);
    return;
  }

  if (once !== true) {
    // Herdr gives a restored pane a new id; this viewer is now the session's.
    // A second pane for the same session (Herdr restoring an old one, say)
    // would only duplicate it: that one gives its pane back.
    const seated = editMap((map, locked) => {
      if (!locked || !map[id]) return "gone";
      const other = map[id].viewerPid;
      if (other && other !== process.pid && alive(other)) return { other, pane: map[id].pane };
      Object.assign(map[id], { pane, viewerPid: process.pid });
      delete map[id].dismissed;
      writeJson(mapFile(), map);
      return "";
    });
    if (seated) {
      // Another tab for the same session (Herdr restoring an old one, say) is
      // given back; the same tab started twice just steps aside.
      if (seated !== "gone" && seated.pane !== pane) {
        process.stdout.write(`herdr-zcode-desktop: ${id} is already shown in pane ${seated.pane}; this pane is not needed.\n`);
        release(pane);
      }
      return;
    }
  }

  let transcript;
  try {
    transcript = openTranscript(db, id);
  } catch {
    transcript = undefined;
  }
  // Open sessions keep their viewer; finished ones are read once.
  if (once === true) {
    const view = readJson(sessionFile(id)) || { state: "unknown" };
    view.title = sessionMeta(db, id)?.title ?? view.title ?? "";
    if (transcript) {
      process.stdout.write(header({ pane, cwd: entry.cwd }, { ...view, state: "as it was left", hint: HINT_READ }));
      const text = transcript.start();
      if (text) process.stdout.write(text);
    } else {
      renderStatus({ session: id }, { pane, cwd: entry.cwd }, view);
    }
    clear();
    return;
  }

  const view = { state: "unknown", message: "", title: "" };
  let leaving = false;
  let idleNote = "";
  let busyAt = Date.now();
  let checkedKeyAt = 0;
  if (tty) {
    client = terminal({
      view,
      send: async (text) => {
        const reply = await desktop("send", id, sessionMeta(db, id)?.directory ?? entry.cwd, { text });
        if (!reply.ok) say(`\n${RED}could not send: ${clean(reply.error)}${RESET}\n`);
      },
      stop: async () => {
        const reply = await desktop("stop", id, sessionMeta(db, id)?.directory ?? entry.cwd);
        if (!reply.ok) say(`\n${RED}could not stop: ${clean(reply.error)}${RESET}\n`);
      },
      answer: async (option) => {
        const requestId = view.permission?.requestId;
        if (!requestId || view.permission?.answering) return;
        view.permission.answering = true;
        client?.refresh();
        const reply = await desktop("answer", id, sessionMeta(db, id)?.directory ?? entry.cwd, { requestId, optionId: option.optionId });
        if (!reply.ok) {
          view.permission.answering = false;
          say(`\n${RED}could not answer: ${clean(reply.error)}${RESET}\n`);
        } else {
          say(`\n${DIM}✓ ${clean(option.name || option.label || option.optionId)}${RESET}\n`);
        }
        client?.refresh();
      },
      leave: () => { leaving = true; },
      config: () => desktop("config", id, sessionMeta(db, id)?.directory ?? entry.cwd),
      choose: (kind, option) => kind === "model"
        ? desktop("set-model", id, sessionMeta(db, id)?.directory ?? entry.cwd, { modelSelection: modelSelectionFor(option) })
        : desktop("set-mode", id, sessionMeta(db, id)?.directory ?? entry.cwd, { mode: option.value }),
    });
    client.start();
  }

  const shown = { key: "", at: 0 };
  let permissionKey = "";
  let permissionLoading = false;
  let permissionCheckedAt = 0;
  // The loop wakes at once when ZCode Desktop has answered, not a tick later.
  let wake;
  const pause = () => new Promise((resolve) => {
    const timer = setTimeout(resolve, TICK_MS);
    wake = () => { clearTimeout(timer); resolve(); };
  });
  // What ZCode Desktop was asked about the turn, and what it said. An answer
  // belongs to the record it was asked about: the next part makes it moot.
  const desktopAsk = { turn: undefined, key: "", since: 0, still: 0, early: false, last: 0, busy: false, said: undefined };
  const failedTurn = (turn) => {
    const now = Date.now();
    if (!turn?.key) return;
    if (desktopAsk.turn !== turn.turn) Object.assign(desktopAsk, { turn: turn.turn, since: now, early: false });
    if (desktopAsk.key !== turn.key) Object.assign(desktopAsk, { key: turn.key, still: now, said: undefined });
    if (desktopAsk.said === "error") view.state = "error";
    const due = desktopAsk.said === "error" ? "" // known; only something new in the record changes it
      : !desktopAsk.early && now - desktopAsk.since >= EARLY_MS ? "early"
      : now - desktopAsk.still >= STALL_MS && now - desktopAsk.last >= STALL_MS ? "still" : "";
    if (desktopAsk.busy || !due) return;
    Object.assign(desktopAsk, { busy: true, last: now, early: desktopAsk.early || due === "early" });
    const key = turn.key;
    desktop("status", id, sessionMeta(db, id)?.directory ?? entry.cwd).then((reply) => {
      desktopAsk.busy = false;
      if (desktopAsk.key === key) desktopAsk.said = reply.ok ? reply.status : undefined;
      wake?.();
    });
  };
  // Herdr has no state for a failed turn: idle, with what happened.
  const reported = () => (view.state === "error" ? ["idle", FAILED_NOTE] : [view.state, view.message]);
  const loadPermission = async () => {
    if (permissionLoading) return;
    permissionLoading = true;
    permissionCheckedAt = Date.now();
    const forKey = permissionKey;
    const reply = await desktop("permission", id, sessionMeta(db, id)?.directory ?? entry.cwd);
    permissionLoading = false;
    if (view.state !== "blocked" || permissionKey !== forKey || view.permission?.answering) return;
    const wanted = view.permission?.requestId;
    const request = reply.ok && (reply.requests?.find((item) => item.requestId === wanted) || reply.requests?.[0]);
    if (request) view.permission = { requestId: request.requestId, reason: request.reason, options: request.options ?? [] };
    else view.permission = { ...view.permission, error: reply.ok ? "the approval request is no longer pending" : reply.error };
    client?.refresh();
  };
  for (;;) {
    const meta = sessionMeta(db, id);
    const runtimeGone = entry.runtimePid !== undefined && !alive(entry.runtimePid);
    const archived = gone(meta);
    if (runtimeGone || archived || leaving) {
      editMap((map) => {
        if (!map[id]) return;
        if (archived) delete map[id]; // archived in ZCode: the tab goes with it
        else {
          // The conversation stays in the pane as it was left; nothing needs
          // to follow it until ZCode opens the session again — or the user does.
          delete map[id].viewerPid;
          delete map[id].runtimePid;
          map[id].printedAt = Date.now();
        }
        writeJson(mapFile(), map);
      });
      release(pane);
      if (archived) herdr(["pane", "close", pane]);
      break;
    }
    const hooked = readJson(sessionFile(id)) || {};
    // A blocked session is the hooks' to know (the permission request); whether
    // a turn is running is the session's own record's.
    const turn = turnState(db, id);
    view.title = meta?.title ?? hooked.title ?? "";
    view.state = hooked.state === "blocked" ? "blocked" : turn?.state ?? hooked.state ?? "unknown";
    if (view.state === "working") failedTurn(turn);
    view.message = view.state === "working" || view.state === "blocked" ? hooked.message ?? "" : "";
    if (view.state === "blocked") {
      const requestId = hooked.requestId || "";
      if (permissionKey !== requestId) {
        permissionKey = requestId;
        view.permission = { requestId, options: [] };
      }
      if (!view.permission?.options?.length && !view.permission?.answering && !permissionLoading && Date.now() - permissionCheckedAt > 5000) loadPermission();
    } else {
      permissionKey = "";
      view.permission = undefined;
    }

    const key = `${view.state}|${view.message}|${hooked.updatedAt}|${view.title}`;
    if (key !== shown.key) {
      busyAt = Date.now();
      if (!transcript) renderStatus({ session: id }, entry, { ...view, hint: HINT_READ });
      else if (view.state === "blocked") {
        say(`\n${RED}⏸ ${clean(view.message) || "waiting for a decision"}${RESET}\n`);
      } else if (view.state === "error") {
        say(`\n${RED}✗ ${FAILED_NOTE}${RESET}\n`);
      } else if (shown.state === "blocked") {
        say(`${DIM}resumed${RESET}\n`);
      }
      // Report on every change (Herdr hears of it from the hook too; this is
      // what keeps the pane's agent alive after a Herdr restart), and now and
      // then in between.
      reportState(id, pane, ...reported());
      shown.key = key;
      shown.at = Date.now();
      shown.state = view.state;
      // A new session has no title at first; name its tab once ZCode gives it one.
      const label = view.title ? labelFor(db, { id, directory: entry.cwd, title: view.title }) : entry.label;
      if (label !== entry.label) {
        entry.label = label;
        herdr(["pane", "rename", pane, label]);
        editMap((map) => { if (map[id]) { map[id].label = label; writeJson(mapFile(), map); } });
      }
      client?.refresh();
    } else if (Date.now() - shown.at > KEEPALIVE_MS) {
      reportState(id, pane, ...reported());
      shown.at = Date.now();
    }
    if (transcript) {
      try {
        if (!shown.started) {
          shown.started = true;
          say(header(entry, { ...view, hint: tty ? HINT_TALK : HINT_READ }));
        }
        const more = shown.fed ? transcript.next() : transcript.start();
        shown.fed = true;
        if (more) { busyAt = Date.now(); say(more); }
      } catch {
        transcript = undefined; // the schema is not what we expect: show the state alone
        say(`\n${DIM}The conversation cannot be read; showing the state only.${RESET}\n`);
      }
    }
    // Alive means someone in it, or something new in it. With the idle exit
    // asked for, a tab of a finished session that sees neither for a while
    // gives its process up; the conversation stays, `--resume` brings it back.
    if (IDLE_EXIT_MS > 0 && !leaving && entry.runtimePid === undefined && IDLE_STATES.has(view.state) && Date.now() - busyAt > IDLE_EXIT_MS) {
      presence.seen.delete(id);
      if (!presence(db, id)?.pid) {
        leaving = true;
        idleNote = `idle for ${Math.round(IDLE_EXIT_MS / 60000)} minutes`;
      }
    }
    if (leaving) continue;
    await pause();
  }
  client?.end();
  clear();
  if (leaving && !gone(sessionMeta(db, id))) {
    const resume = `\`herdr-zcode-desktop --resume ${abbreviate(id)}\``;
    process.stdout.write(`${transcript?.open ? "\n" : ""}${DIM}${idleNote ? `${idleNote}; ${resume} to talk again` : `left the session as it stands; ${resume} to talk to it again`}${RESET}\n`);
  }
}

// ── list / show / hide / current folder ─────────────────────────────────────
// Pick sessions by hand. Ids may be abbreviated: `b9adf698` finds
// `sess_b9adf698-…` as long as that is unique.

const QUERY = /^(sess_)?[A-Za-z0-9_-]{4,128}$/;

function abbreviate(id) { return id.slice(5, 13); }

function findSession(db, query) {
  const match = QUERY.exec(query || "");
  if (!db || !match) return { error: "a session id or its first characters, e.g. b9adf698" };
  const find = db.prepare(`SELECT id, directory, title, time_updated ${ROOT_SESSIONS} AND (id = ? OR id LIKE ?) ORDER BY id`);
  const like = `${query.startsWith("sess_") ? "" : "sess_"}${query}%`;
  // A full id always wins, even when other ids start with it.
  const exact = db.prepare(`SELECT id, directory, title, time_updated ${ROOT_SESSIONS} AND id = ?`).get(query);
  const rows = exact ? [exact] : find.all(query, like);
  if (rows.length === 1) return { session: rows[0] };
  return { error: rows.length ? `${rows.length} sessions start with ${query}: ${rows.map((r) => abbreviate(r.id)).join(", ")}` : `no session ${query}` };
}

// The viewer records its own process in the map, so nothing has to be found
// by command line.
function viewersOf(id) {
  const pid = readJson(mapFile())?.[id]?.viewerPid;
  return pid && alive(pid) ? [pid] : [];
}

const age = (when) => {
  const minutes = Math.round((Date.now() - when) / 60000);
  return minutes < 1 ? "now" : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.round(minutes / 60)}h` : `${Math.round(minutes / 1440)}d`;
};

function list(args) {
  const db = openSessionDb();
  const all = allSessions(db);
  if (!all) throw new Error(`cannot read ${sessionDbFile()}`);
  let limit = 20;
  const at = args.indexOf("--limit");
  if (at !== -1) limit = Number(args[at + 1]) || limit;
  const value = (name) => { const i = args.indexOf(name); return i === -1 ? undefined : args[i + 1]; };
  const folder = args.find((a) => !a.startsWith("--") && a !== value("--limit"));
  const rows = folder ? sessionsIn(all, real(folder), { all: true }) : all;
  const shown = new Map(Object.entries(readJson(mapFile()) || {}).map(([id, entry]) => [id, entry.dismissed ? "" : entry.pane]));
  presence.seen.clear();
  for (const row of rows.slice(0, limit)) {
    const pane = shown.get(row.id);
    const open = presence(db, row.id);
    process.stdout.write(
      `${pane ? `\x1b[32m●${RESET} ${pane.padEnd(8)}` : `  ${"".padEnd(8)}`}${open?.terminal ? "\x1b[35mherdr \x1b[0m" : open?.pid ? "\x1b[36mopen \x1b[0m" : "      "}` +
      `${BOLD}${abbreviate(row.id)}${RESET}  ${age(row.time_updated).padEnd(4)}  ${DIM}${basename(row.directory || "")}${RESET}  ${row.title || ""}\n`,
    );
  }
  const scope = folder ? ` in ${real(folder)}` : "";
  process.stdout.write(`\n${Math.min(rows.length, limit)} of ${rows.length} session(s)${scope}, newest first. ${DIM}show <id> projects one, hide <id> takes it away, running the command in a folder projects that folder, list --limit N shows more.${RESET}\n`);
}

function layoutOrThrow() {
  const view = layout();
  if (!view) throw new Error("Herdr is not running");
  return view;
}

// One session, to talk to: a tab of its own with a terminal that can send.
function show(query, focus = false) {
  const db = openSessionDb();
  const found = findSession(db, query);
  if (found.error) throw new Error(found.error);
  const session = found.session;
  const view = layoutOrThrow();
  presence.seen.clear();
  if (presence(db, session.id)?.terminal) throw new Error(`${session.id} sits in a Herdr pane already`);
  const around = workspaceAround();
  const live = Boolean(presence(db, session.id)?.pid);
  const { outcome, entry, started } = attach(session, around?.view ?? view, { live, target: around?.workspace });
  if (!entry?.pane) throw new Error(`could not give ${session.id} a tab`);
  if (focus) showTab(entry.pane);
  const note = live ? "following it" : started ? "ready" : "already open";
  console.log(`herdr-zcode-desktop: ${session.id} in pane ${entry.pane}, ${note}: type, Enter sends, Esc stops, Ctrl+D leaves`);
}

// Anything registered, by id or by the first characters of it — including
// what no longer counts as a session (a subagent's, an archived one).
function registered(query) {
  const match = QUERY.exec(query || "");
  const map = readJson(mapFile()) || {};
  const ids = Object.keys(map).filter((id) => id === query || (match && !query.startsWith("sess_") ? id.startsWith(`sess_${query}`) : id.startsWith(query)));
  if (ids.length === 1) return { id: ids[0] };
  return { error: ids.length ? `${ids.length} entries start with ${query}` : "" };
}

function hide(query) {
  const found = findSession(openSessionDb(), query);
  const { id } = found.error ? registered(query) : found.session;
  if (!id) throw new Error(found.error && !/^(no session|\d+ sessions)/.test(found.error) ? found.error : `nothing shown matches ${query}`);
  const viewers = viewersOf(id);
  if (viewers.length) {
    // The viewer dismisses itself: marks the session, releases and closes the tab.
    for (const pid of viewers) process.kill(pid, "SIGHUP");
    return console.log(`herdr-zcode-desktop: ${id} is hidden`);
  }
  const entry = editMap((map, locked) => {
    if (locked && map[id]) { map[id].dismissed = true; writeJson(mapFile(), map); return map[id]; }
    return undefined;
  });
  if (entry) { release(entry.pane); herdr(["pane", "close", entry.pane]); }
  console.log(entry ? `herdr-zcode-desktop: ${id} is hidden` : `herdr-zcode-desktop: ${id} is not shown`);
}

// The workspace a command runs in, when it runs inside a Herdr pane.
function workspaceAround() {
  const pane = process.env.HERDR_PANE_ID;
  const view = pane ? layout() : undefined;
  if (!view?.paneById.has(pane)) return undefined;
  return { view, workspace: view.workspaces.find((w) => w.workspace_id === view.paneById.get(pane).workspace_id) };
}

// The folder command and `--resume` bring a tab to the front; `show` does not.
function showTab(pane) {
  const tab = layout()?.paneById.get(pane)?.tab_id;
  if (tab) herdr(["tab", "focus", tab]);
}

// Give a session a tab, and — unless `talking` says otherwise — a terminal in
// it that can send. A viewer already following it is left alone.
function attach(session, view, { live, target, talking = true, again = true }) {
  const { outcome, entry } = project(session, view, { live, target, again });
  // A viewer registers its process only once it runs; a second command in that
  // moment must not start another.
  const starting = entry?.startedAt && Date.now() - entry.startedAt < 5000;
  if (entry?.pane && !viewersOf(session.id).length && !starting && (START_VIEWER.has(outcome) || talking)) {
    editMap((map, locked) => {
      if (locked && map[session.id]) { map[session.id].startedAt = Date.now(); writeJson(mapFile(), map); }
    });
    startViewer(session, entry, talking ? false : !live);
    return { outcome, entry, started: true };
  }
  return { outcome, entry, started: false };
}

// Everything of this folder, each tab ready to talk.
// Each is a process of its own; beyond this they are read-only.
const MAX_TALKING = Number(env("MAX_TALKING")) || 12;

function folder(args) {
  const everything = args.includes("--all");
  const at = args.indexOf("--days");
  const days = at === -1 ? RECENT_DAYS : Number(args[at + 1]) || RECENT_DAYS;
  // Inside Herdr the tabs go where the user is; elsewhere into the folder's own workspace.
  const around = workspaceAround();
  const db = openSessionDb();
  const all = allSessions(db);
  if (!all) throw new Error(`cannot read ${sessionDbFile()}`);
  const folder = real(process.cwd());
  const rows = sessionsIn(all, folder, { all: everything, days });
  if (!rows.length) return console.log(`herdr-zcode-desktop: no ZCode Desktop session in ${folder}`);
  const view = around?.view ?? layoutOrThrow();
  const target = around?.workspace ?? workspaceFor(folder, view, true); // a folder without a workspace gets one
  presence.seen.clear();
  const map = readJson(mapFile()) || {};
  let talking = 0;
  let shown = 0;
  let first;
  for (const session of rows) {
    const open = presence(db, session.id);
    if (open?.terminal || map?.[session.id]?.inHerdr) { console.log(`${DIM}${labelFor(db, session)}${RESET}  sits in a Herdr pane already`); continue; }
    const live = Boolean(open?.pid);
    const canTalk = talking < MAX_TALKING;
    const { entry } = attach(session, view, { live, target, talking: canTalk });
    if (!entry?.pane) { console.log(`${labelFor(db, session)}  could not be shown`); continue; }
    shown += 1;
    if (!first) first = entry.pane;
    if (canTalk) talking += 1;
    const note = live ? "live" : canTalk ? "ready" : "read-only";
    console.log(`${labelFor(db, session).padEnd(34)} ${DIM}${entry.pane.padEnd(8)}${RESET} ${note}`);
  }
  // A terminal is where someone is waiting to see it; a pipe is not.
  const focus = args.includes("--focus") ? true : args.includes("--no-focus") ? false : Boolean(process.stdout.isTTY);
  if (focus && first) showTab(first);
  console.log(`\nherdr-zcode-desktop: ${shown} of ${rows.length} session(s) of ${folder} in workspace "${target?.label ?? "?"}"${everything ? "" : `, those of the last ${days} day(s); --all for all ${all.filter((row) => sameFolder(row.directory, folder)).length}`}; type in a tab to talk`);
}


// A new session in ZCode Desktop, started from the terminal.
async function new_(args) {
  const first = args.filter((a) => !a.startsWith("--")).join(" ").trim();
  if (!first) throw new Error('new needs a first message: herdr-zcode-desktop new "..."');
  const folder = real(process.cwd());
  const made = await desktop("new", "sess_new", folder, { text: first });
  if (!made.ok) throw new Error(`could not start a session in ${folder}: ${made.error}`);
  // ZCode raises its hooks for the new session; give them a moment to make its tab.
  for (let i = 0; i < 60 && !readJson(mapFile())?.[made.taskId]; i++) await sleep(100);
  console.log(`herdr-zcode-desktop: started ${made.taskId} in ${folder}`);
  show(made.taskId, true);
}

// ── doctor / update ─────────────────────────────────────────────────────────

function git(args, cwd = dirname(SELF)) {
  return spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 20000 });
}

function repoRoot() {
  const r = git(["rev-parse", "--show-toplevel"]);
  return r.status === 0 ? r.stdout.trim() : undefined;
}

function doctorLine(ok, label, detail) {
  const mark = ok === true ? "ok  " : ok === false ? "fail" : "note";
  console.log(`  ${mark}  ${label.padEnd(16)}${detail ? `  ${detail}` : ""}`);
  return ok !== false;
}

// What a tab types through, by name. ZCode Desktop has no public API for it,
// so this is what an upgrade is most likely to take away.
const BRIDGE_METHODS = ["resumeTask", "sendPrompt", "stopGeneration", "respondPermission", "getTaskConfigOptions", "setModel", "setMode"];
// The newest ZCode Desktop this release was checked with.
const VERIFIED_WITH = "4.2.1";

const isNewerVersion = (a, b) => {
  const parts = (version) => String(version).split(".").slice(0, 3).map(Number);
  const [x, y] = [parts(a), parts(b)];
  if (x.length < 3 || y.length < 3 || [...x, ...y].some((part) => !Number.isInteger(part))) return false;
  return x[0] !== y[0] ? x[0] > y[0] : x[1] !== y[1] ? x[1] > y[1] : x[2] > y[2];
};

const shortHome = (path) => {
  const home = homedir();
  return typeof path === "string" && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
};

// With a session, also what the pickers read of it. That makes ZCode resume
// the session, as opening the task in the app does; without one, nothing is.
async function doctor(query) {
  let ok = true;
  console.log(`${COMMAND} doctor`);
  const nodeV = process.versions.node;
  const nodeOk = Number(nodeV.split(".")[0]) >= 22;
  ok = doctorLine(nodeOk, "node", nodeOk ? nodeV : `${nodeV} (needs 22 or newer)`) && ok;

  const bin = herdrBin();
  const ver = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 4000 });
  const herdrText = `${ver.stdout || ""}${ver.stderr || ""}`;
  const herdrV = (herdrText.match(/herdr\s+([\d.]+)/i) || herdrText.match(/(\d+\.\d+\.\d+)/) || [])[1];
  const herdrOk = ver.status === 0 || Boolean(herdrV);
  ok = doctorLine(herdrOk, "herdr", herdrOk ? `${herdrV || "ok"}  ${bin}` : "not found") && ok;

  const db = openSessionDb();
  const rows = db ? allSessions(db) : undefined;
  ok = doctorLine(rows !== undefined, "session database", rows !== undefined ? `${rows.length} session(s)` : `cannot read ${sessionDbFile()}`) && ok;

  const settings = readJson(settingsFile());
  let hooks = 0;
  const events = settings?.hooks?.events;
  if (events && typeof events === "object") {
    for (const groups of Object.values(events)) {
      if (!Array.isArray(groups)) continue;
      for (const group of groups) {
        if (!Array.isArray(group?.hooks)) continue;
        hooks += group.hooks.filter(ours).length;
      }
    }
  }
  const hooksOk = hooks >= STATE_BY_EVENT.size;
  ok = doctorLine(hooksOk, "hooks", hooksOk ? `${STATE_BY_EVENT.size} events in ${settingsFile()}` : `not installed — ${COMMAND} install`) && ok;
  if (settings?.hooks && settings.hooks.enabled !== true) doctorLine(null, "hooks.enabled", "false; ZCode Desktop will not run them");

  const mine = real(SELF);
  const onPath = [
    ...(env("BIN_DIR") ? [join(env("BIN_DIR"), COMMAND)] : []),
    ...(process.env.PATH || "").split(delimiter).map((d) => join(d, COMMAND)),
  ].find((p) => existsSync(p) && real(p) === mine);
  doctorLine(Boolean(onPath), "command", onPath || `not on PATH — ${COMMAND} install`);

  // The part an upgrade breaks. Only the bridge talks to ZCode Desktop, so it
  // is the bridge that says whether it is running and what it still offers.
  // It reads the task list of the folder with the newest session, and no more.
  const folder = rows?.[0]?.directory || process.cwd();
  const reach = await desktop("reach", "-", folder);
  let running = false;
  if (!reach?.ok) {
    ok = doctorLine(false, "bridge", `cannot reach ZCode Desktop: ${reach?.error || "no answer"}`) && ok;
  } else if (reach.running !== true) {
    doctorLine(null, "ZCode Desktop", "not running — send, stop and new need it");
  } else {
    running = true;
    const version = typeof reach.version === "string" ? reach.version : "";
    const shown = version ? `${version}: ` : "";
    doctorLine(true, "ZCode Desktop", version ? `${version}, running` : "running");
    if (isNewerVersion(version, VERIFIED_WITH)) {
      doctorLine(null, "ZCode Desktop", `${version} is newer than ${VERIFIED_WITH}, the newest version this release was checked with`);
    }
    const missing = BRIDGE_METHODS.filter((name) => !Array.isArray(reach.methods) || !reach.methods.includes(name));
    if (missing.length) {
      ok = doctorLine(false, "bridge", `${shown}ZCode no longer offers ${missing.join(", ")}; this tool needs an update`) && ok;
    } else if (reach.error || !Number.isInteger(reach.listed)) {
      ok = doctorLine(false, "bridge", `${shown}cannot list the sessions of ${shortHome(folder)}: ${reach.error || "no answer"}`) && ok;
    } else {
      ok = doctorLine(true, "bridge", `${BRIDGE_METHODS.length} of ${BRIDGE_METHODS.length} methods; ${reach.listed} session(s) of ${shortHome(folder)} listed`) && ok;
    }
  }

  const root = repoRoot();
  if (!root) doctorLine(null, "git", "this file is not in a git checkout");
  else {
    const head = git(["rev-parse", "--short", "HEAD"], root).stdout.trim();
    const up = git(["rev-parse", "--abbrev-ref", "@{u}"], root);
    if (up.status !== 0) doctorLine(true, "git", `${head}  no upstream`);
    else {
      const behind = Number(git(["rev-list", "--count", "HEAD..@{u}"], root).stdout.trim() || 0);
      const ahead = Number(git(["rev-list", "--count", "@{u}..HEAD"], root).stdout.trim() || 0);
      const remote = up.stdout.trim();
      if (behind > 0) doctorLine(null, "git", `${head}  ${behind} commit(s) behind ${remote} — ${COMMAND} update`);
      else if (ahead > 0) doctorLine(true, "git", `${head}  ${ahead} commit(s) ahead of ${remote}`);
      else doctorLine(true, "git", `${head}  up to date with ${remote}`);
    }
  }

  if (query) {
    const found = findSession(db, query);
    if (found.error) throw new Error(found.error);
    const { id, directory } = found.session;
    const reply = await desktop("config", id, directory);
    const groups = Object.fromEntries((Array.isArray(reply.options) ? reply.options : []).map((group) => [group?.id, group]));
    const plain = (value) => String(value ?? "").split("$")[0];
    const models = Array.isArray(groups.model?.options) ? groups.model.options.length : 0;
    const mode = (Array.isArray(groups.mode?.options) ? groups.mode.options : []).find((option) => plain(option?.value) === plain(groups.mode.currentValue));
    const good = Boolean(reply.ok && models > 0 && mode);
    ok = doctorLine(good, "session", good
      ? `${id}: ${models} model(s); approval mode ${mode.name || mode.value}`
      : `${id}: cannot read its models and approval modes — ${reply.ok ? "ZCode's answer has none" : reply.error}`) && ok;
  } else if (running) {
    doctorLine(null, "session", `not checked: ${COMMAND} doctor <id> also reads one session's models and approval modes (ZCode resumes it)`);
  }
  if (!ok) process.exitCode = 1;
}

function update() {
  const root = repoRoot();
  if (!root) throw new Error("this install is not a git checkout");
  const fetch = git(["fetch", "--quiet"], root);
  if (fetch.status !== 0) throw new Error(`git fetch failed: ${(fetch.stderr || fetch.stdout).trim().split("\n")[0] || "unknown error"}`);
  const up = git(["rev-parse", "--abbrev-ref", "@{u}"], root);
  if (up.status !== 0) throw new Error("no upstream branch; git remote add origin … and git branch -u origin/main");
  const behind = Number(git(["rev-list", "--count", "HEAD..@{u}"], root).stdout.trim() || 0);
  if (behind === 0) {
    console.log(`${COMMAND}: already up to date (${git(["rev-parse", "--short", "HEAD"], root).stdout.trim()})`);
    return;
  }
  if (git(["status", "--porcelain"], root).stdout.trim()) throw new Error("the checkout has local changes; commit or stash them first");
  const pull = git(["pull", "--ff-only"], root);
  if (pull.status !== 0) throw new Error(`git pull failed: ${(pull.stderr || pull.stdout).trim().split("\n")[0] || "unknown error"}`);
  console.log(`${COMMAND}: updated to ${git(["rev-parse", "--short", "HEAD"], root).stdout.trim()}`);
  console.log(`${COMMAND}: tabs already open keep the previous code until they are started again`);
}

function help() {
  console.log(`Usage:
  ${COMMAND} [--all | --days N] [--focus | --no-focus]
  ${COMMAND} --resume <id>
  ${COMMAND} show <id>
  ${COMMAND} hide <id>
  ${COMMAND} new "first message"
  ${COMMAND} list [folder] [--limit N]
  ${COMMAND} doctor [id]
  ${COMMAND} update
  ${COMMAND} install | uninstall

With no subcommand, show the current folder's sessions as interactive Herdr tabs.
The default range is 7 days; --all includes every session and --days sets the range.
doctor checks the install and ZCode Desktop; with a session it also reads that
session's models and approval modes.

Options:
  --resume <id>  resume one session and bring its tab to the front
  -h, --help     show this help
  -v, --version  show the package version`);
}

function version() {
  console.log(readJson(join(dirname(SELF), "package.json"))?.version || "unknown");
}

// Registrations made before the explicit `hook` subcommand called this file
// with no arguments and a JSON payload on stdin. Recognize that payload without
// mistaking a normal, empty non-TTY stdin for a hook.
async function defaultCommand(args) {
  if (args.length === 0 && !process.stdin.isTTY) {
    const { input, size } = await readHookInput();
    if (size > 0 || input !== undefined) {
      await hook(input, true);
      return true;
    }
  }
  folder(args);
  return false;
}

// ── entry ───────────────────────────────────────────────────────────────────

const [mode, ...rest] = process.argv.slice(2);
const at = rest.indexOf("--session");
const folderOptions = new Set(["--all", "--days", "--focus", "--no-focus"]);
let background = ["hook", "report", "serve"].includes(mode);
try {
  if (mode === "install") install();
  else if (mode === "uninstall") uninstall();
  else if (mode === "list") list(rest);
  else if (mode === "--resume") show(rest[0], true);
  else if (mode === "show") show(rest[0]);
  else if (mode === "hide") hide(rest[0]);
  else if (mode === "new") await new_(rest);
  else if (mode === "doctor") await doctor(rest.find((arg) => !arg.startsWith("--")));
  else if (mode === "update") update();
  else if (mode === "report") report();
  else if (mode === "serve") await serve(at === -1 ? "" : rest[at + 1], rest.includes("--once"));
  else if (mode === "hook") await hook();
  else if (mode === "--help" || mode === "-h") help();
  else if (mode === "--version" || mode === "-v") version();
  else if (mode === undefined || folderOptions.has(mode)) {
    background = await defaultCommand(mode === undefined ? rest : [mode, ...rest]);
  } else throw new Error(`unknown command "${mode}"; run ${COMMAND} --help`);
} catch (error) {
  // A projection is advisory; it must never interrupt the agent. A command
  // the user typed, though, must say why it did nothing.
  if (!background) {
    console.error(`herdr-zcode-desktop: ${error.message}`);
    process.exitCode = 1;
  } else {
    debug(`failed: ${error && error.stack ? error.stack.split("\n").slice(0, 3).join(" | ") : error}`);
  }
}

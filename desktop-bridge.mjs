#!/usr/bin/env node
// The one fragile part of herdr-zcode-desktop: putting input into a live ZCode Desktop
// session, so the Desktop itself runs the turn — the same session, the same
// capabilities, visible in the app — instead of a zcode CLI forking its own.
//
// ZCode Desktop has no public API for this. What it does have is a set of
// service methods in its renderer (`sendPrompt`, `stopGeneration`,
// `respondPermission`), reached the way a local renderer proxy reaches them:
//
//   1. find the ZCode main process and, if its Node inspector is not open,
//      ask for it with SIGUSR1 (it listens on 127.0.0.1:9229 only);
//   2. evaluate in the main process: find the renderer window and run a
//      function in the page;
//   3. in the page, find the services object by walking React's fiber tree —
//      the step most likely to break on a ZCode upgrade;
//   4. close the inspector again if this call opened it.
//
// Everything else in herdr-zcode-desktop talks to this file, not to ZCode Desktop, so
// a sturdier channel (a plugin extension, say) would replace this file alone.
// After a ZCode upgrade, run `herdr-zcode-desktop doctor`. These are for keeping
// this file working:
//
//   node desktop-bridge.mjs reach   -        <workspace>   version, methods, the task list of that folder: what doctor asks
//   node desktop-bridge.mjs inspect <session> <workspace>   everything ZCode says of one task (it resumes the session)
//   node desktop-bridge.mjs config <session> <workspace>   available models and approval modes
//   node desktop-bridge.mjs permission <session> <workspace>   pending approval request and its options
//   node desktop-bridge.mjs send   <session> <workspace>   {"text": "..."} on stdin
//   node desktop-bridge.mjs stop   <session> <workspace>
//   node desktop-bridge.mjs answer <session> <workspace>   {"requestId": "...", "optionId": "..."} on stdin
//   node desktop-bridge.mjs set-model <session> <workspace>  {"modelSelection": {"providerId": "...", "modelId": "..."}} on stdin
//   node desktop-bridge.mjs set-mode <session> <workspace>   {"mode": "build|guarded|plan|yolo"} on stdin
//   node desktop-bridge.mjs new    -        <workspace>   {"text": "..."} on stdin: a new session in the Desktop
//
// The result is one line of JSON on stdout; a failure is a non-zero exit and
// the reason on stderr.

import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const INSPECTOR_LIST = "http://127.0.0.1:9229/json/list";
// Shared with zcode-renderer-proxy.mjs: two callers must not toggle the inspector at once.
const LOCK_PATH = "/tmp/zcode-renderer-proxy.lock";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function mainPids() {
  return execFileSync("/bin/ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" })
    .split("\n").map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)).filter(Boolean)
    .filter((match) => match[3].trim() === "ZCode" && Number(match[2]) === 1)
    .map((match) => Number(match[1]));
}

function mainPid() {
  const pids = mainPids();
  if (pids.length !== 1) throw new Error(pids.length ? `found ${pids.length} ZCode main processes` : "ZCode Desktop is not running");
  return pids[0];
}

async function inspectorTarget() {
  const response = await fetch(INSPECTOR_LIST, { signal: AbortSignal.timeout(500) });
  if (!response.ok) throw new Error(`inspector returned HTTP ${response.status}`);
  return (await response.json()).find((target) => target.type === "node" && target.webSocketDebuggerUrl);
}

async function waitForInspector(ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const target = await inspectorTarget().catch(() => undefined);
    if (target) return target;
    await sleep(100);
  }
  throw new Error("ZCode did not open its inspector");
}

// Runs inside the page. It must not close over anything: it travels as text.
async function inRenderer(input) {
  const root = document.querySelector("#root");
  if (!root) throw new Error("ZCode renderer root is unavailable");
  const key = Object.keys(root).find((name) => name.startsWith("__reactContainer$") || name.startsWith("__reactFiber$"));
  const fiberRoot = key && (root[key]?.current || root[key]);
  if (!fiberRoot) throw new Error("ZCode renderer React runtime is unavailable");

  // The services are handed down through React context; the first holder that
  // is not tied to one workspace is the one for the local workspace.
  let services;
  const seen = new WeakSet();
  const stack = [fiberRoot];
  for (let visited = 0; stack.length && visited < 200000 && !services; visited += 1) {
    const fiber = stack.pop();
    if (!fiber) continue;
    const props = fiber.memoizedProps || {};
    for (const candidate of [props.services, props.value, props.workspaceServices?.services]) {
      if (!candidate || typeof candidate !== "object" || seen.has(candidate) || !candidate.zcodeTaskService || !candidate.zcodeAgentService) continue;
      seen.add(candidate);
      if (typeof props.workspacePath === "string" || typeof props.value?.workspacePath === "string") continue;
      services = candidate;
      break;
    }
    if (fiber.sibling) stack.push(fiber.sibling);
    if (fiber.child) stack.push(fiber.child);
  }
  if (!services) throw new Error("ZCode renderer service provider is unavailable");
  const tasks = services.zcodeTaskService;
  const scope = { workspacePath: input.workspace };

  // A session is a "task" to the Desktop, listed under a workspace.
  const listTasks = async (workspacePath) => {
    const listed = await tasks.listTaskList({ kind: "timeline", workspaceScopes: [{ workspacePath }], sortBy: "updated", limit: 500 });
    return Array.isArray(listed?.items) ? listed.items : [];
  };
  const findTask = async () => (await listTasks(input.workspace)).find((task) => task?.taskId === input.session) || null;
  const result = { ok: true, op: input.op, methods: ["resumeTask", "sendPrompt", "stopGeneration", "respondPermission", "getTaskConfigOptions", "setModel", "setMode"].filter((name) => typeof tasks[name] === "function") };

  if (input.op === "reach") {
    // The task list alone: it is passive, and resumes no session.
    const items = await listTasks(input.workspace).catch((error) => ({ error: String(error?.message || error).split("\n")[0] }));
    return { ...result, running: true, listed: Array.isArray(items) ? items.length : undefined, error: items?.error };
  }
  if (input.op === "inspect") {
    const task = await findTask();
    const scopes = [];
    for (const workspacePath of input.more || []) {
      const items = await listTasks(workspacePath).catch((error) => ({ error: String(error?.message || error).split("\n")[0] }));
      scopes.push({ workspacePath, count: Array.isArray(items) ? items.length : undefined, error: items?.error, found: Array.isArray(items) && items.some((item) => item.taskId === input.session) });
    }
    const shape = task ? Object.fromEntries(Object.entries(task).filter(([, value]) => ["string", "number", "boolean"].includes(typeof value)).map(([key, value]) => [key, typeof value === "string" ? value.slice(0, 80) : value])) : null;
    return {
      ...result, task, scopes, shape,
      services: Object.keys(services).filter((name) => /workspace|task|session|agent|project/i.test(name)),
      taskMethods: Object.keys(tasks).filter((name) => /model|mode|config|provider/i.test(name)),
      configOptions: task && typeof tasks.getTaskConfigOptions === "function" ? await tasks.getTaskConfigOptions({ taskId: task.taskId }).catch((error) => ({ error: String(error?.message || error) })) : null,
      near: (await listTasks(input.workspace).catch(() => [])).slice(0, 8).map((item) => ({ taskId: String(item.taskId).slice(0, 18), title: item.title, status: item.status })),
    };
  }
  if (input.op === "new") {
    // What the Desktop's own "new task" does; the first prompt gives it life.
    const created = await tasks.createTask({ ...scope, v4Create: true, deferPersistenceUntilFirstPrompt: true });
    const traceId = crypto.randomUUID();
    await tasks.sendPrompt({ taskId: created.taskId, traceId, content: input.text, clientMode: "desktop-continuous" });
    return { ...result, taskId: created.taskId, traceId };
  }
  const task = await findTask();
  if (!task) throw new Error(`ZCode Desktop does not list ${input.session} under ${input.workspace}`);
  // What ZCode says of the task itself: a turn that failed is `error` there,
  // and its record says nothing. The list is the only thing read here: a
  // snapshot or the settings make ZCode resume the session (SessionStart).
  if (input.op === "status") {
    return { ...result, status: typeof task.status === "string" ? task.status : undefined, updatedAt: task.updatedAt, title: task.title };
  }
  if (input.op === "config") {
    return { ...result, options: await tasks.getTaskConfigOptions({ taskId: task.taskId }) };
  }
  if (input.op === "permission") {
    const snapshot = await tasks.getTaskSnapshot({ taskId: task.taskId, ...scope, clientMode: "desktop-continuous", messageLimit: 1 });    const pending = Array.isArray(snapshot?.runtime?.pendingPermissions) ? snapshot.runtime.pendingPermissions
      : Array.isArray(snapshot?.pendingPermissions) ? snapshot.pendingPermissions : [];
    const requests = pending.map((request) => {
      const raw = request.raw ?? request;
      return {
        requestId: request.requestId ?? raw.requestId,
        toolCallId: raw.toolCallId,
        toolName: raw.toolName ?? request.kind,
        reason: request.description ?? raw.reason,
        input: raw.input,
        options: request.options ?? raw.options ?? [],
      };
    });
    return { ...result, requests };
  }
  if (input.op === "send") {
    // A finished task keeps its session released until something resumes it.
    await tasks.resumeTask({ taskId: task.taskId, ...scope });
    const traceId = crypto.randomUUID();
    await tasks.sendPrompt({ taskId: task.taskId, traceId, content: input.text, clientMode: "desktop-continuous" });
    return { ...result, traceId };
  }
  if (input.op === "stop") {
    await tasks.stopGeneration({ taskId: task.taskId, ...scope });
    return result;
  }
  if (input.op === "answer") {
    await tasks.respondPermission({ taskId: task.taskId, requestId: input.requestId, optionId: input.optionId, ...scope });
    return result;
  }
  if (input.op === "set-model") {
    return { ...result, options: await tasks.setModel({ taskId: task.taskId, modelSelection: input.modelSelection }) };
  }
  if (input.op === "set-mode") {
    await tasks.setMode({ taskId: task.taskId, mode: input.mode });
    return { ...result, options: await tasks.getTaskConfigOptions({ taskId: task.taskId }) };
  }
  throw new Error(`unknown operation ${input.op}`);
}

// Evaluated in the main process: hop into each renderer window until one has
// the services (a future version with more than one window needs no change).
function mainExpression(input) {
  const page = `(${inRenderer.toString()})(${JSON.stringify(input)})`;
  return `(async () => {
    const electron = process.mainModule?.require?.('electron');
    if (!electron?.webContents) throw new Error('Electron webContents API is unavailable');
    const windows = electron.webContents.getAllWebContents().filter((item) => item.getType() === 'window' && item.getURL().startsWith('file:'));
    if (windows.length === 0) throw new Error('No ZCode renderer window found');
    let lastError;
    for (const window of windows) {
      try {
        const reply = await window.executeJavaScript(${JSON.stringify(page)}, true);
        // The app's version is the main process's to know.
        if (${JSON.stringify(input.op)} === 'reach' && reply && typeof reply === 'object') reply.version = electron.app?.getVersion?.() ?? null;
        return reply;
      } catch (error) { lastError = error; }
    }
    throw lastError;
  })()`;
}

class Inspector {
  constructor(url) {
    this.url = url;
    this.nextId = 0;
    this.pending = new Map();
  }
  connect() {
    this.socket = new WebSocket(this.url);
    this.socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result);
    };
    this.socket.onclose = () => {
      for (const waiting of this.pending.values()) waiting.reject(new Error("ZCode inspector connection closed"));
      this.pending.clear();
    };
    return new Promise((resolve, reject) => {
      this.socket.onopen = resolve;
      this.socket.onerror = () => reject(new Error("could not connect to the ZCode inspector"));
    });
  }
  evaluate(expression, awaitPromise = true) {
    const id = ++this.nextId;
    const reply = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("ZCode did not answer in time")); }, 20000);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
    });
    this.socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, awaitPromise, returnByValue: true } }));
    return reply.then((result) => {
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "evaluation failed");
      }
      return result.result?.value;
    });
  }
  close() {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.close();
  }
}

// One caller at a time: opening and closing the inspector is not re-entrant.
async function lock(ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      const fd = openSync(LOCK_PATH, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => { try { if (Number(readFileSync(LOCK_PATH, "utf8").trim()) === process.pid) unlinkSync(LOCK_PATH); } catch { /* gone */ } };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let owner = 0;
      try { owner = Number(readFileSync(LOCK_PATH, "utf8").trim()); } catch { /* being removed */ }
      if (Number.isInteger(owner) && owner !== process.pid) {
        try { process.kill(owner, 0); } catch { try { unlinkSync(LOCK_PATH); } catch { /* gone */ } continue; }
      }
      if (Date.now() > deadline) throw new Error("another ZCode desktop bridge command is still running");
      await sleep(50);
    }
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

async function run(input, payload) {
  // Whether ZCode Desktop is running is this file's to say, so doctor asks here.
  if (input.op === "reach" && mainPids().length === 0) return { ok: true, op: input.op, running: false };
  const release = await lock(8000);
  let inspector;
  let opened = false;
  try {
    let target = await inspectorTarget().catch(() => undefined);
    if (!target) {
      process.kill(mainPid(), "SIGUSR1");
      opened = true;
      target = await waitForInspector(8000);
    }
    inspector = new Inspector(target.webSocketDebuggerUrl);
    await inspector.connect();
    return await inspector.evaluate(mainExpression({ ...input, ...payload }));
  } finally {
    if (inspector && opened) {
      // Leaving the inspector open would let any local process drive the app.
      try { await inspector.evaluate("setImmediate(() => process.getBuiltinModule('inspector').close()); true", false); } catch { /* closing it drops the transport before the reply */ }
    }
    inspector?.close();
    release();
  }
}

const OPS = ["status", "reach", "inspect", "config", "permission", "send", "stop", "answer", "set-model", "set-mode", "new"];
// `reach` and `new` name no session: `-` stands in for one.
const NO_SESSION = ["reach", "new"];
const [op, session, workspace, ...more] = process.argv.slice(2);
try {
  const id = NO_SESSION.includes(op) ? "-" : session;
  if (!OPS.includes(op) || (!NO_SESSION.includes(op) && !/^sess_[A-Za-z0-9_-]{1,128}$/.test(id)) || !workspace?.startsWith("/")) {
    throw new Error(`usage: desktop-bridge.mjs <${OPS.join("|")}> <sess_id|-> <workspace path>`);
  }
  const payload = ["send", "answer", "set-model", "set-mode", "new"].includes(op) ? await readStdin() : {};
  if (["send", "new"].includes(op) && typeof payload.text !== "string") throw new Error(`${op} needs {\"text\": \"...\"} on stdin`);
  if (op === "answer" && (!payload.requestId || !payload.optionId)) throw new Error("answer needs {\"requestId\", \"optionId\"} on stdin");
  if (op === "set-model" && (!payload.modelSelection?.providerId || !payload.modelSelection?.modelId)) throw new Error("set-model needs {\"modelSelection\":{\"providerId\",\"modelId\"}} on stdin");
  if (op === "set-mode" && !["build", "guarded", "plan", "yolo"].includes(payload.mode)) throw new Error("set-mode needs {\"mode\":\"build|guarded|plan|yolo\"} on stdin");
  const result = await run({ op, session: id, workspace, more }, payload);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const reason = String(error?.message || error).split("\n")[0];
  process.stderr.write(`zcode-desktop-bridge: ${reason}\n`);
  process.exitCode = 1;
}

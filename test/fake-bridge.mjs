#!/usr/bin/env node
// A stand-in for desktop-bridge.mjs: logs every operation and answers yes.
// A text that starts with FAIL makes the operation fail, as ZCode Desktop might.
import { appendFileSync } from "node:fs";

const [op, session, workspace] = process.argv.slice(2);
let input = "";
for await (const chunk of process.stdin) input += chunk;
let payload = {};
try { payload = input ? JSON.parse(input) : {}; } catch { /* none */ }
appendFileSync(process.env.FAKE_LOG, `bridge ${op} ${session} ${workspace} ${JSON.stringify(payload)}\n`);

const MODES = [["build", "Ask before changes"], ["guarded", "Autonomous mode"], ["plan", "Plan mode"], ["yolo", "Full access"]]
  .map(([value, name]) => ({ value, name }));
const MODELS = [
  { value: "provider/old", name: "Old model", modelProviderName: "Provider A", modelDefaultThoughtLevel: "max" },
  { value: "provider/new", name: "New model", modelProviderName: "Provider B", modelDefaultThoughtLevel: "max" },
];
const answer = (value) => process.stdout.write(`${JSON.stringify({ ok: true, op, ...value })}\n`);

if (op === "reach") {
  // What doctor asks: whether ZCode Desktop is running and what it offers.
  // FAKE_DESKTOP: running. FAKE_METHODS_MISSING, FAKE_VERSION: as named.
  // FAKE_BRIDGE=down: it cannot be reached.
  if (process.env.FAKE_BRIDGE === "down") {
    process.stderr.write("zcode-desktop-bridge: ZCode renderer service provider is unavailable\n");
    process.exitCode = 1;
  } else if (process.env.FAKE_DESKTOP) {
    const gone = (process.env.FAKE_METHODS_MISSING || "").split(",");
    answer({
      running: true,
      version: process.env.FAKE_VERSION || "4.2.4",
      methods: ["resumeTask", "sendPrompt", "stopGeneration", "respondPermission", "getTaskConfigOptions", "setModel", "setMode"].filter((name) => !gone.includes(name)),
      listed: 5,
    });
  } else answer({ running: false });
} else if (op === "status") {
  // What ZCode Desktop says of the task; FAKE_STATUS sets it.
  answer({ status: process.env.FAKE_STATUS || "completed" });
} else if (op === "config") {
  answer({ options: [
    // The current model as ZCode reports it, with the reasoning level appended.
    { id: "model", currentValue: "provider/old$max", options: MODELS },
    { id: "mode", currentValue: "build", options: MODES },
  ] });
} else if (op === "set-mode") {
  // ZCode applies the mode and answers with what is current now. The modes
  // FAKE_REFUSE_MODE lists it keeps instead, as Desktop through 4.2.4 does with plan:
  // ok, and no change.
  const kept = (process.env.FAKE_REFUSE_MODE || "").split(",").includes(payload.mode);
  answer({ options: [{ id: "mode", currentValue: kept ? "build" : payload.mode, options: MODES }] });
} else if (op === "set-model") {
  const { providerId, modelId } = payload.modelSelection;
  answer({ options: [{ id: "model", currentValue: `${providerId}/${modelId}$max`, options: MODELS }] });
} else if (op === "permission") {
  answer({ requests: [{
    requestId: "perm_test", toolName: "Bash", reason: "Bash needs approval",
    options: [
      { optionId: "allow_once", name: "Allow once" },
      { optionId: "allow_project", name: "Always allow in this project" },
      { optionId: "deny", name: "Deny" },
    ],
  }] });
} else if (String(payload.text ?? "").startsWith("FAIL")) {
  process.stderr.write("zcode-desktop-bridge: ZCode Desktop is not running\n");
  process.exitCode = 1;
} else {
  answer({ taskId: "sess_new000" });
}

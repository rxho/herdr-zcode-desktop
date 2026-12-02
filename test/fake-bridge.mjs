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
if (op === "status") {
  // What ZCode Desktop says of the task; FAKE_STATUS sets it.
  process.stdout.write(`${JSON.stringify({ ok: true, op, status: process.env.FAKE_STATUS || "completed" })}\n`);
} else if (op === "config") {
  process.stdout.write(`${JSON.stringify({ ok: true, op, options: [
    { id: "model", currentValue: "provider/old", options: [
      { value: "provider/old", name: "Old model", modelProviderName: "Provider A", modelDefaultThoughtLevel: "max" },
      { value: "provider/new", name: "New model", modelProviderName: "Provider B", modelDefaultThoughtLevel: "max" },
    ] },
    { id: "mode", currentValue: "build", options: [
      { value: "build", name: "Ask before changes" },
      { value: "guarded", name: "Autonomous mode" },
      { value: "plan", name: "Plan mode" },
      { value: "yolo", name: "Full access" },
    ] },
  ] })}\n`);
} else if (op === "permission") {
  process.stdout.write(`${JSON.stringify({ ok: true, op, requests: [{
    requestId: "perm_test", toolName: "Bash", reason: "Bash needs approval",
    options: [
      { optionId: "allow_once", name: "Allow once" },
      { optionId: "allow_project", name: "Always allow in this project" },
      { optionId: "deny", name: "Deny" },
    ],
  }] })}\n`);
} else if (String(payload.text ?? "").startsWith("FAIL")) {
  process.stderr.write("zcode-desktop-bridge: ZCode Desktop is not running\n");
  process.exitCode = 1;
} else {
  process.stdout.write(`${JSON.stringify({ ok: true, op, taskId: "sess_new000" })}\n`);
}

#!/usr/bin/env node
// A stand-in for Herdr: workspaces, tabs and panes in a JSON file, every call
// logged. It answers what herdr-zcode-desktop asks for and nothing more.
import { appendFileSync, mkdirSync, readFileSync, rmdirSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
appendFileSync(process.env.FAKE_LOG, `${args.join(" ")}\n`);
// Hooks report concurrently: one at a time here, or they overwrite each other's answer.
const lock = `${process.env.FAKE_STATE}.lock`;
for (let tries = 0; ; tries++) {
  try { mkdirSync(lock); break; } catch {
    if (tries > 300) { appendFileSync(process.env.FAKE_LOG, "fake-herdr: lock stuck\n"); process.exit(1); }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
}
let state = { n: 0, tabs: {}, panes: {}, workspaces: [], tabList: [], paneList: [] };
try { state = JSON.parse(readFileSync(process.env.FAKE_STATE, "utf8")); } catch { /* fresh */ }
state.tabs ??= {}; state.pans ??= {};
const save = () => { writeFileSync(process.env.FAKE_STATE, JSON.stringify(state)); rmdirSync(lock); };
const flag = (name) => { const at = args.indexOf(name); return at === -1 ? undefined : args[at + 1]; };
const reply = (result) => { save(); console.log(JSON.stringify({ id: "x", result })); };
const refuse = (code, message) => { save(); console.log(JSON.stringify({ id: "x", error: { code, message } })); };
const addPane = (workspace, cwd, label) => {
  const tab = { tab_id: `${workspace}:t${state.tabs[workspace] = (state.tabs[workspace] || 0) + 1}`, workspace_id: workspace, label };
  const pane = { pane_id: `${workspace}:p${state.pans[workspace] = (state.pans[workspace] || 0) + 1}`, tab_id: tab.tab_id, workspace_id: workspace, cwd, agent_status: "unknown" };
  state.tabList.push(tab);
  state.paneList.push(pane);
  return pane;
};
const [group, action, target] = args;
if (group === "workspace" && action === "list") reply({ workspaces: state.workspaces });
else if (group === "workspace" && action === "create") {
  const workspace = { workspace_id: `w${++state.n}`, label: flag("--label") };
  state.workspaces.push(workspace);
  reply({ workspace, root_pane: { pane_id: addPane(workspace.workspace_id, flag("--cwd"), workspace.label).pane_id } });
} else if (group === "tab" && action === "list") reply({ tabs: state.tabList });
else if (group === "tab" && action === "create") reply({ root_pane: { pane_id: addPane(flag("--workspace"), flag("--cwd"), flag("--label")).pane_id } });
else if (group === "pane" && action === "list") reply({ panes: state.paneList });
else if (group === "pane" && action === "get") {
  const pane = state.paneList.find((p) => p.pane_id === target);
  if (pane) reply({ pane }); else refuse("pane_not_found", `pane ${target} not found`);
} else if (group === "pane" && action === "close") {
  state.paneList = state.paneList.filter((p) => p.pane_id !== target);
  state.tabList = state.tabList.filter((t) => state.paneList.some((p) => p.tab_id === t.tab_id));
  reply({ closed: target });
} else if (group === "pane" && action === "rename") {
  const tab = state.tabList.find((t) => t.tab_id === state.paneList.find((p) => p.pane_id === target)?.tab_id);
  if (tab) tab.label = args[3];
  reply({ renamed: target });
} else reply({});

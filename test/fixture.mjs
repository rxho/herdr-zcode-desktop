// A small ZCode session database for the tests: the tables herdr-zcode-desktop reads,
// with a handful of sessions in a few folders.
//   node fixture.mjs <db> seed <root> <openPid>
//   node fixture.mjs <db> touch <id>
//                     | append <id> <text>            a new assistant step, not finished
//                     | grow <part-id> <text>
//                     | interrupt <id>                what ZCode writes when a turn is stopped
//                     | age <id> <ms>                 the newest message is that much older
//                     | notice <id>                   a note ZCode writes in the user's voice
//                     | step <id> <running|pending> <age-ms>   an assistant step with a tool at it
//                     | bare <id> <age-ms>                     a turn that failed at once: a prompt and a step-start
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";

const [db, what, a, b, c] = process.argv.slice(2);
const file = new DatabaseSync(db);
const exec = (sql, ...args) => file.prepare(sql).run(...args);
if (what === "seed") {
  const root = a;
  for (const name of ["proj", "other", "old", "late"]) mkdirSync(`${root}/${name}`, { recursive: true });
  file.exec(`CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, task_type TEXT, directory TEXT, title TEXT, time_updated INTEGER, time_archived INTEGER, time_deleted INTEGER);
    CREATE TABLE message(id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER);
    CREATE TABLE part(id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT, sequence INTEGER);
    CREATE TABLE session_runtime_presence(session_id TEXT, owner_id TEXT, process_id INTEGER)`);
  const now = Date.now();
  const session = (id, folder, title, age, extra = {}) => exec(
    "INSERT INTO session VALUES(?,?,?,?,?,?,?,?)", id, extra.parent ?? null, extra.parent ? "subagent_child" : "interactive", `${root}/${folder}`, title, now - age, extra.archived ?? null, null,
  );
  session("sess_aa11", "proj", "Proj one", 0);
  session("sess_aa14", "proj", "Fourth", 100000);
  session("sess_aa12", "proj", "Shared", 200000);
  session("sess_aa13", "proj", "Shared", 300000);
  session("sess_aa19", "proj", "Ancient", 30 * 86400000);
  session("sess_cc33", "other", "Recent other", 0);
  session("sess_bb22", "other", "Old other", 10 * 86400000);
  session("sess_gg77", "other", "Never shown", 5 * 60000);
  session("sess_ee55", "gone", "Gone folder", 0);
  session("sess_ff66", "gone", "Also gone", 0);
  session("sess_child", "proj", "Child", 400000, { parent: "sess_aa11" });
  session("sess_sub77", "proj", "Sub work", 0, { parent: "sess_aa11" }); // a subagent's own session, as ZCode records it
  // a forked session has a parent like a subagent's has, but is the user's own
  exec("UPDATE session SET task_type = 'fork' WHERE id = ?", "sess_child");
  session("sess_dd44", "old", "Archived", 0, { archived: now });
  session("sess_kk00", "late", "Late arrival", 60000);
  exec("INSERT INTO session_runtime_presence VALUES(?,?,?)", "sess_ee55", "owner", Number(b));

  let sequence = -1;
  const put = (role, parts) => {
    const id = `m${++sequence}`;
    exec("INSERT INTO message VALUES(?,?,?,?,?,?)", id, "sess_aa11", now, now, JSON.stringify({ role }), sequence);
    parts.forEach(([i, data]) => exec("INSERT INTO part VALUES(?,?,?,?,?,?,?)", `${id}${i}`, id, "sess_aa11", now, now, JSON.stringify(data), i));
  };
  for (let i = 0; i < 61; i++) {
    put("user", [[0, { type: "text", text: `question ${i}` }]]);
    put("assistant", [[0, { type: "text", text: `answer ${i}` }]]);
  }
  put("assistant", [[0, { type: "step-start" }], [1, { type: "text", text: "<system-reminder>injected</system-reminder>", synthetic: true }]]);
  put("user", [[0, { type: "text", text: "fix the bug" }]]);
  put("assistant", [
    [0, { type: "step-start" }], [1, { type: "reasoning", text: "thinking hard" }],
    [2, { type: "tool", tool: "Bash", state: { status: "completed", input: { command: "npm test" }, title: "run tests", output: "SECRET-OUTPUT" } }],
    [3, { type: "step-finish" }],
  ]);
} else if (what === "touch") {
  exec("UPDATE session SET time_updated = ? WHERE id = ?", Date.now(), a);
} else if (what === "append") {
  process.stdout.write(insert(a, "assistant", [[0, { type: "text", text: b }]]) + "0");
} else if (what === "interrupt") {
  insert(a, "user", [[0, { type: "text", text: "[Request interrupted by user]", synthetic: true, metadata: { source: "interrupt_marker" } }]]);
} else if (what === "grow") {
  exec("UPDATE part SET data = ?, time_updated = ? WHERE id = ?", JSON.stringify({ type: "text", text: b }), Date.now(), a);
} else if (what === "age") {
  const last = file.prepare("SELECT id FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 1").get(a).id;
  for (const table of ["message", "part"]) exec(`UPDATE ${table} SET time_created = time_created - ?, time_updated = time_updated - ? WHERE ${table === "message" ? "id" : "message_id"} = ?`, Number(b), Number(b), last);
} else if (what === "notice") {
  // "The active session goal is paused": user-role, synthetic, not a prompt
  insert(a, "user", [[0, { type: "text", text: "The active session goal is paused. Do not continue pursuing it unless the user resumes or replaces the goal.", synthetic: true, metadata: { source: "goal_state_change", visibility: "model-only" } }]]);
} else if (what === "step") {
  insert(a, "assistant", [
    [0, { type: "step-start" }],
    [1, { type: "tool", tool: "Bash", state: { status: b, input: { command: "npm test" }, title: "run tests" } }],
  ], Number(c));
} else if (what === "bare") {
  // What ZCode keeps of a turn that failed at once: the prompt, the step's start.
  insert(a, "user", [[0, { type: "text", text: "do the thing" }]], Number(b));
  insert(a, "assistant", [[0, { type: "step-start" }]], Number(b) - 300);
}

// One message with its parts, written age ms ago; returns the message id.
function insert(session, role, parts, age = 0) {
  const sequence = file.prepare("SELECT COALESCE(MAX(sequence), -1) AS n FROM message WHERE session_id = ?").get(session).n + 1;
  const id = role === "user" ? `note${sequence}` : `live${sequence}`;
  const at = Date.now() - age;
  exec("INSERT INTO message VALUES(?,?,?,?,?,?)", id, session, at, at, JSON.stringify({ role }), sequence);
  parts.forEach(([i, data]) => exec("INSERT INTO part VALUES(?,?,?,?,?,?,?)", `${id}${i}`, id, session, at, at, JSON.stringify(data), i));
  return id;
}
file.close();

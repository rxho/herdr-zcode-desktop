#!/usr/bin/env bash
# Isolated tests for herdr-zcode-desktop: a fake Herdr, a temporary state directory and
# a small session database; nothing real is touched.
set -u
REPO="$(cd "$(dirname "$0")/.." && pwd)"
SCRIPT="$REPO/herdr-zcode-desktop.mjs"
T="$(mktemp -d /tmp/herdr-zcode-desktop-test.XXXXXX)"
BIN="$T/bin"; mkdir -p "$BIN"
export HERDR_ZCODE_DESKTOP_HOME="$T/state" HERDR_ZCODE_DESKTOP_HERDR="$REPO/test/fake-herdr.mjs" HERDR_ZCODE_DESKTOP_BRIDGE="$REPO/test/fake-bridge.mjs" ZCODE_SESSION_DB_PATH="$T/db.sqlite"
export HERDR_ZCODE_DESKTOP_SETTINGS="$T/setting.json" HERDR_ZCODE_DESKTOP_BIN_DIR="$BIN" FAKE_LOG="$T/herdr.log" FAKE_STATE="$T/herdr.json"
# Inline fixture helpers import node:sqlite too; keep experimental warnings out
# of expected output on every Node version the suite supports.
export NODE_OPTIONS="${NODE_OPTIONS:+$NODE_OPTIONS }--no-warnings"
LOG="$FAKE_LOG"; OUT="$T/serve.out"; : > "$LOG"
echo '{"n":0,"tabs":{},"panes":{},"workspaces":[],"tabList":[],"paneList":[]}' > "$FAKE_STATE"
sleep 300 & OPEN=$!   # the process ZCode Desktop is "running" for sess_ee55
node "$REPO/test/fixture.mjs" "$ZCODE_SESSION_DB_PATH" seed "$T" "$OPEN"
# A run that hangs is ended after four minutes, through TERM: the trap below
# still runs, so however the run ends nothing it started stays behind.
( sleep 240; kill -TERM $$ 2>/dev/null ) & WATCHDOG=$!
# Clean up only this suite's own process tree. Never match command lines: a
# real viewer may use the same script name or a session with a similar prefix.
descendants() {
  local parent="$1" child
  for child in $(pgrep -P "$parent" 2>/dev/null); do
    printf '%s\n' "$child"
    descendants "$child"
  done
}
cleanup() {
  local pids
  trap - EXIT
  pids="$(descendants $$)"
  # Word splitting is intended: each line is one test-owned PID.
  [ -z "$pids" ] || kill $pids 2>/dev/null
  rm -rf "$T"
}
trap 'exit 143' TERM
trap cleanup EXIT
pass=0; fail=0
check() { if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "  ok   $1"; else fail=$((fail+1)); echo "  FAIL $1"; echo "         got:  $2"; echo "         want: $3"; fi; }

# hook <payload-json> [extra env as KEY=VAL ...]
hook() { local payload="$1"; shift; printf '%s' "$payload" | env "$@" node "$SCRIPT" hook; }
# wait until the detached report child has logged the wanted text
wait_for() { local i; for i in $(seq 1 60); do grep -q -F -- "$1" "$LOG" && return 0; sleep 0.1; done; return 1; }
count() { grep -c -F -- "$1" "$LOG"; }
# Herdr calls that change something: reading the layout logs three lines too
writes() { grep -v -E '^(workspace|pane|tab) (list|get)( |$)' "$LOG" | grep -c .; }
field() { node -e 'try{const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]]||{};const v=e[process.argv[3]];console.log(v===undefined||v===""?"-":v)}catch{console.log("-")}' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json" "$1" "$2"; }
mapget() { node -e 'try{const m=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=m[process.argv[2]];console.log(e?JSON.stringify({pane:e.pane,dismissed:e.dismissed===true,runtimePid:typeof e.runtimePid==="number"}):"-")}catch{console.log("-")}' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json" "$1"; }
plain() { sed 's/\x1b\[[0-9;?]*[a-zA-Z]//g' "$1" | tr -d '\r'; }
viewer() { ( HERDR_PANE_ID="$1" node "$SCRIPT" serve --session "$2" > "$OUT" 2>&1; echo $? > "$T/serve.rc" ) & }
# viewer_up <id>: until the viewer has registered its process (not just any report for its pane)
viewer_up() { local i; for i in $(seq 1 80); do [ "$(field "$1" viewerPid)" != "-" ] && return 0; sleep 0.1; done; return 1; }
runtime() { node -e 'const fs=require("fs");const f=process.argv[1];const m=JSON.parse(fs.readFileSync(f,"utf8"));m[process.argv[2]].runtimePid=Number(process.argv[3]);fs.writeFileSync(f,JSON.stringify(m))' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json" "$1" "$2"; }
RP="$(cd "$T/proj" && pwd -P)"; RT="$(cd "$T" && pwd -P)"

echo "== command line"
check "help starts with the current-folder command" "$(node "$SCRIPT" --help | sed -n 2p)" "  herdr-zcode-desktop [--all | --days N] [--focus | --no-focus]"
check "help lists resume with ZCode's spelling" "$(node "$SCRIPT" --help | sed -n 3p)" "  herdr-zcode-desktop --resume <id>"
check "short version matches ZCode's -v" "$(node "$SCRIPT" -v)" "$(node -p 'require(process.argv[1]).version' "$REPO/package.json")"
check "here is not retained as an alias" "$(node "$SCRIPT" here 2>&1; echo "rc=$?")" "herdr-zcode-desktop: unknown command \"here\"; run herdr-zcode-desktop --help
rc=1"
check "open is not retained as an alias" "$(node "$SCRIPT" open aa11 2>&1; echo "rc=$?")" "herdr-zcode-desktop: unknown command \"open\"; run herdr-zcode-desktop --help
rc=1"

echo "== hook: a session that starts is not shown"
hook '{"hook_event_name":"SessionStart","session_id":"sess_aa11","cwd":"'"$T"'/proj"}'
for i in $(seq 1 40); do [ -f "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_aa11.json" ] && break; sleep 0.1; done
check "nothing is created in Herdr" "$(writes)" "0"
check "the state is remembered" "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state)' "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_aa11.json")" "idle"
check "nothing registered for it" "$(mapget sess_aa11)" "-"

echo "== hook: more sessions still create nothing"
hook '{"hook_event_name":"SessionStart","session_id":"sess_cc33","cwd":"'"$T"'/other"}'
hook '{"hook_event_name":"SessionStart","session_id":"sess_aa12","cwd":"'"$T"'/proj"}'
for i in $(seq 1 40); do [ -f "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_aa12.json" ] && break; sleep 0.1; done
check "still nothing in Herdr" "$(writes) $(mapget sess_cc33) $(mapget sess_aa12)" "0 - -"

echo "== hook: what must be ignored"
: > "$LOG"
printf '%s' '{"hook_event_name":"UserPromptSubmit","session_id":"sess_hh88"}' | HERDR_ENV=1 node "$SCRIPT"; sleep 0.4
check "a zcode inside a Herdr pane (zcode's own plugin reports it)" "$(writes)" "0"
check "...is remembered, so it is never given a second pane" "$(field sess_hh88 inHerdr)" "true"
hook '{"hook_event_name":"UserPromptSubmit","session_id":"sess_child","agent_id":"a1"}'; sleep 0.4
check "subagent session" "$(writes)" "0"
hook '{"hook_event_name":"SessionStart","session_id":"sess_sub77","cwd":"'"$T"'/proj"}'; sleep 0.6
check "a subagent's session whose hook does not say so: ZCode's records do" "$(writes) $(mapget sess_sub77)" "0 -"
hook '{"hook_event_name":"UserPromptSubmit","session_id":"../x; rm -rf"}'; sleep 0.4
check "malformed session id" "$(writes)" "0"
hook '{"hook_event_name":"Notification","session_id":"sess_aa11"}'; sleep 0.4
check "unknown event" "$(writes)" "0"
(cd "$T/proj" && printf 'not json' | node "$SCRIPT"); check "legacy hook with invalid JSON: exit 0, no folder projection" "$? $(writes)" "0 0"

echo "== hook: no Herdr running"
: > "$LOG"
hook '{"hook_event_name":"SessionStart","session_id":"sess_uu88"}' HERDR_ZCODE_DESKTOP_HERDR=/nonexistent/herdr; sleep 0.6
check "exit 0 and the state is still remembered" "$? $(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).state)' "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_uu88.json")" "0 idle"
check "nothing registered for it" "$(mapget sess_uu88)" "-"

echo "== hook: concurrent sessions that were not asked for"
hook '{"hook_event_name":"SessionStart","session_id":"sess_uu77","cwd":"'"$T"'/proj"}' & hook '{"hook_event_name":"SessionStart","session_id":"sess_uu78","cwd":"'"$T"'/proj"}' & wait $!
for i in $(seq 1 40); do [ -f "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_uu77.json" ] && [ -f "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_uu78.json" ] && break; sleep 0.1; done
check "neither is shown" "$(mapget sess_uu77) $(mapget sess_uu78)" "- -"

echo "== default command: the sessions of this folder, on request"
: > "$LOG"
H="$(cd "$T/proj" && node "$SCRIPT" 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g')"
P1="$(field sess_aa11 pane)"
P2="$(field sess_aa12 pane)"
P13="$(field sess_aa13 pane)"
P14="$(field sess_aa14 pane)"
check "a workspace for the folder, created without taking focus" "$(grep -F 'workspace create' "$LOG" | head -1)" "workspace create --cwd $RP --no-focus --label proj"
check "one line per session: where, and that it is ready" "$(echo "$H" | head -4 | tr '\n' '|')" "Proj one $P1 ready|Fourth $P14 ready|Shared · aa12 $P2 ready|Shared · aa13 $P13 ready|"
check "the empty first pane of a new workspace is closed once" "$(count 'pane close w1:p1')" "1"

echo "== hook: state changes for a session that is already shown"
: > "$LOG"
reported() { local want="$1" i; for i in $(seq 1 100); do [ "$(grep -c -F -- "report-agent $P1" "$LOG")" -ge "$want" ] && return 0; sleep 0.1; done; return 1; }
hook '{"hook_event_name":"UserPromptSubmit","session_id":"sess_aa11","cwd":"'"$T"'/proj"}'; wait_for "report-agent" || echo "  (no report seen)"; reported 1 || true
hook '{"hook_event_name":"PreToolUse","session_id":"sess_aa11","tool_name":"Bash"}'; reported 2 || true
hook '{"hook_event_name":"PermissionRequest","session_id":"sess_aa11","tool_name":"Bash","requestId":"perm_aa11"}'; reported 3 || true
check "the approval request id is remembered" "$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).requestId)' "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_aa11.json")" "perm_aa11"
hook '{"hook_event_name":"PostToolUse","session_id":"sess_aa11","tool_name":"Read"}'; reported 4 || true
hook '{"hook_event_name":"Stop","session_id":"sess_aa11"}'; reported 5 || true
P="$(grep -F "report-agent" "$LOG" | grep sess_aa11 | sed -E 's/^.* --seq [0-9]+//; s/ --agent-session-id sess_aa11//; s/ -- node.*$//; s/^ //' | tr '\n' ';')"
check "working, tool, blocked, tool, idle reported in order" "$P" "--state working;--state working --message running Bash;--state blocked --message needs approval to run Bash;--state working --message running Read;--state idle;"
check "no new tab for an existing session" "$(count 'tab create')" "0"

echo "== hook: seq never goes backwards"
N1="$(count 'report-agent')"
hook '{"hook_event_name":"UserPromptSubmit","session_id":"sess_aa12","cwd":"'"$T"'/proj"}'
for i in $(seq 1 80); do [ "$(count 'report-agent')" -ge $((N1+1)) ] && break; sleep 0.1; done
hook '{"hook_event_name":"UserPromptSubmit","session_id":"sess_aa11","cwd":"'"$T"'/proj"}'
for i in $(seq 1 80); do [ "$(count 'report-agent')" -ge $((N1+2)) ] && break; sleep 0.1; done
check "increasing across processes" "$(grep -o -E -- '--seq [0-9]+' "$LOG" | awk '{print $2}' | awk 'NR>1 && $1<=p{bad=1} {p=$1} END{print bad?"no":"yes"}')" "yes"

echo "== serve: the viewer of an open session"
sleep 30 & RUNTIME=$!
: > "$LOG"
echo '{"state":"working","message":"running Bash","event":"PreToolUse","updatedAt":'"$(node -e 'process.stdout.write(String(Date.now()))')"'}' > "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_aa11.json"
runtime sess_aa11 "$RUNTIME"
# the newest turn is still in progress: no step-finish on it
node -e 'const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(process.argv[1]);db.prepare("DELETE FROM part WHERE id = ? AND data LIKE ?").run("m1243", "%step-finish%");db.close()' "$T/db.sqlite"
rm -f "$T/serve.rc"; viewer "$P1" sess_aa11
for i in $(seq 1 40); do grep -q "ZCode Desktop" "$OUT" 2>/dev/null && break; sleep 0.1; done
check "reports the current state at start" "$(grep -F 'report-agent' "$LOG" | head -1 | sed -E 's/^.* --seq [0-9]+//; s/ --agent-session-id sess_aa11//; s/ -- node.*$//; s/^ //')" "--state working --message running Bash"
check "resume command still points at serve" "$(grep -c -F -- 'serve --session sess_aa11' "$LOG" | sed 's/^/resume lines: /')" "resume lines: 1"
SCREEN="$(plain "$OUT")"
check "the pane says what it is: title, state, pane" "$(echo "$SCREEN" | LC_ALL=C grep -c -E 'ZCode Desktop · Proj one · working · pane '"$P1"'|Mirrors a ZCode Desktop session.*Ctrl\+C dismisses')" "2"
check "shows the user prompt and the reply" "$(echo "$SCREEN" | grep -c -E '^› fix the bug|^answer 60$')" "2"
check "shows a tool call as one dim line, not its output" "$(echo "$SCREEN" | LC_ALL=C grep -c -E '⚙ Bash · run tests — npm test$')" "1"
check "reasoning, step markers and injected system text are not shown" "$(echo "$SCREEN" | grep -c -E 'thinking|step-start|SECRET-OUTPUT|system-reminder|injected')" "0"
check "says how much of the conversation it skipped" "$(echo "$SCREEN" | LC_ALL=C grep -c -E '^── 85 earlier message\(s\) not shown ──$')" "1"
LIVE="$(node "$REPO/test/fixture.mjs" "$T/db.sqlite" append sess_aa11 'Done, ')"
for i in $(seq 1 40); do grep -q "Done, $" "$OUT" 2>/dev/null && break; sleep 0.1; done
node "$REPO/test/fixture.mjs" "$T/db.sqlite" grow "$LIVE" 'Done, it works'
for i in $(seq 1 40); do grep -q "Done, it works" "$OUT" 2>/dev/null && break; sleep 0.1; done
check "a reply being streamed is followed" "$(grep -c 'Done, it works' "$OUT")" "1"
node "$REPO/test/fixture.mjs" "$T/db.sqlite" interrupt sess_aa11; : > "$LOG"
for i in $(seq 1 40); do grep -q "Request interrupted" "$OUT" 2>/dev/null && break; sleep 0.1; done
for i in $(seq 1 40); do grep -q -F -- '--state idle' "$LOG" 2>/dev/null && break; sleep 0.1; done
check "a stopped turn: ZCode's marker is shown, and the session is idle again (no hook says so)" "$(plain "$OUT" | grep -c '— \[Request interrupted by user\]') | $(grep -o -E -- '--state [a-z]+' "$LOG" | tr '\n' ' ')" "1 | --state idle "
kill $RUNTIME; wait $RUNTIME 2>/dev/null
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done
check "leaves when the ZCode process is gone" "$(cat "$T/serve.rc" 2>/dev/null)" "0"
check "the tab stays with the conversation in it, released, no process to follow" "$(count "release-agent $P1") $(count "pane close $P1") $(mapget sess_aa11)" "1 0 {\"pane\":\"$P1\",\"dismissed\":false,\"runtimePid\":false}"

echo "== serve: a turn that stopped without a word is not working forever"
# the hook file still says working: no Stop hook ever came. ZCode's record decides.
sleep 30 & RUNTIME=$!
runtime sess_aa11 "$RUNTIME"; : > "$OUT"; : > "$LOG"; rm -f "$T/serve.rc"; viewer "$P1" sess_aa11
viewer_up sess_aa11 || true
states() { grep -o -E -- '--state [a-z]+' "$LOG" | sed 's/--state //' | uniq | tr '\n' ' ' | sed 's/ $//'; }
until_states() { local want="$1" i; for i in $(seq 1 40); do [ "$(states | wc -w | tr -d ' ')" -ge "$want" ] && return 0; sleep 0.1; done; return 1; }
until_states 1 || true
check "a stopped turn reads idle although the hook says working" "$(states)" "idle"
node "$REPO/test/fixture.mjs" "$T/db.sqlite" append sess_aa11 'half an answer'; until_states 2 || true
node "$REPO/test/fixture.mjs" "$T/db.sqlite" age sess_aa11 3600000; until_states 3 || true
check "a step that stopped mid-way: working while it is new, idle once it is an hour old" "$(states)" "idle working idle"
node "$REPO/test/fixture.mjs" "$T/db.sqlite" notice sess_aa11; sleep 2.5
check "a note ZCode writes in the user's voice (the goal is paused) does not read as a prompt" "$(states | wc -w | tr -d ' ') $(count 'state working')" "3 1"
node "$REPO/test/fixture.mjs" "$T/db.sqlite" step sess_aa11 running 0; until_states 4 || true
node "$REPO/test/fixture.mjs" "$T/db.sqlite" step sess_aa11 running 25200000; until_states 5 || true
node "$REPO/test/fixture.mjs" "$T/db.sqlite" step sess_aa11 pending 0; until_states 6 || true
node "$REPO/test/fixture.mjs" "$T/db.sqlite" step sess_aa11 pending 25200000; until_states 7 || true
check "a tool at it: working, blocked while it waits — not once it is seven hours old" "$(states)" "idle working idle working idle blocked idle"
kill $RUNTIME; wait $RUNTIME 2>/dev/null
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done

echo "== serve: one viewer per session"
sleep 30 & RUNTIME=$!
runtime sess_aa12 "$RUNTIME"; rm -f "$T/serve.rc"; : > "$LOG"; viewer "$P2" sess_aa12
viewer_up sess_aa12 || true
check "a second viewer in another pane gives that pane back" "$(HERDR_PANE_ID=w1:p99 node "$SCRIPT" serve --session sess_aa12 2>&1 | head -1 | sed -E 's/^.*already shown/already shown/; s/; this.*//') | $(count 'release-agent w1:p99')" "already shown in pane $P2 | 1"
check "...and the first viewer's pane stays the registered one" "$(field sess_aa12 pane)" "$P2"
kill $RUNTIME; wait $RUNTIME 2>/dev/null
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done

echo "== serve: dismissed by the user (Ctrl+C)"
P3="$(field sess_aa13 pane)"
sleep 30 & RUNTIME=$!
echo '{"state":"idle","message":"","updatedAt":1}' > "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_aa13.json"
runtime sess_aa13 "$RUNTIME"; : > "$OUT"; : > "$LOG"; rm -f "$T/serve.rc"; viewer "$P3" sess_aa13
viewer_up sess_aa13 || true   # the new viewer is up
VP="$(field sess_aa13 viewerPid)"; kill -INT "$VP" 2>/dev/null
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done
check "viewer exits 0" "$(cat "$T/serve.rc" 2>/dev/null)" "0"
check "pane released, tab closed, projection marked dismissed" "$(count "release-agent $P3") $(count "pane close $P3") $(mapget sess_aa13)" "1 1 {\"pane\":\"$P3\",\"dismissed\":true,\"runtimePid\":true}"
kill $RUNTIME; wait $RUNTIME 2>/dev/null
: > "$LOG"
hook '{"hook_event_name":"UserPromptSubmit","session_id":"sess_aa13","cwd":"'"$T"'/proj"}'; sleep 0.5
check "a dismissed session is not reported or recreated" "$(writes) $(count 'tab create')" "0 0"
hook '{"hook_event_name":"SessionStart","session_id":"sess_aa13","cwd":"'"$T"'/proj"}'; sleep 0.5
check "starting it again still does not bring the tab back" "$(writes) $(count 'tab create') $(mapget sess_aa13 | sed -E 's/.*("dismissed".*)/\1/')" "0 0 \"dismissed\":true,\"runtimePid\":true}"
node "$SCRIPT" show aa13 > /dev/null
P13="$(field sess_aa13 pane)"
check "show is what brings it back" "$(mapget sess_aa13 | sed -E 's/.*("dismissed".*)/\1/')" "\"dismissed\":false,\"runtimePid\":false}"

echo "== serve: no readable conversation"
node "$SCRIPT" show cc33 > /dev/null
PC="$(field sess_cc33 pane)"; : > "$OUT"; rm -f "$T/serve.rc"
( ZCODE_SESSION_DB_PATH="$T/missing.sqlite" HERDR_PANE_ID="$PC" node "$SCRIPT" serve --session sess_cc33 > "$OUT" 2>&1 ) & CC_VIEWER=$!
for i in $(seq 1 40); do grep -q "read-only projection" "$OUT" 2>/dev/null && break; sleep 0.1; done
check "the state alone is shown, and it says it is not a terminal" "$(plain "$OUT" | LC_ALL=C grep -c -E 'read-only projection|● idle|not a terminal')" "3"
node "$SCRIPT" hide cc33 > /dev/null
# The next projections must not start until this viewer has really exited.
wait "$CC_VIEWER" 2>/dev/null

echo "== serve: an archived session is not projected"
sleep 30 & RUNTIME=$!
node -e 'const fs=require("fs");const f=process.argv[1];const m=JSON.parse(fs.readFileSync(f,"utf8"));m.sess_dd44={pane:"w2:p9",workspace:"w2",cwd:"/tmp",runtimePid:Number(process.argv[2]),created:1};fs.writeFileSync(f,JSON.stringify(m))' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json" "$RUNTIME"
: > "$LOG"; rm -f "$T/serve.rc"; viewer w2:p9 sess_dd44
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done
check "the viewer leaves at once although zcode still runs; tab closed, session forgotten" "$(cat "$T/serve.rc" 2>/dev/null) | $(count 'release-agent w2:p9') | $(count 'pane close w2:p9') | $(mapget sess_dd44)" "0 | 1 | 1 | -"
kill $RUNTIME; wait $RUNTIME 2>/dev/null

echo "== show / --resume: one session, to talk to"
: > "$LOG"
node "$SCRIPT" show bb22 > "$T/show.out" 2>&1
P4="$(field sess_bb22 pane)"
check "a tab in its folder's workspace, and a line that says where" "$(sed -E 's/: type.*//' "$T/show.out") | $(grep -F 'tab create' "$LOG" | sed -E 's/ --no-focus//')" "herdr-zcode-desktop: sess_bb22 in pane $P4, ready | tab create --workspace w2 --cwd $T/other --label Old other"
check "a finished session gets a terminal of its own too" "$(grep -F 'pane run' "$LOG" | sed -E "s|'[^']*node' '[^']*' serve|node <self> serve|")" "pane run $P4 node <self> serve --session 'sess_bb22'"
check "the same session again, at once: already open, no second terminal" "$(node "$SCRIPT" show bb22 2>&1 | sed -E 's/: type.*//') | $(count 'pane run')" "herdr-zcode-desktop: sess_bb22 in pane $P4, already open | 1"
node "$REPO/test/fixture.mjs" "$T/db.sqlite" touch sess_bb22; : > "$LOG"
check "...and after it changed: the same terminal, which follows it" "$(node "$SCRIPT" show bb22 2>&1 | sed -E 's/: type.*//') | $(count 'pane run')" "herdr-zcode-desktop: sess_bb22 in pane $P4, already open | 0"
check "show projects without taking focus" "$(count 'tab focus')" "0"
check "show: a session ZCode has open is followed" "$(node "$SCRIPT" show ee55 2>&1 | sed -E 's/: type.*//') | $(grep -F 'pane run' "$LOG" | grep -c -v -- '--once')" "herdr-zcode-desktop: sess_ee55 in pane $(field sess_ee55 pane), following it | 1"
: > "$LOG"; ( HERDR_PANE_ID="$P4" node "$SCRIPT" serve --session sess_bb22 --once > "$OUT" 2>&1; echo $? > "$T/once.rc" )
check "a read-only tab: prints once, leaves at once, exit 0, claiming no agent" "$(cat "$T/once.rc" 2>/dev/null) | $(count 'report-agent')" "0 | 0"
check "with the conversation's header in the pane" "$(plain "$OUT" | head -1)" "ZCode Desktop · Old other · as it was left · pane $P4"
check "show: a session whose folder is gone joins the leftover workspace" "$(node "$SCRIPT" show ff66 2>&1 | sed -E 's/: type.*//') | $(grep -F -c 'workspace create' "$LOG") | $(grep -F 'tab create' "$LOG" | sed -E "s|$HOME|~|; s/ --no-focus//")" "herdr-zcode-desktop: sess_ff66 in pane $(field sess_ff66 pane), ready | 0 | tab create --workspace w3 --cwd ~ --label Also gone"
node -e 'const fs=require("fs");const f=process.argv[1];const m=JSON.parse(fs.readFileSync(f,"utf8"));delete m.sess_bb22.startedAt;fs.writeFileSync(f,JSON.stringify(m))' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json"; : > "$LOG"
check "beyond the limit the rest is read-only: printed once" "$(cd "$T/other" && HERDR_ZCODE_DESKTOP_MAX_TALKING=1 node "$SCRIPT" 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g' | tail -3 | tr '\n' '|') | $(count 'pane run') $(count --once)" "Never shown $(field sess_gg77 pane) read-only||herdr-zcode-desktop: 3 of 3 session(s) of $RT/other in workspace \"other\", those of the last 7 day(s); --all for all 3; type in a tab to talk| | 3 2"
check "show: an abbreviated id that matches several says which ones" "$(node "$SCRIPT" show sess_aa1 2>&1; echo "rc=$?")" "herdr-zcode-desktop: 5 sessions start with sess_aa1: aa11, aa12, aa13, aa14, aa19
rc=1"
check "show: nothing matches" "$(node "$SCRIPT" show zzzzzz 2>&1; echo "rc=$?")" "herdr-zcode-desktop: no session zzzzzz
rc=1"
check "show: too short to be an id" "$(node "$SCRIPT" show ab 2>&1; echo "rc=$?")" "herdr-zcode-desktop: a session id or its first characters, e.g. b9adf698
rc=1"
: > "$LOG"
node "$SCRIPT" --resume bb22 > /dev/null
check "--resume brings the session's tab to the front" "$(count 'tab focus')" "1"

echo "== serve: a turn that failed in ZCode"
# What ZCode keeps of it: the prompt, the step's start, nothing else — and no
# Stop hook. The record reads as a working step for an hour; Desktop knows.
PG="$(field sess_gg77 pane)"
node "$REPO/test/fixture.mjs" "$T/db.sqlite" bare sess_gg77 300000
reports() { grep -F 'report-agent' "$LOG" | sed -E 's/^.* --seq [0-9]+//; s/ --agent-session-id [^ ]+//; s/ -- node.*$//; s/^ //' | tr '\n' ';'; }
wait_reports() { local want="$1" i; for i in $(seq 1 120); do [ "$(count 'report-agent')" -ge "$want" ] && return 0; sleep 0.1; done; return 1; }
sleep 30 & RUNTIME=$!
runtime sess_gg77 "$RUNTIME"; : > "$OUT"; : > "$LOG"; rm -f "$T/serve.rc"
FAKE_STATUS=error HERDR_ZCODE_DESKTOP_EARLY_MS=600 HERDR_ZCODE_DESKTOP_STALL_MS=1500 viewer "$PG" sess_gg77
wait_reports 2 || true
check "a turn Desktop says failed: error in the tab; idle, with what happened, to Herdr" "$(reports)" "--state working;--state idle --message the last turn failed in ZCode; nothing is running;"
check "...asked once, through the task list alone" "$(grep -F 'bridge ' "$LOG" | cut -d' ' -f2-3 | tr '\n' ' ')" "status sess_gg77 "
check "...a line in the conversation says so" "$(plain "$OUT" | grep -c -E '^✗ the last turn failed in ZCode; nothing is running$')" "1"
node "$REPO/test/fixture.mjs" "$T/db.sqlite" append sess_gg77 'going again' > /dev/null; : > "$LOG"
wait_reports 2 || true
check "a new part makes that answer moot: working again, until the record stands still and Desktop is asked again" "$(reports)" "--state working;--state idle --message the last turn failed in ZCode; nothing is running;"
kill $RUNTIME; wait $RUNTIME 2>/dev/null
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done
check "...and leaving it: exit 0, the tab kept" "$(cat "$T/serve.rc" 2>/dev/null) $(count "pane close $PG")" "0 0"
# Anything else, or no answer at all: the record decides, as before.
sleep 30 & RUNTIME=$!
runtime sess_gg77 "$RUNTIME"; : > "$OUT"; : > "$LOG"; rm -f "$T/serve.rc"
FAKE_STATUS=running HERDR_ZCODE_DESKTOP_EARLY_MS=400 viewer "$PG" sess_gg77
for i in $(seq 1 100); do grep -q -F 'bridge status' "$LOG" 2>/dev/null && break; sleep 0.1; done; sleep 2.5
check "Desktop says anything else: still working, as the record says" "$(reports) | $(count 'bridge status')" "--state working; | 1"
kill $RUNTIME; wait $RUNTIME 2>/dev/null
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done
sleep 30 & RUNTIME=$!
runtime sess_gg77 "$RUNTIME"; : > "$OUT"; : > "$LOG"; rm -f "$T/serve.rc"
HERDR_ZCODE_DESKTOP_BRIDGE=/nonexistent/bridge.mjs HERDR_ZCODE_DESKTOP_EARLY_MS=400 viewer "$PG" sess_gg77
sleep 2.5
check "Desktop cannot be asked: still working, as before" "$(reports)" "--state working;"
kill $RUNTIME; wait $RUNTIME 2>/dev/null
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done

echo "== default command: everything of this folder, every tab ready to talk"
: > "$LOG"
H="$(cd "$T/proj" && node "$SCRIPT" 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g')"
P1="$(field sess_aa11 pane)"
P2="$(field sess_aa12 pane)"
P13="$(field sess_aa13 pane)"
P14="$(field sess_aa14 pane)"
check "one line per session: where, and that it is ready" "$(echo "$H" | head -4 | tr '\n' '|')" "Proj one $P1 ready|Fourth $P14 ready|Shared · aa12 $P2 ready|Shared · aa13 $P13 ready|"
check "and a line that says how many, of which folder, in which workspace" "$(echo "$H" | tail -1)" "herdr-zcode-desktop: 5 of 5 session(s) of $RP in workspace \"proj\", those of the last 7 day(s); --all for all 6; type in a tab to talk"
check "each session without a terminal gets one; none prints and leaves" "$(count 'pane run') $(count --once)" "5 0"
: > "$LOG"
check "default command again, at once: no second terminal for any" "$(cd "$T/proj" && node "$SCRIPT" 2>&1 | plain /dev/stdin | grep -c ' ready$') $(count 'pane run')" "5 0"
: > "$LOG"
H="$(cd "$T/proj" && node "$SCRIPT" --all 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g')"
check "default command --all: the old ones too" "$(echo "$H" | grep -c 'Ancient')|$(echo "$H" | tail -1)|$(count 'tab create')" "1|herdr-zcode-desktop: 6 of 6 session(s) of $RP in workspace \"proj\"; type in a tab to talk|1"
check "default command: a folder without sessions says so" "$(cd "$T" && node "$SCRIPT" 2>&1)" "herdr-zcode-desktop: no ZCode Desktop session in $RT"
: > "$LOG"
P19="$(field sess_aa19 pane)"
node -e 'const fs=require("fs");const f=process.argv[1];const m=JSON.parse(fs.readFileSync(f,"utf8"));m.sess_kk00={...m.sess_aa19,pane:m.sess_aa19.pane};fs.writeFileSync(f,JSON.stringify(m))' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json"
: > "$LOG"
check "default command: a folder without a workspace gets one; a pane left in another workspace is closed and the session gets one in its folder's" "$(cd "$T/late" && node "$SCRIPT" 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g' | grep -c -E '^Late arrival w4:p2 ready$') | $(grep -c -E "^(pane close|tab create|workspace create) " "$LOG") | $(grep -E "^(pane close|tab create|workspace create) " "$LOG" | sed -E 's/ --cwd.*//' | tr '\n' '|')" "1 | 4 | workspace create|pane close $P19|tab create --workspace w4|pane close w4:p1|"
: > "$LOG"
check "default command leaves the terminal where it is unless told; a session whose tab was closed gets a new one" "$(cd "$T/proj" && node "$SCRIPT" --all 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g' | grep -E 'Ancient' | sed -E 's/ w[0-9]:p[0-9]+ / P /') | $(count 'tab focus')" "Ancient P ready | 0"
: > "$LOG"
(cd "$T/proj" && node "$SCRIPT" --focus > /dev/null 2>&1)
T1="$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.env.FAKE_STATE,"utf8"));const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).sess_aa11;console.log(s.paneList.find((p)=>p.pane_id===e.pane).tab_id)' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json")"
check "default command --focus ends on the first session of the folder" "$(grep -F 'tab focus' "$LOG")" "tab focus $T1"
printf '%s' '{"hook_event_name":"UserPromptSubmit","session_id":"sess_aa14"}' | HERDR_ENV=1 node "$SCRIPT"
check "default command: a session that sits in a Herdr pane is left alone" "$(cd "$T/proj" && node "$SCRIPT" 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g' | grep -E 'Fourth|herdr-zcode-desktop:' | tr '\n' '|')" "Fourth sits in a Herdr pane already|herdr-zcode-desktop: 4 of 5 session(s) of $RP in workspace \"proj\", those of the last 7 day(s); --all for all 6; type in a tab to talk|"

echo "== hide"
: > "$LOG"
node "$SCRIPT" hide bb22 > "$T/hide.out" 2>&1
check "a session without a terminal: released, its tab closed, marked dismissed" "$(cat "$T/hide.out") | $(count "release-agent $P4") $(count "pane close $P4") | $(mapget sess_bb22)" "herdr-zcode-desktop: sess_bb22 is hidden | 1 1 | {\"pane\":\"$P4\",\"dismissed\":true,\"runtimePid\":false}"
sleep 30 & RUNTIME=$!
runtime sess_aa11 "$RUNTIME"; rm -f "$T/serve.rc"; : > "$LOG"; viewer "$P1" sess_aa11
viewer_up sess_aa11 || true
node "$SCRIPT" hide aa11 > "$T/hide.out" 2>&1
for i in $(seq 1 40); do [ -f "$T/serve.rc" ] && break; sleep 0.1; done
check "a followed session: the viewer leaves, tab closed, marked dismissed" "$(cat "$T/hide.out") | $(cat "$T/serve.rc" 2>/dev/null) $(count "pane close $P1") | $(field sess_aa11 viewerPid) $(mapget sess_aa11 | sed -E 's/.*("dismissed".*)/\1/')" "herdr-zcode-desktop: sess_aa11 is hidden | 0 1 | - \"dismissed\":true,\"runtimePid\":true}"
kill $RUNTIME; wait $RUNTIME 2>/dev/null
check "hide: a session that was never shown" "$(node "$SCRIPT" hide sess_kk01 2>&1; echo "rc=$?")" "herdr-zcode-desktop: nothing shown matches sess_kk01
rc=1"
# Shown, hidden, shown again — all within moments. The viewer requested for the
# first tab is not the new tab's: the new tab must get one of its own.
: > "$LOG"
node "$SCRIPT" show bb22 > /dev/null 2>&1
node "$SCRIPT" hide bb22 > /dev/null 2>&1
: > "$LOG"
node "$SCRIPT" show bb22 > "$T/show.out" 2>&1
check "shown again at once after a hide: a new tab, whose viewer is started" "$(sed -E 's/: type.*//' "$T/show.out") | $(grep -c -F 'pane run' "$LOG") | $(mapget sess_bb22 | sed -E 's/.*("dismissed".*)/\1/')" "herdr-zcode-desktop: sess_bb22 in pane $(field sess_bb22 pane), ready | 1 | \"dismissed\":false,\"runtimePid\":false}"

echo "== list"
for s in aa14 ff66 ee55 aa11; do node "$REPO/test/fixture.mjs" "$T/db.sqlite" touch "sess_$s"; done
L="$(node "$SCRIPT" list --limit 4 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g')"
PE="$(field sess_ee55 pane)"
check "newest first: what is shown and where, what is open, short id, age, folder, title" "$(echo "$L" | head -4 | tr '\n' '|')" " aa11 now proj Proj one|● $PE open ee55 now gone Gone folder|● $(field sess_ff66 pane) ff66 now gone Also gone| aa14 now proj Fourth|"
check "...and a line that says how many" "$(echo "$L" | tail -1 | sed -E 's/\. .*//')" "4 of 12 session(s), newest first"
L="$(node "$SCRIPT" list "$T/proj" 2>&1 | plain /dev/stdin)"
check "list of one folder: all of it, however old" "$(echo "$L" | grep -c ' proj ')|$(echo "$L" | tail -1 | sed -E 's/, newest first\. .*//')" "6|6 of 6 session(s) in $RP"
check "list --limit 2" "$(node "$SCRIPT" list --limit 2 2>&1 | plain /dev/stdin | tail -1 | sed -E 's/, newest first\. .*//')" "2 of 12 session(s)"

echo "== default command: run inside a Herdr pane, the sessions come to that pane's workspace"
: > "$LOG"
PK="$(field sess_kk00 pane)"; PW="$(node -e 'const e=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))[process.argv[2]];const s=JSON.parse(require("fs").readFileSync(process.env.FAKE_STATE,"utf8"));console.log(s.paneList.find((p)=>p.pane_id===e.pane).workspace_id)' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json" sess_ee55)"
H="$(cd "$T/late" && HERDR_PANE_ID="$PE" node "$SCRIPT" 2>&1 | plain /dev/stdin | sed -E 's/ +/ /g')"
check "the tab moves from the folder's workspace to the one the command runs in" "$(echo "$H" | tr '\n' '|')|$(grep -E '^(pane close|tab create) ' "$LOG" | sed -E 's/ --no-focus//' | tr '\n' '|')" "Late arrival $(field sess_kk00 pane) ready||herdr-zcode-desktop: 1 of 1 session(s) of $RT/late in workspace \"ZCode Desktop\", those of the last 7 day(s); --all for all 1; type in a tab to talk||pane close $PK|tab create --workspace $PW --cwd $T/late --label Late arrival|"

echo "== serve: a terminal that talks (keys through a pseudo-terminal)"
sleep 300 & RUNTIME=$!
node -e 'const fs=require("fs");const f=process.argv[1];const m=JSON.parse(fs.readFileSync(f,"utf8"));m.sess_cc33={pane:"w2:p9",workspace:"w2",cwd:"/tmp",runtimePid:Number(process.argv[2]),created:1};fs.writeFileSync(f,JSON.stringify(m))' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json" "$RUNTIME"
echo '{"state":"working","message":"running Bash","updatedAt":1}' > "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_cc33.json"
# run_keys <keys...>: the viewer under a pseudo-terminal; once it reports (so it
# is listening in raw mode), the keys are typed, 1.2 s apart
run_keys() {
  ( for i in $(seq 1 120); do grep -q -F "report-agent w2:p9" "$LOG" 2>/dev/null && break; sleep 0.1; done; sleep 0.4
    for step in "$@"; do printf '%b' "$step"; sleep 1.2; done; sleep 1.5 ) \
    | script -q /dev/null env HERDR_PANE_ID=w2:p9 ZCODE_SESSION_DB_PATH="$T/missing.sqlite" HERDR_ZCODE_DESKTOP_BRIDGE="$REPO/test/fake-bridge.mjs" node "$SCRIPT" serve --session sess_cc33 > "$T/pty.out" 2>&1
  echo $? > "$T/pty.rc"
}
: > "$LOG"; rm -f "$T/pty.rc"
run_keys '\033' '\004' &
for i in $(seq 1 80); do [ -f "$T/pty.rc" ] && break; sleep 0.1; done
check "Esc stops a running turn; Ctrl+D leaves it, exit 0, released, the tab kept" "$(grep -F 'bridge ' "$LOG" | cut -d' ' -f2) | $(cat "$T/pty.rc" 2>/dev/null) $(count 'release-agent w2:p9') $(count 'pane close w2:p9') | $(plain "$T/pty.out" | grep -c 'left the session')" "stop | 0 1 0 | 1"
: > "$LOG"; rm -f "$T/pty.rc"
run_keys 'FAIL hello' '\r' '\003' '\004' &
for i in $(seq 1 80); do [ -f "$T/pty.rc" ] && break; sleep 0.1; done
check "what is typed shows on the input line; Enter sends it; a failure is said in the pane; Ctrl+C stops while working, Ctrl+D leaves" "$(grep -F 'bridge ' "$LOG" | cut -d' ' -f2 | tr '\n' ' ') | $(plain "$T/pty.out" | grep -c -E 'could not send: ZCode Desktop is not running|› FAIL hello') | $(cat "$T/pty.rc" 2>/dev/null) $(plain "$T/pty.out" | grep -c 'left the session')" "send stop  | 2 | 0 1"
: > "$LOG"; rm -f "$T/pty.rc"
echo '{"state":"idle","message":"","updatedAt":2}' > "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_cc33.json"
run_keys '\003' &
for i in $(seq 1 80); do [ -f "$T/pty.rc" ] && break; sleep 0.1; done
check "Ctrl+C when idle leaves" "$(grep -c -F 'bridge ' "$LOG") | $(plain "$T/pty.out" | grep -c 'left the session')" "0 | 1"
echo '{"state":"blocked","message":"needs approval to run Bash","requestId":"perm_test","updatedAt":3}' > "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_cc33.json"
: > "$LOG"; rm -f "$T/pty.rc"
( for i in $(seq 1 120); do grep -q -F "report-agent w2:p9" "$LOG" 2>/dev/null && break; sleep 0.1; done
  for i in $(seq 1 80); do grep -q -F "bridge permission" "$LOG" 2>/dev/null && break; sleep 0.1; done
  sleep 0.4; printf '1'; sleep 1.2; printf '\004'; sleep 1.5 ) \
  | perl -e 'alarm 25; exec @ARGV' script -q /dev/null env HERDR_PANE_ID=w2:p9 ZCODE_SESSION_DB_PATH="$T/missing.sqlite" HERDR_ZCODE_DESKTOP_BRIDGE="$REPO/test/fake-bridge.mjs" node "$SCRIPT" serve --session sess_cc33 > "$T/pty.out" 2>&1
echo $? > "$T/pty.rc"
check "a permission request lists its options; pressing 1 answers Allow once" "$(grep -F 'bridge answer' "$LOG" | sed -E 's/^.*\{/\{/') | $(plain "$T/pty.out" | grep -c '✓ Allow once') | $(plain "$T/pty.out" | grep -c '\[2\] Always allow in this' | sed -E 's/^[1-9][0-9]*$/shown/') | $(cat "$T/pty.rc" 2>/dev/null)" "{\"requestId\":\"perm_test\",\"optionId\":\"allow_once\"} | 1 | shown | 0"
echo '{"state":"idle","message":"","updatedAt":4}' > "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_cc33.json"
: > "$LOG"; rm -f "$T/pty.rc" "$T/cursor"
( for i in $(seq 1 120); do grep -q -F "report-agent w2:p9" "$LOG" 2>/dev/null && break; sleep 0.1; done
  grep -q -F $'\x1b[?25h' "$T/pty.out" 2>/dev/null && echo visible > "$T/cursor"
  printf '\017'
  for i in $(seq 1 80); do grep -q -F "bridge config" "$LOG" 2>/dev/null && break; sleep 0.1; done
  sleep 0.4; printf '\033[B\r'; sleep 1.2; printf '\020'
  for i in $(seq 1 80); do [ "$(grep -c -F 'bridge config' "$LOG")" -ge 2 ] && break; sleep 0.1; done
  sleep 0.4; printf '4'; sleep 1.2; printf '\004'; sleep 1.5 ) \
  | perl -e 'alarm 25; exec @ARGV' script -q /dev/null env HERDR_PANE_ID=w2:p9 ZCODE_SESSION_DB_PATH="$T/missing.sqlite" HERDR_ZCODE_DESKTOP_BRIDGE="$REPO/test/fake-bridge.mjs" node "$SCRIPT" serve --session sess_cc33 > "$T/pty.out" 2>&1
echo $? > "$T/pty.rc"
check "the cursor is visible while the tab is in use, not only after leaving" "$(cat "$T/cursor" 2>/dev/null)" "visible"
check "Ctrl+O changes provider/model; Ctrl+P then 4 changes approval to Full access" "$(grep -F 'bridge ' "$LOG" | cut -d' ' -f2 | tr '\n' ' ') | $(grep -F 'bridge set-model ' "$LOG" | cut -d' ' -f5-) | $(grep -F 'bridge set-mode ' "$LOG" | cut -d' ' -f5-) | $(plain "$T/pty.out" | grep -c '✓ Approval mode: Full access') | $(cat "$T/pty.rc" 2>/dev/null)" "config set-model config set-mode  | {\"modelSelection\":{\"providerId\":\"provider\",\"modelId\":\"new\",\"options\":{\"reasoningLevel\":\"max\"}}} | {\"mode\":\"yolo\"} | 1 | 0"
check "the list marks the current model, although ZCode reports it with its reasoning level appended" "$(plain "$T/pty.out" | grep -c -E '^ ?1  Old model · Provider A  \(current\)') | $(plain "$T/pty.out" | grep -c '✓ Model: New model · Provider B')" "1 | 1"
# Plan mode through Desktop 4.2.4: ZCode answers ok and keeps the mode. The tab says
# that, with what the mode still is; it does not tick.
: > "$LOG"; rm -f "$T/pty.rc"
( for i in $(seq 1 120); do grep -q -F "report-agent w2:p9" "$LOG" 2>/dev/null && break; sleep 0.1; done
  sleep 0.4; printf '\020'
  for i in $(seq 1 80); do grep -q -F "bridge config" "$LOG" 2>/dev/null && break; sleep 0.1; done
  sleep 0.4; printf '3'; sleep 1.2; printf '\004'; sleep 1.5 ) \
  | perl -e 'alarm 25; exec @ARGV' script -q /dev/null env HERDR_PANE_ID=w2:p9 ZCODE_SESSION_DB_PATH="$T/missing.sqlite" HERDR_ZCODE_DESKTOP_BRIDGE="$REPO/test/fake-bridge.mjs" FAKE_REFUSE_MODE=plan node "$SCRIPT" serve --session sess_cc33 > "$T/pty.out" 2>&1
echo $? > "$T/pty.rc"
check "Ctrl+P then 3, a mode ZCode keeps: said as kept, with what it still is; no tick" "$(grep -F 'bridge set-mode ' "$LOG" | cut -d' ' -f5-) | $(plain "$T/pty.out" | grep -c '✗ ZCode did not switch to Plan mode; it is still Ask before changes') | $(plain "$T/pty.out" | grep -c '✓ Approval mode') | $(cat "$T/pty.rc" 2>/dev/null)" "{\"mode\":\"plan\"} | 1 | 0 | 0"
kill $RUNTIME 2>/dev/null; wait $RUNTIME 2>/dev/null
# a finished session (no ZCode process on it) and nobody typing: the input
# simply ends, and the tab's viewer goes after the idle time
echo '{"state":"idle","message":"","updatedAt":3}' > "$HERDR_ZCODE_DESKTOP_HOME/sessions/sess_cc33.json"
node -e 'const fs=require("fs");const f=process.argv[1];const m=JSON.parse(fs.readFileSync(f,"utf8"));delete m.sess_cc33.runtimePid;fs.writeFileSync(f,JSON.stringify(m))' "$HERDR_ZCODE_DESKTOP_HOME/sessions.json"
: > "$LOG"; rm -f "$T/pty.rc"
( for i in $(seq 1 120); do grep -q -F "report-agent w2:p9" "$LOG" 2>/dev/null && break; sleep 0.1; done; sleep 12 ) \
  | perl -e 'alarm 25; exec @ARGV' script -q /dev/null env HERDR_PANE_ID=w2:p9 ZCODE_SESSION_DB_PATH="$T/missing.sqlite" HERDR_ZCODE_DESKTOP_BRIDGE="$REPO/test/fake-bridge.mjs" HERDR_ZCODE_DESKTOP_IDLE_MS=1500 node "$SCRIPT" serve --session sess_cc33 > "$T/pty.out" 2>&1
echo $? > "$T/pty.rc"
check "asked for (HERDR_ZCODE_DESKTOP_IDLE_MS): a tab of a finished session that nobody types in gives its process up, and says how to come back" "$(cat "$T/pty.rc" 2>/dev/null) | $(plain "$T/pty.out" | grep -c 'idle for 0 minutes; .herdr-zcode-desktop --resume cc33. to talk again') | $(count 'release-agent w2:p9') $(count 'pane close w2:p9') | $(mapget sess_cc33)" "0 | 1 | 1 0 | {\"pane\":\"w2:p9\",\"dismissed\":false,\"runtimePid\":false}"

# by default a tab never goes back to a shell on its own: four seconds of
# nobody typing (longer than the idle time above) and it is still there
: > "$LOG"; rm -f "$T/pty.rc"
( for i in $(seq 1 120); do grep -q -F "report-agent w2:p9" "$LOG" 2>/dev/null && break; sleep 0.1; done; sleep 4; count 'release-agent w2:p9' > "$T/still"; printf '\004'; sleep 1.5 ) \
  | perl -e 'alarm 25; exec @ARGV' script -q /dev/null env HERDR_PANE_ID=w2:p9 ZCODE_SESSION_DB_PATH="$T/missing.sqlite" HERDR_ZCODE_DESKTOP_BRIDGE="$REPO/test/fake-bridge.mjs" node "$SCRIPT" serve --session sess_cc33 > "$T/pty.out" 2>&1
echo $? > "$T/pty.rc"
check "by default a tab of a finished session stays a terminal: still there after 4 s without input; Ctrl+D is what leaves it" "$(cat "$T/still" 2>/dev/null) | $(cat "$T/pty.rc" 2>/dev/null) $(count 'release-agent w2:p9') | $(plain "$T/pty.out" | grep -c 'left the session') $(plain "$T/pty.out" | grep -c 'idle for')" "0 | 0 1 | 1 0"

# a failed turn on the input line; there is nothing to stop, so Ctrl+C leaves
: > "$LOG"; rm -f "$T/pty.rc"
( for i in $(seq 1 150); do grep -q -F "bridge status" "$LOG" 2>/dev/null && break; sleep 0.1; done; sleep 2.6; printf '\003'; sleep 1.5 ) \
  | perl -e 'alarm 25; exec @ARGV' script -q /dev/null env HERDR_PANE_ID="$PG" HERDR_ZCODE_DESKTOP_BRIDGE="$REPO/test/fake-bridge.mjs" FAKE_STATUS=error HERDR_ZCODE_DESKTOP_EARLY_MS=500 node "$SCRIPT" serve --session sess_gg77 > "$T/pty.out" 2>&1
echo $? > "$T/pty.rc"
check "a failed turn on the input line; nothing to stop, so Ctrl+C leaves, exit 0" "$(plain "$T/pty.out" | grep -q -E '● error the last turn failed in ZCode; nothing is running ›' && echo shown) | $(grep -c -F 'bridge stop' "$LOG") $(cat "$T/pty.rc" 2>/dev/null) $(plain "$T/pty.out" | grep -c 'left the session')" "shown | 0 0 1"

echo "== serve: misuse"
check "no pane id: usage, exit 2" "$(HERDR_PANE_ID= node "$SCRIPT" serve --session sess_zz 2>&1 | head -1; echo "rc=${PIPESTATUS[0]}")" "usage: herdr-zcode-desktop serve --session <sess_id>   (inside a Herdr pane)
rc=2"
check "unknown session: says so, reports nothing" "$(HERDR_PANE_ID=w1:p1 node "$SCRIPT" serve --session sess_nope 2>&1 | head -1; echo "rc=$?")" "herdr-zcode-desktop: no projection is registered for sess_nope
rc=0"

echo "== install / uninstall: the hook, and a command to type"
S="$T/setting.json"
printf '%s' '{"plugins":{"x":1},"hooks":{"enabled":false,"events":{"Stop":[{"hooks":[{"type":"process","command":"other","args":["y"]}]}]}}}' > "$S"
summ() { node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const e=s.hooks.events;const own=g=>g.hooks.filter(h=>h.args.includes(process.argv[2])).length;console.log(Object.entries(e).map(([k,v])=>k+"="+v.reduce((n,g)=>n+own(g),0)+"/"+v.reduce((n,g)=>n+g.hooks.length,0)).sort().join(" ")+" enabled="+s.hooks.enabled+" plugins="+JSON.stringify(s.plugins)+" timeout="+(e.Stop.at(-1).hooks[0].timeoutMs||"-"))' "$S" "$SCRIPT"; }
cp "$S" "$T/setting.bak"
node "$SCRIPT" install > "$T/install.out" 2> "$T/err.out"; rc=$?
check "disabled foreign hooks: install refuses rather than enabling them" "$rc | $(grep -c 'would also enable 1 existing hook' "$T/err.out") | $(cmp -s "$S" "$T/setting.bak" && echo same || echo CHANGED)" "1 | 1 | same"
node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));s.hooks.enabled=true;fs.writeFileSync(process.argv[1],JSON.stringify(s))' "$S"
node "$SCRIPT" install > "$T/install.out"
check "exit 0" "$?" "0"
check "one registration per event, the foreign hook kept, hooks enabled, other keys intact" "$(summ)" "PermissionRequest=1/1 PostToolUse=1/1 PostToolUseFailure=1/1 PreToolUse=1/1 SessionStart=1/1 Stop=1/2 UserPromptSubmit=1/1 enabled=true plugins={\"x\":1} timeout=3000"
check "registrations use the explicit hook subcommand" "$(node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));const h=Object.values(s.hooks.events).flatMap(g=>g.flatMap(x=>x.hooks)).filter(x=>x.args.includes(process.argv[2]));console.log(h.length+" "+h.every(x=>x.args.at(-1)==="hook"))' "$S" "$SCRIPT")" "7 true"
first="$(summ)"; node "$SCRIPT" install > /dev/null
check "installing again changes nothing" "$(summ)" "$first"
check "names a node outside a versioned install directory" "$(sed -n 3p "$T/install.out")" "herdr-zcode-desktop: node $(node -e 'const r=require("fs").realpathSync(process.execPath);for(const d of (process.env.PATH||"").split(":").concat(["/opt/homebrew/bin","/usr/local/bin",process.env.HOME+"/.local/bin"])){try{if(require("fs").realpathSync(d+"/node")===r){console.log(d+"/node");process.exit()}}catch{}}console.log(r)')"
check "a link on PATH, named after the tool" "$(sed -n 4p "$T/install.out") | $(readlink "$BIN/herdr-zcode-desktop")" "herdr-zcode-desktop: command $BIN/herdr-zcode-desktop (run in a project folder; --resume, new, list, doctor) | $SCRIPT"
check "the link runs the tool" "$("$BIN/herdr-zcode-desktop" list --limit 1 > /dev/null 2>&1 && echo runs)" "runs"
: > "$LOG"
node "$SCRIPT" doctor > "$T/doctor.out" 2>&1 || true
check "doctor: node, herdr, database, hooks, command" "$(plain "$T/doctor.out" | grep -c -E '^  ok    (node|herdr|session database|hooks|command) ')" "5"
# doctor's lines on ZCode Desktop, the bridge and the session check, with runs of spaces collapsed
doctorlines() { grep -E '^  (ok|fail|note) {2,}(ZCode Desktop|control|session) {2,}' "$1" | sed -E 's/ +/ /g'; }
check "doctor: ZCode Desktop not running is the bridge's to say, and a note, not a failure" "$(doctorlines "$T/doctor.out" | tr '\n' '|') | $(grep -F 'bridge reach' "$LOG" | cut -d' ' -f2-3)" " note ZCode Desktop not running — send, stop and new need it| | reach -"
: > "$LOG"
FAKE_DESKTOP=1 node "$SCRIPT" doctor > "$T/doctor.out" 2>&1; echo "rc=$?" > "$T/doctor.rc"
check "doctor with ZCode Desktop: its version, and that it still offers every call a tab makes" "$(doctorlines "$T/doctor.out" | tr '\n' '|') | $(cat "$T/doctor.rc") | $(grep -F 'bridge reach' "$LOG" | cut -d' ' -f2-)" " ok ZCode Desktop 4.2.4, running| ok control all 7 calls a tab makes; 5 session(s) of $T/proj listed| note session not checked: herdr-zcode-desktop doctor <id> also reads one session's models and approval modes (ZCode resumes it)| | rc=0 | reach - $T/proj {}"
FAKE_DESKTOP=1 FAKE_METHODS_MISSING=setMode,resumeTask node "$SCRIPT" doctor > "$T/doctor.out" 2>&1; echo "rc=$?" > "$T/doctor.rc"
check "doctor: a method ZCode no longer offers fails, named, exit 1" "$(doctorlines "$T/doctor.out" | grep -E '^ fail ') | $(cat "$T/doctor.rc")" " fail control 4.2.4: ZCode no longer offers resumeTask, setMode; this tool needs an update | rc=1"
FAKE_DESKTOP=1 FAKE_VERSION=4.3.0 node "$SCRIPT" doctor > "$T/doctor.out" 2>&1; echo "rc=$?" > "$T/doctor.rc"
check "doctor: a ZCode newer than this release was checked with is a note, not a failure" "$(doctorlines "$T/doctor.out" | grep -F ' is newer than ') | $(cat "$T/doctor.rc")" " note ZCode Desktop 4.3.0 is newer than 4.2.4, the newest version this release was checked with | rc=0"
FAKE_DESKTOP=1 FAKE_BRIDGE=down node "$SCRIPT" doctor > "$T/doctor.out" 2>&1; echo "rc=$?" > "$T/doctor.rc"
check "doctor: a Desktop the bridge cannot reach fails, with ZCode's reason" "$(doctorlines "$T/doctor.out" | tr '\n' '|') | $(cat "$T/doctor.rc")" " fail control cannot reach ZCode Desktop: ZCode renderer service provider is unavailable| | rc=1"
: > "$LOG"
FAKE_DESKTOP=1 node "$SCRIPT" doctor aa11 > "$T/doctor.out" 2>&1; echo "rc=$?" > "$T/doctor.rc"
check "doctor <id>: reads that session's models and approval modes, as the pickers do" "$(doctorlines "$T/doctor.out" | tr '\n' '|') | $(cat "$T/doctor.rc") | $(grep -F 'bridge config' "$LOG" | cut -d' ' -f2-)" " ok ZCode Desktop 4.2.4, running| ok control all 7 calls a tab makes; 5 session(s) of $T/proj listed| ok session sess_aa11: 2 model(s); approval mode Ask before changes| | rc=0 | config sess_aa11 $T/proj {}"
node "$SCRIPT" uninstall > "$T/uninstall.out"
check "uninstall removes only ours, and the link" "$(summ) | $(sed -E 's/ from .*//; s/herdr-zcode-desktop: //' "$T/uninstall.out" | paste -sd '|' -) | $(ls "$BIN" | tr '\n' ' ')" "PermissionRequest=0/0 PostToolUse=0/0 PostToolUseFailure=0/0 PreToolUse=0/0 SessionStart=0/0 Stop=0/1 UserPromptSubmit=0/0 enabled=true plugins={\"x\":1} timeout=- | removed 7 registration(s)|command removed ($BIN/herdr-zcode-desktop) | "
printf '%s' '{"hooks":{"enabled":false}}' > "$S"
node "$SCRIPT" install > /dev/null
check "with no foreign hooks, the installer may enable them" "$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).hooks.enabled' "$S")" "true"
node "$SCRIPT" uninstall > "$T/uninstall.out"
check "uninstall restores a switch the installer turned on" "$(node -p 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).hooks.enabled' "$S") | $(grep -c 'hooks.enabled restored to false' "$T/uninstall.out")" "false | 1"
printf '%s' '{"hooks":{"enabled":false}}' > "$S"
node "$SCRIPT" install > /dev/null
node -e 'const fs=require("fs");const s=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));s.hooks.events.Stop.push({hooks:[{type:"process",command:"other",args:["y"]}]});fs.writeFileSync(process.argv[1],JSON.stringify(s))' "$S"
node "$SCRIPT" uninstall > /dev/null
check "a hook added later is never disabled by uninstall" "$(node -p 'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));s.hooks.enabled+" "+s.hooks.events.Stop.length' "$S")" "true 1"
printf '%s' '{"hooks": broken' > "$S"; cp "$S" "$T/setting.bak"
node "$SCRIPT" install 2> "$T/err.out"; rc=$?
check "an unparsable settings file is refused and left alone" "$rc | $(grep -c 'fix it first, nothing was changed' "$T/err.out") | $(cmp -s "$S" "$T/setting.bak" && echo same || echo CHANGED)" "1 | 1 | same"
rm -f "$S"; node "$SCRIPT" install > /dev/null
check "a missing settings file is created" "$([ -f "$S" ] && echo created)" "created"
node --check "$SCRIPT" 2>/dev/null && check "script parses" ok ok || check "script parses" error ok

kill $OPEN 2>/dev/null
echo; echo "passed=$pass failed=$fail"
[ "$fail" -eq 0 ]

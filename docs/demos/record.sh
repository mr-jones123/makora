#!/usr/bin/env bash
# Records the GIFs in docs/demos/: each demo drives the real makora TUI on a real model (DeepSeek V4.1 Flash, with a
# copy of ~/.makora/auth.json in a throwaway home) in tmux at 100x28, saves its colored screen every half second, and
# has vhs replay those screens with docs/demos/play.sh into docs/demos/<demo>.gif. A real model words things its own
# way, so each wait is for what the screen shows, not a fixed time; a take that goes wrong is recorded again. Needs
# tmux, vhs, node, uv (or Python 3.11+) and a DeepSeek login in ~/.makora/auth.json.
#
#   docs/demos/record.sh            every demo
#   docs/demos/record.sh jobs aside  only these
set -euo pipefail

DEMOS=$(cd "$(dirname "$0")" && pwd)
APP=$(cd "$DEMOS/../../apps/makora" && pwd)
# A short fixed folder, so the bars show `/tmp/makora-demo/app` rather than a long temp path.
MODEL=${MODEL:-deepseek/deepseek-flash}
work=/tmp/makora-demo
rm -rf "$work"
mkdir -p "$work"
# The throwaway home holds a copy of the login: it goes, whatever happens.
trap 'tmux kill-session -t "$session" 2>/dev/null || true; [[ -z "$capturer" ]] || kill "$capturer" 2>/dev/null || true; rm -f "$work/home/auth.json"' EXIT
session=""
capturer=""

# Wait until the screen shows `$1` (an extended regex), at most `$2` seconds (default 30).
wait_for() {
	local deadline=$((SECONDS + ${2:-30}))
	until tmux capture-pane -t "$session" -p | grep -Eq "$1"; do
		if ((SECONDS > deadline)); then
			echo "record.sh: timed out waiting for /$1/; the screen was:" >&2
			tmux capture-pane -t "$session" -p >&2
			exit 1
		fi
		sleep 0.2
	done
}

# Paste `$1` into the editor as one message and send it.
send() {
	printf '%s' "$1" >"$work/message"
	tmux load-buffer -b demo "$work/message"
	tmux paste-buffer -p -b demo -t "$session"
	sleep 0.4
	tmux send-keys -t "$session" Enter
	[[ -n "$capturer" ]] || capture "$frames"
}

# Open makora in a fresh repository and home, with `$1` as settings.json, and start saving frames into `$2`.
start() {
	local frames=$2
	# The Python environment under home/python is kept between demos, so a first cell does not build it again.
	rm -rf "$work/app" "$frames"
	find "$work/home" -mindepth 1 -maxdepth 1 ! -name python -exec rm -rf {} + 2>/dev/null || true
	mkdir -p "$work/app" "$work/home" "$frames"
	printf '%s\n' "$1" >"$work/home/settings.json"
	cp "${MAKORA_HOME:-$HOME/.makora}/auth.json" "$work/home/auth.json"
	printf 'print("hello")\n' >"$work/app/app.py"
	git -C "$work/app" init -q -b main
	git -C "$work/app" add app.py
	git -C "$work/app" -c user.name=demo -c user.email=demo@localhost commit -qm init
	session="makora-demo-$$"
	tmux kill-session -t "$session" 2>/dev/null || true
	tmux new-session -d -s "$session" -x 100 -y 28 -c "$work/app"
	tmux send-keys -t "$session" "clear; MAKORA_HOME='$work/home' node --import '$APP/src/source.ts' '$APP/src/main.ts' --model $MODEL" Enter
	wait_for "auto-compact on" 60
	sleep 1.5
}

# Start saving frames into `$1`, from now on: called once the first input is on its way, so the splash is left out.
capture() {
	local frames=$1
	(
		n=0
		while :; do
			tmux capture-pane -e -t "$session" -p >"$frames/$(printf %04d $n).ansi" 2>/dev/null || exit 0
			n=$((n + 1))
			sleep 0.5
		done
	) &
	capturer=$!
}

# Stop saving frames, close makora, and turn the frames into docs/demos/$1.gif.
finish() {
	local name=$1 frames=$2
	sleep 2
	kill "$capturer" 2>/dev/null || true
	wait "$capturer" 2>/dev/null || true
	capturer=""
	tmux kill-session -t "$session" 2>/dev/null || true
	cat >"$work/$name.tape" <<TAPE
Output "$DEMOS/$name.gif"
Set Shell "bash"
Set FontSize 15
Set Width 1180
Set Height 640
Set Padding 16
Set Theme "TokyoNight"
Hide
Type "'$DEMOS/play.sh' '$frames'"
Enter
Show
Sleep $(($(ls "$frames" | wc -l) / 2 + 1))s
TAPE
	vhs "$work/$name.tape" >/dev/null
	echo "recorded docs/demos/$name.gif"
}

# Wait for the model's turn to end: the dock shows a running turn, then none.
turn() {
	wait_for "◆ [1-9] running" 30
	wait_for "◆ 0 running" "${1:-180}"
}

# Settings every demo shares: no playbook rows before a message, so the transcript shows only the feature.
BASE='"skills": {"playbooks": false}'

# Two background jobs, each in its own color in the jobs panel, then their finished rows in the same colors.
demo_jobs() {
	local frames=$work/frames-jobs
	start "{$BASE}" "$frames"
	send $'Run exactly this as one python cell, then reply in one short sentence and end your turn.\n```python\nb = await bash("for i in 1 2 3; do echo building $i; sleep 3; done", yield_after=1)\nt = await bash("for i in 1 2 3 4; do echo test $i passed; sleep 3; done", yield_after=1)\nprint(b.job.id, t.job.id)\n```'
	wait_for "2 jobs" 120
	turn
	wait_for "↩ job job-[0-9a-f]+ .*done" 60
	sleep 4
	turn 120
	finish jobs "$frames"
}

# A cell outlives its 3 s detach delay and runs on; the next cell runs in the side kernel; the first one's end merges
# the side kernel's variables back.
demo_detach() {
	local frames=$work/frames-detach
	start "{$BASE, \"detachAfterSeconds\": 3}" "$frames"
	send $'Run exactly this as one python cell, then reply in one short sentence and end your turn.\n```python\nimport asyncio\nprint("training...")\nawait asyncio.sleep(15)\nmodel = "trained"\nprint("done")\n```'
	# The jobs panel lists the detached cell: `<spinner> cell 1 · 0s · import asyncio`.
	wait_for "cell [0-9]+ · [0-9]+s · " 120
	turn
	send $'Run exactly this as one python cell, then reply in one short sentence and end your turn.\n```python\nnotes = "written while cell 1 trains"\nprint(notes)\n```'
	wait_for "side kernel" 120
	wait_for "↩ cell [0-9]+ .*ok" 60
	turn 120
	finish detach "$frames"
}

# /btw opens a read-only aside; a question there; Ctrl+T sends its answer to the main conversation.
demo_aside() {
	local frames=$work/frames-aside
	start "{$BASE}" "$frames"
	tmux send-keys -t "$session" "/btw" Enter
	capture "$frames"
	wait_for "send to main"
	sleep 1
	send "What does app.py print? Read it and answer in one short sentence."
	turn
	sleep 2
	tmux send-keys -t "$session" C-t
	wait_for "Queued as a follow-up" 30
	turn 120
	finish aside "$frames"
}

# A cell waits on a long job; a message from the user ends the wait at once, and the job runs on.
demo_steer() {
	local frames=$work/frames-steer
	start "{$BASE}" "$frames"
	send $'Run exactly this as one python cell, then reply in one short sentence and end your turn.\n```python\nr = await bash("sleep 40; echo deployed", yield_after=1)\nresult = await r.job.result()\n```'
	wait_for "1 job" 120
	sleep 4
	send "Stop waiting. What is the status? One sentence."
	turn 120
	finish steer "$frames"
}

# Two review subagents start; Ctrl+A opens the agents dashboard on them.
demo_agents() {
	local frames=$work/frames-agents
	start "{$BASE}" "$frames"
	send $'Run exactly this as one python cell, then reply in one short sentence and end your turn.\n```python\nawait spawn("style", "Say in one sentence whether app.py has style issues.", mode="review")\nawait spawn("tests", "Say in one sentence whether app.py needs tests.", mode="review")\n```'
	# The dashboard is opened while the children still run: the dock counts them, so the turn's end is not waited for.
	wait_for "✓ python · cell 1" 120
	sleep 3
	tmux send-keys -t "$session" C-a
	wait_for "style" 10
	sleep 10
	tmux send-keys -t "$session" Escape
	sleep 2
	finish agents "$frames"
}

# The model edits a file; Ctrl+G opens the diff of the change.
demo_diff() {
	local frames=$work/frames-diff
	start "{$BASE}" "$frames"
	send $'Run exactly this as one python cell, then reply in one short sentence and end your turn.\n```python\nawait write("app.py", "# Greets whoever runs it.\\nprint(\\"hello, makora\\")\\n")\n```'
	turn
	sleep 1
	tmux send-keys -t "$session" C-g
	wait_for "app.py" 10
	sleep 3
	tmux send-keys -t "$session" Right
	sleep 5
	tmux send-keys -t "$session" Escape
	sleep 2
	finish diff "$frames"
}

for demo in "${@:-jobs detach aside steer agents diff}"; do
	for name in $demo; do "demo_$name"; done
done

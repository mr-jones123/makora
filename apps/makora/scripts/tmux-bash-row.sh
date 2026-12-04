#!/usr/bin/env bash
# Drives makora's TUI in tmux (140x40, fake model, a temp repository and home) through one cell that reads a file and
# then runs a 6-second bash(): while it sleeps, the expanded cell must list the bash call as a running nested row, and
# once the cell ends as done. bash() runs as a job, not a nested Durable call, so the row comes from the cell's running
# details. Screens go to /tmp/makora-bash-row/; exits non-zero, with the screen it saw, when a wait times out.
#
#   apps/makora/scripts/tmux-bash-row.sh
set -euo pipefail

OUT=/tmp/makora-bash-row
APP=$(cd "$(dirname "$0")/.." && pwd)
WORK=$(mktemp -d "${TMPDIR:-/tmp}/makora-bash-row-run.XXXXXX")
SESSION="makora-bash-row-$$"

rm -rf "$OUT"
mkdir -p "$OUT" "$WORK/home" "$WORK/repo"
cd "$WORK/repo"
printf '# demo\n' >README.md
git init -q -b main
git add README.md
git -c user.name=demo -c user.email=demo@localhost commit -qm init

tmux new-session -d -s "$SESSION" -x 140 -y 40 -c "$WORK/repo" \
	"MAKORA_HOME='$WORK/home' node '$APP/bin/makora.mjs' --fake; sleep 30"
trap 'tmux kill-session -t "$SESSION" 2>/dev/null || true; rm -rf "$WORK"' EXIT

# Wait until the screen shows `pattern` (a grep -E regex), then capture it as `name`.
wait_for() {
	local pattern=$1 name=$2 timeout=$3
	local deadline=$((SECONDS + timeout))
	until tmux capture-pane -t "$SESSION" -p | grep -Eq -- "$pattern"; do
		if ((SECONDS > deadline)); then
			tmux capture-pane -t "$SESSION" -p >"$OUT/timeout-$name.txt"
			echo "timed out after ${timeout}s waiting for $name (/$pattern/); screen in $OUT/timeout-$name.txt" >&2
			exit 1
		fi
		sleep 0.2
	done
	tmux capture-pane -t "$SESSION" -p >"$OUT/$name.txt"
	echo "captured $name"
}

wait_for "ctrl\+a agents" 01-startup 30
printf '```python\nprint((await read("README.md"))[:6])\nr = await bash("sleep 6; echo slept")\nprint(r.output)\n```' \
	>"$WORK/prompt.txt"
tmux load-buffer -b prompt "$WORK/prompt.txt"
tmux paste-buffer -p -b prompt -t "$SESSION"
sleep 0.5
tmux send-keys -t "$SESSION" Enter
wait_for "Running cell 1" 02-running 30
tmux send-keys -t "$SESSION" C-o
wait_for "↳ [^ ]+ bash · sleep 6; echo slept" 03-bash-running 10
wait_for "↳ ✓ bash · sleep 6; echo slept" 04-bash-done 30
tmux send-keys -t "$SESSION" C-d
echo "screens in $OUT"

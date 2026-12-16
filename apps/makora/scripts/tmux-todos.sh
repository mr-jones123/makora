#!/usr/bin/env bash
# Drives makora's todo list in tmux (fake model, a temp home and folder): a pasted cell sets three items, closes t1 and
# starts t2; the dock shows `todos 1/3 · t2 ...`, ctrl+t opens the panel with each item's "done when", and ctrl+t closes
# it. Screens go to /tmp/makora-todos/ as text. Exits non-zero, with the screen it saw, when a wait times out.
#
#   apps/makora/scripts/tmux-todos.sh
set -euo pipefail
APP=$(cd "$(dirname "$0")/.." && pwd)
OUT=/tmp/makora-todos
rm -rf "${OUT:?}"
mkdir -p "$OUT"
work=$(mktemp -d /tmp/makora-todos-run.XXXXXX); mkdir -p $work/home $work/repo
s=makora-todos-$$
tmux new-session -d -s $s -x 120 -y 40 -c $work/repo "MAKORA_HOME='$work/home' node '$APP/bin/makora.mjs' --fake; sleep 30"
trap 'tmux kill-session -t $s 2>/dev/null || true' EXIT
screen() { tmux capture-pane -t $s -p; }
wait_for() { local d=$((SECONDS+${3:-30})); until screen | grep -Eq -- "$1"; do ((SECONDS<=d)) || { screen > $OUT/failed.txt; echo "timeout $2"; exit 1; }; sleep 0.2; done; screen > $OUT/$2.txt; echo "captured $2"; }
wait_for "agents" 01-start
printf '```python\nawait todos.set([{"text": "parse the flag", "done_when": "flags test passes"}, {"text": "document it", "done_when": "docs name it"}, {"text": "release", "done_when": "the tag exists"}])\nawait todos.done("t1", "flags test: 4 passed")\nawait todos.start("t2")\n```' > $OUT/input.txt
tmux load-buffer -b todos $OUT/input.txt
tmux paste-buffer -p -b todos -t $s
sleep 0.5
tmux send-keys -t $s Enter
wait_for "todos 1/3 · t2 document" 02-dock 40
tmux send-keys -t $s C-t
wait_for "done when: docs name it" 03-panel-open
tmux send-keys -t $s C-t
sleep 1; screen > $OUT/04-panel-closed.txt
grep -q "done when" $OUT/04-panel-closed.txt && { echo "panel did not close"; exit 1; }
echo closed ok
tmux send-keys -t $s C-d

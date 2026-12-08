#!/usr/bin/env bash
# Replays the screens docs/demos/record.sh saved from makora: each frame in its colors, half a second apiece, so vhs
# records what makora showed.
#
#   docs/demos/play.sh <frames directory>
set -euo pipefail

printf '\033[?25l\033[2J'
for frame in "$1"/*.ansi; do
	printf '\033[H'
	# Each line clears its rest, so a shorter line leaves nothing of the one before it.
	sed $'s/$/\033[0m\033[K/' "$frame"
	sleep 0.5
done

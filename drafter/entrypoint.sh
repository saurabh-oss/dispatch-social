#!/bin/sh
# Persist /root/.claude.json across container rebuilds by storing it inside the
# claude-auth volume (/root/.claude/).  On startup:
#   - If the volume has a saved copy, restore it to /root/.claude.json
#   - Otherwise leave it absent (claude will prompt for login on first run)
# A background watcher copies any new/updated .claude.json into the volume.

VOLUME_COPY="/root/.claude/.claude.json"
LIVE_FILE="/root/.claude.json"

# Restore from volume if available
if [ -f "$VOLUME_COPY" ]; then
  cp "$VOLUME_COPY" "$LIVE_FILE"
fi

# Background watcher: sync live file into volume whenever it changes
(
  while true; do
    sleep 30
    if [ -f "$LIVE_FILE" ]; then
      if [ ! -f "$VOLUME_COPY" ] || [ "$LIVE_FILE" -nt "$VOLUME_COPY" ]; then
        cp "$LIVE_FILE" "$VOLUME_COPY"
      fi
    fi
  done
) &

exec node /app/server.js

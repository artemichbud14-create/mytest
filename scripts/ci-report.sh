#!/usr/bin/env bash
# Emit the tail of a CI log as a GitHub Checks annotation so the exact failure
# reason is readable via the Checks API even when raw log downloads are restricted.
LOG_FILE="${1:-}"
TITLE="${2:-Step failed}"
echo "::error::$TITLE"
if [ -n "$LOG_FILE" ] && [ -f "$LOG_FILE" ]; then
  ESCAPED=$(tail -n 50 "$LOG_FILE" | sed 's/%/%25/g' | tr -d '\r' | sed ':a;N;$!ba;s/\n/%0A/g')
  echo "::error::${ESCAPED:0:14000}"
fi

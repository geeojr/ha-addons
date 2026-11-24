#!/bin/sh
# Development: copy this add-on to a Home Assistant machine's local add-ons folder and rebuild it there.
#   ./deploy-local.sh root@homeassistant.local
set -e
HOST="${1:?usage: deploy-local.sh user@host}"
cd "$(dirname "$0")/.."
tar --exclude=node_modules --exclude=deploy-local.sh -czf - radio-monitor | ssh "$HOST" 'cd /local_apps && rm -rf radio-monitor && tar -xzf - && ha store reload >/dev/null 2>&1; ha apps rebuild local_radio_monitor 2>&1 | tail -1'

#!/bin/sh
# e7 launcher: runtime env (E7_WEB_URL / E7_UPDATE_REPO) overrides the baked-in defaults.
export E7_WEB_URL="${E7_WEB_URL:-https://e7.gg}"
exec /opt/e7-desktop/e7 "$@"

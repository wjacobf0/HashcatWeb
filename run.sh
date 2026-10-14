#!/usr/bin/env bash
# Launch HashcatWeb. Override PORT/HOST via env if needed.
cd "$(dirname "$0")"
export PORT="${PORT:-8899}"
exec node app/server.js

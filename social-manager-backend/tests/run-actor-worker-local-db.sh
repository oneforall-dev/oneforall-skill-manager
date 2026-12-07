#!/usr/bin/env bash
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$work/src"
cp "$root/package.json" "$work/"
cp -R "$root/migrations" "$work/"
cp "$root/src/actor-worker.mjs" "$work/src/"
cp "$root/tests/actor-worker-local-db.fixture.mjs" "$work/fixture.mjs"
# Load the same application and worker logic without starting the HTTP server or supply scheduler.
grep -q '^const port = Number(process.env.PORT' "$root/src/server-v3.js"
sed '/^const port = Number(process.env.PORT/,$d' "$root/src/server-v3.js" >"$work/src/isolated-server.js"
echo 'export { upsertClientProfile, createContent, openCreativeCouncil, startAutomaticOrchestration, getAutomaticRunSnapshot, startActorWorker, pool };' >>"$work/src/isolated-server.js"
cd "$work"
npm install --no-audit --no-fund --cache "${NPM_CONFIG_CACHE:-/tmp/ofa-pilot-npm-cache}" @electric-sql/pglite@0.6.1 @electric-sql/pglite-socket@0.3.1
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout fixture.key -out fixture.crt -subj /CN=localhost -addext 'subjectAltName=IP:127.0.0.1' 2>/dev/null
NODE_EXTRA_CA_CERTS="$work/fixture.crt" timeout 30 node fixture.mjs

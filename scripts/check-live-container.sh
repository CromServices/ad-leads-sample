#!/usr/bin/env bash
# Boot the production image with the live entry (fly.live.toml command).
# 1. With no settings it must refuse to start (fail-closed).
# 2. With throwaway settings in dry-run it must answer /health, refuse an
#    unsigned POST (401), a wrong signature (403) and a wrong verify token (403),
#    and accept a correctly signed POST (200).
set -euo pipefail
IMAGE="${1:-crom-ad-leads-sample:ci}"
NAME="crom-live-check-$$"
PORT="$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()')"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "$1" >&2; docker logs "$NAME" >&2 2>/dev/null || true; exit 1; }

out="$(docker run --rm --user node -e NODE_ENV=production "$IMAGE" node dist/src/live-server.js 2>&1 || true)"
grep -q "ad-leads-live will not start: missing settings" <<<"$out" || fail "live entry started without settings: $out"

SECRET="ci-app-secret-$$-$RANDOM"
SA_JSON="$(printf '{"client_email":"ci@crom-ci.invalid","private_key":"not-a-key"}' | base64 -w0)"
docker run -d --name "$NAME" --user node -p "${PORT}:3000" \
  -e NODE_ENV=production -e PORT=3000 -e LEADS_DRY_RUN=1 -e LEADS_DATA_DIR=/app/data \
  -e META_APP_SECRET="$SECRET" -e META_VERIFY_TOKEN=ci-verify -e META_PAGE_ACCESS_TOKEN=ci-page \
  -e LEADS_SHEET_ID=ci-sheet -e GOOGLE_SA_JSON="$SA_JSON" -e RESEND_API_KEY=ci-resend \
  -e LEADS_ALERT_TO=inbox@crom-ci.invalid -e LEADS_ALERT_FROM=leads@crom-ci.invalid \
  "$IMAGE" node dist/src/live-server.js >/dev/null

base="http://127.0.0.1:${PORT}"
for _ in $(seq 1 50); do curl -fsS "$base/health" >/dev/null 2>&1 && break; sleep 0.2; done
[ "$(curl -s -o /dev/null -w '%{http_code}' "$base/health")" = 200 ] || fail "live /health not 200"

body='{"object":"page","entry":[{"id":"1","time":1,"changes":[{"field":"leadgen","value":{"leadgen_id":"123","page_id":"1","form_id":"2"}}]}]}'
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
[ "$(code -X POST -H 'content-type: application/json' --data "$body" "$base/leadgen")" = 401 ] || fail "unsigned POST not 401"
[ "$(code -X POST -H 'content-type: application/json' -H "x-hub-signature-256: sha256=$(printf '%s' "$body" | openssl dgst -sha256 -hmac wrong -hex | awk '{print $NF}')" --data "$body" "$base/leadgen")" = 403 ] || fail "wrong signature not 403"
[ "$(code "$base/leadgen?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1")" = 403 ] || fail "wrong verify token not 403"
[ "$(code "$base/leadgen?hub.mode=subscribe&hub.verify_token=ci-verify&hub.challenge=42")" = 200 ] || fail "verify handshake not 200"
sig="$(printf '%s' "$body" | openssl dgst -sha256 -hmac "$SECRET" -hex | awk '{print $NF}')"
[ "$(code -X POST -H 'content-type: application/json' -H "x-hub-signature-256: sha256=$sig" --data "$body" "$base/leadgen")" = 200 ] || fail "signed POST not 200"
logs="$(docker logs "$NAME" 2>&1)"
grep -q '"event":"rejected","reason":"no_signature"' <<<"$logs" || fail "unsigned POST was not logged"
if grep -q "$SECRET" <<<"$logs"; then fail "app secret appeared in logs"; fi
echo "live entry: refuses to start unconfigured; 401/403 on bad senders; 200 on signed POST"

# Ad leads, live

The real version of `features/ad-leads`: Facebook Lead Ads into a Google Sheet, with an email alert to the Crom inbox. It runs as its own Fly app (`fly.live.toml`, entry `src/live-server.ts`). The public sample (`src/server.ts`, `fly.toml`, GitHub Pages in `docs/`) does not import anything from here and is unchanged.

## Flow

1. `GET /leadgen` answers Meta's verify handshake when `hub.verify_token` equals `META_VERIFY_TOKEN`. Wrong token: 403.
2. `POST /leadgen` must carry `X-Hub-Signature-256: sha256=<HMAC-SHA256 of the raw body, keyed with META_APP_SECRET>`. No signature: 401. Wrong signature, or a bare hex value: 403. Each refusal is one `rejected` line in the event log with caller IP and user agent. Nothing is queued.
3. Each `leadgen` change is queued (one at a time, in order). The lead is read from `GET https://graph.facebook.com/{META_GRAPH_VERSION}/{leadgen_id}?fields=field_data,created_time,ad_id,ad_name,campaign_name,form_id,is_organic,platform` with the page token in an `Authorization` header plus `appsecret_proof`. The form name comes from `GET /{form_id}?fields=name` (cached).
4. Dedupe, before any write:
   - the same `leadgen_id` again is dropped (`duplicate_lead_id`);
   - a new `leadgen_id` with the same email + phone + form inside `LEADS_DEDUPE_WINDOW_HOURS` (default 24) is dropped (`duplicate_person`). Leads with neither email nor phone are never merged.
5. One row is appended to the sheet tab (RAW, never parsed as formulas; cells starting `= + - @` get a leading `'`). Columns: Date (AWST), Person, Phone, Email, What they want, Source, Lead ID, Form ID, Ad ID, Received (UTC).
6. One email goes to `LEADS_ALERT_TO` (one address only) through Resend, with `Idempotency-Key: fb-lead-<leadgen_id>`, so a retry is still one email.

Retries: a Graph or Sheets outage (network, 5xx, 429) is retried after 30 s, 2 min, 10 min, 30 min, 2 h. A lead that still fails stays in `pending` and is tried again on the next start. A failed alert is retried the same way; the row is already in.

State: `LEADS_DATA_DIR/live-state.json` (seen ids, fingerprints, pending, alerts not yet sent), mode 600. On start the state is rebuilt from the sheet's Lead ID column, so a host with no volume still never writes a lead twice. Events: `LEADS_DATA_DIR/live-events.jsonl` (ids, outcomes and timings only; no answers, secrets redacted).

`GET /health` is `{"ok":true}`. `GET /status` returns counters only with `Authorization: Bearer $LEADS_ADMIN_TOKEN` and is 404 otherwise.

## Settings

Required (the process refuses to start and names what is missing, never the values):

| Name | What |
|---|---|
| `META_APP_SECRET` | Meta app secret (App settings > Basic) |
| `META_VERIFY_TOKEN` | Any long random string; the same value goes in the Webhooks product |
| `META_PAGE_ACCESS_TOKEN` | Long-lived Page token with `leads_retrieval`, `pages_manage_metadata`, `pages_show_list`, `pages_read_engagement` |
| `LEADS_SHEET_ID` | Spreadsheet id |
| `GOOGLE_SA_JSON` | Service account key JSON, raw or base64; the sheet is shared to its `client_email` as Editor |
| `RESEND_API_KEY` | Resend key, sending access, limited to the sending domain |
| `LEADS_ALERT_TO` | The one Crom inbox that gets alerts |
| `LEADS_ALERT_FROM` | e.g. `Crom Services Leads <leads@book.cromservices.com.au>` (verified Resend domain) |

Optional: `META_PAGE_IDS` (comma list; leads for other pages are ignored), `META_GRAPH_VERSION` (default `v27.0`), `LEADS_SHEET_TAB` (default `Leads`), `LEADS_DEDUPE_WINDOW_HOURS` (24), `LEADS_DATA_DIR` (`data`), `LEADS_ADMIN_TOKEN`, `LEADS_DRY_RUN=1` (logs instead of writing the row or sending the email; use a throwaway `LEADS_DATA_DIR`, because ids it sees are remembered).

## Run and test

```bash
npm test                         # all features, includes test/ here
LEADS_DRY_RUN=1 ... npm run live # local, needs the settings above
bash scripts/check-live-container.sh crom-ad-leads-sample:ci   # after docker build
```

Tests here: sender check (401/403/200, verify handshake), dedupe (same id, same person in and out of the window, restart, rebuild from the sheet, retries), row mapping, Graph/Sheets/Resend request shapes, config fail-closed.

## In this folder

| File | Purpose |
|---|---|
| `app.ts` | Routes: verify, signed intake, health, status |
| `pipeline.ts` | Queue, dedupe, write, alert, retries |
| `graph.ts` | Graph lead and form lookups |
| `sheets.ts` | Service-account token and Sheets append/read |
| `alert.ts` | Resend alert to the one inbox |
| `row.ts` | Lead to sheet row, fingerprint |
| `state.ts` | State file and event log |
| `config.ts`, `index.ts` | Settings and wiring |

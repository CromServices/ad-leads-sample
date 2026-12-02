import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, createVerify } from "node:crypto";
import { createResendAlert } from "../alert.ts";
import { ConfigError, loadConfig, secretValues } from "../config.ts";
import { appSecretProof, createGraphClient } from "../graph.ts";
import { leadToRow } from "../row.ts";
import { createSheetWriter, serviceAccountAssertion } from "../sheets.ts";
import { lead } from "./helpers.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const SA = {
  client_email: "writer@crom-test.iam.gserviceaccount.com",
  private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
};

type Call = { url: string; init?: RequestInit };
function recorder(responses: ((c: Call) => Response)[]) {
  const calls: Call[] = [];
  const fn = async (url: string, init?: RequestInit) => {
    const call = { url, init };
    calls.push(call);
    const next = responses.shift();
    if (!next) throw new Error("unexpected call");
    return next(call);
  };
  return { fn, calls };
}
const json = (status: number, body: unknown) => () =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("graph client", () => {
  it("asks for the lead fields with appsecret_proof and a bearer token", async () => {
    const r = recorder([json(200, lead("501")), json(200, { name: "Form A", id: "900100" })]);
    const g = createGraphClient({ version: "v27.0", accessToken: "page-token-x", appSecret: "app-secret-y", fetch: r.fn });
    const got = await g.fetchLead("501");
    assert.equal(got.id, "501");
    const url = new URL(r.calls[0]!.url);
    assert.equal(url.pathname, "/v27.0/501");
    assert.match(url.searchParams.get("fields") ?? "", /field_data/);
    assert.match(url.searchParams.get("fields") ?? "", /created_time/);
    assert.equal(url.searchParams.get("appsecret_proof"), appSecretProof("app-secret-y", "page-token-x"));
    assert.equal(url.searchParams.has("access_token"), false, "token goes in a header, not the URL");
    assert.equal((r.calls[0]!.init!.headers as Record<string, string>).authorization, "Bearer page-token-x");
    assert.equal(await g.formName("900100"), "Form A");
    assert.equal(await g.formName("900100"), "Form A", "cached");
    assert.equal(r.calls.length, 2);
  });

  it("falls back to the core fields when ad fields are not allowed", async () => {
    const r = recorder([json(400, { error: { code: 200 } }), json(200, lead("502"))]);
    const g = createGraphClient({ version: "v27.0", accessToken: "t", appSecret: "s", fetch: r.fn });
    assert.equal((await g.fetchLead("502")).id, "502");
    assert.equal(new URL(r.calls[1]!.url).searchParams.get("fields"), "field_data,created_time,ad_id,form_id");
  });

  it("refuses a non-numeric id without calling Facebook", async () => {
    const r = recorder([]);
    const g = createGraphClient({ version: "v27.0", accessToken: "t", appSecret: "s", fetch: r.fn });
    await assert.rejects(g.fetchLead("../me"));
    assert.equal(r.calls.length, 0);
  });

  it("marks 5xx as retryable and 400 as not", async () => {
    const r = recorder([json(500, { error: { code: 2 } }), json(400, { error: { code: 190 } })]);
    const g = createGraphClient({ version: "v27.0", accessToken: "t", appSecret: "s", fetch: r.fn });
    await assert.rejects(g.fetchLead("1"), (e: { retryable: boolean }) => e.retryable === true);
    await assert.rejects(g.fetchLead("2"), (e: { retryable: boolean }) => e.retryable === false);
  });
});

describe("sheet writer", () => {
  it("signs a service-account assertion that verifies with the public key", () => {
    const jwt = serviceAccountAssertion(SA, 1_800_000_000);
    const [h, p, s] = jwt.split(".");
    const ok = createVerify("RSA-SHA256").update(`${h}.${p}`).verify(publicKey, Buffer.from(s!, "base64url"));
    assert.equal(ok, true);
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    assert.equal(claims.scope, "https://www.googleapis.com/auth/spreadsheets");
    assert.equal(claims.iss, SA.client_email);
  });

  it("appends one RAW row to A:J of the tab", async () => {
    const r = recorder([json(200, { access_token: "g-token", expires_in: 3600 }), json(200, {}), json(200, { values: [["a"]] })]);
    const w = createSheetWriter({ sheetId: "SHEET1", tab: "Leads", serviceAccount: SA, fetch: r.fn });
    await w.append(["x", "y"]);
    const rows = await w.readRows();
    assert.deepEqual(rows, [["a"]]);
    assert.equal(r.calls.length, 3, "token is reused");
    const append = r.calls[1]!;
    assert.equal(
      append.url,
      "https://sheets.googleapis.com/v4/spreadsheets/SHEET1/values/'Leads'!A%3AJ:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS".replace(
        "'Leads'!",
        encodeURIComponent("'Leads'!"),
      ),
    );
    assert.equal(append.init!.method, "POST");
    assert.deepEqual(JSON.parse(String(append.init!.body)), { values: [["x", "y"]] });
    assert.equal((append.init!.headers as Record<string, string>).authorization, "Bearer g-token");
  });
});

describe("email alert", () => {
  it("mails only the configured inbox, with an idempotency key per lead", async () => {
    const r = recorder([json(200, { id: "em_1" })]);
    const a = createResendAlert({ apiKey: "rk", from: "Crom Leads <leads@crom-test.invalid>", to: "inbox@crom-test.invalid", fetch: r.fn });
    const row = leadToRow(lead("601"), "Form", new Date("2026-12-03T01:00:00Z"));
    assert.equal(await a.send(row, "https://docs.google.com/spreadsheets/d/S/edit"), "em_1");
    const body = JSON.parse(String(r.calls[0]!.init!.body));
    assert.deepEqual(body.to, ["inbox@crom-test.invalid"]);
    assert.match(body.subject, /New Facebook lead: Marli Testcase/);
    assert.match(body.text, /0400 000 101/);
    assert.equal((r.calls[0]!.init!.headers as Record<string, string>)["idempotency-key"], "fb-lead-601");
  });

  it("escapes lead answers in the HTML body", async () => {
    const r = recorder([json(200, { id: "em_2" })]);
    const a = createResendAlert({ apiKey: "rk", from: "a@crom-test.invalid", to: "b@crom-test.invalid", fetch: r.fn });
    const row = leadToRow(lead("602", {}, { full_name: "<b>x</b>", note: "<script>" }), "F", new Date());
    await a.send(row, "https://s");
    const body = JSON.parse(String(r.calls[0]!.init!.body));
    assert.equal(body.html.includes("<script>"), false);
  });
});

describe("config", () => {
  const full = {
    META_APP_SECRET: "app-secret-value",
    META_VERIFY_TOKEN: "verify-token-value",
    META_PAGE_ACCESS_TOKEN: "page-token-value",
    LEADS_SHEET_ID: "sheet",
    GOOGLE_SA_JSON: Buffer.from(JSON.stringify(SA)).toString("base64"),
    RESEND_API_KEY: "resend-key-value",
    LEADS_ALERT_TO: "inbox@crom-test.invalid",
    LEADS_ALERT_FROM: "Crom Leads <leads@crom-test.invalid>",
  };

  it("loads a full config, base64 service account included", () => {
    const c = loadConfig(full);
    assert.equal(c.googleServiceAccount.client_email, SA.client_email);
    assert.equal(c.graphVersion, "v27.0");
    assert.equal(c.dedupeWindowMs, 24 * 3600_000);
    assert.ok(secretValues(c).includes("page-token-value"));
  });

  it("names missing settings without printing any value", () => {
    const partial: Record<string, string> = { ...full };
    delete partial.META_APP_SECRET;
    delete partial.RESEND_API_KEY;
    assert.throws(
      () => loadConfig(partial),
      (e: Error) =>
        e instanceof ConfigError &&
        e.message.includes("META_APP_SECRET") &&
        e.message.includes("RESEND_API_KEY") &&
        !e.message.includes("page-token-value"),
    );
  });

  it("refuses a list of recipients", () => {
    assert.throws(() => loadConfig({ ...full, LEADS_ALERT_TO: "a@crom-test.invalid,b@crom-test.invalid" }), ConfigError);
  });
});

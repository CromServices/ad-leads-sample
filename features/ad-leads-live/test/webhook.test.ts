import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Server } from "node:http";
import { createLiveApp } from "../app.ts";
import { signBody } from "../../../shared/verify.ts";
import { APP_SECRET, VERIFY_TOKEN, lead, leadgenBody, makePipeline } from "./helpers.ts";

describe("live /leadgen sender check", () => {
  const ctx = makePipeline();
  const logged: Record<string, unknown>[] = [];
  let server: Server;
  let base: string;

  before(async () => {
    ctx.graph.leads.set("111", lead("111"));
    const app = createLiveApp({
      appSecret: APP_SECRET,
      verifyToken: VERIFY_TOKEN,
      adminToken: "admin-token-for-tests",
      pipeline: ctx.pipeline,
      log: (e) => logged.push(e),
    });
    await new Promise<void>((resolve) => {
      server = app.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;
  });

  after(() => {
    ctx.pipeline.stop();
    server.close();
  });

  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${base}/leadgen`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

  it("answers the verify handshake with the right token", async () => {
    const res = await fetch(`${base}/leadgen?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1158201444`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "1158201444");
  });

  it("refuses the handshake with a wrong token", async () => {
    const res = await fetch(`${base}/leadgen?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`);
    assert.equal(res.status, 403);
  });

  it("refuses a challenge that is not a plain token", async () => {
    const res = await fetch(
      `${base}/leadgen?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=%3Cscript%3E`,
    );
    assert.equal(res.status, 403);
  });

  it("turns away a POST with no signature (401) and queues nothing", async () => {
    const res = await post(leadgenBody("222"));
    assert.equal(res.status, 401);
    await ctx.pipeline.drain();
    assert.equal(ctx.graph.calls.includes("222"), false);
    assert.ok(logged.some((e) => e.event === "rejected" && e.reason === "no_signature"));
  });

  it("turns away a POST signed with another secret (403)", async () => {
    const body = leadgenBody("223");
    const res = await post(body, { "x-hub-signature-256": `sha256=${signBody("someone-else", body)}` });
    assert.equal(res.status, 403);
    await ctx.pipeline.drain();
    assert.equal(ctx.graph.calls.includes("223"), false);
    assert.equal(ctx.sheet.rows.length, 0);
  });

  it("turns away a body changed after signing (403)", async () => {
    const body = leadgenBody("224");
    const sig = signBody(APP_SECRET, body);
    const res = await post(body.replace("224", "225"), { "x-hub-signature-256": `sha256=${sig}` });
    assert.equal(res.status, 403);
  });

  it("turns away a bare hex signature without the sha256= prefix (403)", async () => {
    const body = leadgenBody("226");
    const res = await post(body, { "x-hub-signature-256": signBody(APP_SECRET, body) });
    assert.equal(res.status, 403);
  });

  it("accepts a correctly signed leadgen POST and writes one row", async () => {
    const body = leadgenBody("111");
    const res = await post(body, { "x-hub-signature-256": `sha256=${signBody(APP_SECRET, body)}` });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: 1 });
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 1);
    assert.equal(ctx.alert.sent.length, 1);
  });

  it("keeps /status closed without the admin token", async () => {
    assert.equal((await fetch(`${base}/status`)).status, 404);
    const ok = await fetch(`${base}/status`, { headers: { authorization: "Bearer admin-token-for-tests" } });
    assert.equal(ok.status, 200);
  });
});

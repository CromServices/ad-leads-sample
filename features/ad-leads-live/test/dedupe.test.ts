import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { FakeSheet, lead, makePipeline, notice, sleep, tmpState } from "./helpers.ts";

describe("dedupe", () => {
  it("the same leadgen id sent twice is one row and one alert", async () => {
    const ctx = makePipeline();
    ctx.graph.leads.set("301", lead("301"));
    ctx.pipeline.accept([notice("301")]);
    ctx.pipeline.accept([notice("301")]);
    await ctx.pipeline.drain();
    ctx.pipeline.accept([notice("301")]);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 1);
    assert.equal(ctx.alert.sent.length, 1);
    assert.equal(ctx.graph.calls.length, 1);
    ctx.pipeline.stop();
  });

  it("a new leadgen id for the same email + phone + form inside the window is one row", async () => {
    const ctx = makePipeline();
    ctx.graph.leads.set("311", lead("311"));
    ctx.graph.leads.set("312", lead("312"));
    ctx.pipeline.accept([notice("311"), notice("312")]);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 1);
    assert.equal(ctx.pipeline.counters().duplicate_person, 1);
    ctx.pipeline.stop();
  });

  it("the same person after the window is a new row", async () => {
    let clock = new Date("2026-12-03T01:00:00Z");
    const ctx = makePipeline({ now: () => clock, windowMs: 3600_000 });
    ctx.graph.leads.set("321", lead("321"));
    ctx.graph.leads.set("322", lead("322"));
    ctx.pipeline.accept([notice("321")]);
    await ctx.pipeline.drain();
    clock = new Date("2026-12-03T03:00:00Z");
    ctx.pipeline.accept([notice("322")]);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 2);
    ctx.pipeline.stop();
  });

  it("two different people are two rows", async () => {
    const ctx = makePipeline();
    ctx.graph.leads.set("331", lead("331"));
    ctx.graph.leads.set(
      "332",
      lead("332", {}, { full_name: "Dov Testrow", email: "dov@crom-test.invalid", phone_number: "0400000202", budget: "500" }),
    );
    ctx.pipeline.accept([notice("331"), notice("332")]);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 2);
    ctx.pipeline.stop();
  });

  it("leads with no email and no phone are never merged", async () => {
    const ctx = makePipeline();
    ctx.graph.leads.set("341", lead("341", {}, { full_name: "A", question: "x" }));
    ctx.graph.leads.set("342", lead("342", {}, { full_name: "B", question: "y" }));
    ctx.pipeline.accept([notice("341"), notice("342")]);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 2);
    ctx.pipeline.stop();
  });

  it("state survives a restart: same id after restart is still one row", async () => {
    const statePath = tmpState();
    const sheet = new FakeSheet();
    const first = makePipeline({ statePath, sheet });
    first.graph.leads.set("351", lead("351"));
    first.pipeline.accept([notice("351")]);
    await first.pipeline.drain();
    first.pipeline.stop();

    const second = makePipeline({ statePath, sheet });
    second.graph.leads.set("351", lead("351"));
    second.pipeline.accept([notice("351")]);
    await second.pipeline.drain();
    assert.equal(sheet.rows.length, 1);
    assert.equal(second.graph.calls.length, 0);
    second.pipeline.stop();
  });

  it("an empty disk rebuilds dedupe from the sheet's Lead ID column", async () => {
    const sheet = new FakeSheet();
    const first = makePipeline({ sheet });
    first.graph.leads.set("361", lead("361"));
    first.pipeline.accept([notice("361")]);
    await first.pipeline.drain();
    first.pipeline.stop();

    const fresh = makePipeline({ sheet, statePath: tmpState() });
    fresh.graph.leads.set("361", lead("361"));
    fresh.graph.leads.set("362", lead("362"));
    await fresh.pipeline.start();
    fresh.pipeline.accept([notice("361"), notice("362")]);
    await fresh.pipeline.drain();
    assert.equal(sheet.rows.length, 1, "361 known from the sheet, 362 is the same person in the window");
    fresh.pipeline.stop();
  });

  it("a sheet outage is retried and still gives one row", async () => {
    const ctx = makePipeline();
    ctx.sheet.failNext = 1;
    ctx.graph.leads.set("371", lead("371"));
    ctx.pipeline.accept([notice("371")]);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 0);
    await sleep(40);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 1);
    assert.equal(ctx.alert.sent.length, 1);
    ctx.pipeline.stop();
  });

  it("a Graph outage is retried", async () => {
    const ctx = makePipeline();
    ctx.graph.leads.set("381", lead("381"));
    ctx.graph.failTimes.set("381", 2);
    ctx.pipeline.accept([notice("381")]);
    await sleep(60);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 1);
    assert.equal(ctx.graph.calls.length, 3);
    ctx.pipeline.stop();
  });

  it("leads for another page are ignored when a page list is set", async () => {
    const ctx = makePipeline({ pageIds: ["500100"] });
    ctx.graph.leads.set("391", lead("391"));
    ctx.pipeline.accept([notice("391", "999999")]);
    await ctx.pipeline.drain();
    assert.equal(ctx.sheet.rows.length, 0);
    ctx.pipeline.stop();
  });
});

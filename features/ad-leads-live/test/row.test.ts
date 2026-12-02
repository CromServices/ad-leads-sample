import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { awst, fingerprint, leadToRow, rowValues, safeCell, SHEET_HEADER } from "../row.ts";
import { lead } from "./helpers.ts";

const RECEIVED = new Date("2026-12-03T01:15:07.000Z");

describe("row mapping", () => {
  it("maps a Graph lead to date, person, phone, email, what they want, source", () => {
    const row = leadToRow(lead("401"), "Website enquiry form", RECEIVED);
    assert.equal(row.date, "2026-12-03 09:15");
    assert.equal(row.person, "Marli Testcase");
    assert.equal(row.phone, "0400 000 101");
    assert.equal(row.email, "marli.testcase@crom-test.invalid");
    assert.equal(row.want, "what do you need: A new booking page");
    assert.equal(row.source, "Facebook lead form · Website enquiry form · ad: Spring enquiries");
    assert.equal(row.leadgenId, "401");
    assert.equal(row.formId, "900100");
    assert.equal(row.receivedAt, "2026-12-03T01:15:07.000Z");
    assert.equal(rowValues(row).length, SHEET_HEADER.length);
  });

  it("joins first and last name, and keeps several answers", () => {
    const row = leadToRow(
      lead("402", {}, { first_name: "Ira", last_name: "Rowtest", email: "IRA@Crom-Test.invalid", phone_number: "08 6000 0000", budget: "$2k", when: "January" }),
      "",
      RECEIVED,
    );
    assert.equal(row.person, "Ira Rowtest");
    assert.equal(row.email, "ira@crom-test.invalid");
    assert.equal(row.phone, "08 6000 0000");
    assert.equal(row.want, "budget: $2k; when: January");
    assert.equal(row.source, "Facebook lead form · ad: Spring enquiries");
  });

  it("keeps a non-Australian phone as given instead of dropping the lead", () => {
    const row = leadToRow(lead("403", {}, { full_name: "Kai", phone_number: "+1 415 555 0100" }), "F", RECEIVED);
    assert.equal(row.phone, "+1 415 555 0100");
    assert.equal(row.email, "");
  });

  it("keeps formula-looking answers as text", () => {
    const row = leadToRow(lead("404", {}, { full_name: "=HYPERLINK(\"x\")", note: "+61 call me" }), "F", RECEIVED);
    const values = rowValues(row);
    assert.equal(values[1], "'=HYPERLINK(\"x\")");
    assert.equal(safeCell("@sum"), "'@sum");
    assert.equal(safeCell("plain"), "plain");
  });

  it("falls back to the receive time when created_time is missing", () => {
    const row = leadToRow(lead("405", { created_time: "" }), "F", RECEIVED);
    assert.equal(row.date, awst(RECEIVED));
  });

  it("fingerprints ignore case and phone formatting", () => {
    assert.equal(
      fingerprint({ email: "A@B.invalid", phone: "0400 000 101", formId: "9" }),
      fingerprint({ email: "a@b.invalid", phone: "+61400000101", formId: "9" }),
    );
  });
});

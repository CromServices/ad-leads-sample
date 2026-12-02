import type { GraphLead } from "./graph.ts";
import { normaliseAuPhone } from "../ad-leads/phone.ts";

/** One sheet row. Column order is SHEET_HEADER. */
export type LeadRow = {
  date: string;
  person: string;
  phone: string;
  email: string;
  want: string;
  source: string;
  leadgenId: string;
  formId: string;
  adId: string;
  receivedAt: string;
};

export const SHEET_HEADER = [
  "Date (AWST)",
  "Person",
  "Phone",
  "Email",
  "What they want",
  "Source",
  "Lead ID",
  "Form ID",
  "Ad ID",
  "Received (UTC)",
] as const;

const CONTACT_FIELDS = new Set([
  "full_name",
  "first_name",
  "last_name",
  "email",
  "phone_number",
  "phone",
  "city",
  "state",
  "province",
  "zip",
  "zip_code",
  "post_code",
  "country",
  "company_name",
  "job_title",
  "street_address",
  "date_of_birth",
]);

function clean(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

/**
 * A cell that starts with = + - @ is read as a formula by Sheets when typed.
 * Rows are written RAW, and this prefix keeps them text if someone re-pastes them.
 */
export function safeCell(value: string): string {
  return /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
}

/** Meta's created_time: "2026-12-03T01:02:03+0000" or unix seconds. */
export function parseMetaTime(value: string | number | undefined): Date | null {
  if (value === undefined) return null;
  if (typeof value === "number") {
    const d = new Date(value < 1e12 ? value * 1000 : value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(value.trim().replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isNaN(d.getTime()) ? null : d;
}

/** "2026-12-03 09:15" in Australia/Perth. */
export function awst(date: Date): string {
  const shifted = new Date(date.getTime() + 8 * 3600_000);
  return shifted.toISOString().slice(0, 16).replace("T", " ");
}

/**
 * Map a Graph lead to a sheet row. A real lead is never dropped for a
 * missing field: blanks stay blank, and the raw phone is kept when it is
 * not an Australian number.
 */
export function leadToRow(lead: GraphLead, formName: string, receivedAt: Date): LeadRow {
  const fields = new Map<string, string>();
  const extra: string[] = [];
  for (const field of lead.field_data ?? []) {
    if (!field || typeof field.name !== "string" || !Array.isArray(field.values)) continue;
    const value = clean(
      field.values.filter((v): v is string => typeof v === "string").join(", "),
      500,
    );
    if (!value) continue;
    fields.set(field.name, value);
    if (!CONTACT_FIELDS.has(field.name)) {
      const label = clean(field.name.replace(/_/g, " "), 60);
      extra.push(`${label}: ${value}`);
    }
  }
  const person = clean(
    fields.get("full_name") ??
      [fields.get("first_name"), fields.get("last_name")].filter(Boolean).join(" "),
    120,
  );
  const phoneRaw = fields.get("phone_number") ?? fields.get("phone") ?? "";
  const phone = normaliseAuPhone(phoneRaw) ?? clean(phoneRaw, 40);
  const email = clean(fields.get("email") ?? "", 160).toLowerCase();
  const created = parseMetaTime(lead.created_time) ?? receivedAt;
  const parts = ["Facebook lead form"];
  if (formName) parts.push(clean(formName, 80));
  if (lead.ad_name) parts.push(`ad: ${clean(lead.ad_name, 80)}`);
  if (lead.is_organic === true) parts.push("organic");
  return {
    date: awst(created),
    person,
    phone,
    email,
    want: clean(extra.join("; "), 1000),
    source: parts.join(" · "),
    leadgenId: lead.id,
    formId: lead.form_id ?? "",
    adId: lead.ad_id ?? "",
    receivedAt: receivedAt.toISOString(),
  };
}

export function rowValues(row: LeadRow): string[] {
  return [
    row.date,
    row.person,
    row.phone,
    row.email,
    row.want,
    row.source,
    row.leadgenId,
    row.formId,
    row.adId,
    row.receivedAt,
  ].map(safeCell);
}

/** Same person, same form: lowercased email + phone digits + form id. */
export function fingerprint(row: Pick<LeadRow, "email" | "phone" | "formId">): string {
  const digits = row.phone.replace(/\D/g, "").replace(/^61/, "0");
  return `${row.email.toLowerCase()}|${digits}|${row.formId}`;
}

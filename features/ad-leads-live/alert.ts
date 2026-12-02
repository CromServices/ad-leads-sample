import type { FetchLike } from "./graph.ts";
import type { LeadRow } from "./row.ts";

export class AlertError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export type AlertSender = { send(row: LeadRow, sheetUrl: string): Promise<string> };

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export function alertContent(row: LeadRow, sheetUrl: string): { subject: string; text: string; html: string } {
  const who = row.person || "Someone";
  const subject = `New Facebook lead: ${who}`.slice(0, 120);
  const lines: [string, string][] = [
    ["When (AWST)", row.date],
    ["Person", row.person],
    ["Phone", row.phone],
    ["Email", row.email],
    ["What they want", row.want],
    ["Source", row.source],
    ["Lead ID", row.leadgenId],
  ];
  const text = `${lines.map(([k, v]) => `${k}: ${v || "-"}`).join("\n")}\n\nSheet: ${sheetUrl}\n`;
  const html = `<table>${lines
    .map(([k, v]) => `<tr><th align="left">${escapeHtml(k)}</th><td>${escapeHtml(v || "-")}</td></tr>`)
    .join("")}</table><p><a href="${escapeHtml(sheetUrl)}">Open the sheet</a></p>`;
  return { subject, text, html };
}

/**
 * Resend sender. It only ever mails the single configured Crom inbox, and
 * the Idempotency-Key makes a retry of the same lead one email, not two.
 */
export function createResendAlert(opts: {
  apiKey: string;
  from: string;
  to: string;
  fetch?: FetchLike;
}): AlertSender {
  const doFetch = opts.fetch ?? fetch;
  return {
    async send(row, sheetUrl) {
      const content = alertContent(row, sheetUrl);
      let res: Response;
      try {
        res = await doFetch("https://api.resend.com/emails", {
          method: "POST",
          headers: {
            authorization: `Bearer ${opts.apiKey}`,
            "content-type": "application/json",
            "idempotency-key": `fb-lead-${row.leadgenId}`,
          },
          body: JSON.stringify({ from: opts.from, to: [opts.to], ...content }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch {
        throw new AlertError("resend request failed", null, true);
      }
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        throw new AlertError(`resend ${res.status}`, res.status, res.status >= 500 || res.status === 429);
      }
      return typeof body.id === "string" ? body.id : "";
    },
  };
}

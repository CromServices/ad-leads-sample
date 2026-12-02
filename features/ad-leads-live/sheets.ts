import { createSign } from "node:crypto";
import type { FetchLike } from "./graph.ts";

export class SheetError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export type SheetWriter = {
  /** Append one row of text cells (RAW, never parsed as formulas). */
  append(values: string[]): Promise<void>;
  /** All data rows below the header, as text. */
  readRows(): Promise<string[][]>;
};

const SCOPE = "https://www.googleapis.com/auth/spreadsheets";
const TOKEN_URL = "https://oauth2.googleapis.com/token";

/** Service-account JWT bearer grant, signed locally with node:crypto. */
export function serviceAccountAssertion(
  sa: { client_email: string; private_key: string },
  nowSeconds: number,
): string {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email,
    scope: SCOPE,
    aud: TOKEN_URL,
    iat: nowSeconds,
    exp: nowSeconds + 3600,
  })}`;
  const signature = createSign("RSA-SHA256").update(unsigned).sign(sa.private_key).toString("base64url");
  return `${unsigned}.${signature}`;
}

export function createSheetWriter(opts: {
  sheetId: string;
  tab: string;
  serviceAccount: { client_email: string; private_key: string };
  fetch?: FetchLike;
  timeoutMs?: number;
}): SheetWriter {
  const doFetch = opts.fetch ?? fetch;
  const timeout = opts.timeoutMs ?? 15_000;
  let token = "";
  let tokenExpires = 0;

  async function accessToken(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    if (token && now < tokenExpires - 120) return token;
    let res: Response;
    try {
      res = await doFetch(TOKEN_URL, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
          assertion: serviceAccountAssertion(opts.serviceAccount, now),
        }).toString(),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new SheetError("google token request failed", null, true);
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok || typeof body.access_token !== "string") {
      throw new SheetError(`google token ${res.status}`, res.status, res.status >= 500);
    }
    token = body.access_token;
    tokenExpires = now + (typeof body.expires_in === "number" ? body.expires_in : 3600);
    return token;
  }

  const range = (cells: string) => encodeURIComponent(`'${opts.tab.replace(/'/g, "''")}'!${cells}`);
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(opts.sheetId)}/values`;

  async function call(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    const bearer = await accessToken();
    let res: Response;
    try {
      res = await doFetch(url, {
        ...init,
        headers: { ...(init.headers ?? {}), authorization: `Bearer ${bearer}` },
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new SheetError("sheets request failed", null, true);
    }
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      const err = (body.error ?? {}) as Record<string, unknown>;
      const status = typeof err.status === "string" ? err.status : "";
      if (res.status === 401) token = "";
      throw new SheetError(
        `sheets ${res.status} ${status}`.trim(),
        res.status,
        res.status >= 500 || res.status === 429 || res.status === 401,
      );
    }
    return body;
  }

  return {
    async append(values) {
      await call(`${base}/${range("A:J")}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ values: [values] }),
      });
    },
    async readRows() {
      const body = await call(`${base}/${range("A2:J")}?majorDimension=ROWS`, { method: "GET" });
      const rows = Array.isArray(body.values) ? body.values : [];
      return rows.map((row) =>
        Array.isArray(row) ? row.map((cell) => (typeof cell === "string" ? cell : String(cell ?? ""))) : [],
      );
    },
  };
}

/**
 * Runtime settings for the real Facebook lead pipeline.
 * Every secret comes from the environment. Nothing has a built-in default,
 * so a missing value stops the process at start (fail-closed).
 */
export type LiveConfig = {
  appSecret: string;
  verifyToken: string;
  pageAccessToken: string;
  /** Pages we accept leads for. Empty means any page the app is subscribed to. */
  pageIds: string[];
  graphVersion: string;
  sheetId: string;
  sheetTab: string;
  /** Service account JSON (raw or base64) with the sheet shared to it as Editor. */
  googleServiceAccount: { client_email: string; private_key: string };
  resendApiKey: string;
  alertTo: string;
  alertFrom: string;
  statePath: string;
  eventsPath: string;
  /** Same email + phone + form inside this window is the same enquiry. */
  dedupeWindowMs: number;
  /** Bearer token for GET /status. Empty keeps /status closed. */
  adminToken: string;
  /** Log the sheet row and email instead of sending them. */
  dryRun: boolean;
};

export class ConfigError extends Error {}

const REQUIRED = [
  "META_APP_SECRET",
  "META_VERIFY_TOKEN",
  "META_PAGE_ACCESS_TOKEN",
  "LEADS_SHEET_ID",
  "GOOGLE_SA_JSON",
  "RESEND_API_KEY",
  "LEADS_ALERT_TO",
  "LEADS_ALERT_FROM",
] as const;

function parseServiceAccount(raw: string): { client_email: string; private_key: string } {
  const text = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError("GOOGLE_SA_JSON is not JSON or base64 JSON");
  }
  const sa = parsed as Record<string, unknown>;
  if (typeof sa.client_email !== "string" || typeof sa.private_key !== "string") {
    throw new ConfigError("GOOGLE_SA_JSON lacks client_email or private_key");
  }
  return { client_email: sa.client_email, private_key: sa.private_key };
}

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LiveConfig {
  const missing = REQUIRED.filter((name) => !(env[name] ?? "").trim());
  if (missing.length > 0) {
    throw new ConfigError(`missing settings: ${missing.join(", ")}`);
  }
  const value = (name: (typeof REQUIRED)[number]) => (env[name] ?? "").trim();
  const alertTo = value("LEADS_ALERT_TO").toLowerCase();
  if (!EMAIL.test(alertTo)) throw new ConfigError("LEADS_ALERT_TO is not one email address");
  const fromAddress = /<([^>]+)>\s*$/.exec(value("LEADS_ALERT_FROM"))?.[1] ?? value("LEADS_ALERT_FROM");
  if (!EMAIL.test(fromAddress)) throw new ConfigError("LEADS_ALERT_FROM has no email address");
  const windowHours = Number(env.LEADS_DEDUPE_WINDOW_HOURS ?? "24");
  if (!Number.isFinite(windowHours) || windowHours < 0) {
    throw new ConfigError("LEADS_DEDUPE_WINDOW_HOURS must be a number of hours");
  }
  const dataDir = (env.LEADS_DATA_DIR ?? "data").trim() || "data";
  return {
    appSecret: value("META_APP_SECRET"),
    verifyToken: value("META_VERIFY_TOKEN"),
    pageAccessToken: value("META_PAGE_ACCESS_TOKEN"),
    pageIds: (env.META_PAGE_IDS ?? "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
    graphVersion: (env.META_GRAPH_VERSION ?? "v27.0").trim(),
    sheetId: value("LEADS_SHEET_ID"),
    sheetTab: (env.LEADS_SHEET_TAB ?? "Leads").trim() || "Leads",
    googleServiceAccount: parseServiceAccount(value("GOOGLE_SA_JSON")),
    resendApiKey: value("RESEND_API_KEY"),
    alertTo,
    alertFrom: value("LEADS_ALERT_FROM"),
    statePath: `${dataDir}/live-state.json`,
    eventsPath: `${dataDir}/live-events.jsonl`,
    dedupeWindowMs: windowHours * 3600_000,
    adminToken: (env.LEADS_ADMIN_TOKEN ?? "").trim(),
    dryRun: env.LEADS_DRY_RUN === "1",
  };
}

/** Values that must never appear in a log line or a response. */
export function secretValues(config: LiveConfig): string[] {
  return [
    config.appSecret,
    config.verifyToken,
    config.pageAccessToken,
    config.googleServiceAccount.private_key,
    config.resendApiKey,
    config.adminToken,
  ].filter((v) => v.length >= 6);
}

import { createResendAlert } from "./alert.ts";
import { createLiveApp } from "./app.ts";
import { loadConfig, secretValues, type LiveConfig } from "./config.ts";
import { createGraphClient } from "./graph.ts";
import { createPipeline } from "./pipeline.ts";
import { createSheetWriter } from "./sheets.ts";
import { createEventLog, StateStore } from "./state.ts";

export { loadConfig, ConfigError } from "./config.ts";

export function redactor(secrets: string[]): (s: string) => string {
  return (s) => secrets.reduce((acc, secret) => acc.split(secret).join("[redacted]"), s);
}

/** Wire the real pipeline from config. */
export function buildLive(config: LiveConfig = loadConfig()) {
  const log = createEventLog(config.eventsPath, redactor(secretValues(config)));
  const state = new StateStore(config.statePath);
  const pipeline = createPipeline({
    graph: createGraphClient({
      version: config.graphVersion,
      accessToken: config.pageAccessToken,
      appSecret: config.appSecret,
    }),
    sheet: createSheetWriter({
      sheetId: config.sheetId,
      tab: config.sheetTab,
      serviceAccount: config.googleServiceAccount,
    }),
    alert: createResendAlert({
      apiKey: config.resendApiKey,
      from: config.alertFrom,
      to: config.alertTo,
    }),
    state,
    log,
    sheetUrl: `https://docs.google.com/spreadsheets/d/${config.sheetId}/edit`,
    dedupeWindowMs: config.dedupeWindowMs,
    pageIds: config.pageIds,
    dryRun: config.dryRun,
  });
  const app = createLiveApp({
    appSecret: config.appSecret,
    verifyToken: config.verifyToken,
    adminToken: config.adminToken,
    pipeline,
    log,
  });
  return { app, pipeline, log, config };
}

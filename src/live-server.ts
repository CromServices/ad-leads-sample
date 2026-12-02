import { buildLive, ConfigError, loadConfig } from "../features/ad-leads-live/index.ts";

/**
 * Entry for the real Facebook lead pipeline (fly.live.toml).
 * The public sample keeps using src/server.ts; nothing here is imported by it.
 */
let config;
try {
  config = loadConfig();
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`ad-leads-live will not start: ${err.message}`);
    process.exit(1);
  }
  throw err;
}

const { app, pipeline, log } = buildLive(config);
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "0.0.0.0";

const server = app.listen(port, host, () => {
  log({ event: "listening", port, dry_run: config.dryRun });
  void pipeline.start();
});

for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    pipeline.stop();
    server.close(() => {
      void pipeline.drain().then(() => process.exit(0));
    });
    setTimeout(() => process.exit(0), 8000).unref();
  });
}

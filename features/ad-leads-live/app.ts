import express, { type Express, type Request, type Response } from "express";
import { timingSafeEqual } from "node:crypto";
import { readLeadgenNotices } from "../ad-leads/leadgen.ts";
import { verifyHmacHeader } from "../../shared/verify.ts";
import type { EventLog, Pipeline } from "./pipeline.ts";

export type LiveAppOptions = {
  appSecret: string;
  verifyToken: string;
  adminToken: string;
  pipeline: Pipeline;
  log: EventLog;
};

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && x.length > 0 && timingSafeEqual(x, y);
}

function caller(req: Request): Record<string, string> {
  const header = (name: string) => {
    const v = req.headers[name];
    return ((Array.isArray(v) ? v[0] : v) ?? "").slice(0, 160);
  };
  return {
    ip: header("fly-client-ip") || header("x-forwarded-for").split(",")[0]?.trim() || req.socket.remoteAddress || "",
    ua: header("user-agent"),
  };
}

/**
 * Facebook Lead Ads receiver.
 * GET /leadgen  verify handshake (hub.verify_token must match).
 * POST /leadgen X-Hub-Signature-256 = sha256=HMAC(app secret, raw body).
 *               Missing signature 401, wrong signature 403. Both are logged
 *               and nothing is queued.
 */
export function createLiveApp(opts: LiveAppOptions): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", false);

  app.get("/health", (_req, res) => {
    res.json({ ok: true });
  });

  app.get("/leadgen", (req: Request, res: Response) => {
    const mode = String(req.query["hub.mode"] ?? "");
    const token = String(req.query["hub.verify_token"] ?? "");
    const challenge = String(req.query["hub.challenge"] ?? "");
    if (mode === "subscribe" && sameText(token, opts.verifyToken) && /^[A-Za-z0-9_-]{1,128}$/.test(challenge)) {
      opts.log({ event: "verify_ok", ...caller(req) });
      res.type("text/plain").send(challenge);
      return;
    }
    opts.log({ event: "verify_rejected", ...caller(req) });
    res.status(403).json({ error: "forbidden" });
  });

  app.post(
    "/leadgen",
    express.raw({ type: () => true, limit: "1mb" }),
    (req: Request, res: Response) => {
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const header = req.headers["x-hub-signature-256"];
      const sig = Array.isArray(header) ? header[0] : header;
      if (!sig) {
        opts.log({ event: "rejected", reason: "no_signature", status: 401, bytes: raw.length, ...caller(req) });
        res.status(401).json({ error: "missing signature" });
        return;
      }
      if (!/^sha256=[0-9a-f]{64}$/i.test(sig) || !verifyHmacHeader(opts.appSecret, raw, sig.toLowerCase())) {
        opts.log({ event: "rejected", reason: "bad_signature", status: 403, bytes: raw.length, ...caller(req) });
        res.status(403).json({ error: "invalid signature" });
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse(raw.toString("utf8"));
      } catch {
        opts.log({ event: "signed_not_json", status: 400 });
        res.status(400).json({ error: "bad json" });
        return;
      }
      const notices = readLeadgenNotices(body);
      opts.pipeline.accept(notices);
      res.json({ received: notices.length });
    },
  );

  app.get("/status", (req: Request, res: Response) => {
    const auth = req.headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!opts.adminToken || !sameText(token, opts.adminToken)) {
      res.status(404).json({ error: "not found" });
      return;
    }
    res.json({ counters: opts.pipeline.counters() });
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: "not found" });
  });

  return app;
}

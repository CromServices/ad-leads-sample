import type { LeadgenNotice } from "../ad-leads/leadgen.ts";
import type { AlertSender } from "./alert.ts";
import type { GraphClient } from "./graph.ts";
import { fingerprint, leadToRow, rowValues, type LeadRow } from "./row.ts";
import type { SheetWriter } from "./sheets.ts";
import type { StateStore } from "./state.ts";

export type EventLog = (event: Record<string, unknown>) => void;

export type PipelineOptions = {
  graph: GraphClient;
  sheet: SheetWriter;
  alert: AlertSender;
  state: StateStore;
  log: EventLog;
  sheetUrl: string;
  dedupeWindowMs: number;
  pageIds: string[];
  dryRun: boolean;
  /** Delay before try n+1 (n starts at 1). Tests pass a fast table. */
  retryDelaysMs?: number[];
  now?: () => Date;
};

const DEFAULT_RETRY_MS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000];

type Retryable = { retryable?: boolean };

function isRetryable(err: unknown): boolean {
  return Boolean((err as Retryable | null)?.retryable);
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message.slice(0, 120) : "error";
}

export type Pipeline = {
  /** Queue notices from one signed POST. Returns at once. */
  accept(notices: LeadgenNotice[]): void;
  /** Rebuild dedupe state from the sheet, then retry anything left pending. */
  start(): Promise<void>;
  /** Wait until the queue is empty (tests and graceful stop). */
  drain(): Promise<void>;
  counters(): Record<string, number>;
  stop(): void;
};

export function createPipeline(opts: PipelineOptions): Pipeline {
  const now = opts.now ?? (() => new Date());
  const delays = opts.retryDelaysMs ?? DEFAULT_RETRY_MS;
  const counts: Record<string, number> = {};
  const timers = new Set<NodeJS.Timeout>();
  let queue: Promise<void> = Promise.resolve();
  let stopped = false;

  const bump = (key: string) => {
    counts[key] = (counts[key] ?? 0) + 1;
  };
  const emit = (event: string, fields: Record<string, unknown> = {}) => {
    bump(event);
    opts.log({ event, ...fields });
  };

  function enqueue(job: () => Promise<void>): void {
    queue = queue.then(job).catch((err) => emit("internal_error", { error: errText(err) }));
  }

  function scheduleRetry(id: string, tries: number): void {
    const delay = delays[Math.min(tries - 1, delays.length - 1)] ?? 60_000;
    if (tries > delays.length || stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      const pending = opts.state.pending().find((p) => p.leadgenId === id);
      if (pending) enqueue(() => handle(pending, pending.tries));
    }, delay);
    timer.unref();
    timers.add(timer);
  }

  async function sendAlert(row: LeadRow): Promise<void> {
    if (opts.dryRun) {
      emit("alert_dry_run", { leadgen_id: row.leadgenId });
      opts.state.clearAlertPending(row.leadgenId);
      return;
    }
    const started = Date.now();
    try {
      const id = await opts.alert.send(row, opts.sheetUrl);
      opts.state.clearAlertPending(row.leadgenId);
      emit("alert_sent", { leadgen_id: row.leadgenId, email_id: id, ms: Date.now() - started });
    } catch (err) {
      emit("alert_failed", { leadgen_id: row.leadgenId, error: errText(err), retryable: isRetryable(err) });
      if (isRetryable(err) && !stopped) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          enqueue(() => sendAlert(row));
        }, delays[0] ?? 30_000);
        timer.unref();
        timers.add(timer);
      }
    }
  }

  async function handle(
    notice: Pick<LeadgenNotice, "leadgenId" | "formId" | "pageId">,
    priorTries: number,
  ): Promise<void> {
    const id = notice.leadgenId;
    if (opts.state.hasSeen(id)) {
      opts.state.dropPending(id);
      return;
    }
    const started = Date.now();
    const tries = priorTries + 1;
    let row: LeadRow;
    try {
      const lead = await opts.graph.fetchLead(id);
      const formName = await opts.graph.formName(lead.form_id ?? notice.formId);
      row = leadToRow({ ...lead, form_id: lead.form_id ?? notice.formId }, formName, now());
    } catch (err) {
      opts.state.updatePending(id, tries, errText(err));
      emit("graph_failed", { leadgen_id: id, tries, error: errText(err), retryable: isRetryable(err) });
      if (isRetryable(err)) scheduleRetry(id, tries);
      return;
    }

    const fp = row.email || row.phone ? fingerprint(row) : "";
    const lastAt = fp ? opts.state.fingerprintAt(fp) : undefined;
    if (lastAt && now().getTime() - new Date(lastAt).getTime() < opts.dedupeWindowMs) {
      opts.state.markSeen(id, "duplicate");
      emit("duplicate_person", { leadgen_id: id, form_id: row.formId, ms: Date.now() - started });
      return;
    }

    try {
      if (opts.dryRun) {
        emit("sheet_dry_run", { leadgen_id: id, cells: rowValues(row).length });
      } else {
        await opts.sheet.append(rowValues(row));
      }
    } catch (err) {
      opts.state.updatePending(id, tries, errText(err));
      emit("sheet_failed", { leadgen_id: id, tries, error: errText(err), retryable: isRetryable(err) });
      if (isRetryable(err)) scheduleRetry(id, tries);
      return;
    }
    if (fp) opts.state.setFingerprint(fp, row.receivedAt);
    opts.state.addAlertPending(row);
    opts.state.markSeen(id, "written");
    emit("row_written", { leadgen_id: id, form_id: row.formId, ms: Date.now() - started, dry_run: opts.dryRun });
    await sendAlert(row);
  }

  return {
    accept(notices) {
      for (const notice of notices) {
        if (opts.pageIds.length > 0 && !opts.pageIds.includes(notice.pageId)) {
          emit("other_page", { page_id: notice.pageId, leadgen_id: notice.leadgenId });
          continue;
        }
        emit("notice", { leadgen_id: notice.leadgenId, form_id: notice.formId });
        if (opts.state.hasSeen(notice.leadgenId)) {
          emit("duplicate_lead_id", { leadgen_id: notice.leadgenId });
          continue;
        }
        if (opts.state.isPending(notice.leadgenId)) {
          emit("already_queued", { leadgen_id: notice.leadgenId });
          continue;
        }
        opts.state.addPending({
          leadgenId: notice.leadgenId,
          formId: notice.formId,
          pageId: notice.pageId,
          firstSeen: now().toISOString(),
          tries: 0,
          lastError: "",
        });
        enqueue(() => handle(notice, 0));
      }
    },
    async start() {
      const started = Date.now();
      try {
        const rows = await opts.sheet.readRows();
        let ids = 0;
        for (const r of rows) {
          const id = (r[6] ?? "").trim();
          if (!id) continue;
          ids += 1;
          if (!opts.state.hasSeen(id)) opts.state.markSeen(id, "written");
          const email = (r[3] ?? "").trim();
          const phone = (r[2] ?? "").trim();
          const at = (r[9] ?? "").trim();
          if ((email || phone) && at) {
            const fp = fingerprint({ email, phone, formId: (r[7] ?? "").trim() });
            const prev = opts.state.fingerprintAt(fp);
            if (!prev || prev < at) opts.state.setFingerprint(fp, at);
          }
        }
        emit("hydrated", { rows: rows.length, lead_ids: ids, ms: Date.now() - started });
      } catch (err) {
        emit("hydrate_failed", { error: errText(err) });
      }
      for (const p of opts.state.pending()) enqueue(() => handle(p, p.tries));
      for (const row of opts.state.alertPending()) enqueue(() => sendAlert(row));
      await queue;
    },
    async drain() {
      let current: Promise<void>;
      do {
        current = queue;
        await current;
      } while (current !== queue);
    },
    counters() {
      return { ...counts };
    },
    stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AlertSender } from "../alert.ts";
import type { GraphClient, GraphLead } from "../graph.ts";
import { GraphError } from "../graph.ts";
import { createPipeline, type Pipeline } from "../pipeline.ts";
import type { LeadRow } from "../row.ts";
import { SheetError, type SheetWriter } from "../sheets.ts";
import { StateStore } from "../state.ts";

export const APP_SECRET = "test-app-secret-0123456789";
export const VERIFY_TOKEN = "test-verify-token-abcdef";

export function lead(id: string, over: Partial<GraphLead> = {}, fields?: Record<string, string>): GraphLead {
  const data = fields ?? {
    full_name: "Marli Testcase",
    email: "marli.testcase@crom-test.invalid",
    phone_number: "+61400000101",
    what_do_you_need: "A new booking page",
  };
  return {
    id,
    created_time: "2026-12-03T01:15:00+0000",
    form_id: "900100",
    ad_id: "700100",
    ad_name: "Spring enquiries",
    field_data: Object.entries(data).map(([name, v]) => ({ name, values: [v] })),
    ...over,
  };
}

export class FakeGraph implements GraphClient {
  leads = new Map<string, GraphLead>();
  calls: string[] = [];
  failTimes = new Map<string, number>();
  async fetchLead(id: string): Promise<GraphLead> {
    this.calls.push(id);
    const left = this.failTimes.get(id) ?? 0;
    if (left > 0) {
      this.failTimes.set(id, left - 1);
      throw new GraphError("graph 500 code 2", 500, true);
    }
    const found = this.leads.get(id);
    if (!found) throw new GraphError("graph 400 code 100", 400, false);
    return structuredClone(found);
  }
  async formName(): Promise<string> {
    return "Website enquiry form";
  }
}

export class FakeSheet implements SheetWriter {
  rows: string[][] = [];
  failNext = 0;
  async append(values: string[]): Promise<void> {
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new SheetError("sheets 503 UNAVAILABLE", 503, true);
    }
    this.rows.push([...values]);
  }
  async readRows(): Promise<string[][]> {
    return this.rows.map((r) => [...r]);
  }
}

export class FakeAlert implements AlertSender {
  sent: LeadRow[] = [];
  async send(row: LeadRow): Promise<string> {
    this.sent.push(row);
    return `email-${this.sent.length}`;
  }
}

export function tmpState(): string {
  return path.join(mkdtempSync(path.join(tmpdir(), "adl-live-")), "state.json");
}

export function makePipeline(over: {
  graph?: FakeGraph;
  sheet?: FakeSheet;
  alert?: FakeAlert;
  statePath?: string;
  now?: () => Date;
  windowMs?: number;
  pageIds?: string[];
} = {}): {
  pipeline: Pipeline;
  graph: FakeGraph;
  sheet: FakeSheet;
  alert: FakeAlert;
  state: StateStore;
  events: Record<string, unknown>[];
} {
  const graph = over.graph ?? new FakeGraph();
  const sheet = over.sheet ?? new FakeSheet();
  const alert = over.alert ?? new FakeAlert();
  const state = new StateStore(over.statePath ?? tmpState());
  const events: Record<string, unknown>[] = [];
  const pipeline = createPipeline({
    graph,
    sheet,
    alert,
    state,
    log: (e) => events.push(e),
    sheetUrl: "https://docs.google.com/spreadsheets/d/test/edit",
    dedupeWindowMs: over.windowMs ?? 24 * 3600_000,
    pageIds: over.pageIds ?? [],
    dryRun: false,
    retryDelaysMs: [5, 5, 5],
    now: over.now,
  });
  return { pipeline, graph, sheet, alert, state, events };
}

export function notice(id: string, pageId = "500100", formId = "900100") {
  return { leadgenId: id, formId, pageId, adId: "700100", createdUnix: 1764724500 };
}

export function leadgenBody(id: string, pageId = "500100"): string {
  return JSON.stringify({
    object: "page",
    entry: [
      {
        id: pageId,
        time: 1764724500,
        changes: [
          {
            field: "leadgen",
            value: { leadgen_id: id, page_id: pageId, form_id: "900100", ad_id: "700100", created_time: 1764724500 },
          },
        ],
      },
    ],
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

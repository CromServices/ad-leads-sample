import { mkdirSync, readFileSync, renameSync, writeFileSync, appendFileSync } from "node:fs";
import path from "node:path";
import type { LeadRow } from "./row.ts";

/**
 * Dedupe and retry state, written to disk after every change.
 * The sheet is the durable record: on start the state is rebuilt from the
 * sheet's Lead ID column, so a host with no volume still never writes a
 * lead twice.
 */
export type PendingLead = {
  leadgenId: string;
  formId: string;
  pageId: string;
  firstSeen: string;
  tries: number;
  lastError: string;
};

export type StateFile = {
  /** leadgen id -> outcome. */
  seen: Record<string, "written" | "duplicate">;
  /** fingerprint -> ISO time the row was written. */
  fingerprints: Record<string, string>;
  pending: PendingLead[];
  /** Rows already in the sheet whose alert email has not gone yet. */
  alertPending: LeadRow[];
};

const EMPTY: StateFile = { seen: {}, fingerprints: {}, pending: [], alertPending: [] };

export class StateStore {
  private data: StateFile;

  constructor(private readonly file: string) {
    this.data = StateStore.read(file);
  }

  private static read(file: string): StateFile {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StateFile>;
      return {
        seen: parsed.seen ?? {},
        fingerprints: parsed.fingerprints ?? {},
        pending: parsed.pending ?? [],
        alertPending: parsed.alertPending ?? [],
      };
    } catch {
      return structuredClone(EMPTY);
    }
  }

  get snapshot(): StateFile {
    return structuredClone(this.data);
  }

  save(): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  hasSeen(id: string): boolean {
    return id in this.data.seen;
  }

  markSeen(id: string, outcome: "written" | "duplicate"): void {
    this.data.seen[id] = outcome;
    this.data.pending = this.data.pending.filter((p) => p.leadgenId !== id);
    this.save();
  }

  fingerprintAt(fp: string): string | undefined {
    return this.data.fingerprints[fp];
  }

  setFingerprint(fp: string, at: string): void {
    this.data.fingerprints[fp] = at;
    this.save();
  }

  dropPending(id: string): void {
    this.data.pending = this.data.pending.filter((p) => p.leadgenId !== id);
    this.save();
  }

  isPending(id: string): boolean {
    return this.data.pending.some((p) => p.leadgenId === id);
  }

  addPending(p: PendingLead): void {
    if (this.isPending(p.leadgenId)) return;
    this.data.pending.push(p);
    this.save();
  }

  updatePending(id: string, tries: number, lastError: string): void {
    const found = this.data.pending.find((p) => p.leadgenId === id);
    if (found) {
      found.tries = tries;
      found.lastError = lastError;
      this.save();
    }
  }

  pending(): PendingLead[] {
    return this.data.pending.map((p) => ({ ...p }));
  }

  addAlertPending(row: LeadRow): void {
    if (!this.data.alertPending.some((r) => r.leadgenId === row.leadgenId)) {
      this.data.alertPending.push({ ...row });
    }
    this.save();
  }

  clearAlertPending(id: string): void {
    this.data.alertPending = this.data.alertPending.filter((r) => r.leadgenId !== id);
    this.save();
  }

  alertPending(): LeadRow[] {
    return this.data.alertPending.map((r) => ({ ...r }));
  }
}

/** One JSON line per event, for counts and timings. Never holds secrets or lead answers. */
export function createEventLog(file: string, redact: (s: string) => string) {
  return (event: Record<string, unknown>) => {
    const line = redact(JSON.stringify({ at: new Date().toISOString(), ...event }));
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, `${line}\n`, { mode: 0o600 });
    } catch {
      // disk full or read-only: the console line below still records it
    }
    console.log(line);
  };
}

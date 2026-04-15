import { mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { getDataPath } from "./config.js";
import type { HistoryEntry, Settings } from "./types.js";

export class MessageHistory {
  private buffers = new Map<string, HistoryEntry[]>();
  private flushInterval: ReturnType<typeof setInterval> | null = null;
  private maxEntries: number;
  private dayResetHour: number;

  constructor(settings: Settings) {
    this.maxEntries = settings.historyBufferSize;
    this.dayResetHour = settings.dayResetHour;
  }

  push(jid: string, entry: HistoryEntry): void {
    let buf = this.buffers.get(jid);
    if (!buf) {
      buf = [];
      this.buffers.set(jid, buf);
    }

    buf.push(entry);
    this.pruneOldEntries(buf);

    if (buf.length > this.maxEntries) {
      buf.splice(0, buf.length - this.maxEntries);
    }
  }

  get(jid: string, count = 10): HistoryEntry[] {
    const buf = this.buffers.get(jid) || [];
    const capped = Math.min(count, this.maxEntries);
    return buf.slice(-capped);
  }

  formatForContext(jid: string, relatedJids?: string[]): string {
    // Merge history from all related JIDs (e.g., LID + phone number for the same contact)
    let merged: HistoryEntry[] = [];
    const allJids = [jid, ...(relatedJids || [])];
    for (const j of allJids) {
      const buf = this.buffers.get(j);
      if (buf && buf.length > 0) {
        this.pruneOldEntries(buf);
        merged.push(...buf);
      }
    }
    merged.sort((a, b) => a.timestamp - b.timestamp);
    if (merged.length === 0) return "";

    const lines = merged.map((e) => {
      const time = new Date(e.timestamp).toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const content =
        e.type === "text"
          ? e.text
          : (e.mediaDescriptor || `[${e.type}]`) +
            (e.mediaPath ? ` (file: ${e.mediaPath})` : "") +
            (e.text ? ` ${e.text}` : "");
      return `${time} ${e.senderName}: ${content}`;
    });

    return (
      `[WhatsApp conversation history — messages today since 0${this.dayResetHour}:00]\n\n` +
      lines.join("\n")
    );
  }

  flush(): void {
    const dir = getDataPath("history");
    mkdirSync(dir, { recursive: true });

    for (const [jid, buf] of this.buffers) {
      const safeName = jid.replace(/[^a-zA-Z0-9]/g, "_");
      writeFileSync(
        `${dir}/${safeName}.json`,
        JSON.stringify(buf, null, 2),
        "utf-8",
      );
    }
  }

  restore(): void {
    const dir = getDataPath("history");
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      // already exists
    }

    let files: string[];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      return;
    }

    for (const file of files) {
      try {
        const raw = readFileSync(`${dir}/${file}`, "utf-8");
        const entries = JSON.parse(raw) as HistoryEntry[];
        if (entries.length > 0) {
          const jid = entries[0].jid;
          this.pruneOldEntries(entries);
          if (entries.length > this.maxEntries) {
            entries.splice(0, entries.length - this.maxEntries);
          }
          if (entries.length > 0) {
            this.buffers.set(jid, entries);
          }
        }
      } catch (err) {
        console.error(`[history] Failed to restore ${file}:`, err);
      }
    }
  }

  startPeriodicFlush(): void {
    this.flushInterval = setInterval(() => this.flush(), 60_000);
  }

  stopPeriodicFlush(): void {
    if (this.flushInterval) {
      clearInterval(this.flushInterval);
      this.flushInterval = null;
    }
  }

  private pruneOldEntries(entries: HistoryEntry[]): void {
    const cutoff = this.getDayResetTimestamp();
    let i = 0;
    while (i < entries.length && entries[i].timestamp < cutoff) {
      i++;
    }
    if (i > 0) {
      entries.splice(0, i);
    }
  }

  private getDayResetTimestamp(): number {
    const now = new Date();
    const reset = new Date(now);
    reset.setHours(this.dayResetHour, 0, 0, 0);

    // If current time is before the reset hour, use yesterday's reset
    if (now < reset) {
      reset.setDate(reset.getDate() - 1);
    }

    return reset.getTime();
  }
}

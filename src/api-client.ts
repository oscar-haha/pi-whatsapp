import type { HistoryEntry } from "./types.js";

export class WatchdogClient {
  private baseUrl: string;

  constructor(port: number) {
    this.baseUrl = `http://127.0.0.1:${port}`;
  }

  async send(
    to: string,
    message: string,
    document?: string,
  ): Promise<{ ok: boolean; messageIds: string[] }> {
    const res = await this.fetch("/send", {
      method: "POST",
      body: JSON.stringify({ to, message, document }),
    });

    if (!res.ok) {
      const err = (await res.json()) as { error: string };
      throw new Error(err.error);
    }

    return res.json() as Promise<{ ok: boolean; messageIds: string[] }>;
  }

  async readHistory(
    jid: string,
    count = 10,
  ): Promise<{ messages: HistoryEntry[] }> {
    const res = await this.fetch(
      `/history/${encodeURIComponent(jid)}?count=${count}`,
    );
    if (!res.ok) {
      const err = (await res.json()) as { error: string };
      throw new Error(err.error);
    }
    return res.json() as Promise<{ messages: HistoryEntry[] }>;
  }

  async resolve(name: string): Promise<{ jid: string; name: string }> {
    const res = await this.fetch("/resolve", {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    if (!res.ok) {
      const err = (await res.json()) as { error: string };
      throw new Error(err.error);
    }
    return res.json() as Promise<{ jid: string; name: string }>;
  }

  async health(): Promise<{ connected: boolean; uptime: number }> {
    const res = await this.fetch("/health");
    if (!res.ok) throw new Error("Watchdog unreachable");
    return res.json() as Promise<{ connected: boolean; uptime: number }>;
  }

  private async fetch(
    path: string,
    init?: RequestInit,
  ): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);

    try {
      return await fetch(`${this.baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: { "Content-Type": "application/json", ...init?.headers },
      });
    } finally {
      clearTimeout(timeout);
    }
  }
}

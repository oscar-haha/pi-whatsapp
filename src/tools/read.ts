import { Type } from "@sinclair/typebox";
import type { WatchdogClient } from "../api-client.js";
import type { HistoryEntry } from "../types.js";

const ReadParams = Type.Object({
  from: Type.String({
    description: "Contact name, phone number, or group name to read messages from",
  }),
  count: Type.Optional(
    Type.Number({
      description: "Number of messages to retrieve (default 10, max 30)",
    }),
  ),
});

function formatEntries(entries: HistoryEntry[]): string {
  if (entries.length === 0) return "No messages found.";

  return entries
    .map((e) => {
      const time = new Date(e.timestamp).toLocaleTimeString("en-GB", {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
      });
      const content =
        e.type === "text"
          ? e.text
          : (e.mediaDescriptor || `[${e.type}]`) +
            (e.text ? ` ${e.text}` : "");
      return `${time} ${e.senderName}: ${content}`;
    })
    .join("\n");
}

export function registerReadTool(pi: any, client: WatchdogClient): void {
  pi.registerTool({
    name: "whatsapp-read",
    label: "WhatsApp Read",
    description:
      "Read recent WhatsApp messages from a whitelisted contact or group.",
    parameters: ReadParams,

    async execute(
      _toolCallId: string,
      params: { from: string; count?: number },
      _signal: AbortSignal | undefined,
      _onUpdate: ((partial: any) => void) | undefined,
      _ctx: any,
    ) {
      try {
        // Resolve name to JID
        const recipient = await client.resolve(params.from);
        const count = Math.min(params.count || 10, 30);

        const { messages } = await client.readHistory(recipient.jid, count);
        const formatted = formatEntries(messages);

        return {
          content: [
            {
              type: "text",
              text: `Messages from ${recipient.name}:\n\n${formatted}`,
            },
          ],
          details: { count: messages.length },
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to read: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });
}

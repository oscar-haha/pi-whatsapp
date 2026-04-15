import { Type } from "@sinclair/typebox";
import type { WatchdogClient } from "../api-client.js";

const SendParams = Type.Object({
  to: Type.String({
    description:
      "Recipient: contact name, phone number, or group name from whitelist",
  }),
  message: Type.String({
    description: "Message text to send (markdown supported, converted to WhatsApp formatting)",
  }),
  document: Type.Optional(
    Type.String({
      description: "Absolute file path to attach as a document or image. Images (.jpg, .png, .gif, .webp) are sent as WhatsApp images with the message as caption. Other files are sent as document attachments.",
    }),
  ),
});

export function registerSendTool(pi: any, client: WatchdogClient): void {
  pi.registerTool({
    name: "whatsapp-send",
    label: "WhatsApp Send",
    description: [
      "Send a WhatsApp message to a whitelisted contact or group.",
      "Supports markdown formatting (converted to WhatsApp bold/italic/mono).",
      "Can attach files via the document parameter — images are sent as WhatsApp images, other files as documents.",
      "Code should always be sent as .txt document attachments, never inline.",
    ],
    parameters: SendParams,

    async execute(
      _toolCallId: string,
      params: { to: string; message: string; document?: string },
      _signal: AbortSignal | undefined,
      onUpdate: ((partial: any) => void) | undefined,
      _ctx: any,
    ) {
      onUpdate?.({
        content: [
          { type: "text", text: `Sending to ${params.to}...` },
        ],
      });

      try {
        const result = await client.send(
          params.to,
          params.message,
          params.document,
        );
        return {
          content: [
            {
              type: "text",
              text: `Message sent to ${params.to} (${result.messageIds.length} message(s))`,
            },
          ],
          details: result,
        };
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Failed to send: ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    },
  });
}

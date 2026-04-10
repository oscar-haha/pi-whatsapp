export interface FormatResult {
  text: string;
  codeAttachments: Array<{ filename: string; content: string }>;
}

export function markdownToWhatsApp(md: string): FormatResult {
  const codeAttachments: Array<{ filename: string; content: string }> = [];
  let attachmentIndex = 0;

  // Extract fenced code blocks into .txt attachments
  let text = md.replace(
    /```(\w*)\n([\s\S]*?)```/g,
    (_match, lang: string, code: string) => {
      attachmentIndex++;
      const ext = lang || "txt";
      const filename = `code-${attachmentIndex}.${ext === "txt" ? "txt" : "txt"}`;
      codeAttachments.push({ filename, content: code.trimEnd() });
      return `[See attached: ${filename}]`;
    },
  );

  // Bold: **text** → *text*
  text = text.replace(/\*\*(.+?)\*\*/g, "*$1*");

  // Italic: remains _text_ (WhatsApp uses same syntax)

  // Inline code: `code` → `code` (WhatsApp supports this natively)

  // Strikethrough: ~~text~~ → ~text~
  text = text.replace(/~~(.+?)~~/g, "~$1~");

  // Strip headers: ## Header → *Header*
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "*$1*");

  // Strip link syntax: [text](url) → text (url)
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)");

  // Strip image syntax: ![alt](url) → (url)
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, "$2");

  // Simplify horizontal rules
  text = text.replace(/^[-*_]{3,}$/gm, "---");

  // Clean up excessive blank lines
  text = text.replace(/\n{3,}/g, "\n\n");

  return { text: text.trim(), codeAttachments };
}

export function chunkMessage(text: string, maxChars = 4000): string[] {
  if (text.length <= maxChars) return [text];

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxChars) {
      chunks.push(remaining);
      break;
    }

    // Try to split at paragraph boundary (double newline)
    let splitAt = remaining.lastIndexOf("\n\n", maxChars);

    // Fall back to sentence boundary
    if (splitAt < maxChars * 0.3) {
      splitAt = remaining.lastIndexOf(". ", maxChars);
      if (splitAt > 0) splitAt += 1; // include the period
    }

    // Fall back to newline
    if (splitAt < maxChars * 0.3) {
      splitAt = remaining.lastIndexOf("\n", maxChars);
    }

    // Hard split as last resort
    if (splitAt < maxChars * 0.3) {
      splitAt = maxChars;
    }

    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }

  return chunks;
}

import type { MailReadingMessage } from './mail.types';

const PREVIEW_LENGTH = 160;

// Quotes have already been deduplicated and anchored in reading order.
// Search the full visible turns before the response trims older bodies.
export function mailSearchMatches(
  messages: MailReadingMessage[],
  keyword?: string,
) {
  const term = keyword?.trim().toLowerCase();
  if (!term) return;
  const matches: { sourceMessageId: string; quotePosition?: number }[] = [];
  for (const message of messages) {
    for (const quote of message.quotedHistory) {
      if (quote.body.toLowerCase().includes(term))
        matches.push({
          sourceMessageId: quote.sourceMessageId,
          quotePosition: quote.position,
        });
    }
    if ((message.authoredBody ?? message.body).toLowerCase().includes(term))
      matches.push({ sourceMessageId: message.id });
  }
  return matches;
}

function preview(body: string): { body: string; bodyDeferred?: true } {
  if (body.length <= PREVIEW_LENGTH) return { body };
  const text = body.replace(/\s+/g, ' ').trim();
  const prefix = Array.from(text.slice(0, PREVIEW_LENGTH * 2 + 1));
  return {
    body:
      prefix.length > PREVIEW_LENGTH
        ? prefix.slice(0, PREVIEW_LENGTH).join('').trimEnd() + '…'
        : text,
    bodyDeferred: true,
  };
}

// Compare complete turns before shortening them. Two different replies can start alike.
export function mailDetailMessages(messages: MailReadingMessage[]) {
  const latest = messages.findLast(
    (m) => m.state === 'received' || m.state === 'sent',
  );
  return messages.map((message) => {
    const { authoredBody, body, quotedHistory, ...fields } = message;
    const text = authoredBody ?? body;
    const part: ReturnType<typeof preview> =
      message !== latest &&
      (message.state === 'received' || message.state === 'sent')
        ? preview(text)
        : { body: text };
    return {
      ...fields,
      ...part,
      refs: undefined,
      hasOriginal: !!message.hasOriginal,
      replyContent: part.bodyDeferred ? null : message.replyContent,
      quotedHistory: quotedHistory.map(({ body, ...quote }) => ({
        ...quote,
        ...preview(body),
      })),
    };
  });
}

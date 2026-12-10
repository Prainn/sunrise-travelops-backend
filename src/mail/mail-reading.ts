import { mailSignature, signatureCard } from './mail-signature';
import type { MailReadingMessage } from './mail.types';

export type StoredReadingMessage = MailReadingMessage & {
  occurredMinute: string;
  sentContent?: MailReadingMessage['replyContent'];
};

function matchKey(sender: string, sentAt: string, body: string) {
  const email = /<([^<>\s]+@[^<>\s]+)>/.exec(sender)?.[1] ?? sender;
  return JSON.stringify([
    email.trim().toLowerCase(),
    sentAt,
    body.replace(/\s+/g, ' ').trim(),
  ]);
}

// Saved editor runs include quoted history. Only expose runs for the visible reply.
function visibleReplyContent(
  content: MailReadingMessage['replyContent'],
  authoredBody: string | null,
) {
  if (!content || authoredBody == null) return content;
  if (!authoredBody) return null;
  const raw = content.map((run) => run.insert).join('');
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith(authoredBody)) return null;
  const start = raw.length - trimmed.length;
  const end = start + authoredBody.length;
  const newline = raw.indexOf('\n', end);
  const visible: NonNullable<typeof content> = [];
  let offset = 0;
  for (const run of content) {
    const next = offset + run.insert.length;
    if (offset < end && next > start) {
      visible.push({
        ...run,
        insert: run.insert.slice(Math.max(0, start - offset), end - offset),
      });
    }
    if (newline >= offset && newline < next) {
      visible.push({ ...run, insert: '\n' });
      return visible;
    }
    offset = next;
  }
  return null;
}

export function orderMailReadingHistory(
  rows: StoredReadingMessage[],
): MailReadingMessage[] {
  const originals = new Map<string, MailReadingMessage>();
  const messages = rows.map(({ occurredMinute, sentContent, ...row }) => {
    const name = row.signature?.split('\n', 1)[0];
    const message: MailReadingMessage = {
      ...row,
      replyContent: sentContent
        ? visibleReplyContent(sentContent, row.authoredBody)
        : row.replyContent,
      ...(name && mailSignature(name) === row.signature
        ? { signatureCard: signatureCard(name) }
        : {}),
      quotedHistory: [],
    };
    if (row.state === 'received' || row.state === 'sent') {
      const body = row.authoredBody ?? row.body;
      originals.set(matchKey(row.sender.email, occurredMinute, body), message);
      if (row.signature)
        originals.set(
          matchKey(
            row.sender.email,
            occurredMinute,
            body + '\n' + row.signature,
          ),
          message,
        );
    }
    return message;
  });

  const seen = new Set<string>();
  for (const [index, row] of rows.entries()) {
    // Walk the source newest first. A matching delivered message anchors the older turns.
    let anchor = messages[index];
    for (const quote of row.quotedHistory) {
      const key = matchKey(quote.sender, quote.sentAt, quote.body);
      const original = originals.get(key);
      if (original) anchor = original;
      else if (!seen.has(key)) {
        anchor.quotedHistory.push(quote);
        seen.add(key);
      }
    }
  }
  for (const message of messages) message.quotedHistory.reverse();
  return messages;
}

import { mailSignature, signatureCard } from './mail-signature';
import type { MailQuotedTurn, MailReadingMessage } from './mail.types';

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

export type SignedMail = Pick<
  StoredReadingMessage,
  | 'internetId'
  | 'occurredMinute'
  | 'signature'
  | 'sender'
  | 'authoredBody'
  | 'body'
  | 'state'
> & { attachments: { fileName: string }[] };

export const signatureLogo = '<lynxtour-signature.png>';
type QuoteText = Pick<MailQuotedTurn, 'sender' | 'sentAt' | 'body'>;

function signatureName(signature: string | null) {
  const name = signature?.split('\n', 1)[0];
  return name && mailSignature(name) === signature ? name : null;
}

// Some clients flatten the HTML signature and append the original filenames.
// Only normalize placeholders inside the signature, never in the authored text.
function parseSignedQuote(quote: QuoteText) {
  const start = quote.body.lastIndexOf(signatureLogo);
  if (start < 0) return;
  const lines = quote.body
    .slice(start + signatureLogo.length)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const files: string[] = [];
  while (lines.length && /^<[^<>]+>$/.test(lines.at(-1)!)) {
    files.push(lines.pop()!.slice(1, -1));
  }
  const signature = lines
    .join(' ')
    .replace(/<lynxtour-whatsapp\.png>\s*(?=WhatsApp:)/, ' ')
    .replace(/(?:·\s*)?<lynxtour-email\.png>\s*(?=Email:)/, ' ')
    .replace(/(?:·\s*)?<lynxtour-website\.png>\s*(?=Website:)/, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    key: matchKey(quote.sender, '', quote.body.slice(0, start)),
    sentAt: quote.sentAt,
    signature,
    files: files.sort(),
  };
}

function matchesSignedQuote(
  sent: SignedMail,
  quote: NonNullable<ReturnType<typeof parseSignedQuote>>,
  refs: string[],
) {
  if (quote.signature !== sent.signature?.replace(/\s+/g, ' ').trim())
    return false;
  if (
    quote.files.length &&
    JSON.stringify(quote.files) !==
      JSON.stringify(sent.attachments.map((a) => a.fileName).sort())
  )
    return false;
  if (quote.sentAt === sent.occurredMinute) return true;
  // Allow a minute boundary only when the reply actually references this message.
  if (
    !sent.internetId ||
    !refs.includes(sent.internetId) ||
    !/^\d{4}-\d\d-\d\d \d\d:\d\d$/.test(quote.sentAt)
  )
    return false;
  const minute = (value: string) =>
    Date.parse(value.replace(' ', 'T') + ':00Z');
  return Math.abs(minute(quote.sentAt) - minute(sent.occurredMinute)) === 60000;
}

export function indexSignedMail(rows: SignedMail[]) {
  const byBody = new Map<string, number[]>();
  rows.forEach((row, index) => {
    if (row.state !== 'sent' || !signatureName(row.signature)) return;
    const key = matchKey(row.sender.email, '', row.authoredBody ?? row.body);
    const indexes = byBody.get(key) ?? [];
    indexes.push(index);
    byBody.set(key, indexes);
  });
  return (quote: QuoteText, refs: string[]) => {
    const parsed = parseSignedQuote(quote);
    if (!parsed) return;
    const candidates = byBody
      .get(parsed.key)
      ?.filter((i) => matchesSignedQuote(rows[i], parsed, refs));
    if (!candidates?.length) return;
    const exact = candidates.filter(
      (i) => rows[i].occurredMinute === parsed.sentAt,
    );
    const matches = exact.length ? exact : candidates;
    return matches.length === 1 ? matches[0] : undefined;
  };
}

// Saved editor runs include quoted history. Only expose runs for the visible reply.
export function visibleReplyContent(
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
  const findSigned = indexSignedMail(rows);
  const messages = rows.map(({ occurredMinute, sentContent, ...row }) => {
    const name = signatureName(row.signature);
    const message: MailReadingMessage = {
      ...row,
      replyContent: sentContent
        ? visibleReplyContent(sentContent, row.authoredBody)
        : row.replyContent,
      ...(name ? { signatureCard: signatureCard(name) } : {}),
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
      let original = originals.get(key);
      if (!original) {
        const sentIndex = findSigned(quote, row.refs);
        if (sentIndex !== undefined) original = messages[sentIndex];
      }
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

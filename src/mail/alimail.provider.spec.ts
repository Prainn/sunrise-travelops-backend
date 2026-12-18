import { ConfigService } from '@nestjs/config';
import { AliMailProvider } from './alimail.provider';
import { replyBody, signatureCard } from './mail-signature';
import { MAILBOX } from './mail.types';

describe('AliMail mailbox contract', () => {
  const requestUrl = (input: Parameters<typeof fetch>[0]) =>
    new URL(input instanceof Request ? input.url : input);
  const json = (value: unknown) => new Response(JSON.stringify(value));
  const config = new ConfigService({
    ALIMAIL_ENABLED: 'true',
    ALIMAIL_CLIENT_ID: 'test',
    ALIMAIL_CLIENT_SECRET: 'fixture',
  });
  afterEach(() => jest.restoreAllMocks());
  it('keeps one blank line between the closing and signature', () => {
    const text = 'Hello,\n\nKind regards,\n';
    const { bodyText, bodyHtml } = replyBody(text, 'Taylor', 'id', [
      { insert: text + '\n' },
    ]);
    expect(bodyText).toMatch(/^Hello,\n\nKind regards,\n\nTaylor\n/);
    expect(bodyHtml).toContain(
      '<div><br></div><div>Kind regards,</div></div><table',
    );
    expect(bodyHtml.match(/height="20"/g)).toHaveLength(1);
  });

  it('keeps numbers flush left, matches their opening text weight and resumes across bullets', () => {
    const body = replyBody('', 'Taylor', 'id', [
      { insert: ' ' },
      { insert: 'First', attributes: { bold: true } },
      { insert: ' explanation' },
      { insert: '\n', attributes: { list: 'ordered' } },
      { insert: 'Bullet', attributes: { bold: true } },
      { insert: '\n', attributes: { list: 'bullet' } },
      { insert: 'Second' },
      { insert: ' bold suffix', attributes: { bold: true } },
      { insert: '\n', attributes: { list: 'ordered' } },
      { insert: 'Paragraph\nNew list' },
      { insert: '\n', attributes: { list: 'ordered' } },
    ]).bodyHtml;
    expect(body.match(/<div role="list">/g)).toHaveLength(2);
    expect(body.match(/<td width="1" align="left"/g)).toHaveLength(3);
    expect(body.match(/<td width="28" align="right"/g)).toHaveLength(1);
    expect(
      Array.from(
        body.matchAll(/white-space:nowrap">(.+?)&nbsp;<\/td>/g),
        (m) => m[1],
      ),
    ).toEqual(['<strong>1.</strong>', '•', '2.', '1.']);
  });

  it('reads individual optional projections and inline attachments without marking the inbox read', async () => {
    const selected: string[] = [];
    const full: Record<string, unknown> = {
      internetMessageId: '<incoming@example.test>',
      internetMessageHeaders: {
        'In-Reply-To': '<parent@example.test>',
        'Auto-Submitted': 'auto-replied',
      },
      body: { bodyHtml: '<p>First</p><p>Second &amp; last</p>' },
      toRecipients: [{ email: MAILBOX }],
      ccRecipients: [],
      replyTo: [],
      receivedDateTime: '2026-11-26T01:02:03Z',
    };
    const http = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => {
        const url = requestUrl(input);
        let response: Response;
        if (url.pathname.endsWith('/token'))
          response = json({ access_token: 'fixture', expires_in: 3600 });
        else {
          expect(init?.method).toBe('GET');
          if (url.pathname.endsWith('/attachments'))
            response = json({
              attachments: [
                { id: 'inline', name: 'photo.png', size: 10, isInline: true },
                {
                  id: 'logo',
                  name: 'lynxtour-signature.png',
                  size: 10,
                  isInline: true,
                  contentId: 'lynxtour-signature@lynxtour.cn',
                },
              ],
            });
          else if (url.searchParams.has('$select')) {
            const key = url.searchParams.get('$select')!;
            selected.push(key);
            expect(key).not.toContain(',');
            response = json({ message: { [key]: full[key] } });
          } else
            response = json({
              message: {
                id: 'provider',
                from: { email: 'sender@example.test' },
                subject: 'Trip',
                hasAttachments: false,
                isRead: false,
              },
            });
        }
        return Promise.resolve(response);
      });
    const mail = await new AliMailProvider(config).message('provider', true);
    expect(mail.automated).toBe(true);
    expect(mail.refs).toEqual(['parent@example.test']);
    expect(mail.body).toBe('First\nSecond & last');
    expect(mail.attachments).toHaveLength(1);
    expect(mail.isRead).toBe(false);
    expect(selected).toContain('receivedDateTime');
    expect(
      http.mock.calls.filter(([url]) =>
        requestUrl(url).pathname.endsWith('/token'),
      ),
    ).toHaveLength(1);
  });
  it.each([true, false])('signed attachment mail, reply %s', async (reply) => {
    const payloads: Record<string, unknown>[] = [];
    const uploads: Buffer[] = [];
    const http = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input, init) => {
        const url = requestUrl(input);
        let response: Response;
        if (url.pathname.endsWith('/token'))
          response = json({ access_token: 'fixture', expires_in: 3600 });
        else if (url.pathname.endsWith('/v2/stream/attachment')) {
          uploads.push(Buffer.from(init?.body as Uint8Array));
          response = json({});
        } else if (init?.method === 'GET')
          response = json({
            message: { internetMessageId: 'reply-1@lynxtour.cn' },
          });
        else {
          payloads.push(
            JSON.parse(
              typeof init?.body === 'string' ? init.body : 'null',
            ) as Record<string, unknown>,
          );
          response = json(
            url.pathname.endsWith('/createUploadSession')
              ? { uploadUrl: '/v2/stream/attachment' }
              : { message: { id: 'draft' } },
          );
        }
        return Promise.resolve(response);
      });
    const provider = new AliMailProvider(config);
    const remote = await provider.createReply({
      mailbox: 'groups@example.test',
      id: 'reply-1',
      parent: reply ? 'parent@example.test' : null,
      references: reply ? ['root@example.test'] : [],
      subject: 'Re: Trip',
      name: 'Taylor',
      to: [{ email: 'customer@example.test' }],
      cc: [],
      body: 'Two < three',
      replyContent: [
        {
          insert: 'Two < three',
          attributes: {
            bold: true,
            italic: true,
            underline: true,
            strike: true,
            color: '#223344',
            background: '#ffff00',
          },
        },
        { insert: '\n', attributes: { list: 'ordered' } },
      ],
    });
    expect(remote.internetId).toBe('reply-1@lynxtour.cn');
    expect(uploads).toHaveLength(0);
    expect(payloads).toHaveLength(1);
    const bytes = Buffer.from('pdf bytes');
    await provider.upload('groups@example.test', remote.id, 'quote.pdf', bytes);
    await provider.send('groups@example.test', remote.id);
    expect(uploads).toEqual([bytes]);
    expect(payloads[0]).toMatchObject({
      message: {
        from: { email: 'groups@example.test' },
        internetMessageHeaders: {
          'Message-ID': 'reply-1@lynxtour.cn',
          'X-TravelOps-Reply': 'reply-1',
        },
        body: {
          bodyText:
            'Two < three\n\nTaylor\nTravel Consultant · Lynxtour\nBespoke Private Tours & Tailor-Made Journeys in Yunnan, China\nWhatsApp: +86 132 1168 5553\nEmail: biz@lynxtour.cn\nWebsite: www.lynxtour.cn\nHANDCRAFTED ITINERARIES · ROUND-THE-CLOCK CONCIERGE SUPPORT · 100% PRIVATE TOURS',
        },
      },
    });
    const message = payloads[0].message as {
      body: { bodyHtml: string };
      internetMessageHeaders: Record<string, string>;
    };
    if (reply) {
      expect(message.internetMessageHeaders).toMatchObject({
        'In-Reply-To': '<parent@example.test>',
        References: '<root@example.test> <parent@example.test>',
      });
    } else {
      expect(message.internetMessageHeaders).not.toHaveProperty('In-Reply-To');
      expect(message.internetMessageHeaders).not.toHaveProperty('References');
    }
    expect(message.body.bodyHtml).toContain(
      '<span style="color:#223344;background-color:#ffff00"><s><u><em><strong>Two &lt; three</strong></em></u></s></span></td></tr></table>',
    );
    expect(
      message.body.bodyHtml.match(/class="lynxtour-signature-logo"/g),
    ).toHaveLength(1);
    expect(message.body.bodyHtml).not.toContain('Best regards');
    expect(message.body.bodyHtml).toContain(
      'ROUND-THE-CLOCK CONCIERGE SUPPORT',
    );
    expect(message.body.bodyHtml).toContain(
      '<!--travelops-reply:reply-1--></body>',
    );
    for (const href of [
      'https://wa.me/8613211685553',
      'mailto:biz@lynxtour.cn',
      'https://lynxtour.cn/',
    ])
      expect(message.body.bodyHtml).toContain('href="' + href + '"');
    expect(replyBody('Hi', 'A&B', 'reply-1').bodyHtml).toContain('A&amp;B');
    const card = signatureCard('Taylor');
    const images = [card.logoUrl, ...card.contacts.map((c) => c.iconUrl)];
    expect(new Set(images).size).toBe(4);
    expect(message.body.bodyHtml).not.toContain('cid:');
    expect(message.body.bodyHtml.match(/<img /g)).toHaveLength(4);
    for (const url of images) {
      expect(url).toMatch(
        /^https:\/\/media\.sunrisevacation\.cn\/prod\/upload\/[a-f0-9-]{36}\/original\.png$/,
      );
      expect(message.body.bodyHtml).toContain(`src="${url}"`);
    }
    expect(
      message.body.bodyHtml.match(/<td valign="middle" width="14"/g),
    ).toHaveLength(3);
    expect(payloads[1]).toEqual({
      attachment: {
        name: 'quote.pdf',
        contentType: 'application/pdf',
        isInline: false,
      },
    });
    expect(payloads[2]).toEqual({ saveToSentItems: true });
    for (const [url] of http.mock.calls) {
      const pathname = requestUrl(url).pathname;
      if (pathname.startsWith('/v2/users/'))
        expect(pathname).toMatch(/^\/v2\/users\/groups%40example\.test\//);
    }
    expect(
      http.mock.calls.filter(([url]) =>
        requestUrl(url).pathname.endsWith('/send'),
      ),
    ).toHaveLength(1);
  });
  it.each([
    undefined,
    'provider-generated-uuid.',
    '<reply-1@lynxtour.cn>',
    'unexpected@example.test',
  ])(
    'rejects an unconfirmed draft Message-ID (%s) before dispatch',
    async (savedId) => {
      const http = jest
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(
          json({ access_token: 'fixture', expires_in: 3600 }),
        )
        .mockResolvedValueOnce(json({ message: { id: 'remote-draft' } }))
        .mockResolvedValueOnce(
          json({ message: { internetMessageId: savedId } }),
        )
        .mockResolvedValueOnce(json({}));
      const provider = new AliMailProvider(config);
      await expect(
        provider.createReply({
          mailbox: MAILBOX,
          id: 'reply-1',
          parent: 'parent@example.test',
          references: [],
          subject: 'Re: Trip',
          name: 'Taylor',
          to: [{ email: 'customer@example.test' }],
          cc: [],
          body: 'Following up',
        }),
      ).rejects.toThrow('ALI_MAIL_DRAFT_MESSAGE_ID_MISMATCH');
      const [cleanupUrl, cleanupRequest] = http.mock.calls.at(-1)!;
      expect(requestUrl(cleanupUrl).pathname).toMatch(
        /\/messages\/batchDelete$/,
      );
      expect(cleanupRequest?.body).toBe(
        JSON.stringify({ ids: ['remote-draft'], deleteType: 'USER_DELETED' }),
      );
      expect(
        http.mock.calls.some(([url]) =>
          requestUrl(url).pathname.endsWith('/send'),
        ),
      ).toBe(false);
    },
  );
});

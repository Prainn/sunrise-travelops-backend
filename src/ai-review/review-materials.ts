import { Injectable } from '@nestjs/common';
import { execFile } from 'node:child_process';
import sharp from 'sharp';
import { EntityManager } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.types';
import { parseInquiryDocument } from '../inquiries/parse-inquiry-document';
import { MailService } from '../mail/mail.service';
import { MediaConfig } from '../media/media.config';
import { WhatsappDocuments } from '../media/media.whatsapp-documents';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { WebsiteService } from '../website/website.service';
export type Source = Awaited<ReturnType<WebsiteService['reviewSource']>>;
export interface Material {
  source: string;
  channel: 'email' | 'whatsapp';
  threadId: string;
  messageId: string;
  at: string;
  speaker: string;
  text: string;
  fileName?: string;
  gap?: string;
}
type Links = { mail: string[]; whatsapp: string[] };
export function scrub(s: string) {
  return s
    .replace(
      /(?:^|\n)(?:Best regards,?|Kind regards,?|此致敬礼)[ \t]*\n[\s\S]*$/i,
      '',
    )
    .replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, '[邮箱已省略]')
    .replace(
      /(?:\+\d[\d ()-]{7,}\d|(?<!\d)1[3-9]\d{9}(?!\d)|(?:tel(?:ephone)?|phone|whatsapp|电话|手机)\s*[:：]?\s*\d[\d ()-]{6,}\d)/gi,
      '[电话已省略]',
    );
}
async function imageText(bytes: Buffer) {
  const png = await sharp(bytes, { limitInputPixels: 40000000 })
    .rotate()
    .resize({
      width: 2400,
      height: 2400,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
  const text = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      'tesseract',
      ['stdin', 'stdout', '-l', 'eng+chi_sim'],
      {
        timeout: 40000,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, OMP_THREAD_LIMIT: '1' },
      },
      (err, out) =>
        err ? reject(new Error(err.message)) : resolve(out.trim()),
    );
    child.stdin?.on('error', reject);
    child.stdin?.end(png);
  });
  if (!text) throw new Error('未识别到文字');
  return text;
}
export function planMaterial({
  inquiry,
  itinerary: i,
  preview,
  config,
}: Source) {
  const cityIds = new Set([
    ...inquiry.destinations,
    ...i.days.flatMap((d) => [
      d.departCityId,
      d.endCityId,
      d.overnightCityId,
      ...(d.viaCityIds ?? []),
      ...d.legs.flatMap((l) => [l.fromCityId, l.toCityId]),
    ]),
  ]);
  const resources = {
    cities: config.cities.filter(
      (c) => c.status === 'enabled' && cityIds.has(c.id),
    ),
    hotels: config.hotels.filter(
      (h) => h.status === 'enabled' && cityIds.has(h.cityId),
    ),
    attractions: config.attractions.filter(
      (a) => a.status === 'enabled' && cityIds.has(a.cityId),
    ),
    routes: config.routes.filter(
      (r) =>
        r.status === 'enabled' &&
        cityIds.has(r.fromCityId) &&
        cityIds.has(r.toCityId),
    ),
    patterns: config.patterns.filter(
      (p) => p.status === 'enabled' && cityIds.has(p.cityId),
    ),
  };
  const days = i.days.map((d) => ({ ...d, internalRemark: undefined }));
  return {
    inquiry: {
      requirements: inquiry.requirements,
      dates: inquiry.serviceDates,
      startDate: inquiry.startDate,
      days: inquiry.plannedDays,
      pax: inquiry.pax,
      destinations: inquiry.destinations,
    },
    itinerary: {
      title: i.title,
      days,
      pax: i.pax,
      serviceDates: i.serviceDates,
      pricingMode: i.hotelPricingMode ?? 'tiered',
      prices:
        i.hotelPricingMode === 'nightly'
          ? i.nightlyVehiclePrices
          : i.vehiclePrices,
    },
    english: preview?.english,
    chinese: preview?.chinese,
    warnings: preview?.issues,
    resources,
  };
}
@Injectable()
export class ReviewMaterials {
  constructor(
    private readonly mail: MailService,
    private readonly wa: WhatsappService,
    private readonly docs: WhatsappDocuments,
    private readonly media: MediaConfig,
  ) {}
  async links(
    id: string,
    user: AuthenticatedUser,
    m: EntityManager,
  ): Promise<Links> {
    const mail = user.permissions.includes('mail:thread:list')
      ? await this.mail.visibleReviewThreads(id, user, m)
      : [];
    const candidates = user.permissions.includes('whatsapp:conversation:list')
      ? await m.query<{ id: string }[]>(
          'SELECT id FROM whatsapp_conversations WHERE inquiry_id=$1 ORDER BY id',
          [id],
        )
      : [];
    const whatsapp = candidates.length
      ? await this.wa.visibleConversationIds(
          candidates.map((c) => c.id),
          user,
        )
      : [];
    return { mail: mail.map((t) => t.id), whatsapp };
  }
  private async attachment(
    base: Material,
    name: string,
    read: () => Promise<{ name: string; bytes: Buffer }>,
  ): Promise<Material> {
    const item = {
      ...base,
      source: base.source + '/' + scrub(name),
      fileName: scrub(name),
      text: '',
    };
    try {
      const file = await read();
      const text = /\.(pdf|docx?)$/i.test(file.name)
        ? (
            await parseInquiryDocument(
              { originalname: file.name, buffer: file.bytes },
              20 * 1024 * 1024,
            )
          ).text
        : await imageText(file.bytes);
      return {
        ...item,
        fileName: scrub(file.name),
        source: base.source + '/' + scrub(file.name),
        text: scrub(text),
      };
    } catch {
      return { ...item, gap: '附件未能提取可核验文字，请人工核对' };
    }
  }
  async collect(links: Links, inquiryId: string, user: AuthenticatedUser) {
    const rows: Material[] = [];
    for (const id of links.mail) {
      const thread = await this.mail.detail(id, user);
      if (thread.inquiryId !== inquiryId) throw new Error('来源关联已变化');
      for (const m of thread.messages.filter(
        (m) => m.state === 'received' || m.state === 'sent',
      )) {
        const base: Material = {
          source: '邮件/' + m.id,
          channel: 'email',
          threadId: id,
          messageId: m.id,
          at: new Date(m.occurredAt).toISOString(),
          speaker: m.direction === 'inbound' ? '客户' : '我方',
          text: scrub(
            (m.authoredBody ?? m.body).replace(m.signature || '\u0000', ''),
          ),
        };
        rows.push(base);
        for (const q of m.quotedHistory)
          rows.push({
            ...base,
            source: '邮件引用/' + q.sourceMessageId + '/' + q.position,
            messageId: q.sourceMessageId,
            at: q.sentAt,
            speaker: q.sender
              .toLowerCase()
              .includes(thread.mailbox.toLowerCase())
              ? '我方（历史引用）'
              : '外部发件人（历史引用）',
            text: scrub(q.body),
          });
        for (const f of m.attachments)
          rows.push(
            await this.attachment(base, f.fileName, () =>
              this.mail.reviewAttachment(id, f.id, user),
            ),
          );
      }
    }
    for (const id of links.whatsapp) {
      const c = await this.wa.conversation(id, user);
      if (c.inquiryId !== inquiryId) throw new Error('来源关联已变化');
      let beforeSeq: string | undefined;
      for (;;) {
        const { list } = await this.wa.messages(
          id,
          { page: 1, pageSize: 100, beforeSeq },
          user,
        );
        for (const m of list) {
          if (
            m.presentation.hidden ||
            m.presentation.interaction ||
            !['received', 'sent', 'accepted', 'delivered', 'read'].includes(
              m.status,
            )
          )
            continue;
          const base: Material = {
            source: 'WhatsApp/' + m.id,
            channel: 'whatsapp',
            threadId: id,
            messageId: m.id,
            at: new Date(m.presentation.editedAt ?? m.occurredAt).toISOString(),
            speaker: m.direction === 'inbound' ? '客户' : '我方',
            text: scrub(m.presentation.text),
          };
          rows.push(base);
          if (m.kind === 'document') {
            const name =
              typeof m.attachment?.fileName === 'string'
                ? m.attachment.fileName
                : '文档';
            rows.push(
              await this.attachment(base, name, () =>
                this.docs.reviewAttachment(id, m.id),
              ),
            );
          }
          if (m.kind === 'image') {
            const asset = m.attachment?.media as
              | { originalUrl?: string; name?: string; size?: number }
              | undefined;
            rows.push(
              await this.attachment(base, asset?.name ?? '图片', async () => {
                if (
                  !asset?.originalUrl ||
                  !this.media.publicOrigin ||
                  new URL(asset.originalUrl).origin !==
                    new URL(this.media.publicOrigin).origin
                )
                  throw new Error('图片未归档');
                const res = await fetch(asset.originalUrl, {
                  redirect: 'error',
                  signal: AbortSignal.timeout(25000),
                });
                const size = Number(res.headers.get('content-length'));
                if (!res.ok || !size || size > 20 * 1024 * 1024) {
                  await res.body?.cancel();
                  throw new Error('图片无法读取');
                }
                return {
                  name: 'image',
                  bytes: Buffer.from(await res.arrayBuffer()),
                };
              }),
            );
          }
        }
        if (list.length < 100) break;
        beforeSeq = list.reduce(
          (min, m) => (BigInt(m.seq) < BigInt(min) ? m.seq : min),
          list[0].seq,
        );
      }
    }
    return rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
}

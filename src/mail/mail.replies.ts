import { validateReplyContent } from './mail-format';
import { mailSignature } from './mail-signature';
import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedUser } from '../auth/auth.types';
import { BusinessException } from '../common/exceptions/business.exception';
import { outboundPaused } from '../common/integration-runtime';
import { MediaConfig } from '../media/media.config';
import { MediaStorage } from '../media/media.storage';
import {
  MAX_DOCUMENT_BYTES,
  decodeUploadFilename,
  validateOutboundPdf,
} from '../media/media.document-format';
import { prepareImage } from '../media/media.images';
import { AliMailError, AliMailProvider } from './alimail.provider';
import {
  insertMailQuotes,
  splitMailBody,
} from '../migrations/support/mail-quoted-body-v1';
import { lockedVehicle, requireGallery } from '../media/vehicle-gallery';
import { vehiclePdfVersion, renderVehiclePdf } from './vehicle-pdf';
import {
  AttachVehiclePdfDto,
  ComposeMailDto,
  MailVersionDto,
  SaveMailDraftDto,
  SendMailDto,
} from './mail.dto';
import { MailRuntime } from './mail-runtime.service';
import { MailService, mailVersion, messageColumns } from './mail.service';
import {
  MailAddress,
  MailMessage,
  mailFail,
  outboundAttachmentType,
  requireMail,
} from './mail.types';
import { mailObjectKey, safeMailFileName } from './mail.sync';

function replyRecipients(
  original: Pick<
    MailMessage,
    'direction' | 'recipients' | 'replyTo' | 'sender'
  >,
  mailbox: string,
): MailAddress[] {
  if (original.direction === 'inbound')
    return original.replyTo.length ? original.replyTo : [original.sender];
  return original.recipients.filter(
    ({ email }) => email.toLowerCase() !== mailbox.toLowerCase(),
  );
}

@Injectable()
export class MailReplies {
  constructor(
    private readonly db: DataSource,
    private readonly mail: MailService,
    private readonly provider: AliMailProvider,
    private readonly storage: MediaStorage,
    private readonly media: MediaConfig,
    private readonly runtime: MailRuntime,
  ) {}
  private async reply(
    m: EntityManager,
    thread: string,
    id: string,
    user: AuthenticatedUser,
    lock = false,
  ) {
    const t = await this.mail.thread(thread, user, m, lock);
    this.mail.writable(t, user, 'mail:message:send');
    const [row] = await m.query<MailMessage[]>(
      `SELECT ${messageColumns} FROM mail_messages m WHERE m.id=$1 AND m.thread_id=$2 AND m.deleted_at IS NULL AND m.actor_id=$3 AND m.direction='outbound'${lock ? ' FOR UPDATE OF m' : ''}`,
      [id, thread, user.id],
    );
    if (!row) mailFail('NOT_FOUND', '回复草稿不存在或不可访问', 404);
    return row;
  }
  private editable(row: MailMessage, version: number) {
    if (row.state !== 'draft' && row.state !== 'failed')
      mailFail('CONFLICT', '当前回复不能编辑或重复发送', 409);
    mailVersion(row.version, version);
  }
  private async replySource(
    m: EntityManager,
    thread: string,
    id: string,
    existingDraft = false,
  ) {
    // Older locally sent messages kept their parent ID but not its References.
    const [source] = await m.query<
      Pick<
        MailMessage,
        | 'direction'
        | 'subject'
        | 'sender'
        | 'recipients'
        | 'replyTo'
        | 'internetId'
        | 'refs'
      >[]
    >(
      `SELECT m.direction,m.subject,m.sender,m.recipients,m.reply_to AS "replyTo",m.internet_id AS "internetId",
        CASE WHEN cardinality(m.refs)=0 AND parent.internet_id IS NOT NULL THEN array_append(parent.refs,parent.internet_id)
             ELSE m.refs END AS refs
        FROM mail_messages m LEFT JOIN mail_messages parent ON parent.id=m.original_id AND parent.thread_id=m.thread_id
        WHERE m.thread_id=$1 AND m.id=$2 AND (m.deleted_at IS NULL OR $3) AND ((m.direction='inbound' AND m.state='received') OR (m.direction='outbound' AND m.state='sent'))`,
      [thread, id, existingDraft],
    );
    if (!source) mailFail('NOT_FOUND', '所选邮件不是此会话的已收发邮件', 404);
    const { internetId } = source;
    if (!internetId)
      mailFail('CONFLICT', '原信缺少邮件标识，无法关联回复', 409);
    return { ...source, internetId };
  }
  async open(thread: string, source: string, user: AuthenticatedUser) {
    return this.db.transaction(async (m) => {
      const t = await this.mail.thread(thread, user, m, true);
      this.mail.writable(t, user, 'mail:message:send');
      const original = await this.replySource(m, thread, source);
      const [existing] = await m.query<{ id: string }[]>(
        "SELECT id FROM mail_messages WHERE original_id=$1 AND actor_id=$2 AND state<>'sent'",
        [source, user.id],
      );
      if (existing) return this.reply(m, thread, existing.id, user);
      const to = replyRecipients(original, t.mailbox);
      const [draft] = await m.query<{ id: string }[]>(
        `INSERT INTO mail_messages(thread_id,original_id,direction,state,subject,sender,recipients,actor_id,is_read)
       VALUES($1,$2,'outbound','draft',$3,$4,$5,$6,true) RETURNING id`,
        [
          thread,
          source,
          /^re\s*:/i.test(original.subject)
            ? original.subject
            : 'Re: ' + original.subject,
          JSON.stringify({ email: t.mailbox }),
          JSON.stringify(to),
          user.id,
        ],
      );
      return this.reply(m, thread, draft.id, user);
    });
  }
  private async composeOwner(mailbox: string, user: AuthenticatedUser) {
    requireMail(user, 'mail:message:send');
    const { mailboxes, canSwitch } = await this.mail.mailboxAccess(user);
    if (!mailboxes.length) mailFail('CONFLICT', '邮箱接入尚未启用', 409);
    if (!(canSwitch ? mailboxes : mailboxes.slice(0, 1)).includes(mailbox))
      mailFail('AUTH_FORBIDDEN', '无权使用该发件邮箱', 403);
    return canSwitch ? null : user.id;
  }
  async compose(input: ComposeMailDto, user: AuthenticatedUser) {
    const owner = await this.composeOwner(input.mailbox, user);
    return this.db.transaction(async (m) => {
      const [thread] = await m.query<{ id: string }[]>(
        `INSERT INTO mail_threads(mailbox,subject,customer_email,owner_id,last_at,has_inbound)
         VALUES($1,$2,$3,$4,now(),false) RETURNING id`,
        [input.mailbox, input.subject, input.to[0]?.toLowerCase() ?? '', owner],
      );
      const [draft] = await m.query<{ id: string }[]>(
        `INSERT INTO mail_messages(thread_id,direction,state,subject,sender,actor_id,is_read)
         VALUES($1,'outbound','draft',$2,$3,$4,true) RETURNING id`,
        [thread.id, input.subject, { email: input.mailbox }, user.id],
      );
      await this.writeContent(m, draft.id, input);
      return this.reply(m, thread.id, draft.id, user);
    });
  }
  private async writeContent(
    m: EntityManager,
    id: string,
    input: Omit<SaveMailDraftDto, 'version'>,
  ) {
    if (input.replyContent)
      validateReplyContent(input.body, input.replyContent);
    const { authoredBody, quotes } = splitMailBody(input.body);
    const addresses = (items: string[]) =>
      JSON.stringify(items.map((email) => ({ email })));
    await m.query(
      `UPDATE mail_messages SET state='draft',body=$2,subject=$3,recipients=$4,cc=$5,authored_body=$6,reply_content=$7,version=version+1,updated_at=now() WHERE id=$1`,
      [
        id,
        input.body,
        input.subject,
        addresses(input.to),
        addresses(input.cc),
        authoredBody,
        input.replyContent ? JSON.stringify(input.replyContent) : null,
      ],
    );
    await m.query('DELETE FROM mail_message_quotes WHERE message_id=$1', [id]);
    await insertMailQuotes(m, id, quotes);
  }
  async save(
    thread: string,
    id: string,
    input: SaveMailDraftDto,
    user: AuthenticatedUser,
  ) {
    return this.db.transaction(async (m) => {
      const draft = await this.reply(m, thread, id, user, true);
      this.editable(draft, input.version);
      await this.writeContent(m, id, input);
      if (!draft.originalId) {
        await m.query(
          'UPDATE mail_threads SET subject=$2,customer_email=$3,last_at=now() WHERE id=$1 AND NOT has_inbound',
          [thread, input.subject, input.to[0]?.toLowerCase() ?? ''],
        );
      }
      return this.reply(m, thread, id, user);
    });
  }
  async discard(
    thread: string,
    id: string,
    input: MailVersionDto,
    user: AuthenticatedUser,
  ) {
    return this.db.transaction(async (m) => {
      const draft = await this.reply(m, thread, id, user, true);
      this.editable(draft, input.version);
      // Keep the OSS cleanup job reachable after the draft itself is gone.
      await m.query(
        'UPDATE mail_attachments SET message_id=NULL,removed_at=coalesce(removed_at,now()),retry_at=now() WHERE message_id=$1',
        [id],
      );
      await m.query('DELETE FROM mail_messages WHERE id=$1', [id]);
      if (!draft.originalId) {
        // A rejected dispatch may already have registered a Message-ID.
        await m.query(
          'DELETE FROM mail_thread_keys WHERE thread_id=$1 AND internet_id=$2',
          [thread, draft.internetId],
        );
        await m.query(
          `DELETE FROM mail_threads t WHERE id=$1 AND NOT has_inbound AND inquiry_id IS NULL
           AND NOT EXISTS(SELECT 1 FROM mail_messages WHERE thread_id=t.id)
           AND NOT EXISTS(SELECT 1 FROM mail_thread_keys WHERE thread_id=t.id)`,
          [thread],
        );
      }
      return { id };
    });
  }
  async attachVehicle(
    thread: string,
    id: string,
    input: AttachVehiclePdfDto,
    user: AuthenticatedUser,
  ) {
    requireMail(user, 'website:config:list');
    requireGallery(this.media);
    this.editable(
      await this.reply(this.db.manager, thread, id, user),
      input.version,
    );
    const environment = this.media.environment;
    const pdfId = randomUUID();
    let uploadedKey: string | undefined;
    try {
      return await this.db.transaction(async (m) => {
        // Serialize creation for a vehicle, including across API replicas.
        // Do not lock the thread during image downloads.
        const vehicle = await lockedVehicle(
          m,
          this.media,
          input.vehicleId,
          input.vehicleVersion,
        );
        if (vehicle.status !== 'enabled' || !vehicle.photos.length)
          mailFail('CONFLICT', '车型已停用或没有可用照片，请重新选择', 409);
        const version = vehiclePdfVersion(vehicle);
        const [cached] = await m.query<{ id: string }[]>(
          'SELECT id FROM mail_vehicle_pdfs WHERE environment=$1 AND vehicle_id=$2 AND content_version=$3',
          [environment, vehicle.id, version],
        );
        if (!cached) {
          const bytes = await renderVehiclePdf(vehicle).catch(
            (error: unknown) => {
              if (error instanceof BusinessException) throw error;
              mailFail('CONFLICT', '生成车型 PDF 失败，请稍后重试', 409);
            },
          );
          const name =
            safeMailFileName(
              vehicle.name.replace(/[\\/:*?"<>|\p{Cc}]/gu, '-'),
            ) + '.pdf';
          uploadedKey = mailObjectKey(environment, vehicle.id, pdfId);
          await this.storage.putMail(uploadedKey, bytes, bytes.length);
          await m.query(
            `INSERT INTO mail_vehicle_pdfs(id,environment,vehicle_id,content_version,file_name,size_bytes,object_key)
             VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [
              pdfId,
              environment,
              vehicle.id,
              version,
              name,
              bytes.length,
              uploadedKey,
            ],
          );
        }
        const draft = await this.reply(m, thread, id, user, true);
        this.editable(draft, input.version);
        // The per-message reference never owns the shared OSS key.
        const added = await m.query<{ id: string }[]>(
          `INSERT INTO mail_attachments(message_id,file_name,size_bytes,vehicle_pdf_id)
           SELECT $1,file_name,size_bytes,id FROM mail_vehicle_pdfs WHERE id=$2
           ON CONFLICT (message_id,vehicle_pdf_id) WHERE vehicle_pdf_id IS NOT NULL AND removed_at IS NULL
           DO NOTHING RETURNING id`,
          [id, cached?.id ?? pdfId],
        );
        if (!added.length) return draft;
        await m.query(
          'UPDATE mail_messages SET version=version+1,updated_at=now() WHERE id=$1',
          [id],
        );
        return this.reply(m, thread, id, user);
      });
    } catch (error) {
      if (uploadedKey) {
        const [saved] = await this.db.query<{ id: string }[]>(
          'SELECT id FROM mail_vehicle_pdfs WHERE id=$1',
          [pdfId],
        );
        if (!saved)
          await this.storage.remove([uploadedKey]).catch(() => undefined);
      }
      throw error;
    }
  }
  async attach(
    thread: string,
    id: string,
    file: Express.Multer.File | undefined,
    user: AuthenticatedUser,
  ) {
    if (!file?.buffer.length) mailFail('VALIDATION_ERROR', '请选择附件', 400);
    return this.attachMany(thread, id, [file], user);
  }
  private async attachmentName(file: Express.Multer.File) {
    if (!file?.buffer.length) mailFail('VALIDATION_ERROR', '请选择附件', 400);
    let name: string;
    const type = outboundAttachmentType(file.originalname);
    if (!type) mailFail('VALIDATION_ERROR', '仅支持发送 PDF 和图片附件', 400);
    if (type === 'application/pdf')
      name = (await validateOutboundPdf(file.buffer, file.originalname))
        .fileName;
    else {
      const image = await prepareImage(file.buffer, 'image').catch(
        (error: unknown) => {
          if (error instanceof BusinessException) throw error;
          if (error instanceof Error) {
            if (error.message === 'MEDIA_TOO_LARGE')
              mailFail('MEDIA_TOO_LARGE', '图片不能超过 5 MB', 413);
            if (error.message === 'MEDIA_TYPE_INVALID')
              mailFail('VALIDATION_ERROR', '请选择有效的图片或 PDF', 400);
          }
          throw error;
        },
      );
      const decoded = decodeUploadFilename(file.originalname);
      name = safeMailFileName(
        decoded.replace(/\.[^./\\]+$/, '') + '.' + image.ext,
      );
    }
    return name;
  }
  async attachMany(
    thread: string,
    id: string,
    files: Express.Multer.File[],
    user: AuthenticatedUser,
  ) {
    await this.reply(this.db.manager, thread, id, user);
    const pending: {
      fileId: string;
      key: string;
      name: string;
      buffer: Buffer;
    }[] = [];
    for (const file of files) {
      const fileId = randomUUID();
      pending.push({
        fileId,
        key: mailObjectKey(this.media.environment, thread, fileId),
        name: await this.attachmentName(file),
        buffer: file.buffer,
      });
    }
    try {
      return await this.db.transaction(async (m) => {
        const draft = await this.reply(m, thread, id, user, true);
        this.editable(draft, draft.version);
        for (const file of pending)
          await this.storage.putMail(file.key, file.buffer, file.buffer.length);
        await m.query(
          `INSERT INTO mail_attachments(id,message_id,file_name,size_bytes,object_key)
       SELECT f.id,$1,f.name,f.size,f.key FROM jsonb_to_recordset($2::jsonb) AS f(id uuid,name text,size int,key text)`,
          [
            id,
            JSON.stringify(
              pending.map(({ fileId, name, key, buffer }) => ({
                id: fileId,
                name,
                key,
                size: buffer.length,
              })),
            ),
          ],
        );
        await m.query(
          'UPDATE mail_messages SET version=version+1,updated_at=now() WHERE id=$1',
          [id],
        );
        return this.reply(m, thread, id, user);
      });
    } catch (error) {
      // Never remove committed objects when a commit acknowledgement is lost.
      const saved = await this.db.query<{ id: string }[]>(
        'SELECT id FROM mail_attachments WHERE id=ANY($1::uuid[])',
        [pending.map((f) => f.fileId)],
      );
      const orphaned = pending
        .filter((f) => !saved.some((row) => row.id === f.fileId))
        .map((f) => f.key);
      if (orphaned.length)
        await this.storage.remove(orphaned).catch(() => undefined);
      throw error;
    }
  }
  async remove(
    thread: string,
    id: string,
    file: string,
    user: AuthenticatedUser,
  ) {
    return this.db.transaction(async (m) => {
      const draft = await this.reply(m, thread, id, user, true);
      this.editable(draft, draft.version);
      await m.query(
        'UPDATE mail_attachments SET removed_at=now(),retry_at=now() WHERE id=$1 AND message_id=$2 AND removed_at IS NULL',
        [file, id],
      );
      await m.query(
        'UPDATE mail_messages SET version=version+1,updated_at=now() WHERE id=$1',
        [id],
      );
      return this.reply(m, thread, id, user);
    });
  }
  private async separateReply(
    m: EntityManager,
    draft: MailMessage,
    mailbox: string,
    user: AuthenticatedUser,
    copied: string[],
  ) {
    const owner = await this.composeOwner(mailbox, user);
    const next = randomUUID();
    await m.query(
      `INSERT INTO mail_threads(id,mailbox,subject,customer_email,owner_id,last_at,has_inbound)
       VALUES($1,$2,$3,$4,$5,now(),false)`,
      [
        next,
        mailbox,
        draft.subject,
        draft.recipients[0].email.toLowerCase(),
        owner,
      ],
    );
    // Ordinary files are bound to a thread path. Shared vehicle PDFs keep their reference.
    const files = await m.query<
      { id: string; key: string; name: string; size: number }[]
    >(
      `SELECT id,object_key AS key,file_name AS name,size_bytes::integer AS size
       FROM mail_attachments WHERE message_id=$1 AND removed_at IS NULL AND vehicle_pdf_id IS NULL FOR UPDATE`,
      [draft.id],
    );
    for (const file of files) {
      const env = this.media.environment;
      if (
        file.key !== mailObjectKey(env, draft.threadId, file.id) ||
        file.size > MAX_DOCUMENT_BYTES
      )
        mailFail('CONFLICT', '附件暂不可读取', 409);
      const key = mailObjectKey(env, next, file.id);
      try {
        const { url } = await this.storage.signDocument(
          file.key,
          'download',
          file.name,
        );
        const source = await this.storage.openPrivateObject(
          file.key,
          url,
          file.size,
        );
        copied.push(key);
        await this.storage.putMail(
          key,
          Buffer.from(await new Response(source).arrayBuffer()),
          file.size,
        );
      } catch {
        mailFail('CONFLICT', '附件转存失败，未发送邮件，请稍后重试', 409);
      }
      // The existing cleanup worker only sees the previous object after commit.
      await m.query(
        `INSERT INTO mail_attachments(file_name,size_bytes,object_key,removed_at)
         SELECT file_name,size_bytes,object_key,now() FROM mail_attachments WHERE id=$1`,
        [file.id],
      );
      await m.query('UPDATE mail_attachments SET object_key=$2 WHERE id=$1', [
        file.id,
        key,
      ]);
    }
    // An explicitly rejected attempt may already have registered its Message-ID.
    await m.query(
      'UPDATE mail_thread_keys SET thread_id=$1 WHERE thread_id=$2 AND internet_id=$3',
      [next, draft.threadId, draft.internetId],
    );
    await m.query(
      'UPDATE mail_messages SET thread_id=$2,original_id=NULL WHERE id=$1',
      [draft.id, next],
    );
    return next;
  }
  async send(
    thread: string,
    id: string,
    input: SendMailDto,
    user: AuthenticatedUser,
  ) {
    const copied: string[] = [];
    const preparing = this.db.transaction(async (m) => {
      const { outboundEnabled } = await this.runtime.state(m, true);
      const draft = await this.reply(m, thread, id, user, true);
      if (['preparing', 'sending', 'sent', 'unknown'].includes(draft.state))
        return null;
      this.editable(draft, input.version);
      if (!this.provider.enabled) mailFail('CONFLICT', '邮箱接入尚未启用', 409);
      if (!outboundEnabled) outboundPaused();
      if (!draft.subject.trim().replace(/^(?:re\s*:\s*)+/i, ''))
        mailFail('VALIDATION_ERROR', '请填写邮件主题', 400);
      if (
        !draft.recipients.length ||
        (!draft.body.trim() && !draft.attachments.length)
      )
        mailFail('VALIDATION_ERROR', '请补全收件人及邮件内容', 400);
      if (
        draft.attachments.some((file) => !outboundAttachmentType(file.fileName))
      )
        mailFail('VALIDATION_ERROR', '请先移除非 PDF 或图片的附件再发送', 400);
      let original = draft.originalId
        ? await this.replySource(m, thread, draft.originalId, true)
        : null;
      const [{ name, mailbox }] = await m.query<
        { name: string; mailbox: string }[]
      >(
        'SELECT trim(u.english_name) AS name,t.mailbox FROM users u JOIN mail_threads t ON t.id=$2 WHERE u.id=$1',
        [user.id, thread],
      );
      if (!name)
        mailFail('VALIDATION_ERROR', '请先在账号资料中填写英文名', 400);
      const previous = new Set(
        original
          ? replyRecipients(original, mailbox).map(({ email }) =>
              email.trim().toLowerCase(),
            )
          : [],
      );
      const replaced =
        !!original &&
        !draft.recipients.some(({ email }) =>
          previous.has(email.trim().toLowerCase()),
        );
      if (replaced && !input.asNew)
        throw new BusinessException({
          code: 'CONFLICT',
          status: 409,
          message: '收件人已全部更换，请转为新邮件发送',
          details: { reason: 'MAIL_RECIPIENTS_CHANGED' },
        });
      if (input.asNew && !replaced)
        mailFail('CONFLICT', '当前草稿无需转为新邮件，请刷新后重试', 409);
      const target = replaced
        ? await this.separateReply(m, draft, mailbox, user, copied)
        : thread;
      if (replaced) original = null;
      const signature = mailSignature(name);
      const references = original
        ? [
            ...original.refs.filter((ref) => ref !== original.internetId),
            original.internetId,
          ]
        : [];
      await m.query(
        `UPDATE mail_messages SET state='preparing',version=version+1,signature=$2,internet_id=NULL,refs=$3,remote_draft_id=NULL,updated_at=now() WHERE id=$1`,
        [id, signature, references],
      );
      return {
        mailbox,
        target,
        draft,
        name,
        parent: original?.internetId ?? null,
        references,
      };
    });
    const job = await preparing.catch(async (error: unknown) => {
      // A lost commit response must never cause deletion of a live attachment.
      if (copied.length) {
        const [saved] = await this.db.query<{ id: string }[]>(
          'SELECT id FROM mail_attachments WHERE object_key=ANY($1::text[]) LIMIT 1',
          [copied],
        );
        if (!saved) await this.storage.remove(copied).catch(() => undefined);
      }
      throw error;
    });
    if (!job) return this.reply(this.db.manager, thread, id, user);
    const revision = job.draft.version + 1;
    let dispatch = false;
    try {
      const remote = await this.provider.createReply({
        mailbox: job.mailbox,
        id,
        name: job.name,
        parent: job.parent,
        references: job.references,
        subject: job.draft.subject,
        to: job.draft.recipients,
        cc: job.draft.cc,
        body: job.draft.body,
        replyContent: job.draft.replyContent,
      });
      for (const file of job.draft.attachments) {
        const [row] = await this.db.query<{ key: string }[]>(
          `SELECT coalesce(a.object_key,p.object_key) AS key FROM mail_attachments a
           LEFT JOIN mail_vehicle_pdfs p ON p.id=a.vehicle_pdf_id AND p.environment=$3
           WHERE a.id=$1 AND a.message_id=$2 AND a.removed_at IS NULL`,
          [file.id, id, this.media.environment],
        );
        if (!row?.key) throw new Error('MAIL_OSS_KEY_MISSING');
        const { url } = await this.storage.signDocument(
          row.key,
          'send',
          file.fileName,
        );
        const response = await fetch(url, {
          redirect: 'error',
          signal: AbortSignal.timeout(60000),
        });
        if (!response.ok) throw new Error('MAIL_OSS_READ_FAILED');
        const bytes = Buffer.from(await response.arrayBuffer());
        if (bytes.length !== file.sizeBytes) throw new Error('MAIL_OSS_SIZE');
        await this.provider.upload(
          job.mailbox,
          remote.id,
          file.fileName,
          bytes,
        );
      }
      const changed = await this.db.query<{ id: string }[]>(
        `WITH changed AS (UPDATE mail_messages SET state='sending',remote_draft_id=$2,internet_id=$4,updated_at=now()
           WHERE id=$1 AND state='preparing' AND version=$3 RETURNING id,thread_id),
         bound AS (INSERT INTO mail_thread_keys(mailbox,internet_id,thread_id)
           SELECT $5,$4,thread_id FROM changed ON CONFLICT DO NOTHING)
         SELECT id FROM changed`,
        [id, remote.id, revision, remote.internetId, job.mailbox],
      );
      if (!changed.length) mailFail('CONFLICT', '回复状态已更新', 409);
      dispatch = true;
      await this.provider.send(job.mailbox, remote.id);
      await this.db.transaction(async (m) => {
        await m.query(
          "UPDATE mail_messages SET state='sent',occurred_at=now(),updated_at=now(),version=version+1 WHERE id=$1 AND state='sending'",
          [id],
        );
        await m.query(
          'UPDATE mail_threads SET last_at=greatest(last_at,now()) WHERE id=$1',
          [job.target],
        );
      });
    } catch (error) {
      const rejected =
        error instanceof AliMailError &&
        error.status >= 400 &&
        error.status < 500 &&
        ![408, 409].includes(error.status);
      const state = dispatch && !rejected ? 'unknown' : 'failed';
      await this.db.query(
        "UPDATE mail_messages SET state=$2,version=version+1,updated_at=now() WHERE id=$1 AND version=$3 AND state IN ('preparing','sending')",
        [id, state, revision],
      );
    }
    return this.reply(this.db.manager, job.target, id, user);
  }
}

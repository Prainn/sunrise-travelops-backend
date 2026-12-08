import { Injectable } from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import { AuthenticatedUser } from '../auth/auth.types';
import { PaginationQueryDto } from '../common/dto/pagination-query.dto';
import { BusinessException } from '../common/exceptions/business.exception';
import { MailService } from '../mail/mail.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import {
  customerManager,
  editable,
  readable,
  teamJoin,
} from './customer-access';
import { CustomerProfileDto, CustomerSourceDto } from './customer.dto';

type Source = {
  channel: 'mail' | 'whatsapp';
  id: string;
  threadId: string | null;
};
type Customer = {
  id: string;
  name: string;
  preferences: string;
  countryName: string | null;
  tourCount: number;
  lastBookedAt: Date | null;
  lastDepartureDate: string | null;
  lastContactAt: Date | null;
  lastFollowerName: string | null;
  canEdit: boolean;
  version: number;
  sources: Source[];
};
function missing(): never {
  throw new BusinessException({
    code: 'NOT_FOUND',
    message: '客户或来源不存在或不可访问',
    status: 404,
  });
}
function conflict(message: string): never {
  throw new BusinessException({ code: 'CONFLICT', message, status: 409 });
}

@Injectable()
export class CustomersService {
  constructor(
    private readonly db: DataSource,
    private readonly mail: MailService,
    private readonly whatsapp: WhatsappService,
  ) {}

  async list(query: PaginationQueryDto, user: AuthenticatedUser) {
    const params = [
      user.id,
      customerManager(user),
      query.keyword?.trim() ?? '',
    ];
    const from = `FROM website_customers c ${teamJoin} WHERE ${readable}
      AND ($3='' OR strpos(lower(c.name),lower($3))>0)`;
    const { total, rows } = await this.db.transaction(
      'REPEATABLE READ',
      async (m) => {
        const [count] = await m.query<{ total: number }[]>(
          `SELECT count(*)::int total ${from}`,
          params,
        );
        const rows = await m.query<Customer[]>(
          `WITH visible AS (
        SELECT c.*, team.country_name AS "countryName",${editable} AS "canEdit" ${from}
      )
      SELECT v.*,stats.count AS "tourCount",last.created_at AS "lastBookedAt",last.start_date::text AS "lastDepartureDate",
        contact.occurred_at AS "lastContactAt",contact.nickname AS "lastFollowerName",
        coalesce((SELECT jsonb_agg(jsonb_build_object('channel',CASE WHEN s.mail_id IS NULL THEN 'whatsapp' ELSE 'mail' END,
          'id',coalesce(s.mail_id,s.chat_id),'threadId',msg.thread_id) ORDER BY s.mail_id,s.chat_id)
          FROM website_customer_sources s LEFT JOIN mail_messages msg ON msg.id=s.mail_id WHERE s.customer_id=v.id),'[]') sources
      FROM visible v
      CROSS JOIN LATERAL (SELECT count(*)::int count FROM tours t WHERE t.website_customer_id=v.id AND t.status='active') stats
      LEFT JOIN LATERAL (SELECT created_at,start_date FROM tours t WHERE t.website_customer_id=v.id AND t.status='active'
        ORDER BY created_at DESC,id DESC LIMIT 1) last ON true
      LEFT JOIN LATERAL (SELECT r.occurred_at,u.nickname FROM website_customer_replies r JOIN users u ON u.id=r.actor_id
        WHERE r.customer_id=v.id ORDER BY r.occurred_at DESC,r.id DESC LIMIT 1) contact ON true
      ORDER BY last.created_at DESC NULLS LAST,v.id LIMIT $4 OFFSET $5`,
          [...params, query.pageSize, (query.page - 1) * query.pageSize],
        );
        return { rows, total: count.total };
      },
    );
    const sources = rows.flatMap((row) => row.sources);
    const ids = (channel: Source['channel']) =>
      sources.filter((s) => s.channel === channel).map((s) => s.id);
    const [mail, chat] = await Promise.all([
      user.permissions.includes('mail:thread:list') && ids('mail').length
        ? this.mail.visibleCustomerMailIds(ids('mail'), user)
        : [],
      user.permissions.includes('whatsapp:conversation:list') &&
      ids('whatsapp').length
        ? this.whatsapp.visibleConversationIds(ids('whatsapp'), user)
        : [],
    ]);
    const allowed = { mail: new Set(mail), whatsapp: new Set(chat) };
    const list = rows.map((row) => ({
      ...row,
      canEdit:
        row.canEdit && user.permissions.includes('website:customer:update'),
      sources: row.sources.map((s) =>
        allowed[s.channel].has(s.id)
          ? { ...s, canOpen: true }
          : { channel: s.channel, id: null, threadId: null, canOpen: false },
      ),
    }));
    return { list, total, page: query.page, pageSize: query.pageSize };
  }

  private async lock(
    m: EntityManager,
    id: string,
    version: number,
    user: AuthenticatedUser,
  ) {
    const [row] = await m.query<{ version: number; writable: boolean }[]>(
      `SELECT c.version,${editable} AS writable FROM website_customers c
      ${teamJoin} WHERE c.id=$3 AND ${readable} FOR UPDATE OF c`,
      [user.id, customerManager(user), id],
    );
    if (!row) missing();
    if (!row.writable)
      throw new BusinessException({
        code: 'AUTH_FORBIDDEN',
        message: '历史跟进客户只读',
        status: 403,
      });
    if (row.version !== version) conflict('客户资料已更新，请刷新');
  }
  async update(id: string, input: CustomerProfileDto, user: AuthenticatedUser) {
    return this.db.transaction(async (m) => {
      await this.lock(m, id, input.version, user);
      const [row] = await m.query<{ version: number }[]>(
        'UPDATE website_customers SET name=$2,preferences=$3,version=version+1 WHERE id=$1 RETURNING version',
        [id, input.name, input.preferences],
      );
      return row;
    });
  }

  async source(
    id: string,
    channel: Source['channel'],
    sourceId: string,
    input: CustomerSourceDto,
    user: AuthenticatedUser,
  ) {
    return this.db.transaction(async (m) => {
      await this.lock(m, id, input.version, user);
      if (channel === 'mail') {
        const [msg] = await m.query<{ thread_id: string }[]>(
          `SELECT thread_id FROM mail_messages WHERE id=$1 AND direction='inbound' AND deleted_at IS NULL`,
          [sourceId],
        );
        if (!msg) missing();
        await this.mail.thread(msg.thread_id, user, m, true);
        if (input.included) {
          const others = await m.query<unknown[]>(
            `SELECT 1 FROM website_customer_sources s JOIN mail_messages msg ON msg.id=s.mail_id
            WHERE msg.thread_id=$1 AND s.customer_id<>$2 LIMIT 1`,
            [msg.thread_id, id],
          );
          if (others.length) conflict('该邮件会话已关联其他客户');
        }
      } else await this.whatsapp.conversation(sourceId, user, m, true);
      const column = channel === 'mail' ? 'mail_id' : 'chat_id';
      const current = await m.query<{ customer_id: string }[]>(
        `SELECT customer_id FROM website_customer_sources WHERE ${column}=$1`,
        [sourceId],
      );
      const included = current.some((row) => row.customer_id === id);
      if (input.included === included) return { version: input.version };
      if (input.included && current.length) conflict('该来源已关联其他客户');
      await m.query(
        `INSERT INTO website_customer_source_choices(customer_id,${column},included) VALUES($1,$2,$3)
        ON CONFLICT(customer_id,mail_id,chat_id) DO UPDATE SET included=excluded.included`,
        [id, sourceId, input.included],
      );
      const [row] = await m.query<{ version: number }[]>(
        'UPDATE website_customers SET version=version+1 WHERE id=$1 RETURNING version',
        [id],
      );
      return row;
    });
  }
}

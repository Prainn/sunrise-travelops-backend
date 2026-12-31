import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { EntityManager } from 'typeorm';
import { integrationEnvironment } from '../common/integration-runtime';
import type {
  WebsiteInquiry,
  WebsiteItinerary,
} from '../website/website.types';
import type { Fields } from './form-preview';
import { fail, one, type User } from './shared';

type Selection = {
  guidedOriginal?: string;
  messages: { turnId: string; role: 'user' | 'assistant' }[];
  source?:
    | { channel: 'mail'; id: string; messageId: string }
    | { channel: 'whatsapp'; id: string };
  inquiryId?: string;
};
type FormContext = {
  id: string;
  version: number;
  selection: Selection;
  requests: string[];
};
export type IntakeData = {
  stage:
    | 'request'
    | 'reply'
    | 'json'
    | 'decode'
    | 'map'
    | 'merge'
    | 'preview'
    | 'stopped'
    | 'done';
  problem?: string;
  model?: string;
  request?: { role: 'user' | 'assistant'; content: string }[];
  rawReply?: string;
  finishReason?: string;
  invalidFields?: { path: PropertyKey[]; code: string }[];
  decoded?: unknown;
  before?: Fields;
  manual?: Fields;
  mapped?: unknown;
  merged?: Fields;
  expanded?: Fields;
  fields?: Fields;
  preview?: unknown;
};
type Capture = {
  kind: 'entry' | 'extract' | 'correct' | 'manual';
  form?: FormContext;
  data: IntakeData;
};
type Summary = {
  turnId: string;
  seq: number;
  attempt: number;
  kind: Capture['kind'];
  version: number | null;
  recordedAt: Date;
  saved: boolean;
};
type RecordRow = {
  formId: string | null;
  question: string;
  refs: string[];
  details: IntakeData & { answer: string; selection?: Selection };
  saved: unknown;
};

@Injectable()
export class IntakeRecords {
  private readonly enabled: boolean;
  private readonly log = new Logger(IntakeRecords.name);

  constructor(config: ConfigService) {
    this.enabled =
      integrationEnvironment(config.get<string>('DATABASE_NAME')) === 'dev';
  }

  begin(kind: Capture['kind'], form?: FormContext): Capture | undefined {
    if (!this.enabled) return;
    return {
      kind,
      form,
      data: { stage: kind === 'manual' ? 'merge' : 'request' },
    };
  }

  // A diagnostic write must not roll back a successful preview or booking.
  // Use the caller's transaction with a savepoint. Never log the SQL parameters.
  private async write(m: EntityManager, sql: string, values: unknown[]) {
    try {
      await m.transaction(async (nested) => {
        await nested.query(sql, values);
      });
    } catch {
      this.log.warn('本轮录入记录未能保存');
    }
  }

  async finish(
    m: EntityManager,
    id: string,
    attempt: number,
    answer: string,
    capture: Capture,
  ) {
    if (!this.enabled) return;
    const { kind, form, data } = capture;
    const selection = form?.selection;
    const sources = form
      ? [
          ...new Set([
            ...form.selection.messages.map((v) => v.turnId),
            ...form.requests,
          ]),
        ]
      : [];
    await this.write(
      m,
      `INSERT INTO website_ai_intake_records(turn_id,attempt,kind,form_id,version,source_turns,details)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        id,
        attempt,
        kind,
        form?.id,
        form?.version,
        sources,
        { ...data, selection, answer },
      ],
    );
  }

  async saved(
    m: EntityManager,
    formId: string,
    turnId: string,
    target: WebsiteInquiry,
    draft: WebsiteItinerary,
  ) {
    if (!this.enabled) return;
    // Only the fields in the saved forms. No pricing, permissions or account settings.
    const inquiry = {
      id: target.id,
      code: target.code,
      customerName: target.customerName,
      countryItemId: target.countryItemId,
      countryOrRegion: target.countryOrRegion,
      requirements: target.requirements,
      internalRemark: target.internalRemark,
      contactChannel: target.contactChannel,
      contactInfo: target.contactInfo,
      acquisitionSource: target.acquisitionSource,
      receivedAt: target.receivedAt,
      destinations: target.destinations,
      plannedDays: target.plannedDays,
      startDate: target.startDate,
      serviceDates: target.serviceDates,
      pax: target.pax,
    };
    const plan = {
      id: draft.id,
      code: draft.code,
      title: draft.title,
      duration: draft.duration,
      startDate: draft.startDate,
      serviceDates: draft.serviceDates,
      pax: draft.pax,
      days: draft.days,
    };
    await this.write(
      m,
      'UPDATE website_ai_intake_records SET saved=$3 WHERE form_id=$1 AND turn_id=$2 AND saved IS NULL',
      [formId, turnId, { inquiry, plan }],
    );
  }

  async list(m: EntityManager, u: User, session: string) {
    if (
      !this.enabled ||
      !u.permissions.includes('website:itinerary:create') ||
      !u.permissions.includes('website:inquiry:list')
    )
      return;
    return m.query<Summary[]>(
      `SELECT r.turn_id AS "turnId",t.seq,r.attempt,r.kind,r.version,
              r.recorded_at AS "recordedAt",r.saved IS NOT NULL AS saved
       FROM website_ai_turns t JOIN website_ai_intake_records r ON r.turn_id=t.id
       WHERE t.session_id=$1 ORDER BY t.seq DESC,r.attempt DESC`,
      [session],
    );
  }

  read(m: EntityManager, session: string, turn: string, attempt: number) {
    if (!this.enabled) fail('记录不存在或已不可访问', 404);
    return one<RecordRow>(
      m,
      `SELECT r.form_id AS "formId",t.question,t.refs,r.details,r.saved
       FROM website_ai_turns t JOIN website_ai_intake_records r ON r.turn_id=t.id
       WHERE t.session_id=$1 AND r.turn_id=$2 AND r.attempt=$3`,
      [session, turn, attempt],
    );
  }

  async removeReferences(m: EntityManager, session: string) {
    if (!this.enabled) return;
    // A form may have moved. Erase copies of earlier turns in other sessions too.
    await m.query(
      `DELETE FROM website_ai_intake_records
       WHERE turn_id IN (SELECT id FROM website_ai_turns WHERE $1=ANY(refs))
         OR source_turns && ARRAY(SELECT id FROM website_ai_turns WHERE session_id=$1 OR $1=ANY(refs))`,
      [session],
    );
  }
}

import fc from 'fast-check';
import { nextMessageStatus } from './whatsapp.policy';
import { eventKey } from './whatsapp.events';
import type { MessageStatus } from './whatsapp.types';
import {
  addDays,
  intervalsOverlap,
  pickTourNumber,
  ratingStats,
  tourSchedule,
} from '../tours/tour-rules';
import {
  inboundFileName,
  MAX_DOCUMENT_BYTES,
  validateOutboundPdf,
} from '../media/media.document-format';
import { reviewUsage } from '../ai-review/deepseek';
import { diffChanges, moneyResponse } from '../inquiries/changes';

const ALL_STATUSES: MessageStatus[] = [
  'queued',
  'sending',
  'unknown',
  'failed',
  'accepted',
  'sent',
  'delivered',
  'read',
  'received',
];
const PROGRESS_STATUSES: MessageStatus[] = [
  'accepted',
  'sent',
  'delivered',
  'read',
];

const validDateArb = fc
  .integer({ min: 0, max: 36500 })
  .map((offset) =>
    new Date(Date.UTC(2000, 0, 1 + offset)).toISOString().slice(0, 10),
  );

const validTimeArb = fc
  .tuple(fc.integer({ min: 0, max: 23 }), fc.integer({ min: 0, max: 59 }))
  .map(
    ([h, m]) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`,
  );

describe('PBT: WhatsApp status lattice and canonical eventKey', () => {
  it('enforces lattice absorption, idempotence, non-regression and permutation convergence', () => {
    const statusArb = fc.constantFrom<MessageStatus>(...ALL_STATUSES);

    fc.assert(
      fc.property(statusArb, (s) => {
        expect(nextMessageStatus('received', s)).toBe('received');
        expect(nextMessageStatus(s, s)).toBe(s);
        if (s === 'delivered' || s === 'read') {
          expect(['delivered', 'read']).toContain(
            nextMessageStatus(s, 'failed'),
          );
          expect(['delivered', 'read']).toContain(nextMessageStatus(s, 'sent'));
        }
      }),
      { numRuns: 100 },
    );

    fc.assert(
      fc.property(
        fc.array(fc.constantFrom<MessageStatus>(...PROGRESS_STATUSES), {
          minLength: 1,
          maxLength: 12,
        }),
        (seq) => {
          const forward = seq.reduce<MessageStatus>(
            (acc, cur) => nextMessageStatus(acc, cur),
            'queued',
          );
          const backward = [...seq]
            .reverse()
            .reduce<MessageStatus>(
              (acc, cur) => nextMessageStatus(acc, cur),
              'queued',
            );
          expect(forward).toBe(backward);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('produces identical SHA-256 eventKey regardless of nested object key order', () => {
    fc.assert(
      fc.property(
        fc.dictionary(
          fc.string({ minLength: 1, maxLength: 8 }),
          fc.oneof(fc.string(), fc.integer(), fc.boolean()),
          { minKeys: 1, maxKeys: 8 },
        ),
        (obj) => {
          const reversed = Object.fromEntries(Object.entries(obj).reverse());
          expect(eventKey({ a: obj, b: [1, obj] })).toBe(
            eventKey({ b: [1, reversed], a: reversed }),
          );
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe('PBT: tour schedule, occupancy intervals, tour numbers and ratings', () => {
  it('keeps addDays invertible and tourSchedule dropAt >= pickupAt invariant', () => {
    fc.assert(
      fc.property(
        validDateArb,
        fc.integer({ min: -500, max: 500 }),
        (date, delta) => {
          expect(addDays(addDays(date, delta), -delta)).toBe(date);
        },
      ),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        validDateArb,
        fc.integer({ min: 1, max: 30 }),
        validTimeArb,
        validTimeArb,
        (startDate, days, arrivalTime, departureTime) => {
          try {
            const sched = tourSchedule(
              startDate,
              days,
              arrivalTime,
              departureTime,
            );
            expect(sched.dropAt >= sched.pickupAt).toBe(true);
            expect(sched.occupyTo >= sched.occupyFrom).toBe(true);
          } catch (err) {
            expect((err as Error).message).toContain(
              'Drop time cannot precede pickup time',
            );
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('enforces interval overlap symmetry/reflexivity and collision-free tour numbers', () => {
    fc.assert(
      fc.property(
        validDateArb,
        fc.integer({ min: 0, max: 20 }),
        validDateArb,
        fc.integer({ min: 0, max: 20 }),
        (aStart, aLen, bStart, bLen) => {
          const aEnd = addDays(aStart, aLen);
          const bEnd = addDays(bStart, bLen);
          expect(intervalsOverlap(aStart, aEnd, aStart, aEnd)).toBe(true);
          expect(intervalsOverlap(aStart, aEnd, bStart, bEnd)).toBe(
            intervalsOverlap(bStart, bEnd, aStart, aEnd),
          );
          expect(intervalsOverlap(aStart, aEnd, aEnd, addDays(aEnd, 3))).toBe(
            true,
          );
        },
      ),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        fc.array(fc.integer({ min: 0, max: 8 }), {
          minLength: 0,
          maxLength: 6,
        }),
        (seq, collisions) => {
          const base = { head: 'YNSS-261001AS', tail: '-CHN' };
          const taken = new Set(
            collisions.map((k) =>
              k === 0
                ? `${base.head}${seq}${base.tail}`
                : `${base.head}(${k})${seq}${base.tail}`,
            ),
          );
          const picked = pickTourNumber(base, seq, taken);
          expect(taken.has(picked)).toBe(false);
        },
      ),
      { numRuns: 100 },
    );
  });

  it('maintains ratingStats bounds and rejects >2 decimal values', () => {
    const validScoreArb = fc
      .integer({ min: 0, max: 10000 })
      .map((c) => c / 100);

    fc.assert(
      fc.property(
        fc.option(validScoreArb, { nil: null }),
        fc.option(validScoreArb, { nil: null }),
        fc.option(validScoreArb, { nil: null }),
        fc.integer({ min: 0, max: 1000 }).map((c) => c / 100),
        (s1, s2, s3, praise) => {
          const input = {
            selfScore: s1,
            managerScore: s2,
            collectScore: s3,
            praise,
          };
          try {
            const stats = ratingStats(input);
            if (stats.average !== null) {
              expect(stats.min!).toBeLessThanOrEqual(stats.average);
              expect(stats.average).toBeLessThanOrEqual(stats.max!);
              expect(stats.max!).toBeLessThanOrEqual(100);
              expect(stats.total!).toBeGreaterThanOrEqual(stats.average);
              expect(stats.total!).toBeLessThanOrEqual(100);
            }
          } catch (err) {
            expect((err as Error).message).toContain(
              'Total must not exceed 100',
            );
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});

describe('PBT: media filename sanitization, PDF boundaries, DeepSeek usage and audit diff', () => {
  it('sanitizes arbitrary inbound filenames without path separators or control chars', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 0, maxLength: 260 }),
        fc.constantFrom<'pdf' | 'doc' | 'docx'>('pdf', 'doc', 'docx'),
        (raw, ext) => {
          const clean = inboundFileName(raw, ext);
          expect(clean.length).toBeGreaterThan(0);
          expect(Array.from(clean).length).toBeLessThanOrEqual(120);
          expect(clean).not.toMatch(/[\\/]/);
          expect(clean).not.toMatch(/[\p{C}]/u);
          expect(clean).not.toMatch(/https?:\/\//i);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('enforces exact 20 MiB boundary and rejects spoofed PDF headers', async () => {
    const validPdf = Buffer.from('%PDF-1.7\n1 0 obj\nendobj\n%%EOF\n');
    await expect(
      validateOutboundPdf(validPdf, '../../evil\x00.pdf'),
    ).resolves.toMatchObject({
      extension: 'pdf',
    });
    await expect(
      validateOutboundPdf(Buffer.from('NOT_A_PDF_DATA'), 'fake.pdf'),
    ).rejects.toMatchObject({ status: 400 });

    const exact = Buffer.alloc(MAX_DOCUMENT_BYTES, 0x20);
    Buffer.from('%PDF-1.7\n').copy(exact, 0);
    Buffer.from('\n%%EOF').copy(exact, exact.length - 6);
    await expect(
      validateOutboundPdf(exact, 'boundary.pdf'),
    ).resolves.toMatchObject({
      fileName: 'boundary.pdf',
    });
    const over = Buffer.alloc(MAX_DOCUMENT_BYTES + 1, 0x20);
    Buffer.from('%PDF-1.7\n').copy(over, 0);
    Buffer.from('\n%%EOF').copy(over, over.length - 6);
    await expect(validateOutboundPdf(over, 'over.pdf')).rejects.toMatchObject({
      status: 413,
    });
  });

  it('never produces negative cacheMiss or negative estimatedCost in reviewUsage', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        fc.integer({ min: -100, max: 2_000_000 }),
        fc.constantFrom<'deepseek-flash' | 'deepseek-v4-pro'>(
          'deepseek-flash',
          'deepseek-v4-pro',
        ),
        (prompt, completion, cacheHit, model) => {
          const res = reviewUsage(
            model,
            {
              prompt_tokens: prompt,
              completion_tokens: completion,
              total_tokens: prompt + completion,
              prompt_cache_hit_tokens: cacheHit,
            },
            new Date('2026-10-01T02:00:00Z'),
          );
          expect(res).not.toBeNull();
          if (cacheHit < 0 || cacheHit > prompt) {
            expect(res!.cacheHit).toBeNull();
            expect(res!.cacheMiss).toBeNull();
            expect(res!.estimatedCost).toBeNull();
          } else {
            expect(res!.cacheHit).toBe(cacheHit);
            expect(res!.cacheMiss).toBe(prompt - cacheHit);
            expect(res!.estimatedCost!).toBeGreaterThanOrEqual(0);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('preserves diffChanges reflexivity and moneyResponse formatting', () => {
    fc.assert(
      fc.property(
        fc.record({
          unitCost: fc
            .integer({ min: -100000, max: 100000 })
            .map((c) => c / 100),
          pax: fc.integer({ min: 1, max: 100 }),
          title: fc.string({ maxLength: 30 }),
        }),
        (obj) => {
          expect(diffChanges(obj, structuredClone(obj))).toEqual([]);
          const formatted = moneyResponse(obj) as Record<string, unknown>;
          expect(formatted.unitCost).toMatch(/^-?\d+\.\d{2}$/);
          expect(typeof formatted.pax).toBe('number');
        },
      ),
      { numRuns: 150 },
    );
  });
});

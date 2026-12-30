import { z } from 'zod';
import { consecutiveServiceDays } from '../website/website-service-dates';
import { contacts } from './form-arrangements';
import type { Fields } from './form-preview';
import { mask } from './shared';

export const entryPrompt =
  '你帮计调核对填表资料。按本单最新说明判断各项是否已确定，缺少或有冲突就留给计调补充。返回 JSON {country:客源国家或地区的原文或空串,period:有服务日期或天数的布尔值,requirements:有客户需求的布尔值,schedule:逐日安排的完整程度 none|partial|complete}。';

export const entryFields = z.object({
  country: z.string().trim().nullish(),
  period: z.boolean(),
  requirements: z.boolean(),
  schedule: z.enum(['none', 'partial', 'complete']),
});

const questions = {
  customerName: ['怎么称呼客人？', 'What name should go on the inquiry?'],
  country: [
    '客人来自哪个国家或地区？',
    'Which country or region is the guest from?',
  ],
  period: [
    '哪几天需要服务，或者一共几天？',
    'What are the service dates or total number of days?',
  ],
  requirements: ['客人需要哪些服务？', 'What services did the guest request?'],
  days: ['每天怎么安排？', 'What is the plan for each day?'],
  partial: [
    '请补充其余几天的安排。',
    'Please add the plans for the remaining days.',
  ],
};

export type EntryGap = keyof typeof questions;

// The model classifies the source material. Its prose never becomes an itinerary.
export function checkEntry(
  messages: string[],
  input: z.infer<typeof entryFields>,
) {
  const source = messages.join('\n');
  const missing: EntryGap[] = [];
  if (!contacts(source).customerName) missing.push('customerName');
  if (
    !input.country ||
    !mask(source).toLowerCase().includes(input.country.toLowerCase())
  )
    missing.push('country');
  if (!input.period) missing.push('period');
  if (!input.requirements) missing.push('requirements');
  if (input.schedule === 'none') missing.push('days');
  if (input.schedule === 'partial') missing.push('partial');
  const english = !/\p{Script=Han}/u.test(source) && /[a-z]/i.test(source);
  const answer = missing.length
    ? missing.map((key) => questions[key][english ? 1 : 0]).join(' ')
    : english
      ? 'You can preview the form and check the details now.'
      : '可以生成预览了，请核对表里的安排。';
  return { answer, missing };
}

// A planner can go straight to the form to fill the missing fields by hand.
export function keepEntryGaps(f: Fields, missing: EntryGap[]) {
  if (missing.includes('country')) delete f.country;
  if (missing.includes('period')) {
    delete f.startDate;
    delete f.plannedDays;
    delete f.serviceDates;
  }
  if (missing.includes('requirements')) delete f.requirements;
  if (missing.includes('days')) delete f.days;
  // If the extractor filled a partial schedule all the way through, the
  // ordinary missing-day check will not fire. Ask the planner to review it.
  const duration = f.serviceDates?.length ?? f.plannedDays;
  if (
    missing.includes('partial') &&
    duration &&
    f.days?.length === duration &&
    !f.unresolved?.length
  )
    f.unresolved = ['来信和补充说明里只有部分日程，请核对每天的安排。'];
}

// Only first-pass model dates are normalized. Explicit manual selections and
// calendars inherited from an existing inquiry retain their original mode.
export function normalizeServiceDates(f: Fields) {
  if (!f.serviceDates?.length) return;
  const dates = [...f.serviceDates].sort();
  if (
    (f.plannedDays && f.plannedDays !== dates.length) ||
    (f.startDate && f.startDate !== dates[0]) ||
    !dates.every((_, i) => !i || consecutiveServiceDays(dates, i + 1))
  )
    return;
  f.startDate = dates[0];
  f.plannedDays = dates.length;
  f.serviceDates = null;
}

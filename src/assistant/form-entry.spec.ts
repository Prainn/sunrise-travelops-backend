import {
  checkEntry,
  entryFields,
  keepEntryGaps,
  normalizeServiceDates,
} from './form-entry';
import { fields } from './form-preview';

describe('录入资料核对', () => {
  const letter =
    "独立站邮件\nHi, I'm Alice Walker. We have 3 days in Kunming and want to see Green Lake and the Stone Forest.";
  const input = {
    country: 'Canada',
    period: true,
    requirements: true,
    schedule: 'none' as const,
  };
  it('只问缺项，模型即使返回无依据的安排也不会显示或带入表单', () => {
    const classified = entryFields.parse({
      ...input,
      answer: '第一天下午游翠湖，第二天游石林。',
      days: [{ number: 1 }],
    });
    const result = checkEntry([letter], classified);
    expect(result.missing).toEqual(['country', 'days']);
    expect(result.answer).toBe('客人来自哪个国家或地区？ 每天怎么安排？');
    const f = fields.parse({
      country: '加拿大',
      requirements: '昆明景点游',
      plannedDays: 3,
      days: [{ number: 1, depart: '昆明', visits: [{ name: '翠湖' }] }],
    });
    keepEntryGaps(f, result.missing);
    expect(f).toEqual({ requirements: '昆明景点游', plannedDays: 3 });
  });
  it('更正后不重复来信或透露姓名，部分排期和空白排期分开处理', () => {
    const messages = [letter, '客人来自 Canada，第一天翠湖，其余再定。'];
    const partial = checkEntry(messages, { ...input, schedule: 'partial' });
    expect(partial.missing).toEqual(['partial']);
    const f = fields.parse({ days: [{ number: 1 }] });
    keepEntryGaps(f, partial.missing);
    expect(f.days).toHaveLength(1);
    const filled = fields.parse({
      plannedDays: 2,
      days: [{ number: 1 }, { number: 2 }],
    });
    keepEntryGaps(filled, partial.missing);
    expect(filled.unresolved).toEqual([
      '来信和补充说明里只有部分日程，请核对每天的安排。',
    ]);
    expect(
      checkEntry([...messages, '第二天石林，第三天送机'], {
        ...input,
        schedule: 'complete',
      }),
    ).toEqual({ missing: [], answer: '可以生成预览了，请核对表里的安排。' });
  });
  it('没有收集到的项目留空，英语请求使用英语追问', () => {
    const { answer, missing } = checkEntry(['Help me fill out a form.'], {
      period: false,
      requirements: false,
      schedule: 'none',
    });
    expect(missing).toEqual([
      'customerName',
      'country',
      'period',
      'requirements',
      'days',
    ]);
    expect(answer).toContain('What name');
    const f = fields.parse({
      country: '中国',
      startDate: '2027-02-01',
      serviceDates: ['2027-02-02'],
      plannedDays: 1,
      requirements: '代填',
      pax: 2,
    });
    keepEntryGaps(f, missing);
    expect(f).toEqual({ pax: 2 });
  });
  it('连续日历转成首日和天数，不吞重复日、空档或冲突', () => {
    const dates = ['2027-01-01', '2026-12-31', '2027-01-02'];
    const f = fields.parse({ serviceDates: dates });
    normalizeServiceDates(f);
    expect(f).toEqual({
      startDate: '2026-12-31',
      plannedDays: 3,
      serviceDates: null,
    });
    for (const source of [
      { serviceDates: dates, plannedDays: 4 },
      { serviceDates: dates, startDate: '2027-01-04' },
      { serviceDates: ['2027-01-01', '2027-01-01'] },
      { serviceDates: ['2027-01-01', '2027-01-03'] },
    ]) {
      const other = fields.parse(source);
      normalizeServiceDates(other);
      expect(other).toEqual(source);
    }
  });
});

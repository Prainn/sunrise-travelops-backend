import { entryReply, entryFields, normalizeServiceDates } from './form-entry';
import { fields } from './form-preview';

describe('和计调一起录入资料', () => {
  it('保留模型提问的原文、顺序和重复项，不生成缺项清单', () => {
    const questions = ['客人的称呼是？', '三天都有专车吗？', '客人的称呼是？'];
    const result = entryFields.parse({
      language: 'zh',
      questions,
      missing: ['period'],
      country: '加拿大',
    });
    expect(result).toEqual({ language: 'zh', questions });
    expect(entryReply(result)).toBe(questions.join('\n'));
  });
  it('没有疑问时仅提示可预览，不代表已保存', () => {
    expect(entryReply({ language: 'en', questions: [] })).toBe(
      'You can preview the form now.',
    );
    expect(entryReply({ language: 'zh', questions: [] })).toBe(
      '可以预览表单了。',
    );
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

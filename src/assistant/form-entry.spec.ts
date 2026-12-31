import { intakeReply, normalizeServiceDates } from './form-entry';
import { fields } from './form-preview';

describe('和计调一起录入资料', () => {
  it('跟随表单校验，不补问可选信息', () => {
    expect(intakeReply({}, { issues: [], locations: [] })).toContain(
      '确认创建',
    );
    expect(
      intakeReply(
        { country: '待定' },
        {
          issues: ['缺天数', '请核对国家'],
          locations: [
            { field: 'plannedDays', message: '缺天数' },
            { field: 'country', message: '请核对国家' },
          ],
        },
      ),
    ).toBe('请补充服务天数或服务日期。\n请核对国家');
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

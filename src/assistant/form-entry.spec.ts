import {
  cleanPreferences,
  preferenceSummary,
  removedSummaryCities,
} from './intake-summary';
import {
  intakeContacts,
  intakeMask,
  intakeReply,
  normalizeServiceDates,
} from './form-entry';
import { intakeChanges, modelFields, readForm } from './form-extraction';
import { fields } from './form-preview';

describe('和计调一起录入资料', () => {
  it.each([
    ['客户叫张先生，三人', '张先生'],
    ['客人名叫 Tina Summers，想包车', 'Tina Summers'],
    ['Hi, I am Tina. We want a private tour.', 'Tina'],
    ['My name is Nina from Canada.', 'Nina'],
  ])('口语介绍只保留称呼，遮盖再提交 %s', (text, name) => {
    const { personal } = intakeContacts(text, false);
    expect(personal.customerName).toBe(name);
    expect(intakeMask(personal.customerName)(text)).not.toContain(name);
  });
  it('只在单独追问称呼时接收英文姓名，不把国家、人数或未定回复填作称呼', () => {
    expect(intakeContacts('Tina Summers', true)).toEqual({
      personal: { customerName: 'Tina Summers' },
      nameOnly: true,
    });
    expect(intakeContacts('Tina', true).nameOnly).toBe(true);
    for (const text of ['Canada', 'I am travelling', 'Tina Summers'])
      expect(intakeContacts(text, false).personal.customerName).toBeUndefined();
    for (const text of ['两位', '客户还没有说', 'Unknown', '4 days'])
      expect(intakeContacts(text, true).personal.customerName).toBeUndefined();
  });
  it('只接收本轮有原文对应的每日城市，保留没有逐日安排的目的地', () => {
    const message = 'Visit Kunming, Jianshui and Yuanyang. Day 3 in Yuanyang.';
    const result = modelFields.parse({
      destinations: ['昆明', '建水', '元阳'],
      plannedDays: 6,
      days: [
        { number: 1, endCity: '昆明' },
        {
          number: 2,
          departCity: '昆明',
          endCity: '建水',
          basis: 'Day 2 in Jianshui',
        },
        { number: 3, city: '元阳', basis: 'Day 3 in Yuanyang' },
      ],
    });
    const selected = [{ id: 1, role: 'user' as const, text: message }];
    const { reply, missed } = intakeChanges(result, message);
    const part = readForm(reply, selected);
    expect(part.values).toEqual({
      destinations: ['昆明', '建水', '元阳'],
      plannedDays: 6,
      days: [
        { number: 3, depart: '元阳', end: '元阳', via: [], overnight: '' },
      ],
    });
    expect(missed).toEqual([1, 2]);
    expect(intakeChanges(result, '改成四人').reply.days).toEqual([]);
  });

  it('只有能在最新说明中找到的撤回原句才清空已填日程', () => {
    const result = modelFields.parse({ resetDays: '每天在哪个城市还没有定' });
    expect(intakeChanges(result, '改成四人。').reset).toBe(false);
    expect(intakeChanges(result, '每天在哪个城市还没有定。').reset).toBe(true);
  });

  it('后续提及名字或姓氏也会脱敏，保留相似单词和服务日期', () => {
    const hide = intakeMask('Alice Walker', '陈女士');
    const text = hide(
      "I'm Alice Walker. alice@example.test 2027-03-18。Alice的姐姐，WALKER's sister，陈女士。Walkers。",
    );
    expect(text).not.toMatch(/alice|陈女士|example|walker\b/i);
    expect(text).toContain('Walkers');
    expect(text).toContain('2027-03-18');
  });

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

describe('询盘摘要只保留偏好', () => {
  it('只清理分项里的重复时间和路线，保留具体服务及空档限制', () => {
    const schedule = {
      destinations: ['成都', '雅安', '康定'],
      serviceDates: ['2027-10-05', '2027-10-07', '2027-10-10'],
    };
    expect(
      cleanPreferences(
        { 时间意向: '五天', 饮食: '孩子吃素' },
        {},
        { plannedDays: 5 },
        '',
      ),
    ).toEqual({ 饮食: '孩子吃素' });
    expect(
      cleanPreferences({ 时间意向: '约五天' }, {}, { plannedDays: 5 }, ''),
    ).toEqual({ 时间意向: '约五天' });
    const items = {
      司机: '需要英语司机，仅服务以下三个日期，中间日期不服务：2027年10月5日成都到雅安、10月7日雅安到康定、10月10日康定到成都。',
      服务范围: '仅服务2027年10月5日、7日和10日，不提供中间日期服务。',
      时间意向: '尚未确定各晚住宿地点。',
      酒店: '酒店自订。',
      用车: '10月5日需要无障碍车',
    };
    expect(cleanPreferences(items, {}, schedule, '')).toEqual({
      司机: '需要英语司机',
      服务范围: '不提供中间日期服务',
      酒店: '酒店自订',
      用车: '10月5日需要无障碍车',
    });
    expect(
      cleanPreferences(
        { 服务范围: '仅5天', 导游: '仅5天英语导游' },
        {},
        { plannedDays: 5 },
        '',
      ),
    ).toEqual({ 导游: '仅5天英语导游' });
    const driver =
      '需要英语司机，仅服务以下日期：10月5日成都到雅安需帮忙搬行李';
    expect(
      cleanPreferences({ ...items, 司机: driver }, {}, schedule, '').司机,
    ).toBe(driver);
  });
  const before = { destinations: ['昆明', '大理', '沙溪', '丽江'] };
  const after = { destinations: ['昆明', '大理', '丽江'] };
  it('略去重复路线和操作说明，保留日期意向、年龄、服务和饮食', () => {
    const text =
      '私家车服务；全部酒店自行预订；只想游览昆明、大理、沙溪、丽江；尚未确定各晚住宿地点；9岁儿子为素食者；希望有英语导游。';
    expect(preferenceSummary(text, before, after)).toBe(
      '私家车服务；全部酒店自行预订；9岁儿子为素食者；希望有英语导游。',
    );
    const needs =
      '计划明年春天；大理要海景房；携带折叠轮椅，需预留行李空间；请通过邮件回复。';
    expect(
      preferenceSummary(
        needs + '三个服务日仍按原顺序，城市和住宿不变。',
        before,
        after,
      ),
    ).toBe(needs);
    expect(preferenceSummary('想去香格里拉；一人素食。', before, after)).toBe(
      '想去香格里拉；一人素食。',
    );
    expect(
      preferenceSummary(
        '包车；自行预订酒店；需英语导游；孩子9岁，素食；仅限昆明、大理、沙溪、丽江；未确定夜宿地点',
        before,
        after,
      ),
    ).toBe('包车；自行预订酒店；需英语导游；孩子9岁，素食');
  });
  it('不把渠道当成联系偏好，不保留住宿待定状态；仍保留有依据的回复及服务要求', () => {
    const info = {
      contactChannel: 'WhatsApp',
      originalMessage: 'No overnight plan yet.',
    };
    const facts =
      '私人包车；自行预订全部酒店；素食需求（9岁儿童）；希望提供英语导游';
    expect(
      preferenceSummary(
        facts + '；尚未确定各晚住宿安排；联系偏好为WhatsApp',
        info,
        info,
      ),
    ).toBe(facts);
    expect(
      preferenceSummary('每晚住宿城市待定；时间待定；需要无障碍房', info, info),
    ).toBe('时间待定；需要无障碍房');
    expect(
      preferenceSummary(
        '请用WhatsApp回复',
        info,
        info,
        'Please reply by WhatsApp.',
      ),
    ).toBe('请用WhatsApp回复');
    expect(
      preferenceSummary(
        '通过电子邮件回复',
        info,
        info,
        'Please reply by email.',
      ),
    ).toBe('通过电子邮件回复');
  });
  it('删城仍有服务要求时须核对，后续无关补充不能绕过', () => {
    const fields = { ...after, requirements: '沙溪需要无障碍客房' };
    const pending = removedSummaryCities(before, fields);
    expect(pending).toEqual(['沙溪']);
    expect(
      removedSummaryCities(fields, { ...fields, pax: 4 }, pending),
    ).toEqual(pending);
    expect(
      removedSummaryCities(
        fields,
        { ...fields, requirements: '大理需要无障碍客房' },
        pending,
      ),
    ).toEqual([]);
    expect(
      removedSummaryCities(fields, { ...fields, ...before }, pending),
    ).toEqual([]);
  });
});

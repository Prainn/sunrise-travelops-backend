import { utils, write } from '@e965/xlsx';
import { segments } from './files';
import { capacity, compress } from './chat.service';
import { fields, merge } from './form-preview';
import { expandDays } from './form-day-ranges';
import { mask, type User } from './shared';
import type { DataSource } from 'typeorm';
import { ReviewSettings } from '../ai-review/review-settings.service';
import { Usage } from './usage.service';
import { facts, lookup, similarity } from './retrieval';
import { emptyCatalog } from '../website/catalog.schema';
describe('独立站助手边界', () => {
  it('只在超过 8000 时压缩，任一上限使会话只读', () => {
    const row = {
      id: '1',
      seq: 1,
      question: 'a'.repeat(16000),
      answer: '',
      state: 'done',
      refs: [],
      sources: [],
      attempts: 1,
      kind: 'chat',
    };
    expect(compress([row])).toEqual([]);
    expect(compress([{ ...row, answer: 'x' }])).toHaveLength(1);
    expect(capacity({ rounds: 80, tokens: 1 })).toEqual({
      warning: true,
      readOnly: false,
    });
    expect(capacity({ rounds: 1, tokens: 100000 }).readOnly).toBe(true);
    expect(capacity({ rounds: 100, tokens: 100 }).readOnly).toBe(true);
  });
  it('按日序更新城市，保留未修改的行程日', () => {
    const a = fields.parse({
      days: [
        { number: 1, depart: '大理' },
        { number: 2, end: '丽江' },
      ],
    });
    const b = fields.parse({
      days: [{ number: 2, end: '大理' }],
    });
    expect(merge(a, b).days[0]).toEqual(a.days![0]);
    expect(merge(a, b).days[1]).toEqual(b.days![0]);
  });
  it('展开已给出的日序区间，同一交界日只记一次', () => {
    const plan = expandDays([
      { number: 1, city: '昆明' },
      { number: 2, through: 4, city: '大理' },
      { number: 4, through: 7, city: '丽江' },
      { number: 8, city: '昆明' },
    ]);
    expect(plan.days).toHaveLength(8);
    expect(plan.days[3]).toMatchObject({
      number: 4,
      depart: '大理',
      end: '丽江',
    });
    expect(plan.days[7]).toMatchObject({
      number: 8,
      depart: '昆明',
      end: '昆明',
    });
    expect(plan.changes).toHaveLength(1);
    expect(plan.days[1]).toMatchObject({
      number: 2,
      depart: '大理',
      end: '大理',
    });
    const transfer = expandDays([
      { number: 1, city: '丽江' },
      { number: 2, city: '昆明', depart: '丽江' },
    ]);
    expect(transfer.days[1]).toMatchObject({
      number: 2,
      depart: '丽江',
      end: '昆明',
    });
  });
  it('空档不自动衔接，缺失的日序不从文字推算', () => {
    const rows = [
      { number: 1, city: '昆明' },
      { number: 2, city: '丽江' },
    ];
    expect(
      expandDays(rows, ['2027-05-03', '2027-05-06']).days[1],
    ).toMatchObject({ depart: '丽江' });
    expect(expandDays([{ number: 1 }, { number: 3 }]).days).toEqual([
      { number: 1 },
      { number: 3 },
    ]);
    expect(expandDays([{ number: 1, through: 365 }]).days).toHaveLength(365);
    expect(expandDays([{ number: 2, through: 1 }]).changes).toHaveLength(1);
  });
  it('遮盖联系方式、姓名和证件，保留服务日期', () => {
    const s = mask(
      '客户称呼：测试客人，13800138000，test@example.org，护照 E12345678，2027-06-15',
    );
    expect(s).not.toMatch(/测试客人|1380|example|12345678/);
    expect(s).toContain('2027-06-15');
  });
  it('英文别名、方向与有效期，向量必须同维度', () => {
    const catalog = emptyCatalog();
    const cities = ['甲城', '乙城'].map((nameZh) => ({
      nameZh,
      id: nameZh,
      nameEn: nameZh,
      status: 'enabled' as const,
      resourceId: null,
    }));
    const config = {
      cities,
      version: 1,
      attractions: [],
      hotels: [],
      routes: [],
      patterns: [],
      skeletons: [],
      templates: [],
    };
    catalog.cities.push({ id: '甲城', aliases: ['Alpha'] });
    catalog.journeys.push({
      id: 'j',
      status: 'enabled',
      nameZh: '路程',
      mode: 'walk',
      from: { kind: 'city', cityId: '甲城' },
      to: { kind: 'city', cityId: '乙城' },
      evidence: { validTo: '2027-02-28' },
    });
    const q = lookup.parse({
      scope: 'resources',
      from: 'Alpha',
      to: '乙城',
      dates: ['2027-01-01'],
    });
    expect(facts({ config, catalog }, q).results).toHaveLength(1);
    expect(
      facts({ config, catalog }, { ...q, from: q.to, to: q.from }).results,
    ).toHaveLength(0);
    expect(
      facts({ config, catalog }, { ...q, dates: ['2027-03-01'] }).excluded,
    ).toBe(1);
    expect(similarity([1, 2], [1])).toBe(0);
  });
  it('票务和交通查询同时查已发布的适用知识，纯经验查询保持原范围', () => {
    expect(lookup.parse({ scope: 'resources', terms: ['交通'] })).toMatchObject(
      { resources: true, knowledge: true },
    );
    expect(lookup.parse({ scope: 'knowledge' })).toMatchObject({
      resources: false,
      knowledge: true,
    });
  });
  it('普通聊天跳过两库，按城市推荐同时检索资源和知识', () => {
    expect(lookup.parse({ scope: 'chat' })).toMatchObject({
      resources: false,
      knowledge: false,
    });
    const q = lookup.parse({
      scope: 'recommend',
      terms: ['Lijiang', '大理'],
      dates: ['2027-01-15'],
    });
    expect(q).toMatchObject({ resources: true, knowledge: true });
    const cities = ['丽江', '大理', '昆明'].map((nameZh) => ({
      id: nameZh,
      nameZh,
      nameEn: nameZh,
      status: 'enabled' as const,
      resourceId: null,
    }));
    const spot = (city: number, nameZh: string) => ({
      ...cities[city],
      cityId: cities[city].id,
      nameEn: nameZh,
      id: nameZh,
      nameZh,
      parentId: null,
      kind: 'attraction' as const,
      chargeable: true,
      price: '1234.56',
      descriptionZh: '欣赏山景。索道票价已含进山费。',
      descriptionEn: '',
      recommendedMonths: [] as number[],
    });
    const catalog = emptyCatalog();
    catalog.cities.push({ id: '丽江', aliases: ['Lijiang'] });
    catalog.attractions.push({
      id: '过期',
      evidence: { validTo: '2020-01-01' },
    });
    const config = {
      cities,
      attractions: [
        { ...spot(0, '冬季不推荐'), recommendedMonths: [6] },
        { ...spot(0, '停用'), status: 'disabled' as const },
        { ...spot(0, '索道'), kind: 'component' as const, parentId: '雪山' },
        spot(0, '过期'),
        spot(2, '异地'),
        spot(0, '雪山'),
        spot(0, '古城'),
        spot(1, '洱海'),
      ],
      version: 1,
      hotels: [],
      routes: [],
      skeletons: [],
      patterns: [],
      templates: [],
    };
    const hits = facts({ config, catalog }, q).results;
    expect(hits.map((x) => x.title)).toEqual(['雪山', '洱海', '古城']);
    expect(JSON.stringify(hits)).not.toContain('1234.56');
    expect(hits[0].data).toMatchObject({ description: '欣赏山景。' });
    expect(
      facts({ config, catalog }, { ...q, scope: 'resources' }).results,
    ).toHaveLength(0);
  });
  it.each(['xls', 'xlsx'] as const)(
    '保留 %s 的行号、工作表和合并提示',
    async (bookType) => {
      const book = utils.book_new(),
        sheet = utils.aoa_to_sheet([
          ['标题', '内容'],
          ['合并'],
          ['第三行', 123],
        ]);
      sheet['!merges'] = [utils.decode_range('A2:B2')];
      utils.book_append_sheet(book, sheet, '测试');
      const buffer = write(book, { bookType, type: 'buffer' }) as Buffer;
      const data = await segments({ originalname: '资料.' + bookType, buffer });
      expect(data[1].warning).toContain('合并');
      expect(data[2].location).toBe('测试!A3:B3');
    },
  );
});

describe('用量查询边界', () => {
  const manager = {
    scope: 'website',
    permissions: ['website:ai-review:list'],
    roles: ['BUSINESS_MANAGER'],
  } as User;
  const query = jest
    .fn<Promise<unknown[]>, [string, unknown[]]>()
    .mockResolvedValue([{}]);
  const usage = new Usage(
    { query } as unknown as DataSource,
    ReviewSettings.prototype,
  );
  beforeEach(() => {
    query.mockClear();
  });

  it('先查管理身份，即使有列表权限也不允许普通计调查询', async () => {
    await expect(
      usage.list({ ...manager, roles: ['COORDINATOR'] }, { features: 'bad' }),
    ).rejects.toMatchObject({ code: 'AUTH_FORBIDDEN' });
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    { feature: 'daily' },
    { features: '' },
    { features: 'assistant,unknown' },
    { features: 'assistant,,knowledge' },
    { features: 'assistant, knowledge' },
    { features: ['assistant', 'knowledge'] },
    { feature: 'assistant', features: 'knowledge' },
  ])('拒绝不明确或非法的功能筛选 %j', async (input) => {
    await expect(usage.list(manager, input)).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('单个和多个功能都通过数组参数筛选，质量统计沿用同一组参数', async () => {
    await usage.list(manager, { feature: 'assistant', view: 'sessions' });
    await usage.list(manager, {
      features: 'assistant,knowledge',
      view: 'quality',
    });
    expect(query.mock.calls.map(([, args]) => args[3])).toEqual([
      ['assistant'],
      ['assistant', 'knowledge'],
      ['assistant', 'knowledge'],
    ]);
  });

  it('默认总览按固定顺序列出六个核心功能，仅在有记录时追加知识库和检查', async () => {
    await usage.list(manager, {});
    const core = [
      'review',
      'language',
      'suggestion',
      'translation',
      'tripCard',
      'assistant',
    ];
    expect(query.mock.calls[0][1].slice(-2)).toEqual([
      [...core, 'knowledge', 'check'],
      core,
    ]);
  });
});

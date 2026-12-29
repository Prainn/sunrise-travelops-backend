import { utils, write } from '@e965/xlsx';
import { segments } from './files';
import { capacity, compress } from './chat.service';
import { fields, merge } from './form-preview';
import { cityRangePlan } from './form-day-ranges';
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
  it('分段更正保留未修改的日程，费用和展示缺省保持保守', () => {
    const a = fields.parse({
      days: [
        { number: 1, depart: '大理' },
        { number: 2, end: '丽江' },
      ],
    });
    const b = fields.parse({
      days: [{ number: 2, end: '大理', visits: [{ name: '测试' }] }],
    });
    expect(merge(a, b).days[0]).toEqual(a.days![0]);
    expect(merge(a, b).days[1].visits[0]).toMatchObject({
      fee: 'UNKNOWN',
      show: false,
    });
  });
  it('连续区间展开到每天，跨城日只记一次，送机不推测价格和方式', () => {
    const cities = ['昆明', '大理', '丽江'].map((nameZh) => ({
      nameZh,
      id: nameZh,
      nameEn: nameZh,
      status: 'enabled' as const,
      resourceId: null,
    }));
    const config = { cities, attractions: [] };
    for (const outline of [
      'D1 昆明，D2-D4 大理，D4–7 丽江，Day 8 返回昆明送机',
      '第一天在昆明 第二天至第四天在大理 第四天~第七天在丽江 第八天回到昆明 送机',
    ]) {
      const route = cityRangePlan(outline, config);
      expect(route?.days).toHaveLength(8);
      expect(route?.transfers).toEqual([
        expect.objectContaining({
          number: 4,
          depart: '大理',
          end: '丽江',
          transport: [],
          hotels: [],
        }),
      ]);
      expect(route?.days[7].transport).toEqual([
        expect.objectContaining({
          dropoff: true,
          mode: 'other',
          fee: 'UNKNOWN',
          from: '昆明',
          to: '昆明',
        }),
      ]);
    }
    for (const outline of [
      'D1 昆明 D3-D4 大理',
      'D1-D4 昆明 D3-D7 大理',
      'D1-D2 大理或丽江',
      'D1 昆明和未知景点 D2-D3 大理',
      'D1-D2 昆明送机',
      'D1-D366 大理',
    ])
      expect(cityRangePlan(outline, config)).toBeUndefined();
    for (const extra of [
      [cities[0], cities[0]],
      [{ ...cities[0], status: 'disabled' as const }],
    ])
      expect(
        cityRangePlan('D1-D2 昆明', { ...config, cities: extra }),
      ).toBeUndefined();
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

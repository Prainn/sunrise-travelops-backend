import { CardAI } from './card-ai';
import { fromManual, shiftManualDates } from './manual-card';
import type { ManualCard } from './card.dto';
import type { WebsiteConfig } from '../website/website.types';
import type { MediaConfig } from '../media/media.config';
import type { DataSource, EntityManager } from 'typeorm';
import {
  issues,
  normalized,
  personal,
  validateStructure,
  refreshCardPhotos,
} from './card-content';
import type { CardContent } from './card.dto';
import type { ReviewSettings } from '../ai-review/review-settings.service';
import { type DeepSeek, ReviewFailure } from '../ai-review/deepseek';
function contents(): CardContent {
  return {
    title: '云南',
    summary: '两日游',
    help: '',
    contact: 'private',
    emergency: 'emergency',
    cities: [
      { id: 'km', name: '昆明', intro: '春城', seasonal: '', outfit: '' },
    ],
    guests: [
      { id: 'a', name: 'Maya Green' },
      { id: 'b', name: 'Ella' },
    ],
    days: [
      {
        id: 'd',
        date: '2027-01-01',
        cityIds: ['km'],
        meetingTime: '09:10',
        meetingPoint: '',
        highlight: '',
        tips: '',
        lodging: 'arranged',
        events: [],
        forecasts: [],
        hotels: [
          {
            id: '1',
            name: '甲酒店',
            address: '东路10号',
            choice: 'stay',
            guestIds: ['a'],
          },
          {
            id: '2',
            name: '乙酒店',
            address: '西路20号',
            choice: 'stay',
            guestIds: ['b'],
          },
          {
            id: '3',
            name: '丙酒店',
            address: '',
            choice: 'candidate',
            guestIds: [],
          },
        ],
      },
    ],
  };
}
describe('trip cards', () => {
  it('only returns the matched guest’s hotel without exposing candidate names or the guest list', () => {
    const c = contents();
    expect(issues(c)).toEqual([]);
    const view = personal(c, 'b');
    expect(view.days[0].hotel).toEqual({ name: '乙酒店', address: '西路20号' });
    expect(JSON.stringify(view)).not.toMatch(
      /甲酒店|丙酒店|东路|guestIds|Maya|Ella/u,
    );
    expect(normalized('  MAYA    Green ')).toBe('maya green');
  });
  it('points to invalid split stays, duplicate names and incomplete addresses', () => {
    const c = contents();
    c.guests[1].name = 'maya  GREEN';
    c.days[0].hotels[0].address = '昆明';
    c.days[0].hotels[1].guestIds = ['a'];
    expect(issues(c).map((e) => e.field)).toEqual([
      'guests.1.name',
      'days.0.hotels.0.address',
      'days.0.hotels',
    ]);
    c.days[0].cityIds.push('other');
    expect(() => validateStructure(c, contents())).toThrow();
  });
  it('counts returned Chinese generation usage before parsing and skips calls without a response', async () => {
    const query = jest.fn();
    const complete = jest
      .fn()
      .mockResolvedValueOnce({
        finishReason: 'length',
        usage: { input: 10, output: 20, total: 30, estimatedCost: null },
      })
      .mockRejectedValueOnce(new Error('offline'));
    const ai = new CardAI(
      { current: () => ({}), key: () => true } as unknown as ReviewSettings,
      { complete },
      { query } as unknown as DataSource,
    );
    await expect(ai.generate(contents(), { version: 1 })).rejects.toThrow(
      '中文内容生成失败',
    );
    await expect(
      ai.generate(contents(), { version: 1, cityId: 'km' }),
    ).rejects.toThrow('中文内容生成失败');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('trip_card_ai_usage_daily'),
      [expect.any(Date), 10, 20, 30, null],
    );
  });
  it.each([true, false, null])(
    'requires a fresh independent approval (%s) without sending verification names or contacts',
    async (approved) => {
      const complete = jest.fn(
        (
          _k: string,
          _model: string,
          _prompt: string,
          data: string,
          mode: string,
        ) => {
          expect(data).not.toContain('Maya');
          expect(data).not.toContain('private');
          expect(data).not.toContain('emergency');
          expect(data).not.toContain('丙酒店');
          const input = JSON.parse(data) as { id: number; source: string }[];
          return {
            finishReason: 'stop',
            usage: { input: 15, output: 2, total: 17, estimatedCost: 0.000023 },
            content: JSON.stringify(
              mode === 'language-review'
                ? {
                    checks: input.map((i) => [
                      i.id,
                      approved ? '通过' : approved,
                    ]),
                  }
                : { texts: input.map((i) => [i.id, 'en ' + i.source]) },
            ),
          };
        },
      );
      const query = jest.fn();
      const ai = new CardAI(
        { current: () => ({}), key: () => true } as unknown as ReviewSettings,
        { complete } as unknown as DeepSeek,
        { query } as unknown as DataSource,
      );
      const source = contents();
      const translated = ai.translate(source, () => Promise.resolve(true));
      if (approved) expect((await translated).title).toBe('en 云南');
      else await expect(translated).rejects.toThrow('英文复核');
      expect(query).toHaveBeenCalledTimes(2);
      expect(query).toHaveBeenCalledWith(expect.any(String), [
        expect.any(Date),
        15,
        2,
        17,
        0.000023,
      ]);
      expect(complete.mock.calls.map((c) => c[4])).toEqual([
        'language',
        'language-review',
      ]);
      expect(source.title).toBe('云南');
    },
  );
});

describe('card retranslation', () => {
  type Item = {
    id: number;
    source: string;
    context: string;
    field: string;
    english?: string;
    previous?: string;
    problem?: string;
  };
  const active = () => Promise.resolve(true);
  function setup(check: (item: Item, round: number) => string) {
    const calls: Item[][] = [];
    const query = jest.fn();
    const complete = jest.fn(
      (
        _key: string,
        _model: string,
        _prompt: string,
        data: string,
        mode: string,
      ) => {
        const items = JSON.parse(data) as Item[];
        calls.push(items);
        const round = Math.ceil(calls.length / 2);
        const output =
          mode === 'language-review'
            ? { checks: items.map((i) => [i.id, check(i, round)]).reverse() }
            : {
                texts: items
                  .map((i) => [i.id, 'en' + round + ' ' + i.source])
                  .reverse(),
              };
        return {
          finishReason: 'stop',
          content: JSON.stringify(output),
          usage: { input: 15, output: 2, total: 17, estimatedCost: 0.000023 },
        };
      },
    );
    const ai = new CardAI(
      { current: () => ({}), key: () => true } as unknown as ReviewSettings,
      { complete } as unknown as DeepSeek,
      { query } as unknown as DataSource,
    );
    const card = contents();
    card.days = Array.from({ length: 5 }, (_, i) => ({
      ...card.days[0],
      id: String(i),
      date: '2027-01-0' + (i + 1),
    }));
    card.days[4].events = [
      {
        id: 'transfer',
        kind: 'transport',
        name: '包车前往',
        time: '下午两点',
        detail: '司机号码110',
        address: '',
        number: '',
        airport: '',
        feeState: 'INCLUDED',
      },
    ];
    return { card, calls, query, ai, complete };
  }
  it('retries only unresolved fields, retaining approvals and accounting for every call', async () => {
    const { ai, card, calls, query, complete } = setup((i, round) =>
      i.field === '说明与备注' && round < 3
        ? '号码遗漏'
        : i.field === '时间或时段' && round === 1
          ? '时间不符'
          : '通过',
    );
    const result = await ai.translate(card, active);
    expect(result.title).toBe('en1 云南');
    expect(result.days[4].events[0]).toMatchObject({
      name: 'en1 包车前往',
      detail: 'en3 司机号码110',
      time: 'en2 下午两点',
    });
    expect(card.days[4].events[0].detail).toBe('司机号码110');
    expect(calls.slice(2).map((c) => c.length)).toEqual([2, 2, 1, 1]);
    expect(calls[2][0]).toMatchObject({
      context: '第5天（2027-01-05） · 第1项交通接送「包车前往」',
      previous: 'en1 司机号码110',
      problem: '号码遗漏',
    });
    expect(calls[4][0].previous).toBe('en2 司机号码110');
    for (const call of calls) {
      expect(JSON.stringify(call)).not.toMatch(/private|Maya|emergency|丙酒店/);
    }
    for (const index of [1, 3, 5]) {
      expect(calls[index][0]).toHaveProperty('english');
      expect(calls[index][0]).not.toHaveProperty('previous');
      expect(calls[index][0]).not.toHaveProperty('problem');
    }
    expect(complete.mock.calls.every((c) => c[2].includes('前导零'))).toBe(
      true,
    );
    expect(
      complete.mock.calls.every((c) => c[2].includes('地址都要译成英文')),
    ).toBe(true);
    expect(query).toHaveBeenCalledTimes(6);
  });
  it('shows only final unresolved fields, with dates and non-day locations', async () => {
    const { ai, card, calls } = setup((i, n) =>
      i.field === '说明与备注'
        ? '号码不符'
        : i.field === '城市介绍'
          ? '漏译'
          : n === 1
            ? '增译'
            : '通过',
    );
    await expect(ai.translate(card, active)).rejects.toThrow(
      '自动重译两轮后英文复核仍未通过。城市第1项「昆明」 · 城市介绍：漏译；第5天（2027-01-05） · 第1项交通接送「包车前往」 · 说明与备注：号码不符',
    );
    expect(calls).toHaveLength(6);
  });
  it('stops before retry when the draft changes', async () => {
    const { ai, card, calls } = setup(() => '漏译');
    await expect(
      ai.translate(card, () => Promise.resolve(calls.length < 2)),
    ).rejects.toThrow('草稿已更新');
    expect(calls).toHaveLength(2);
  });
  it('reports a provider failure separately and retains the last known location', async () => {
    const { ai, card, calls } = setup((i, n) => {
      if (n === 2) throw new ReviewFailure('连接超时');
      return i.field === '说明与备注' ? '号码遗漏' : '通过';
    });
    await expect(ai.translate(card, active)).rejects.toThrow(
      /英文复核未完成（连接超时）.*第5天.*说明与备注：号码遗漏/,
    );
    expect(calls).toHaveLength(4);
  });
  it.each(['missing', 'duplicate', 'unknown', 'contradiction'])(
    'blocks %s review results',
    async (issue) => {
      const { ai, card, calls, complete } = setup(() => '通过');
      const original = complete.getMockImplementation()!;
      complete.mockImplementation((...args) => {
        const reply = original(...args);
        if (args[4] === 'language-review') {
          const output = JSON.parse(reply.content) as {
            checks: [number, string][];
          };
          if (issue === 'missing') output.checks.pop();
          if (issue === 'duplicate') output.checks[0] = output.checks[1];
          if (issue === 'unknown') output.checks[0][0] = 999999;
          if (issue === 'contradiction')
            Object.assign(output, { approved: false });
          reply.content = JSON.stringify(output);
        }
        return reply;
      });
      await expect(ai.translate(card, active)).rejects.toThrow(
        '英文复核未完成',
      );
      expect(calls).toHaveLength(2);
    },
  );
  it('keeps original ids through batch boundaries and a sparse retry', async () => {
    const { ai, card, calls } = setup((i, n) =>
      i.source === '末日提示' && n === 2 ? '漏译' : '通过',
    );
    card.days = Array.from({ length: 17 }, () => ({ ...card.days[0] }));
    card.days[16].tips = '末日提示';
    const result = await ai.translate(card, active);
    expect(calls[0]).toHaveLength(48);
    expect(calls[4]).toHaveLength(1);
    expect(calls[4][0].id).toBeGreaterThan(48);
    expect(result.days[16].tips).toBe('en3 末日提示');
  });
});

describe('manual trip cards', () => {
  it('moves only dated service days and keeps gaps, guest assignments and events', () => {
    const [first] = contents().days;
    const days = [
      first,
      { ...first, date: null },
      { ...first, date: '2027-01-04' },
    ];
    const before = structuredClone(days);
    shiftManualDates(days, '2028-02-28');
    expect(days.map((d) => d.date)).toEqual(['2028-02-28', null, '2028-03-02']);
    shiftManualDates(days, '2027-01-01');
    expect(days).toEqual(before);
    expect(() => shiftManualDates(days, '9999-12-31')).toThrow('结束日期');
    expect(() =>
      shiftManualDates([{ ...first, date: null }], '2027-01-01'),
    ).toThrow('服务日期');
  });
  const input: ManualCard = {
    requestId: 'request',
    title: '云南之旅',
    customerName: '某某一家',
    pax: 2,
    ownerId: 'owner',
    operatorId: 'operator',
    startDate: '2028-02-28',
    days: [
      {
        cities: [
          { id: 'km', name: '不可覆盖资源名称' },
          { id: null, name: ' 小镇 ' },
        ],
        attractionIds: ['stone'],
        hotelId: 'lake',
      },
      { cities: [{ id: null, name: '小镇' }], attractionIds: [] },
    ],
  };
  const resources = {
    cities: [
      { id: 'km', status: 'enabled', nameZh: '昆明', imageId: 'cityPhoto' },
    ],
    hotels: [
      {
        id: 'lake',
        status: 'enabled',
        cityId: 'km',
        nameZh: '翠湖酒店',
        resourceId: 'public',
        address: '旧址',
      },
    ],
    attractions: [
      {
        id: 'stone',
        status: 'enabled',
        cityId: 'km',
        nameZh: '石林',
        descriptionZh: '游览',
        address: '景区正门',
        imageId: 'visitPhoto',
      },
    ],
  } as unknown as WebsiteConfig;
  const media = {
    configuredEnvironment: true,
    environment: 'dev',
    url: (key: string) => 'https://example.invalid/' + key,
  } as unknown as MediaConfig;
  it('constructs dated days, resolves names, addresses and photos, and keeps verification separate', async () => {
    const query = jest
      .fn()
      .mockResolvedValueOnce([
        { id: 'public', kind: 'hotel', address: '翠湖南路一号' },
      ])
      .mockResolvedValueOnce([
        { id: 'cityPhoto', object_key: 'km.jpg' },
        { id: 'visitPhoto', object_key: 'stone.jpg' },
      ]);
    const { content, images } = await fromManual(
      { query } as unknown as EntityManager,
      media,
      input,
      resources,
    );
    expect(content.days.map((d) => d.date)).toEqual([
      '2028-02-28',
      '2028-02-29',
    ]);
    expect(content.cities.map((c) => c.name)).toEqual(['昆明', '小镇']);
    expect(content.days[1].cityIds).toEqual([content.days[0].cityIds[1]]);
    expect(content.guests).toEqual([]);
    expect(issues(content).map((e) => e.field)).toContain('guests');
    expect(content.days[0].hotels[0].address).toBe('翠湖南路一号');
    const event = content.days[0].events[0];
    expect(event.address).toBe('景区正门');
    expect(images).toEqual({
      km: 'https://example.invalid/km.jpg',
      [event.id]: 'https://example.invalid/stone.jpg',
    });
    expect(content.days[1].lodging).toBe('none');
  });
  it('refreshes an adopted visit by source item ID and never by name', async () => {
    const content = contents();
    const event = {
      id: 'source',
      kind: 'visit',
      name: '石林',
      detail: '',
      address: '',
      time: '',
      number: '',
      feeState: 'INCLUDED',
      airport: '',
    };
    content.days[0].events.push(event, { ...event, id: 'free' });
    const draft = { content, images: { km: 'existing' } };
    const query = jest
      .fn()
      .mockResolvedValueOnce([{ id: 'source', attraction_id: 'stone' }])
      .mockResolvedValueOnce([{ id: 'visitPhoto', object_key: 'stone.jpg' }]);
    const manager = { query } as unknown as EntityManager;
    expect(
      await refreshCardPhotos(manager, media, draft, resources, 'visit', null),
    ).toBe(0);
    expect(query).not.toHaveBeenCalled();
    expect(
      await refreshCardPhotos(
        manager,
        media,
        draft,
        resources,
        'visit',
        'plan',
      ),
    ).toBe(1);
    expect(query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('d.itinerary_id=$1'),
      ['plan'],
    );
    expect(draft.images).toEqual({
      km: 'existing',
      source: 'https://example.invalid/stone.jpg',
    });
    content.days[0].events.push({ ...event, id: 'km' });
    expect(() => validateStructure(content, contents())).toThrow();
  });
  it('rejects unlisted cities and resources from other days', async () => {
    const manager = {
      query: jest.fn().mockResolvedValue([]),
    } as unknown as EntityManager;
    for (const day of [
      { ...input.days[1], hotelId: 'lake' },
      { ...input.days[1], attractionIds: ['stone'] },
      { ...input.days[0], cities: [{ id: 'removed', name: '昆明' }] },
    ])
      await expect(
        fromManual(manager, media, { ...input, days: [day] }, resources),
      ).rejects.toMatchObject({ status: 400 });
  });
});

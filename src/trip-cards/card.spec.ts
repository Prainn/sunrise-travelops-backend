import { CardAI } from './card-ai';
import { fromManual } from './manual-card';
import type { ManualCard } from './card.dto';
import type { WebsiteConfig } from '../website/website.types';
import type { MediaConfig } from '../media/media.config';
import type { DataSource, EntityManager } from 'typeorm';
import {
  issues,
  normalized,
  personal,
  validateStructure,
} from './card-content';
import type { CardContent } from './card.dto';
import type { ReviewSettings } from '../ai-review/review-settings.service';
import type { DeepSeek } from '../ai-review/deepseek';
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
          const input = JSON.parse(data) as { source: string }[];
          return {
            finishReason: 'stop',
            usage: { input: 15, output: 2, total: 17, estimatedCost: 0.000023 },
            content: JSON.stringify(
              mode === 'language-review'
                ? { approved }
                : { texts: input.map((i) => 'en ' + i.source) },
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

describe('manual trip cards', () => {
  const input: ManualCard = {
    requestId: 'request',
    title: '云南之旅',
    customerName: '某某一家',
    pax: 2,
    ownerId: 'owner',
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

import { randomUUID as uuid } from 'node:crypto';
import {
  duration,
  openingWindows,
  runs,
  validateHours,
  validateTrains,
} from './catalog-calendar';
import {
  emptyCatalog,
  profiles,
  standalone,
  querySchema,
  type Train,
} from './catalog.schema';
import { readCatalog } from './catalog-read';
import { validateCatalog } from './catalog-validation';
import type { WebsiteConfig } from './website.types';

const day = '2026-12-23';
function fixture() {
  const cities = ['甲', '乙'].map((nameZh) => ({
    id: uuid(),
    status: 'enabled' as const,
    nameZh,
    nameEn: nameZh,
    resourceId: null,
  }));
  const attractions = cities.map((city) => ({
    ...city,
    id: uuid(),
    cityId: city.id,
    parentId: null,
    kind: 'attraction' as const,
    chargeable: true,
    price: '55',
    descriptionZh: '游览',
    descriptionEn: 'Visit',
    recommendedMonths: [],
  }));
  const config: WebsiteConfig = {
    cities,
    attractions,
    hotels: [],
    routes: [],
    skeletons: [],
    templates: [],
    patterns: [],
    version: 1,
  };
  const c = emptyCatalog();
  c.places = cities.map((city) => ({
    ...city,
    id: uuid(),
    cityId: city.id,
    type: 'station',
  }));
  const train = standalone.trains.parse({
    id: uuid(),
    status: 'enabled',
    type: 'emu',
    service: 'normal',
    number: ' d87 ',
    fromStationId: c.places[0].id,
    toStationId: c.places[1].id,
    linkId: uuid(),
    start: day,
    end: day,
    departure: '08:08',
    arrival: '11:24',
  });
  config.routes.push({
    ...cities[0],
    id: train.linkId,
    fromCityId: cities[0].id,
    toCityId: cities[1].id,
    mode: 'hsr',
    feeState: 'UNKNOWN',
  });
  return {
    config,
    c,
    train,
    check: () => validateCatalog(config, c, emptyCatalog()),
  };
}
describe('resource catalog', () => {
  it('checks station direction and preserves explicit exceptions without scanning years', () => {
    const { train, c, check } = fixture();
    expect(duration(train)).toBe(196);
    const alternate = { ...train, id: uuid(), weekdays: [4] };
    c.trains = [train, alternate];
    check();
    expect(runs(alternate, day)).toBe(false);
    c.trains[1].added = [day];
    expect(check).toThrow(/重复开行/);
    train.cancelled = [day];
    check();
    train.added = [day];
    expect(check).toThrow(/同时/);
    train.added = [];
    train.fromStationId = train.toStationId;
    expect(check).toThrow(/相同/);
  });
  it('identifies the linked group by id, including same-name rail journeys', () => {
    const { config, c, train, check } = fixture();
    const journey = standalone.journeys.parse({
      id: uuid(),
      nameZh: config.routes[0].nameZh,
      mode: 'rail',
      status: 'enabled',
      from: { kind: 'city', cityId: config.cities[0].id },
      to: { kind: 'city', cityId: config.cities[1].id },
    });
    c.journeys.push(journey);
    const other = { ...train, id: uuid(), number: 'Y887', linkId: journey.id };
    c.trains = [train, other];
    check();
    const query = querySchema.parse({});
    expect(readCatalog(config, c, 'trains', query)).toMatchObject({
      list: [
        { info: { linkSource: 'routes' } },
        { info: { linkSource: 'journeys' } },
      ],
    });
    expect(readCatalog(config, c, 'trains', query, other.id)).toMatchObject({
      item: { info: { linkSource: 'journeys' } },
    });
  });
  it('keeps absent service dates pending and rejects overlapping fares including their last day', () => {
    const { train } = fixture();
    delete train.start;
    delete train.end;
    validateTrains([train]);
    expect(train.evidence?.pending).toBe(true);
    train.fares = [
      { id: uuid(), seat: 'first', evidence: { validTo: day } },
      { id: uuid(), seat: 'first', evidence: { validFrom: day } },
    ];
    expect(() => validateTrains([train])).toThrow(/票价/);
  });
  it('keeps suspended and unchecked trains searchable but out of verified choices', () => {
    const { config, c, train } = fixture();
    c.trains = [train];
    const choices = () =>
      readCatalog(
        config,
        c,
        'trains',
        querySchema.parse({ view: 'options', day }),
      ).total;
    expect(choices()).toBe(0);
    train.evidence = { checkedOn: '2026-01-01' };
    expect(choices()).toBe(1);
    train.service = 'suspended';
    expect(choices()).toBe(0);
    expect(
      readCatalog(config, c, 'trains', querySchema.parse({ day })).total,
    ).toBe(1);
  });
  it('orders zero before missing fares and keeps missing last in either direction', () => {
    const { train, c, config } = fixture();
    c.trains = [undefined, '0.00', '239.00'].map((price, i): Train => ({
      ...train,
      id: uuid(),
      number: 'D' + i,
      fares: [{ id: uuid(), seat: 'second', price }],
    }));
    for (const order of ['asc', 'desc']) {
      const result = readCatalog(
        config,
        c,
        'trains',
        querySchema.parse({ day, seat: 'second', sort: 'price', order }),
      );
      expect(
        (result.list as { record: Train }[]).map((r) => r.record.number),
      ).toEqual(order === 'asc' ? ['D1', 'D2', 'D0'] : ['D2', 'D1', 'D0']);
    }
  });
  it('separates partial closures, experience inspections, and performance times', () => {
    const { c, config, check } = fixture();
    const id = config.attractions[0].id;
    const evidence = { validFrom: day, validTo: day };
    const experienceId = uuid();
    const a = profiles.attractions.parse({
      id,
      experiences: [{ id: experienceId, name: '设施', kind: 'facility' }],
      openings: [
        { id: uuid(), level: 'weekly', start: '08:00', end: '18:00' },
        {
          id: uuid(),
          level: 'date',
          start: '12:00',
          end: '13:00',
          closed: true,
          evidence,
        },
        {
          id: uuid(),
          level: 'date',
          targetId: experienceId,
          closed: true,
          evidence,
        },
      ],
      sessions: [
        { id: uuid(), activity: '正常活动', start: '14:00', end: '14:40' },
        {
          id: uuid(),
          activity: '检修',
          experienceId,
          start: '15:40',
          end: '16:20',
        },
      ],
    });
    c.attractions.push(a);
    check();
    const r = readCatalog(
      config,
      c,
      'attractions',
      querySchema.parse({ day }),
      id,
    );
    expect(r.item).toMatchObject({
      warnings: ['检修 与开放时间冲突，请核对'],
      info: {
        hours: [
          {
            id,
            windows: [
              [480, 720],
              [780, 1080],
            ],
          },
          { id, targetId: experienceId, windows: [] },
        ],
      },
    });
  });
  it('carries midnight windows and rejects conflicting slots and late entry', () => {
    const a = profiles.attractions.parse({
      id: uuid(),
      openings: [
        {
          id: uuid(),
          level: 'weekly',
          weekdays: [2],
          start: '22:00',
          end: '02:00',
          nextDay: true,
        },
      ],
    });
    expect(openingWindows(a.openings!, day)?.windows).toEqual([[0, 120]]);
    a.openings!.push({
      id: uuid(),
      level: 'weekly',
      weekdays: [3],
      start: '01:00',
      end: '04:00',
    });
    expect(() => validateHours(a)).toThrow(/重叠/);
    a.openings!.pop();
    a.openings![0].lastEntry = '03:00';
    expect(() => validateHours(a)).toThrow(/入园/);
  });
  it('keeps discount bases local and rejects nested, repeated and foreign bundle members', () => {
    const { c, config, check } = fixture();
    const [id, other] = config.attractions.map((a) => a.id);
    const one = { id: uuid(), name: '门票', pricing: 'fixed', amount: '55' };
    const two = { ...one, id: uuid(), name: '船票' };
    const half = {
      id: uuid(),
      name: '优惠',
      pricing: 'percent',
      percent: 50,
      baseTicketId: one.id,
    };
    const bundle = {
      id: uuid(),
      name: '套票',
      pricing: 'fixed',
      amount: '88',
      bundle: [one, two].map((t) => ({
        id: uuid(),
        ticketId: t.id,
        quantity: 1,
      })),
    };
    const foreign = { ...one, id: uuid() };
    c.attractions = [
      profiles.attractions.parse({ id, tickets: [one, two, half, bundle] }),
      profiles.attractions.parse({ id: other, tickets: [foreign] }),
    ];
    check();
    const parts = c.attractions[0].tickets![3].bundle!;
    for (const key of [one.id, bundle.id, foreign.id]) {
      parts[1].ticketId = key;
      expect(check).toThrow();
    }
    parts[1].ticketId = two.id;
    c.attractions[0].tickets![2].amount = '1';
    expect(check).toThrow(/比例/);
  });
  it('validates hierarchy, coordinates, evidence, durations and area ownership', () => {
    const { config, c, check } = fixture();
    const p = c.places[0];
    p.parentId = p.id;
    expect(check).toThrow(/成环/);
    delete p.parentId;
    expect(
      standalone.places.safeParse({ ...p, coordinates: { lat: 92, lng: 0 } })
        .success,
    ).toBe(false);
    expect(
      profiles.cities.safeParse({
        id: p.cityId,
        evidence: { checkedOn: '2999-01-01' },
      }).success,
    ).toBe(false);
    c.cities.push({ id: p.cityId, minDays: 4, maxDays: 2 });
    expect(check).toThrow(/顺序/);
    c.cities = [];
    p.type = 'area';
    c.attractions = [{ id: config.attractions[1].id, areaId: p.id }];
    expect(check).toThrow(/片区/);
  });
});

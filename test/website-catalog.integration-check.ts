import assert from 'node:assert/strict';
import { randomUUID as uuid } from 'node:crypto';
import { IsolationHarness } from './business-isolation.harness';
import type { WebsiteConfig } from '../src/website/website.types';

const h = new IsolationHarness();
type Version = { version: number };
async function main() {
  try {
    await h.start();
    const editor = await h.actor('website', 'RESOURCE_MANAGER');
    const reader = await h.actor('website');
    const other = await h.actor('linxi', 'RESOURCE_MANAGER');
    const root = await h.actor('headquarters', 'ROOT');
    const path = '/website/catalog/';
    const base = '/website/config';
    const cfg = await h.call<WebsiteConfig>(editor, 'GET', base);
    const cities = ['昆明', '西双版纳'].map((nameZh) => ({
      id: uuid(),
      nameZh,
      nameEn: nameZh,
      status: 'enabled',
      resourceId: null,
    }));
    const { version: first } = await h.call<Version>(editor, 'PUT', base, {
      ...cfg,
      cities,
    });
    let version = first;
    async function save(
      group: string,
      record: { id: string; status: string },
      update = false,
      profile?: object,
    ) {
      const r = await h.call<Version>(
        editor,
        update ? 'PUT' : 'POST',
        base + '/' + group + (update ? '/' + record.id : ''),
        { version, record, profile },
        update ? 200 : 201,
      );
      assert(r.version > version);
      version = r.version;
    }
    const [a, b] = cities.map((c, i) => ({
      id: uuid(),
      cityId: c.id,
      nameZh: c.nameZh + '站',
      nameEn: 'Station ' + i,
      type: 'station',
      aliases: ['别名' + i],
      status: 'enabled',
    }));
    await h.call(
      other,
      'GET',
      path + 'places',
      undefined,
      403,
      'AUTH_FORBIDDEN',
    );
    await h.call(
      other,
      'POST',
      base + '/places',
      { version, record: a },
      403,
      'AUTH_FORBIDDEN',
    );
    await h.call(
      root,
      'GET',
      path + 'places',
      undefined,
      400,
      'VALIDATION_ERROR',
    );
    await h.call(
      reader,
      'POST',
      base + '/places',
      { version, record: a },
      403,
      'AUTH_FORBIDDEN',
    );
    await save('places', a);
    await save('places', b);
    await h.call(
      editor,
      'POST',
      base + '/places',
      { version, record: { ...a, id: uuid(), unexpected: true } },
      400,
      'VALIDATION_ERROR',
    );
    const filter = await h.call<{
      total: number;
      list: { record: typeof a }[];
    }>(
      root,
      'GET',
      path +
        'places?businessUnit=website&pageSize=1&keyword=' +
        encodeURIComponent('别名1'),
    );
    assert.equal(filter.total, 1);
    assert.deepEqual(filter.list[0].record, b);
    const j = {
      id: uuid(),
      nameZh: '铁路',
      status: 'enabled',
      mode: 'rail',
      from: { cityId: a.cityId, kind: 'place', id: a.id },
      to: { cityId: b.cityId, kind: 'place', id: b.id },
      expenses: [
        { id: uuid(), mode: 'rail', unit: 'person', min: '7.5', max: '10' },
      ],
      transit: { line: '线', first: '07:00' },
    };
    await save('journeys', j);
    const reverse = await h.call<{ record: typeof j }>(
      reader,
      'GET',
      path + 'journeys/' + j.id + '?view=copy',
    );
    assert.deepEqual(reverse.record.from, j.to);
    assert(!reverse.record.transit);
    assert.equal(reverse.record.expenses[0].min, '7.50');
    const train = {
      id: uuid(),
      linkId: j.id,
      number: ' d87 ',
      type: 'emu',
      fromStationId: a.id,
      toStationId: b.id,
      status: 'enabled',
      departure: '23:40',
      arrival: '01:10',
      dayOffset: 1,
      start: '2026-12-01',
      end: '2026-12-31',
      cancelled: ['2026-12-04'],
      service: 'normal',
      fares: [
        { id: uuid(), seat: 'first', price: '381' },
        { id: uuid(), seat: 'second', price: '239' },
      ],
    };
    await save('trains', train);
    await h.call(
      editor,
      'POST',
      base + '/trains',
      { version, record: { ...train, id: uuid(), fares: [] } },
      400,
      'VALIDATION_ERROR',
    );
    await h.call(
      editor,
      'PUT',
      base + '/places/' + a.id,
      { version, record: { ...a, type: 'airport' } },
      400,
      'VALIDATION_ERROR',
    );
    await h.call(
      editor,
      'DELETE',
      base + '/places/' + a.id,
      { version },
      400,
      'VALIDATION_ERROR',
    );
    const result = await h.call<{
      list: {
        record: typeof train;
        info: {
          durationMinutes: number;
          seatPrice: string;
          linkSource: string;
        };
      }[];
    }>(reader, 'GET', path + 'trains?day=2026-12-03&seat=second&sort=price');
    assert.equal(result.list[0].record.number, 'D87');
    assert.deepEqual(result.list[0].info, {
      durationMinutes: 90,
      seatPrice: '239.00',
      scheduled: true,
      linkSource: 'journeys',
    });
    assert.equal(
      (
        await h.call<{ total: number }>(
          reader,
          'GET',
          path + 'trains?day=2026-12-04',
        )
      ).total,
      0,
    );
    await h.call(
      editor,
      'PUT',
      path + 'trains/batch',
      { version, ids: [train.id], status: 'disabled' },
      404,
      'NOT_FOUND',
    );
    const checked = { ...train, evidence: { pending: true } };
    await save('trains', checked, true);
    const pendingTrains = await h.call<{ list: { record: typeof checked }[] }>(
      reader,
      'GET',
      path + 'trains?quality=pending',
    );
    assert.equal(pendingTrains.list[0].record.id, train.id);
    assert.equal(pendingTrains.list[0].record.status, 'enabled');
    assert.equal(pendingTrains.list[0].record.evidence.pending, true);
    const copy = await h.call<{ record: typeof checked }>(
      reader,
      'GET',
      path + 'trains/' + train.id + '?view=copy',
    );
    assert.notEqual(copy.record.id, train.id);
    assert.equal(copy.record.service, 'unknown');
    assert.equal(copy.record.evidence.pending, true);
    const attraction = {
      ...cities[1],
      id: uuid(),
      nameZh: '望天树',
      parentId: null,
      kind: 'attraction',
      cityId: b.cityId,
      chargeable: true,
      price: '55',
      recommendedMonths: [],
      descriptionZh: '游览',
      descriptionEn: 'Visit',
    };
    const tickets = ['55', '40', '120'].map((amount, i) => ({
      id: uuid(),
      name: '票' + i,
      pricing: 'fixed',
      amount,
    }));
    const bundle = {
      id: uuid(),
      name: '套票',
      pricing: 'fixed',
      amount: '198',
      bundle: tickets.map((t) => ({ id: uuid(), ticketId: t.id, quantity: 1 })),
    };
    const profile = {
      id: attraction.id,
      referenceTicketId: tickets[0].id,
      tickets: [...tickets, bundle],
      evidence: { notes: 'internal-only' },
    };
    await save('attractions', attraction, false, profile);
    const v = version;
    const [country] = await h.db.query<Array<{ id: string }>>(
      `SELECT i.id FROM system_business_dictionary_items i JOIN system_business_dictionary_types t ON t.id=i.type_id WHERE t.code='country-region' AND i.status='enabled' LIMIT 1`,
    );
    const inquiry = await h.call<{ id: string; version: number }>(
      reader,
      'POST',
      '/website/inquiries',
      {
        countryItemId: country.id,
        customerName: '资源版本测试',
        plannedDays: 1,
        requirements: '隔离测试',
      },
      201,
    );
    const plan = { title: '旧草稿', duration: 1, configVersion: v };
    const draft = await h.call<{ id: string; version: number }>(
      reader,
      'POST',
      '/website/inquiries/' + inquiry.id + '/itineraries',
      { ...plan, inquiryVersion: inquiry.version },
      201,
    );
    const itinerary = '/website/itineraries/' + draft.id;
    await save('attractions', attraction, true, {
      ...profile,
      tickets: [...tickets, { ...bundle, amount: '199' }],
    });
    const preview = () =>
      h.call<{ issues: { code: string }[]; inquiryVersion: number }>(
        reader,
        'GET',
        itinerary + '/preview',
      );
    const stale = await preview();
    assert(stale.issues.some((i) => i.code === 'CONFIG_VERSION_OUTDATED'));
    assert(!JSON.stringify(stale).includes('internal-only'));
    await h.call(
      reader,
      'POST',
      itinerary + '/generate',
      { version: draft.version, skeletonId: uuid() },
      409,
      'CONFLICT',
    );
    await h.call(
      reader,
      'POST',
      itinerary + '/confirm',
      {
        version: draft.version,
        inquiryVersion: stale.inquiryVersion,
        acknowledgedWarnings: [],
      },
      409,
      'CONFLICT',
    );
    await h.call(reader, 'PUT', itinerary, {
      ...plan,
      version: draft.version,
      configVersion: version,
    });
    assert(
      !(await preview()).issues.some(
        (i) => i.code === 'CONFIG_VERSION_OUTDATED',
      ),
    );
    const current = await h.call<WebsiteConfig>(reader, 'GET', base);
    assert.equal(current.version, version);
    assert.equal(current.attractions[0].price, '55.00');
    assert.equal(current.routes.length, 0);
    assert(!JSON.stringify(current).includes('internal-only'));
    assert(!('catalog' in current));
    await h.call(
      editor,
      'PUT',
      base + '/attractions/' + attraction.id,
      { version: v, record: attraction },
      409,
      'CONFLICT',
    );
    version = (await h.call<Version>(editor, 'PUT', base, current)).version;
    await save('attractions', attraction, true);
    for (const [suffix, expected] of [
      ['?version=' + v, '198.00'],
      ['', '199.00'],
    ]) {
      const r = await h.call<{ item: { profile: typeof profile } }>(
        reader,
        'GET',
        path + 'attractions/' + attraction.id + suffix,
      );
      assert.equal(r.item.profile.tickets.at(-1)?.amount, expected);
    }
    const input = { ...attraction, price: undefined };
    for (const invalid of [
      { ...profile, referenceTicketId: undefined },
      { ...profile, referenceTicketId: uuid() },
      { ...profile, tickets: tickets.slice(1) },
      {
        ...profile,
        tickets: [{ ...tickets[0], pricing: 'unknown', amount: undefined }],
      },
      {
        ...profile,
        tickets: [{ ...tickets[0], pricing: 'free', amount: undefined }],
      },
      {
        ...profile,
        tickets: [
          {
            ...tickets[0],
            pricing: 'percent',
            amount: undefined,
            baseTicketId: tickets[1].id,
            percent: 50,
          },
          tickets[1],
        ],
      },
    ])
      await h.call(
        editor,
        'PUT',
        base + '/attractions/' + attraction.id,
        { version, record: input, profile: invalid },
        400,
        'VALIDATION_ERROR',
      );
    await h.call(
      editor,
      'PUT',
      base + '/attractions/' + attraction.id,
      { version, record: { ...input, chargeable: false }, profile },
      400,
      'VALIDATION_ERROR',
    );
    await h.call(
      editor,
      'PUT',
      base,
      { ...current, version, attractions: [{ ...attraction, price: '999' }] },
      400,
      'VALIDATION_ERROR',
    );
    await save('attractions', input, true, {
      ...profile,
      referenceTicketId: bundle.id,
    });
    assert.equal(
      (await h.call<WebsiteConfig>(reader, 'GET', base)).attractions[0].price,
      '198.00',
    );
    await save(
      'attractions',
      { ...input, chargeable: false } as typeof input,
      true,
      { ...profile, referenceTicketId: undefined },
    );
    assert.equal(
      (await h.call<WebsiteConfig>(reader, 'GET', base)).attractions[0].price,
      '0.00',
    );
    await save('places', { ...a, status: 'disabled' }, true);
    const options = await h.call<{ total: number }>(
      reader,
      'GET',
      path + 'places?view=options',
    );
    assert.equal(options.total, 1);
    await h.call(
      editor,
      'POST',
      base + '/journeys',
      { version, record: { ...j, id: uuid(), expenses: [] } },
      400,
      'VALIDATION_ERROR',
    );
    const writes = await Promise.allSettled(
      [true, false].map((pending) =>
        h.call(editor, 'PUT', base + '/trains/' + train.id, {
          version,
          record: { ...train, evidence: { pending } },
        }),
      ),
    );
    assert.equal(writes.filter((r) => r.status === 'fulfilled').length, 1);
    assert.match(
      String(writes.find((r) => r.status === 'rejected')?.reason),
      /409|CONFLICT/,
    );
    assert.equal(
      (
        await h.call<{ total: number }>(
          reader,
          'GET',
          path + 'places?version=' + first,
        )
      ).total,
      0,
    );
    console.log(
      'PASS website catalog access, references, filters, single train edits, version isolation and concurrent changes',
      h.requests,
    );
  } finally {
    await h.close();
  }
}
void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

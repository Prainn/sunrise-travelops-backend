import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { WebsiteAttractionReferenceTickets1796256061000 } from '../src/migrations/1796256061000-WebsiteAttractionReferenceTickets';
import { emptyCatalog, type Catalog } from '../src/website/catalog.schema';
import { IsolationHarness } from './business-isolation.harness';

const h = new IsolationHarness();
async function main() {
  try {
    const city = {
      id: randomUUID(),
      status: 'enabled',
      nameZh: '城市',
      nameEn: 'City',
      resourceId: null,
    };
    const paid = {
      id: randomUUID(),
      cityId: city.id,
      status: 'enabled',
      parentId: null,
      kind: 'attraction',
      nameZh: '测试',
      nameEn: 'Test',
      chargeable: true,
      price: '12.3',
      resourceId: null,
      descriptionZh: '说明',
      descriptionEn: 'Description',
      recommendedMonths: [],
    };
    const zero = {
      ...paid,
      id: randomUUID(),
      kind: 'component',
      parentId: paid.id,
      price: '0.00',
      status: 'disabled',
    };
    const free = {
      ...paid,
      id: randomUUID(),
      chargeable: false,
      price: '0.00',
    };
    const ticket = {
      id: randomUUID(),
      pricing: 'fixed' as const,
      amount: '12.30',
      name: '游船',
    };
    const catalog = emptyCatalog();
    catalog.attractions.push({
      id: paid.id,
      aliases: ['别名'],
      tickets: [ticket],
    });
    const legacy = { cities: [city], attractions: [paid, zero, free], catalog };
    const all = () =>
      h.db.query<
        {
          version: number;
          business_unit: string;
          config: typeof legacy & { catalog: Catalog; version: number };
        }[]
      >(
        'SELECT version,business_unit,config FROM website_config_versions ORDER BY version',
      );
    let before: Awaited<ReturnType<typeof all>> = [];
    await h.start({
      from: 1796256061000,
      seed: async () => {
        await h.db.query(
          'UPDATE website_config_versions SET config=config || $1::jsonb',
          [JSON.stringify(legacy)],
        );
        before = await all();
      },
    });
    assert.equal((await h.db.runMigrations()).length, 0);
    const after = await all();
    assert.deepEqual(after.slice(0, -1), before);
    const latest = after.at(-1)!;
    assert.equal(latest.business_unit, 'website');
    assert.equal(latest.version, latest.config.version);
    assert.deepEqual(latest.config.attractions, [
      { ...paid, price: '12.30' },
      zero,
      free,
    ]);
    const [a, b, ...rest] = latest.config.catalog.attractions;
    assert.deepEqual(rest, []);
    assert.equal(a.id, paid.id);
    assert.deepEqual(a.aliases, ['别名']);
    assert.deepEqual(a.tickets, [
      ticket,
      {
        id: a.referenceTicketId,
        name: '参考价',
        pricing: 'fixed',
        amount: '12.30',
      },
    ]);
    assert.notEqual(a.referenceTicketId, ticket.id);
    assert.equal(b.id, zero.id);
    assert.deepEqual(b.tickets, [
      {
        id: b.referenceTicketId,
        name: '参考价',
        pricing: 'fixed',
        amount: '0.00',
        evidence: { pending: true },
      },
    ]);
    const reader = await h.actor('website', 'RESOURCE_MANAGER');
    const current = await h.call<{ version: number }>(
      reader,
      'GET',
      '/website/config',
    );
    assert.equal(current.version, latest.version);
    await h.db.transaction(async (m) =>
      new WebsiteAttractionReferenceTickets1796256061000().up(m.queryRunner!),
    );
    assert.deepEqual(await all(), after);
    await h.call(reader, 'PUT', '/website/config', current);
    console.log(
      'PASS reference ticket upgrade, existing tickets, disabled zero, free, history, scope, idempotence, HTTP read/write',
    );
  } finally {
    await h.close();
  }
}
void main();

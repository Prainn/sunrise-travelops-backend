import { randomUUID } from 'node:crypto';
import type { MigrationInterface, QueryRunner } from 'typeorm';

interface Profile {
  id: string;
  tickets?: {
    id: string;
    name: string;
    pricing: string;
    amount?: string;
    evidence?: { pending: boolean };
  }[];
  referenceTicketId?: string;
}
interface Snapshot {
  version: number;
  attractions: { id: string; chargeable: boolean; price: string }[];
  catalog?: {
    attractions: Profile[];
    [group: string]: unknown[];
  };
}

export class WebsiteAttractionReferenceTickets1796256061000 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    // Append a new current version. Existing itineraries keep their original snapshots.
    const [row] = await q.manager.query<
      { version: number; config: Snapshot }[]
    >(`
      SELECT c.version, v.config FROM website_config_current c
      JOIN website_config_versions v ON v.version=c.version AND v.business_unit=c.business_unit
      WHERE c.business_unit='website' FOR UPDATE OF c`);
    if (!row) return;
    const { config } = row;
    const catalog: NonNullable<Snapshot['catalog']> = (config.catalog ??= {
      cities: [],
      hotels: [],
      attractions: [],
      routes: [],
      places: [],
      journeys: [],
      trains: [],
    });
    const profiles = new Map(catalog.attractions.map((a) => [a.id, a]));
    let changed = false;
    for (const a of config.attractions) {
      if (!a.chargeable) continue;
      let profile = profiles.get(a.id);
      if (profile?.referenceTicketId) continue;
      if (
        typeof a.price !== 'string' ||
        !/^(0|[1-9]\d{0,9})(\.\d{1,2})?$/.test(a.price)
      )
        throw new Error('Invalid attraction price: ' + a.id);
      if (!profile) {
        profile = { id: a.id };
        catalog.attractions.push(profile);
      }
      const tickets = (profile.tickets ??= []);
      if (tickets.length >= 500)
        throw new Error('Ticket limit reached: ' + a.id);
      const [yuan, fen = ''] = a.price.split('.');
      const amount = yuan + '.' + fen.padEnd(2, '0');
      profile.referenceTicketId = randomUUID();
      tickets.push({
        id: profile.referenceTicketId,
        name: '参考价',
        pricing: 'fixed',
        amount,
        ...(amount === '0.00' ? { evidence: { pending: true } } : {}),
      });
      a.price = amount;
      changed = true;
    }
    if (!changed) return;
    const [next] = await q.manager.query<{ version: number }[]>(
      "SELECT nextval('website_config_version_seq')::integer AS version",
    );
    config.version = next.version;
    await q.query(
      "INSERT INTO website_config_versions(version,business_unit,config) VALUES($1,'website',$2::jsonb)",
      [next.version, JSON.stringify(config)],
    );
    await q.query(
      "UPDATE website_config_current SET version=$1 WHERE business_unit='website' AND version=$2",
      [next.version, row.version],
    );
  }
  down(): Promise<void> {
    return Promise.reject(
      new Error(
        'Keep versioned reference tickets when rolling back the application',
      ),
    );
  }
}

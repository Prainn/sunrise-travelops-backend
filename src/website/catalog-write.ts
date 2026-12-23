import { BusinessException } from '../common/exceptions/business.exception';
import {
  type Catalog,
  parse,
  money,
  profiles,
  standalone,
  batch,
  reject,
} from './catalog.schema';
import { missing } from './catalog-read';
import type { WebsiteConfig } from './website.types';

export function conflict(): never {
  throw new BusinessException({
    code: 'CONFLICT',
    message: '资源 ID 已存在',
    status: 409,
  });
}
export function editStandalone(
  c: Catalog,
  config: WebsiteConfig,
  group: string,
  action: 'create' | 'update' | 'delete',
  id?: string,
  input?: unknown,
) {
  const key = group as keyof typeof standalone;
  const records: { id: string }[] = c[key];
  const item =
    action === 'delete'
      ? undefined
      : parse<{ id: string }>(standalone[key], input);
  if (action === 'update' && id !== item?.id) reject('记录 ID 与路径不一致');
  if (action === 'create' && item) {
    if (
      [
        ...config.cities,
        ...config.hotels,
        ...config.attractions,
        ...config.routes,
        ...config.patterns,
        ...config.skeletons,
        ...config.templates,
        ...c.places,
        ...c.journeys,
        ...c.trains,
      ].some((r: { id: string }) => r.id === item.id)
    )
      conflict();
    if (records.length >= 5000) reject('资源数量超过上限');
    records.push(item);
  } else {
    const i = records.findIndex((r) => r.id === id);
    if (i < 0) missing();
    if (item) records.splice(i, 1, item);
    else records.splice(i, 1);
  }
  return item?.id ?? id;
}
export function editProfile(
  c: Catalog,
  group: string,
  id: string,
  input: Record<string, unknown>,
) {
  if (!Object.hasOwn(profiles, group)) reject('此分组不支持补充资料');
  const key = group as keyof typeof profiles;
  const records: { id: string }[] = c[key];
  const item = parse<{ id: string }>(profiles[key], input);
  if (item.id !== id) reject('补充资料 ID 与资源不一致');
  const i = records.findIndex((r) => r.id === id);
  if (i < 0) records.push(item);
  else records.splice(i, 1, item);
}
// Keep the itinerary snapshot self-contained, with a single source for its amount.
export function projectAttractionPrices(config: WebsiteConfig, c: Catalog) {
  const byId = new Map(c.attractions.map((a) => [a.id, a]));
  for (const item of config.attractions) {
    const profile = byId.get(item.id);
    const reference = profile?.referenceTicketId;
    let amount = '0.00';
    if (item.chargeable) {
      const ticket = profile?.tickets?.find((t) => t.id === reference);
      if (ticket?.pricing !== 'fixed' || ticket.amount === undefined)
        reject('请在本景点或组件的固定价票种或套票中选择一个行程参考价');
      amount = ticket.amount;
    } else if (reference) {
      reject('非收费景点或组件不能指定行程参考价');
    }
    if (item.price !== undefined && parse(money, item.price) !== amount)
      reject('行程参考价由票种决定，请在票种中修改金额');
    item.price = amount;
  }
}
export function retainProfiles(c: Catalog, config: WebsiteConfig) {
  for (const key of Object.keys(profiles) as (keyof typeof profiles)[]) {
    const keep = new Set(config[key].map((r) => r.id));
    const records: { id: string }[] = c[key];
    for (let i = records.length - 1; i >= 0; i--)
      if (!keep.has(records[i].id)) records.splice(i, 1);
  }
}
export function changeTrains(
  c: Catalog,
  input: ReturnType<typeof batch.parse>,
) {
  const ids = new Set(input.ids);
  for (const t of c.trains) {
    if (!ids.delete(t.id)) continue;
    if (input.status) t.status = input.status;
    if (input.pending !== undefined)
      t.evidence = { ...t.evidence, pending: input.pending };
    if (input.start) t.start = input.start;
    if (input.end) t.end = input.end;
  }
  if (ids.size) missing();
}
export type Snapshot = WebsiteConfig & { catalog?: Catalog };

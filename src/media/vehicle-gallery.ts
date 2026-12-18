import { createHash } from 'node:crypto';
import { EntityManager } from 'typeorm';
import { MediaConfig } from './media.config';
import { chatFail } from '../whatsapp/whatsapp.policy';

export interface VehiclePhoto {
  assetId: string;
  description: string;
  originalUrl: string;
  thumbnailUrl: string;
}
export interface VehicleGallery {
  id: string;
  name: string;
  version: string;
  photos: VehiclePhoto[];
}
export interface VehicleRow {
  id: string;
  name: string;
  code: string;
  seats: number;
  status: string;
}

export async function vehicleRows(
  manager: EntityManager,
  config: MediaConfig,
  rows: VehicleRow[],
) {
  const photos = await manager.query<
    {
      transport_id: string;
      asset_id: string;
      description: string;
      object_key: string;
      thumbnail_key: string;
    }[]
  >(
    `SELECT p.transport_id,p.asset_id,p.description,r.object_key,r.thumbnail_key
     FROM website_vehicle_photos p JOIN oss_resources r ON r.id=p.asset_id
     WHERE p.transport_id=ANY($1::uuid[]) AND p.position IS NOT NULL
       AND r.environment=$2 AND r.state='ready' ORDER BY p.position`,
    [rows.map((r) => r.id), config.environment],
  );
  return rows.map((row) => {
    const items = photos.filter((p) => p.transport_id === row.id);
    // The transport and website editors own different data. Compare the exact
    // customer-facing snapshot without touching the transport's pricing version.
    const version = createHash('sha256')
      .update(JSON.stringify([row, items]))
      .digest('hex');
    return {
      ...row,
      version,
      photos: items.map((p) => ({
        assetId: p.asset_id,
        description: p.description,
        originalUrl: config.url(p.object_key)!,
        thumbnailUrl: config.url(p.thumbnail_key)!,
      })),
    };
  });
}

export async function lockedVehicle(
  manager: EntityManager,
  config: MediaConfig,
  id: string,
  version: string,
) {
  const rows = await manager.query<VehicleRow[]>(
    `SELECT id,name,code,seats,status FROM resource_transports
    WHERE id=$1 AND deleted_at IS NULL FOR UPDATE`,
    [id],
  );
  if (!rows.length) chatFail('NOT_FOUND', '车型不存在', 404);
  const [vehicle] = await vehicleRows(manager, config, rows);
  if (vehicle.version !== version)
    chatFail('CONFLICT', '车型或图片已更新，请重新选择', 409);
  return vehicle;
}

export function requireGallery(config: MediaConfig) {
  config.assertEnabled();
  if (!config.publicOrigin) chatFail('CONFLICT', '车型图片访问地址未配置', 409);
}

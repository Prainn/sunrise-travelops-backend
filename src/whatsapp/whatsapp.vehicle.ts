import type { VehicleGallery } from '../media/vehicle-gallery';
import type { ChatMessage } from './whatsapp.types';

export function vehicleSnapshot(message: ChatMessage) {
  if (message.kind !== 'carousel' || message.source !== 'system') return;
  const vehicle = message.attachment?.vehicle as VehicleGallery | undefined;
  if (
    vehicle &&
    Array.isArray(vehicle.photos) &&
    vehicle.photos.length >= 2 &&
    vehicle.photos.length <= 10
  )
    return vehicle;
}
export function vehicleCarousel(vehicle: VehicleGallery) {
  return {
    type: 'carousel',
    body: { text: vehicle.name },
    action: {
      cards: vehicle.photos.map((p, index) => ({
        card_index: index,
        // Meta 的媒体轮播快捷回复示例也使用 cta_url 卡片，action 仅含按钮。
        type: 'cta_url',
        header: { type: 'image', image: { link: p.originalUrl } },
        // 当前通道拒绝缺少正文的卡片，仅补充发送内容，保留图库原值。
        body: { text: p.description.trim() || vehicle.name },
        action: {
          buttons: [
            {
              type: 'quick_reply',
              quick_reply: {
                id: 'vehicle_' + p.assetId,
                title: 'This one',
              },
            },
          ],
        },
      })),
    },
  };
}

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
        type: 'button',
        header: { type: 'image', image: { link: p.originalUrl } },
        ...(p.description ? { body: { text: p.description } } : {}),
        action: {
          buttons: [
            {
              type: 'reply',
              reply: {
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

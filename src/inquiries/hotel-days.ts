import type {
  ItineraryDayRecord,
  ItineraryHotelPlan,
  ItineraryHotelSelection,
} from './itinerary.types';

/**
 * Hotels are chosen per tier and per overnight day. Frozen snapshots before
 * per-day selection have no dayId and still match by overnight city.
 */
export function hotelForDay<
  T extends Pick<ItineraryHotelSelection, 'destination'> & { dayId?: string },
>(
  hotels: T[],
  day: Pick<ItineraryDayRecord, 'id' | 'overnightDestination'>,
): T | undefined {
  if (!day.overnightDestination) return undefined;
  return hotels.find((hotel) =>
    hotel.dayId
      ? hotel.dayId === day.id
      : hotel.destination === day.overnightDestination,
  );
}

// Mixed stays use one actual hotel per day across different tiers. Overlapping
// selections remain independent whole-trip tiers until each is complete.
export function mixedHotelNights(plans: ItineraryHotelPlan[]) {
  const active = plans.filter((plan) => plan.hotels.length);
  if (active.length < 2) return;
  const hotels = active.flatMap((plan) => plan.hotels);
  const days = new Set(hotels.map((hotel) => hotel.dayId));
  if (days.has(undefined) || days.size !== hotels.length) return;
  return hotels;
}

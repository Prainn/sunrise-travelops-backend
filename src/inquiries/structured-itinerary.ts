import { plainToInstance } from 'class-transformer';
import { EntityManager } from 'typeorm';
import { ItineraryInput } from './inquiry.dto';
import { ItineraryEntity } from './inquiry.entity';

// Fixed business tables used by the nested itinerary API.
export const ITINERARY_TABLES = {
  itinerary_destinations: { destination: 'text' },
  itinerary_days: {
    id: 'text',
    dayNumber: 'integer',
    isDeleted: 'boolean',
    originalDate: 'text?',
    date: 'text',
    departure: 'text',
    destination: 'text',
    overnightDestination: 'text?',
    breakfast: 'boolean',
    lunch: 'boolean',
    dinner: 'boolean',
    transport: 'text',
    description: 'text?',
    viaDestinations: 'text[]',
    departureEn: 'text',
    destinationEn: 'text',
    transportEn: 'text',
    descriptionEn: 'text',
  },
  itinerary_items: {
    dayId: 'text',
    id: 'text',
    type: 'text',
    resourceId: 'uuid?',
    resourceName: 'text',
    resourceNameEn: 'text',
    remarkEn: 'text',
    priceName: 'text',
    quantity: 'numeric',
    dinerCount: 'integer?',
    tableCount: 'integer?',
    unit: 'text',
    unitCost: 'numeric?',
    totalCost: 'numeric?',
    remark: 'text',
    mealSlot: 'text?',
    referencePrice: 'numeric?',
    referenceBasis: 'text?',
    adjustmentReason: 'text?',
  },
  itinerary_hotel_plans: { tier: 'integer' },
  itinerary_hotels: {
    tier: 'integer',
    dayId: 'text',
    destination: 'text',
    hotelId: 'uuid',
    hotelName: 'text',
    rating: 'integer',
    breakfast: 'text',
    unit: 'text',
    unitCost: 'numeric?',
    referencePrice: 'numeric?',
    referenceBasis: 'text?',
    adjustmentReason: 'text?',
  },
  itinerary_vehicle_plans: {
    tier: 'text',
    quotationMode: 'text',
    totalPrice: 'numeric?',
    pricingMode: 'text?',
    segmentTotal: 'numeric?',
    adjustmentReason: 'text?',
  },
  itinerary_vehicle_ranges: {
    tier: 'text',
    id: 'text',
    startDate: 'text',
    endDate: 'text',
    totalPrice: 'numeric?',
  },
  itinerary_vehicle_pax_prices: {
    tier: 'text',
    pax: 'integer',
    totalPrice: 'numeric?',
    pricingMode: 'text',
    segmentTotal: 'numeric?',
    adjustmentReason: 'text',
  },
  itinerary_vehicle_range_pax_prices: {
    tier: 'text',
    rangeId: 'text',
    pax: 'integer',
    totalPrice: 'numeric?',
  },
  itinerary_vehicles: {
    pax: 'integer',
    tier: 'text',
    rangeId: 'text',
    vehicleId: 'uuid',
    vehicleName: 'text',
    seats: 'integer',
    quantity: 'integer',
  },
  itinerary_guides: {
    destination: 'text',
    guideId: 'uuid',
    guideName: 'text',
    secondLanguage: 'text',
    shopping: 'boolean',
    dailyPrice: 'numeric?',
    serviceDays: 'integer',
    referencePrice: 'numeric?',
    referenceBasis: 'text?',
    adjustmentReason: 'text?',
  },
  itinerary_quote_settings: {
    leaderRoomTotal: 'numeric?',
    driverTipTotal: 'numeric?',
    guideLeaderTransportTotal: 'numeric?',
    groundHandlingUnitCost: 'numeric?',
    mealOtherCost: 'numeric?',
    mealOtherReason: 'text',
    attractionOtherCost: 'numeric?',
    attractionOtherReason: 'text',
    chineseTip: 'numeric?',
    englishTip: 'numeric?',
    customerNotes: 'text',
    holidayRestrictions: 'text',
    hotelReplacementTerms: 'text',
    customerNotesEn: 'text',
    holidayRestrictionsEn: 'text',
    hotelReplacementTermsEn: 'text',
  },
  itinerary_quote_options: {
    id: 'text',
    hotelTier: 'integer?',
    vehicleTier: 'text',
  },
  itinerary_shared_staff_room_costs: {
    destination: 'text',
    total: 'numeric?',
  },
  itinerary_pax_other_costs: {
    pax: 'integer',
    guideOtherCost: 'numeric?',
    guideOtherReason: 'text',
    staffRoomOtherCost: 'numeric?',
    staffRoomOtherReason: 'text',
  },
  itinerary_pax_prices: {
    optionId: 'text',
    pax: 'integer',
    adultUnitPrice: 'numeric?',
    singleSupplementQuote: 'numeric?',
  },
  itinerary_transport_fees: {
    id: 'text',
    type: 'text',
    departureCity: 'text',
    arrivalCity: 'text',
    departureCityEn: 'text',
    arrivalCityEn: 'text',
    cabin: 'text',
    unitPrice: 'numeric?',
  },
} as const;
export const columnName = (name: string) =>
  name.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
type Table = keyof typeof ITINERARY_TABLES;
type Row = Record<string, unknown>;
export function itineraryRows(data: ItineraryInput): Record<Table, Row[]> {
  return {
    itinerary_destinations: data.destinations.map((destination) => ({
      destination,
    })),
    itinerary_days: [
      ...data.dailyPlans.map((day) => ({
        day,
        isDeleted: false,
        originalDate: null,
      })),
      ...(data.deletedDays ?? []).map(({ day, originalDate }) => ({
        day,
        isDeleted: true,
        originalDate,
      })),
    ].map(({ day: { meals, ...day }, isDeleted, originalDate }) => ({
      ...day,
      ...meals,
      isDeleted,
      originalDate,
    })),
    itinerary_items: [
      ...data.dailyPlans,
      ...(data.deletedDays ?? []).map((entry) => entry.day),
    ].flatMap((d) => d.items.map((i) => ({ ...i, dayId: d.id }))),
    itinerary_hotel_plans: data.hotelPlans.map(({ tier }) => ({ tier })),
    itinerary_hotels: data.hotelPlans.flatMap((p) =>
      p.hotels.map((h) => ({ ...h, tier: p.tier })),
    ),
    itinerary_vehicle_plans: data.vehiclePlans.map((row) => ({ ...row })),
    itinerary_vehicle_ranges: data.vehiclePlans.flatMap((p) =>
      p.arrangements.map((a) => ({ ...a, tier: p.tier })),
    ),
    itinerary_vehicle_pax_prices: data.vehiclePlans.flatMap((p) =>
      (p.paxPrices ?? []).map((price) => ({
        ...price,
        adjustmentReason: price.adjustmentReason ?? '',
        tier: p.tier,
      })),
    ),
    itinerary_vehicle_range_pax_prices: data.vehiclePlans.flatMap((p) =>
      p.arrangements.flatMap((a) =>
        (a.paxPrices ?? []).map((price) => ({
          ...price,
          tier: p.tier,
          rangeId: a.id,
        })),
      ),
    ),
    itinerary_vehicles: data.vehiclePlans.flatMap((p) =>
      p.arrangements.flatMap((a) =>
        (a.paxPrices ?? []).flatMap((price) =>
          (price.vehicles ?? []).map((v) => ({
            ...v,
            pax: price.pax,
            tier: p.tier,
            rangeId: a.id,
          })),
        ),
      ),
    ),
    itinerary_guides: data.guidePlans.map((row) => ({ ...row })),
    itinerary_quote_settings: [{ ...data.quote }],
    // The draft column is integer. Zero identifies a mixed quote, never a resource rating.
    itinerary_quote_options: data.quote.options.map((row) => ({
      ...row,
      hotelTier: row.hotelTier === 'mixed' ? 0 : row.hotelTier,
    })),
    itinerary_shared_staff_room_costs: data.quote.staffRoomCosts.map(
      (cost) => ({ ...cost }),
    ),
    itinerary_pax_other_costs: data.quote.paxOtherCosts.map((cost) => ({
      ...cost,
    })),
    itinerary_pax_prices: data.quote.options.flatMap((option) =>
      option.paxPrices.map((price) => ({ ...price, optionId: option.id })),
    ),
    itinerary_transport_fees: data.quote.transportFees.map((row) => ({
      ...row,
    })),
  };
}
export async function saveItineraryData(
  manager: EntityManager,
  row: ItineraryEntity,
) {
  const data = row.data;
  await manager.query(
    'UPDATE itineraries SET title=$2,start_date=$3,pax_tiers=$4,child_rate=$5,child_without_bed_rate=$6,title_en=$7,customer_display_mode=$8,return_arrival_text=$9,return_arrival_text_en=$10 WHERE id=$1',
    [
      row.id,
      data.title,
      data.startDate,
      data.paxTiers,
      data.childRate,
      data.childWithoutBedRate,
      data.titleEn ?? '',
      data.customerDisplayMode ?? 'same',
      data.returnArrivalText ?? '返回温馨的家',
      data.returnArrivalTextEn ?? 'Arrive home',
    ],
  );
  const rows = itineraryRows(data);
  for (const table of Object.keys(ITINERARY_TABLES).reverse() as Table[]) {
    await manager.query(`DELETE FROM ${table} WHERE itinerary_id=$1`, [row.id]);
  }
  for (const table of Object.keys(ITINERARY_TABLES) as Table[]) {
    const fields = Object.keys(ITINERARY_TABLES[table]);
    const columns = ['itinerary_id', 'position', ...fields.map(columnName)];
    // Bound the number of bind parameters even for long itineraries.
    const batchSize = 500;
    for (let start = 0; start < rows[table].length; start += batchSize) {
      const parameters: unknown[] = [];
      const tuples = rows[table]
        .slice(start, start + batchSize)
        .map((item, index) => {
          const values = fields.map(
            (field) =>
              item[field] ??
              (field === 'viaDestinations'
                ? []
                : field.endsWith('En')
                  ? ''
                  : null),
          );
          const offset = parameters.length;
          parameters.push(row.id, start + index, ...values);
          const placeholders = columns.map((_, i) => '$' + (offset + i + 1));
          return '(' + placeholders.join(',') + ')';
        });
      await manager.query(
        `INSERT INTO ${table}(${columns.join(',')}) VALUES ${tuples.join(',')}`,
        parameters,
      );
    }
  }
}

export async function loadItineraryData(
  manager: EntityManager,
  row: ItineraryEntity,
): Promise<ItineraryEntity> {
  await loadItinerariesData(manager, [row]);
  return row;
}

export async function loadItinerariesData(
  manager: EntityManager,
  itineraries: ItineraryEntity[],
): Promise<void> {
  if (!itineraries.length) return;
  const ids = itineraries.map((row) => row.id);
  const byId = new Map(ids.map((id) => [id, {} as Record<Table, Row[]>]));
  for (const table of Object.keys(ITINERARY_TABLES) as Table[]) {
    for (const rows of byId.values()) rows[table] = [];
    const fields = Object.entries(ITINERARY_TABLES[table]).map(
      ([key, type]) => ({
        key,
        column: columnName(key),
        numeric: type.startsWith('numeric') || type.startsWith('integer'),
      }),
    );
    const records = await manager.query<(Row & { itinerary_id: string })[]>(
      `SELECT * FROM ${table} WHERE itinerary_id = ANY($1::uuid[]) ORDER BY itinerary_id, position`,
      [ids],
    );
    for (const record of records) {
      const item: Row = {};
      for (const { key, column, numeric } of fields) {
        const value = record[column];
        item[key] = numeric && value != null ? Number(value) : value;
      }
      byId.get(record.itinerary_id)![table].push(item);
    }
  }
  for (const row of itineraries) restoreItineraryData(row, byId.get(row.id)!);
}

function restoreItineraryData(
  row: ItineraryEntity,
  rows: Record<Table, Row[]>,
) {
  const omit = (r: Row, keys: string[]) =>
    Object.fromEntries(
      Object.entries(r).filter(([key]) => !keys.includes(key)),
    );
  const groupBy = <K>(list: Row[], keyOf: (item: Row) => K) => {
    const map = new Map<K, Row[]>();
    for (const item of list) {
      const k = keyOf(item);
      let bucket = map.get(k);
      if (!bucket) {
        bucket = [];
        map.set(k, bucket);
      }
      bucket.push(item);
    }
    return map;
  };
  const itemsByDay = groupBy(rows.itinerary_items, (i) => i.dayId);
  const hotelsByTier = groupBy(rows.itinerary_hotels, (h) => h.tier);
  const vehiclePaxByTier = groupBy(
    rows.itinerary_vehicle_pax_prices,
    (p) => p.tier,
  );
  const vehicleRangesByTier = groupBy(
    rows.itinerary_vehicle_ranges,
    (r) => r.tier,
  );
  const rangePaxByKey = groupBy(
    rows.itinerary_vehicle_range_pax_prices,
    (p) => `${String(p.tier)}:${String(p.rangeId)}`,
  );
  const paxPricesByOption = groupBy(
    rows.itinerary_pax_prices,
    (p) => p.optionId,
  );
  const vehiclesByPax = new Map<string, Row[]>();
  for (const vehicle of rows.itinerary_vehicles) {
    const key = [vehicle.tier, vehicle.pax, vehicle.rangeId].join(':');
    const fleet = vehiclesByPax.get(key) ?? [];
    fleet.push(omit(vehicle, ['tier', 'rangeId', 'pax']));
    vehiclesByPax.set(key, fleet);
  }
  const readDay = (d: Row) => ({
    ...omit(d, ['breakfast', 'lunch', 'dinner', 'isDeleted', 'originalDate']),
    meals: { breakfast: d.breakfast, lunch: d.lunch, dinner: d.dinner },
    items: (itemsByDay.get(d.id) ?? []).map((i) => omit(i, ['dayId'])),
  });
  // The shape is assembled exclusively from the declared columns above.
  row.data = plainToInstance(ItineraryInput, {
    title: row.title,
    titleEn: row.titleEn,
    customerDisplayMode: row.customerDisplayMode,
    returnArrivalText: row.returnArrivalText,
    returnArrivalTextEn: row.returnArrivalTextEn,
    startDate: row.startDate,
    paxTiers: row.paxTiers,
    childRate: row.childRate,
    childWithoutBedRate: row.childWithoutBedRate,
    destinations: rows.itinerary_destinations.map((r) => r.destination),
    dailyPlans: rows.itinerary_days.filter((d) => !d.isDeleted).map(readDay),
    deletedDays: rows.itinerary_days
      .filter((d) => d.isDeleted)
      .map((d) => ({ day: readDay(d), originalDate: d.originalDate })),
    hotelPlans: rows.itinerary_hotel_plans.map((p) => ({
      tier: p.tier,
      hotels: (hotelsByTier.get(p.tier) ?? []).map((h) => omit(h, ['tier'])),
    })),
    vehiclePlans: rows.itinerary_vehicle_plans.map((p) => ({
      ...p,
      paxPrices: (vehiclePaxByTier.get(p.tier) ?? []).map((price) =>
        omit(price, ['tier']),
      ),
      arrangements: (vehicleRangesByTier.get(p.tier) ?? []).map((a) => ({
        ...omit(a, ['tier']),
        paxPrices: (
          rangePaxByKey.get(`${String(p.tier)}:${String(a.id)}`) ?? []
        ).map((price) => ({
          ...omit(price, ['tier', 'rangeId']),
          ...(p.quotationMode === 'itinerary'
            ? {
                vehicles:
                  vehiclesByPax.get([p.tier, price.pax, a.id].join(':')) ?? [],
              }
            : {}),
        })),
        vehicles: [],
      })),
    })),
    guidePlans: rows.itinerary_guides,
    quote: {
      ...rows.itinerary_quote_settings[0],
      staffRoomCosts: rows.itinerary_shared_staff_room_costs,
      paxOtherCosts: rows.itinerary_pax_other_costs,
      options: rows.itinerary_quote_options.map((option) => ({
        ...option,
        hotelTier: option.hotelTier === 0 ? 'mixed' : option.hotelTier,
        paxPrices: (paxPricesByOption.get(option.id) ?? []).map((price) =>
          omit(price, ['optionId']),
        ),
      })),
      transportFees: rows.itinerary_transport_fees,
    },
  });
}

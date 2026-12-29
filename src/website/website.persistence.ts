import type { EntityManager } from 'typeorm';
import {
  normalizeVehiclePrice,
  WEBSITE_PRICE_CATEGORIES,
  websiteQuotationOptions,
} from './website-price';
import type {
  WebsitePriceComponent,
  WebsiteDay,
  WebsiteHotelStay,
  WebsiteItem,
  WebsiteLeg,
  WebsiteMeal,
  WebsiteService,
  WebsiteVehiclePrice,
  WebsiteVehiclePriceInput,
} from './website.types';

type DayRow = Omit<
  WebsiteDay,
  'items' | 'legs' | 'hotels' | 'meals' | 'services'
> & { isDeleted: boolean; originalDate: string | null };
interface DetailRow<T> {
  dayId: string;
  value: T;
}

export async function loadWebsiteDetails(
  manager: EntityManager,
  itineraryId: string,
) {
  return (await loadWebsiteDetailsBatch(manager, [itineraryId]))[0];
}

export async function loadWebsiteDetailsBatch(
  manager: EntityManager,
  ids: string[],
) {
  if (!ids.length) return [];
  const days = await manager.query<(DayRow & { itineraryId: string })[]>(
    `SELECT d.itinerary_id AS "itineraryId",d.id,day_number AS "dayNumber",COALESCE(r.internal_remark,'') AS "internalRemark",
    COALESCE(depart_city_id::text,'') AS "departCityId",COALESCE(end_city_id::text,'') AS "endCityId",overnight_city_id AS "overnightCityId",
    ARRAY(SELECT v.city_id FROM website_day_via_cities v WHERE v.itinerary_id=d.itinerary_id AND v.day_id=d.id ORDER BY v.position) AS "viaCityIds",
    guide_language AS "guideLanguage",event_order AS "eventOrder",is_deleted AS "isDeleted",original_date AS "originalDate" FROM website_days d
    LEFT JOIN website_day_internal_remarks r ON r.itinerary_id=d.itinerary_id AND r.day_id=d.id
    WHERE d.itinerary_id=ANY($1::uuid[]) ORDER BY day_number`,
    [ids],
  );
  const dayIds = days.map((d) => d.id);
  // Transactional managers share one PostgreSQL connection; read sequentially.
  const items = await manager.query<DetailRow<WebsiteItem>[]>(
    `SELECT day_id AS "dayId",json_build_object(
      'id',id,'attractionId',attraction_id,'nameZh',name_zh,'nameEn',name_en,
      'descriptionZh',description_zh,'descriptionEn',description_en,'appears',appears,'feeState',fee_state
      ) AS value FROM website_items WHERE day_id=ANY($1::uuid[]) ORDER BY position`,
    [dayIds],
  );
  const legs = await manager.query<DetailRow<WebsiteLeg>[]>(
    `SELECT day_id AS "dayId",json_build_object(
      'id',id,'routeId',route_id,'fromCityId',from_city_id,'toCityId',to_city_id,'mode',mode,
      'nameZh',name_zh,'nameEn',name_en,'feeState',fee_state,'isAirportPickup',is_airport_pickup,'isAirportDropoff',is_airport_dropoff,
      'vehicleType',vehicle_type,'distanceKm',distance_km::text,'durationMinutes',duration_minutes,'showInMileage',show_in_mileage
      ) AS value FROM website_legs WHERE day_id=ANY($1::uuid[]) ORDER BY position`,
    [dayIds],
  );
  const hotels = await manager.query<DetailRow<WebsiteHotelStay>[]>(
    `SELECT day_id AS "dayId",json_build_object(
      'id',id,'tier',tier,'cityId',city_id,'configHotelId',config_hotel_id,'resourceId',resource_id,'nameZh',name_zh,'nameEn',name_en,
      'roomType',room_type,'breakfastIncluded',breakfast_included
      )::jsonb || CASE WHEN nightly_only THEN '{"nightlyOnly":true}'::jsonb ELSE '{}'::jsonb END
      || CASE WHEN nightly_selected IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
        'nightlySelected',nightly_selected,'nightlyRooms',nightly_rooms,'nightlyRate',nightly_rate::text) END AS value FROM website_hotels WHERE day_id=ANY($1::uuid[]) ORDER BY position`,
    [dayIds],
  );
  const meals = await manager.query<DetailRow<WebsiteMeal>[]>(
    `SELECT day_id AS "dayId",json_build_object(
      'id',id,'slot',slot,'resourceId',resource_id,'restaurantZh',restaurant_zh,'restaurantEn',restaurant_en,'feeState',fee_state
      ) AS value FROM website_meals WHERE day_id=ANY($1::uuid[]) ORDER BY position`,
    [dayIds],
  );
  const services = await manager.query<DetailRow<WebsiteService>[]>(
    `SELECT day_id AS "dayId",json_build_object(
      'id',id,'nameZh',name_zh,'nameEn',name_en,'appears',appears,'feeState',fee_state
      ) AS value FROM website_services WHERE day_id=ANY($1::uuid[]) ORDER BY position`,
    [dayIds],
  );
  const prices = await manager.query<
    (WebsiteVehiclePrice & { itineraryId: string })[]
  >(
    `SELECT itinerary_id AS "itineraryId",NULLIF(vehicle_type,'') AS "vehicleType",NULLIF(hotel_tier,'') AS "hotelTier",unit_price::text AS "unitPrice"
     FROM website_quotation_prices WHERE itinerary_id=ANY($1::uuid[]) ORDER BY hotel_tier,CASE vehicle_type
       WHEN '5_seat' THEN 1 WHEN '7_seat' THEN 2 WHEN '9_seat' THEN 3 WHEN '14_seat' THEN 4 WHEN '18_seat' THEN 5 ELSE 6 END,vehicle_type`,
    [ids],
  );
  const priceComponents = await manager.query<
    (WebsitePriceComponent & {
      itineraryId: string;
      vehicleType: string | null;
      hotelTier: string | null;
    })[]
  >(
    `SELECT itinerary_id AS "itineraryId",NULLIF(vehicle_type,'') AS "vehicleType",NULLIF(hotel_tier,'') AS "hotelTier",category,unit_price::text AS "unitPrice",show_in_pdf AS "showInPdf"
     FROM website_quotation_price_components WHERE itinerary_id=ANY($1::uuid[]) ORDER BY category`,
    [ids],
  );
  const nightlyComponents = await manager.query<
    (WebsitePriceComponent & {
      itineraryId: string;
      vehicleType: string | null;
    })[]
  >(
    `SELECT itinerary_id AS "itineraryId",NULLIF(vehicle_type,'') AS "vehicleType",category,unit_price::text AS "unitPrice",show_in_pdf AS "showInPdf"
     FROM website_nightly_price_components WHERE itinerary_id=ANY($1::uuid[]) ORDER BY vehicle_type,category`,
    [ids],
  );
  function groupBy<T>(rows: T[], key: (v: T) => string) {
    const out = new Map<string, T[]>();
    for (const row of rows) {
      const k = key(row);
      const list = out.get(k) ?? [];
      list.push(row);
      out.set(k, list);
    }
    return out;
  }
  const byDay = <T>(rows: DetailRow<T>[]) => groupBy(rows, (row) => row.dayId);
  const dailyItems = byDay(items),
    dailyLegs = byDay(legs),
    dailyHotels = byDay(hotels),
    dailyMeals = byDay(meals),
    dailyServices = byDay(services);
  const forDay = <T>(groups: Map<string, DetailRow<T>[]>, id: string) =>
    groups.get(id)?.map((row) => row.value) ?? [];
  const readDay = (day: DayRow): WebsiteDay => ({
    id: day.id,
    dayNumber: day.dayNumber,
    internalRemark: day.internalRemark,
    departCityId: day.departCityId,
    endCityId: day.endCityId,
    viaCityIds: day.viaCityIds,
    overnightCityId: day.overnightCityId,
    guideLanguage: day.guideLanguage,
    eventOrder: day.eventOrder ?? [],
    items: forDay(dailyItems, day.id),
    legs: forDay(dailyLegs, day.id),
    hotels: forDay(dailyHotels, day.id),
    meals: forDay(dailyMeals, day.id),
    services: forDay(dailyServices, day.id),
  });
  function group<T extends { itineraryId: string }>(rows: T[]) {
    return groupBy(rows, (row) => row.itineraryId);
  }
  const allDays = group(days),
    allPrices = group(prices),
    components = group(priceComponents),
    nightly = group(nightlyComponents);
  return ids.map((id) => {
    const days = allDays.get(id) ?? [];
    const activeDays = days.filter((day) => !day.isDeleted).map(readDay);
    const quotationOptions = websiteQuotationOptions(activeDays);
    const vehiclePrices: WebsiteVehiclePrice[] = (allPrices.get(id) ?? []).map(
      ({ vehicleType, hotelTier, unitPrice }) => ({
        vehicleType,
        hotelTier,
        unitPrice,
        includesDriver: quotationOptions.includesDriver,
        includesGuide: quotationOptions.includesGuide,
      }),
    );
    const priceComponents = components.get(id) ?? [];
    for (const price of vehiclePrices)
      price.priceComponents = priceComponents
        .filter(
          (row) =>
            row.vehicleType === price.vehicleType &&
            row.hotelTier === price.hotelTier,
        )
        .map(({ category, unitPrice, showInPdf }) => ({
          category,
          unitPrice,
          showInPdf,
        }));
    const nightlyGroups = new Map<string | null, WebsitePriceComponent[]>();
    for (const { vehicleType, category, unitPrice, showInPdf } of nightly.get(
      id,
    ) ?? []) {
      const group = nightlyGroups.get(vehicleType) ?? [];
      group.push({ category, unitPrice, showInPdf });
      nightlyGroups.set(vehicleType, group);
    }
    const nightlyVehiclePrices = [...nightlyGroups].map(
      ([vehicleType, group]) =>
        normalizeVehiclePrice({
          vehicleType,
          hotelTier: null,
          unitPrice: null as string | null,
          priceComponents: WEBSITE_PRICE_CATEGORIES.map(
            (category) =>
              group.find((c) => c.category === category) ?? {
                category,
                unitPrice: null,
                showInPdf: false,
              },
          ),
        }),
    );
    return {
      days: activeDays,
      nightlyVehiclePrices,
      quotationOptions,
      deletedDays: days
        .filter((day) => day.isDeleted)
        .map((day) => ({ day: readDay(day), originalDate: day.originalDate })),
      vehiclePrices,
    };
  });
}

async function insertRows(
  manager: EntityManager,
  table: string,
  columns: string[],
  rows: unknown[][],
) {
  // Tables and columns are internal constants; all business values remain parameters.
  const chunkSize = 500;
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const batch = rows.slice(offset, offset + chunkSize);
    const placeholders = batch
      .map(
        (row, index) =>
          `(${row.map((_, column) => `$${index * columns.length + column + 1}`).join(',')})`,
      )
      .join(',');
    await manager.query(
      `INSERT INTO ${table}(${columns.join(',')}) VALUES ${placeholders}`,
      batch.flat(),
    );
  }
}

export async function saveWebsiteDetails(
  manager: EntityManager,
  itineraryId: string,
  days: WebsiteDay[],
  prices: WebsiteVehiclePriceInput[],
  deletedDays: { day: WebsiteDay; originalDate: string | null }[] = [],
  nightlyPrices: WebsiteVehiclePriceInput[] = [],
) {
  const activeIds = new Set(days.map((day) => day.id));
  const originalDates = new Map(
    deletedDays.map((entry) => [entry.day.id, entry.originalDate]),
  );
  days = [...days, ...deletedDays.map((entry) => entry.day)];
  await manager.query(
    'DELETE FROM website_day_via_cities WHERE itinerary_id=$1',
    [itineraryId],
  );
  await insertRows(
    manager,
    'website_day_via_cities',
    ['itinerary_id', 'day_id', 'position', 'city_id'],
    days.flatMap((day) =>
      (day.viaCityIds ?? []).map((cityId, position) => [
        itineraryId,
        day.id,
        position,
        cityId,
      ]),
    ),
  );
  await manager.query(
    'DELETE FROM website_day_internal_remarks WHERE itinerary_id=$1',
    [itineraryId],
  );
  await insertRows(
    manager,
    'website_day_internal_remarks',
    ['itinerary_id', 'day_id', 'internal_remark'],
    days.flatMap((day) =>
      day.internalRemark ? [[itineraryId, day.id, day.internalRemark]] : [],
    ),
  );
  await manager.query('DELETE FROM website_days WHERE itinerary_id=$1', [
    itineraryId,
  ]);
  await manager.query(
    'DELETE FROM website_quotation_prices WHERE itinerary_id=$1',
    [itineraryId],
  );
  await insertRows(
    manager,
    'website_days',
    [
      'id',
      'itinerary_id',
      'day_number',
      'depart_city_id',
      'end_city_id',
      'overnight_city_id',
      'guide_language',
      'event_order',
      'is_deleted',
      'original_date',
    ],
    days.map((d) => [
      d.id,
      itineraryId,
      d.dayNumber,
      d.departCityId || null,
      d.endCityId || null,
      d.overnightCityId,
      d.guideLanguage,
      d.eventOrder ?? [],
      !activeIds.has(d.id),
      originalDates.get(d.id) ?? null,
    ]),
  );
  await insertRows(
    manager,
    'website_items',
    [
      'id',
      'day_id',
      'position',
      'attraction_id',
      'name_zh',
      'name_en',
      'description_zh',
      'description_en',
      'appears',
      'fee_state',
    ],
    days.flatMap((d) =>
      d.items.map((i, n) => [
        i.id,
        d.id,
        n,
        i.attractionId,
        i.nameZh,
        i.nameEn,
        i.descriptionZh,
        i.descriptionEn,
        i.appears,
        i.feeState,
      ]),
    ),
  );
  await insertRows(
    manager,
    'website_legs',
    [
      'id',
      'day_id',
      'position',
      'route_id',
      'from_city_id',
      'to_city_id',
      'mode',
      'name_zh',
      'name_en',
      'fee_state',
      'vehicle_type',
      'distance_km',
      'duration_minutes',
      'show_in_mileage',
      'is_airport_pickup',
      'is_airport_dropoff',
    ],
    days.flatMap((d) =>
      d.legs.map((i, n) => [
        i.id,
        d.id,
        n,
        i.routeId,
        i.fromCityId,
        i.toCityId,
        i.mode,
        i.nameZh,
        i.nameEn,
        i.feeState,
        i.vehicleType ?? null,
        i.distanceKm ?? null,
        i.durationMinutes ?? null,
        i.showInMileage ?? false,
        i.isAirportPickup ?? false,
        i.isAirportDropoff ?? false,
      ]),
    ),
  );
  await insertRows(
    manager,
    'website_hotels',
    [
      'id',
      'day_id',
      'position',
      'tier',
      'city_id',
      'config_hotel_id',
      'resource_id',
      'name_zh',
      'name_en',
      'room_type',
      'breakfast_included',
      'nightly_only',
      'nightly_selected',
      'nightly_rooms',
      'nightly_rate',
    ],
    days.flatMap((d) =>
      d.hotels.map((i, n) => [
        i.id,
        d.id,
        n,
        i.tier,
        i.cityId,
        i.configHotelId,
        i.resourceId,
        i.nameZh,
        i.nameEn,
        i.roomType,
        i.breakfastIncluded,
        i.nightlyOnly ?? false,
        i.nightlySelected ?? null,
        i.nightlyRooms ?? null,
        i.nightlyRate ?? null,
      ]),
    ),
  );
  await insertRows(
    manager,
    'website_meals',
    [
      'id',
      'day_id',
      'position',
      'slot',
      'resource_id',
      'restaurant_zh',
      'restaurant_en',
      'fee_state',
    ],
    days.flatMap((d) =>
      d.meals.map((i, n) => [
        i.id,
        d.id,
        n,
        i.slot,
        i.resourceId,
        i.restaurantZh,
        i.restaurantEn,
        i.feeState,
      ]),
    ),
  );
  await insertRows(
    manager,
    'website_services',
    ['id', 'day_id', 'position', 'name_zh', 'name_en', 'appears', 'fee_state'],
    days.flatMap((d) =>
      d.services.map((i, n) => [
        i.id,
        d.id,
        n,
        i.nameZh,
        i.nameEn,
        i.appears,
        i.feeState,
      ]),
    ),
  );
  await manager.query(
    'DELETE FROM website_nightly_price_components WHERE itinerary_id=$1',
    [itineraryId],
  );
  await insertRows(
    manager,
    'website_nightly_price_components',
    ['itinerary_id', 'vehicle_type', 'category', 'unit_price', 'show_in_pdf'],
    nightlyPrices.flatMap((price) =>
      (price.priceComponents ?? [])
        .filter((c) => c.category !== 'hotel' && c.unitPrice !== null)
        .map((c) => [
          itineraryId,
          price.vehicleType ?? '',
          c.category,
          c.unitPrice,
          c.showInPdf,
        ]),
    ),
  );
  await insertRows(
    manager,
    'website_quotation_prices',
    ['itinerary_id', 'vehicle_type', 'hotel_tier', 'unit_price'],
    prices.map((price) => [
      itineraryId,
      price.vehicleType ?? '',
      price.hotelTier ?? '',
      price.unitPrice,
    ]),
  );
  await insertRows(
    manager,
    'website_quotation_price_components',
    [
      'itinerary_id',
      'vehicle_type',
      'hotel_tier',
      'category',
      'unit_price',
      'show_in_pdf',
    ],
    prices.flatMap((price) =>
      (price.priceComponents ?? []).map((component) => [
        itineraryId,
        price.vehicleType ?? '',
        price.hotelTier ?? '',
        component.category,
        component.unitPrice,
        component.showInPdf,
      ]),
    ),
  );
}

import { EntityManager } from 'typeorm';
import { CurrentPdfData } from './inquiry.entity';

async function insertBatch(
  manager: EntityManager,
  sqlPrefix: string,
  rows: unknown[][],
) {
  if (!rows.length) return;
  const cols = rows[0].length;
  // Keep bound parameter count well below PostgreSQL's 65535 limit.
  const chunkSize = Math.max(1, Math.floor(30_000 / cols));
  for (let offset = 0; offset < rows.length; offset += chunkSize) {
    const chunk = rows.slice(offset, offset + chunkSize);
    const params: unknown[] = [];
    const values = chunk.map((row) => {
      const start = params.length + 1;
      params.push(...row);
      return `(${row.map((_, idx) => `$${start + idx}`).join(',')})`;
    });
    await manager.query(`${sqlPrefix} VALUES ${values.join(',')}`, params);
  }
}

export async function saveFrozenDetails(
  manager: EntityManager,
  id: string,
  snapshot: CurrentPdfData,
) {
  const calculation = snapshot.calculation;
  await manager.query(
    'UPDATE itinerary_quotes SET quote_code=$2,quote_version=$3,inquiry_id=$4,inquiry_version=$5,daily_resource_cost=$6,guide_cost=$7 WHERE id=$1',
    [
      id,
      snapshot.quoteCode,
      snapshot.quoteVersion,
      snapshot.inquiry.id,
      snapshot.inquiryVersion,
      calculation.dailyResourceCost,
      calculation.guideCost,
    ],
  );
  const optionRows: unknown[][] = [];
  const paxPriceRows: unknown[][] = [];
  for (const [position, option] of calculation.options.entries()) {
    optionRows.push([
      id,
      option.optionId,
      position,
      option.hotelTier,
      option.vehicleTier,
      option.hotelUnitCost,
      option.vehicleTotal,
      option.staffRoomTotal,
    ]);
    for (const [order, price] of option.paxPrices.entries()) {
      paxPriceRows.push([
        id,
        option.optionId,
        order,
        price.pax,
        price.vehicleUnitCost,
        price.guideServiceUnitCost,
        price.staffRoomUnitCost,
        price.baseCostPerPerson,
        price.adultUnitPrice,
        price.childUnitPrice,
        price.leaderUnitPrice,
        price.singleSupplementUnitCost,
        price.tipUnitPrice,
        price.profitPerPerson,
        price.actualMarginRate,
        price.childWithoutBedUnitPrice,
        price.vehicleTotal,
        price.leaderRoomUnitCost,
        price.driverTipUnitCost,
        price.guideLeaderTransportUnitCost,
        price.groundHandlingUnitCost,
        price.singleSupplementQuote,
      ]);
    }
  }
  await insertBatch(
    manager,
    'INSERT INTO quote_options(quote_id,option_id,position,hotel_tier,vehicle_tier,hotel_unit_cost,vehicle_total,staff_room_total)',
    optionRows,
  );
  await insertBatch(
    manager,
    'INSERT INTO quote_pax_prices(quote_id,option_id,position,pax,vehicle_unit_cost,guide_service_unit_cost,staff_room_unit_cost,base_cost_per_person,adult_unit_price,child_unit_price,leader_unit_price,single_supplement_unit_cost,tip_unit_price,profit_per_person,actual_margin_rate,child_without_bed_unit_price,vehicle_total,leader_room_unit_cost,driver_tip_unit_cost,guide_leader_transport_unit_cost,ground_handling_unit_cost,single_supplement_quote)',
    paxPriceRows,
  );

  const plan = snapshot.itinerary;
  const dayNumberById = new Map(
    plan.dailyPlans.map((d) => [d.id, d.dayNumber]),
  );
  const items = [
    ...plan.dailyPlans.flatMap((d) =>
      d.items.map((i) => ({
        key: i.id,
        destination: d.destination,
        referencePrice: i.referencePrice,
        referenceBasis: i.referenceBasis,
        adjustmentReason: i.adjustmentReason,
        type: i.type,
        name: i.resourceName,
        resourceId: i.resourceId,
        priceId: null,
        unit: i.unit,
        quantity: i.quantity,
        dinerCount: i.dinerCount,
        tableCount: i.tableCount ?? null,
        price: i.unitCost,
        total: i.totalCost,
        day: d.dayNumber,
        tier: null,
      })),
    ),
    ...plan.hotelPlans.flatMap((p) =>
      p.hotels.map((h) => ({
        key: `${p.tier}:${h.dayId ?? h.destination}`,
        destination: h.destination,
        referencePrice: h.referencePrice,
        referenceBasis: h.referenceBasis,
        adjustmentReason: h.adjustmentReason,
        type: 'hotel',
        name: h.hotelName,
        resourceId: h.hotelId,
        priceId: null,
        unit: h.unit,
        quantity: null,
        dinerCount: null,
        tableCount: null,
        price: h.unitCost,
        total: null,
        day: (h.dayId ? dayNumberById.get(h.dayId) : undefined) ?? null,
        tier: p.tier,
      })),
    ),
    ...plan.guidePlans.map((g) => ({
      key: g.guideId,
      destination: g.destination,
      referencePrice: g.referencePrice,
      referenceBasis: g.referenceBasis,
      adjustmentReason: g.adjustmentReason,
      type: 'guide',
      name: g.guideName,
      resourceId: g.guideId,
      priceId: null,
      unit: 'day',
      quantity: g.serviceDays,
      dinerCount: null,
      tableCount: null,
      price: g.dailyPrice,
      total: null,
      day: null,
      tier: null,
    })),
    ...plan.vehiclePlans.map((v) => ({
      key: v.tier,
      destination: null,
      referencePrice: v.segmentTotal,
      referenceBasis: v.segmentTotal == null ? null : 'segment_total',
      adjustmentReason: v.adjustmentReason,
      type: 'vehicle',
      name: v.tier,
      resourceId: null,
      priceId: null,
      unit: 'trip',
      quantity: 1,
      dinerCount: null,
      tableCount: null,
      price: v.totalPrice,
      total: v.totalPrice,
      day: null,
      tier: v.tier,
    })),
  ];
  await insertBatch(
    manager,
    'INSERT INTO quote_resource_lines(quote_id,position,item_key,type,name,resource_id,price_id,unit,quantity,unit_price,total_price,day_number,tier,destination,reference_price,reference_basis,adjustment_reason,diner_count,table_count)',
    items.map((item, position) => [
      id,
      position,
      item.key,
      item.type,
      item.name,
      item.resourceId,
      item.priceId,
      item.unit,
      item.quantity,
      item.price,
      item.total,
      item.day,
      item.tier,
      item.destination,
      item.referencePrice ?? null,
      item.referenceBasis ?? null,
      item.adjustmentReason ?? null,
      item.dinerCount,
      item.tableCount,
    ]),
  );

  const rangeRows: unknown[][] = [];
  const vehicleRows: unknown[][] = [];
  const vehiclePaxRows: unknown[][] = [];
  const rangePaxRows: unknown[][] = [];
  for (const vehicle of plan.vehiclePlans) {
    for (const [position, range] of vehicle.arrangements.entries()) {
      rangeRows.push([
        id,
        vehicle.tier,
        range.id,
        position,
        range.startDate,
        range.endDate,
        range.totalPrice ?? null,
      ]);
      const selections = (range.paxPrices ?? []).flatMap((price) =>
        (price.vehicles ?? []).map((selection) => ({
          ...selection,
          pax: price.pax,
        })),
      );
      for (const [order, selection] of selections.entries()) {
        vehicleRows.push([
          id,
          vehicle.tier,
          range.id,
          order,
          selection.vehicleId,
          selection.vehicleName,
          selection.seats,
          selection.quantity,
          selection.pax,
        ]);
      }
      for (const price of range.paxPrices ?? []) {
        rangePaxRows.push([
          id,
          vehicle.tier,
          range.id,
          price.pax,
          price.totalPrice,
        ]);
      }
    }
    for (const price of vehicle.paxPrices ?? []) {
      vehiclePaxRows.push([
        id,
        vehicle.tier,
        price.pax,
        vehicle.quotationMode,
        price.totalPrice,
        price.pricingMode,
        price.segmentTotal,
        price.adjustmentReason ?? '',
      ]);
    }
  }
  await insertBatch(
    manager,
    'INSERT INTO quote_vehicle_ranges(quote_id,tier,range_id,position,start_date,end_date,total_price)',
    rangeRows,
  );
  await insertBatch(
    manager,
    'INSERT INTO quote_vehicles(quote_id,tier,range_id,position,vehicle_id,vehicle_name,seats,quantity,pax)',
    vehicleRows,
  );
  await insertBatch(
    manager,
    'INSERT INTO quote_vehicle_pax_prices(quote_id,tier,pax,quotation_mode,total_price,pricing_mode,segment_total,adjustment_reason)',
    vehiclePaxRows,
  );
  await insertBatch(
    manager,
    'INSERT INTO quote_vehicle_range_pax_prices(quote_id,tier,range_id,pax,total_price)',
    rangePaxRows,
  );

  const extras = [
    ...plan.quote.transportFees.map((f) => ({
      id: f.id,
      type: f.type,
      price: f.unitPrice,
      departure: f.departureCity,
      arrival: f.arrivalCity,
      cabin: f.cabin,
    })),
    ...(['chineseTip', 'englishTip'] as const).map((key) => ({
      id: key,
      type: key,
      price: plan.quote[key],
      departure: null,
      arrival: null,
      cabin: null,
    })),
  ];
  await insertBatch(
    manager,
    'INSERT INTO quote_extra_fees(quote_id,position,item_key,type,amount,departure_city,arrival_city,cabin)',
    extras.map((extra, position) => [
      id,
      position,
      extra.id,
      extra.type,
      extra.price,
      extra.departure,
      extra.arrival,
      extra.cabin,
    ]),
  );
}

import { requirePriceReason } from './price-adjustments';
import {
  normalizeVehiclePaxPrices,
  vehicleSeats,
  validateVehicleModeChange,
} from './vehicle-pax-pricing';
import { ResourceStatus } from '../resources/common/resource.constants';
import { HttpStatus, Injectable } from '@nestjs/common';
import { EntityManager, FindOptionsWhere, In } from 'typeorm';
import { BusinessException } from '../common/exceptions/business.exception';
import { CityEntity } from '../resources/cities/city.entity';
import { HotelEntity } from '../resources/hotels/hotel.entity';
import { TransportEntity } from '../resources/transports/transport.entity';
import { GuideEntity } from '../resources/guides/guide.entity';
import { RestaurantEntity } from '../resources/restaurants/restaurant.entity';
import { AttractionEntity } from '../resources/attractions/attraction.entity';
import type { QuoteHotelTier } from './itinerary.types';
import { ItineraryInput } from './inquiry.dto';
import { divideMoney, multiplyMoney, roundMoney } from './money';
import { randomUUID } from 'node:crypto';
import { missingItineraryPrices } from './quote-pricing';
import { hotelForDay, mixedHotelNights } from './hotel-days';
export function invalid(message: string): never {
  throw new BusinessException({
    code: 'ITINERARY_INVALID',
    message,
    status: HttpStatus.BAD_REQUEST,
  });
}
function unique(values: string[]) {
  if (new Set(values).size !== values.length)
    invalid('行程中存在重复项目，请检查所选项目或档位');
}
function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}
export function dateAt(start: string, index: number) {
  if (!start) return '';
  const date = new Date(`${start}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + index);
  return date.toISOString().slice(0, 10);
}
@Injectable()
export class ItineraryValidation {
  async assertUniqueResources(
    manager: EntityManager,
    plan: ItineraryInput,
  ): Promise<void> {
    const items = plan.dailyPlans.flatMap((day) => day.items);
    const restaurants = items
      .filter((item) => item.type === 'restaurant' && item.resourceId)
      .map((item) => item.resourceId!);
    const attractions = items
      .filter((item) => item.type === 'attraction' && item.resourceId)
      .map((item) => item.resourceId!);
    const standard = new Set<string>();
    if (restaurants.length)
      for (const resource of await manager.find(RestaurantEntity, {
        where: { id: In(restaurants), isStandardPrice: true },
      }))
        standard.add(`restaurant:${resource.id}`);
    if (attractions.length)
      for (const resource of await manager.find(AttractionEntity, {
        where: { id: In(attractions), isStandardPrice: true },
      }))
        standard.add(`attraction:${resource.id}`);
    const seen = new Set<string>();
    for (const item of items) {
      if (item.quantity !== 1) invalid('每人使用次数必须为1');
      const key = item.resourceId
        ? `${item.type}:${item.resourceId}`
        : `custom:${item.resourceName.trim().toLowerCase()}`;
      // 自定义餐食“待定”是占位名称，可跨天及同日午晚餐重复。
      if (standard.has(key) || key === 'custom:待定') continue;
      if (seen.has(key))
        throw new BusinessException({
          code: 'ITINERARY_RESOURCE_DUPLICATE',
          message: '行程中不可重复使用非标准价景点或餐食',
          status: HttpStatus.BAD_REQUEST,
          details: { resourceName: item.resourceName },
        });
      seen.add(key);
    }
  }

  private validateDailyItem(
    resource: RestaurantEntity | AttractionEntity | undefined,
    item: ItineraryInput['dailyPlans'][number]['items'][number],
    oldItem: ItineraryInput['dailyPlans'][number]['items'][number] | undefined,
    checkReason: boolean,
  ): void {
    if (oldItem)
      Object.assign(item, {
        resourceName: oldItem.resourceName,
        priceName: oldItem.priceName,
        unit: oldItem.unit,
        dinerCount: oldItem.dinerCount ?? item.dinerCount ?? null,
        referencePrice: oldItem.referencePrice ?? null,
        referenceBasis: oldItem.referenceBasis ?? 'unknown',
      });
    else {
      const isRestaurant = item.type === 'restaurant';
      if (
        !resource ||
        resource.deletedAt ||
        resource.status !== ResourceStatus.Enabled ||
        (isRestaurant && !resource.description.trim())
      )
        invalid(
          isRestaurant
            ? 'Invalid restaurant resource'
            : 'Invalid attraction resource',
        );
      Object.assign(item, {
        resourceName: resource.name,
        priceName: '',
        unit: resource.unit,
        dinerCount:
          'dinerCount' in resource && resource.unit === 'table'
            ? (resource.dinerCount ?? item.dinerCount ?? null)
            : null,
        referencePrice: Number(resource.price),
        referenceBasis: 'resource_price',
      });
    }
    requirePriceReason(
      item.unitCost,
      oldItem?.unitCost,
      item,
      oldItem,
      checkReason,
    );
  }

  async normalize(
    manager: EntityManager,
    input: ItineraryInput,
    previous?: ItineraryInput,
    plannedDays = input.dailyPlans.length,
    checkReason = true,
    isSeries = false,
    allowMixedHotels = false,
  ): Promise<ItineraryInput> {
    const plan = structuredClone(input);
    plan.startDate =
      plan.startDate === undefined
        ? (previous?.startDate ?? '')
        : (plan.startDate ?? '');
    if (isSeries && !plan.startDate)
      plan.startDate = previous?.startDate || '2000-01-01';
    for (const entry of plan.deletedDays ?? []) entry.day.date ??= '';
    plan.titleEn ??= '';
    plan.customerDisplayMode ??= 'same';
    plan.returnArrivalText ??= '返回温馨的家';
    plan.returnArrivalTextEn ??= 'Arrive home';
    if (
      plan.customerDisplayMode === 'returnArrival' &&
      !plan.returnArrivalText.trim()
    )
      invalid('请填写返程抵达展示内容');
    // Explicitly no accommodation is distinct from an unfinished overnight selection.
    const noAccommodation =
      plan.dailyPlans.length > 0 &&
      plan.dailyPlans.every((d) => d.overnightDestination === '');
    if (noAccommodation) plan.hotelPlans = [];
    for (const day of [
      ...plan.dailyPlans,
      ...(plan.deletedDays ?? []).map((d) => d.day),
    ]) {
      day.viaDestinations ??= [];
      day.departureEn ??= '';
      day.destinationEn ??= '';
      day.transportEn ??= '';
      day.descriptionEn ??= '';
      for (const item of day.items) {
        item.resourceNameEn ??= '';
        item.remarkEn ??= '';
      }
    }
    plan.quote.customerNotesEn ??= '';
    plan.quote.holidayRestrictionsEn ??= '';
    plan.quote.hotelReplacementTermsEn ??= '';
    for (const fee of plan.quote.transportFees) {
      fee.departureCityEn ??= '';
      fee.arrivalCityEn ??= '';
    }

    await this.assertUniqueResources(manager, plan);
    if (!previous && plan.dailyPlans.length !== plannedDays)
      invalid('新增行程与询盘的服务天数须一致');
    plannedDays = plan.dailyPlans.length;
    const previousActiveDays = previous?.dailyPlans ?? [];
    if (previous)
      previous = {
        ...previous,
        dailyPlans: [
          ...previous.dailyPlans,
          ...(previous.deletedDays ?? []).map((entry) => entry.day),
        ],
      };
    const newCities = plan.destinations.filter(
      (city) => !previous?.destinations.includes(city),
    );
    if (newCities.length) {
      const cities = await manager.find(CityEntity, {
        where: { name: In(newCities) },
      });
      if (
        cities.filter((city) => city.status === ResourceStatus.Enabled)
          .length !== newCities.length
      )
        invalid('请选择已启用的行程目的地');
    }
    plan.paxTiers.sort((a, b) => a - b);
    unique(
      [
        ...plan.dailyPlans,
        ...(plan.deletedDays ?? []).map((entry) => entry.day),
      ].flatMap((day) => [day.id, ...day.items.map((item) => item.id)]),
    );
    unique(plan.hotelPlans.map((p) => String(p.tier)));
    unique(plan.vehiclePlans.map((p) => p.tier));
    validateVehicleModeChange(plan, previous);
    unique(plan.guidePlans.map((p) => p.destination));
    unique(plan.quote.options.map((p) => p.id));
    unique(plan.quote.transportFees.map((p) => p.id));
    plan.dailyPlans.forEach((day, index) => {
      unique(day.viaDestinations ?? []);
      if (
        day.viaDestinations?.some((city) => !plan.destinations.includes(city))
      )
        invalid('途经地必须先加入行程目的地');
      day.dayNumber = index + 1;
      day.date = dateAt(plan.startDate, index);
      day.overnightDestination ??= null;
      if (index > 0) {
        const oldIndex = previousActiveDays.findIndex(
          (record) => record.id === day.id,
        );
        const oldPreviousDay =
          oldIndex > 0 ? previousActiveDays[oldIndex - 1] : undefined;
        if (
          !day.departure ||
          (oldPreviousDay?.overnightDestination &&
            day.departure === oldPreviousDay.overnightDestination)
        )
          day.departure = plan.dailyPlans[index - 1].overnightDestination ?? '';
      }
      if (
        day.overnightDestination &&
        !plan.destinations.includes(day.overnightDestination)
      )
        invalid('住宿城市须属于本行程目的地');
      for (const slot of ['lunch', 'dinner'] as const) {
        const items = day.items.filter(
          (item) => item.type === 'restaurant' && item.mealSlot === slot,
        );
        if (items.length > 1 || (!day.meals[slot] && items.length))
          invalid('餐食安排与行程餐次不符，请重新选择');
      }
    });
    const dailyItems = [
      ...plan.dailyPlans,
      ...(plan.deletedDays ?? []).map((entry) => entry.day),
    ].flatMap((day) => day.items);
    async function resources<T extends { id: string }>(
      entity: new () => T,
      ids: string[],
    ) {
      const records = ids.length
        ? await manager.find(entity, {
            where: { id: In([...new Set(ids)]) } as FindOptionsWhere<T>,
          })
        : [];
      return new Map(records.map((row) => [row.id.toLowerCase(), row]));
    }
    const restaurants = await resources(
      RestaurantEntity,
      dailyItems.flatMap((item) =>
        item.type === 'restaurant' && item.resourceId ? [item.resourceId] : [],
      ),
    );
    const attractions = await resources(
      AttractionEntity,
      dailyItems.flatMap((item) =>
        item.type === 'attraction' && item.resourceId ? [item.resourceId] : [],
      ),
    );
    for (const item of dailyItems) {
      if (item.unitCost !== null) item.unitCost = roundMoney(item.unitCost);
      if (item.type === 'restaurant' && !item.mealSlot)
        invalid('请选择餐食对应的餐次');
      if (item.type === 'attraction' && item.mealSlot)
        invalid('景点不能作为餐食项目');
      const old = previous?.dailyPlans
        .flatMap((day) => day.items)
        .find(
          (v) =>
            v.id === item.id &&
            v.type === item.type &&
            v.resourceId === item.resourceId,
        );
      const customRestaurant =
        item.type === 'restaurant' && item.resourceId === null;
      if (customRestaurant) {
        item.resourceName = item.resourceName.trim();
        if (
          !item.resourceName ||
          !['personMeal', 'table'].includes(item.unit) ||
          !Number.isFinite(item.quantity) ||
          item.quantity <= 0 ||
          (item.unitCost !== null &&
            (!Number.isFinite(item.unitCost) || item.unitCost < 0))
        )
          invalid('请检查自定义餐食名称和计价单位');
        item.priceName = '';
        item.referencePrice = null;
        item.referenceBasis = 'unknown';
        requirePriceReason(
          item.unitCost,
          old?.unitCost,
          item,
          old,
          checkReason,
        );
      } else
        this.validateDailyItem(
          (item.type === 'restaurant' ? restaurants : attractions).get(
            item.resourceId?.toLowerCase() ?? '',
          ),
          item,
          old,
          checkReason,
        );
      if (
        item.unit === 'table' &&
        item.tableCount == null &&
        !(
          item.dinerCount &&
          Number.isInteger(item.dinerCount) &&
          item.dinerCount > 0
        )
      )
        invalid('请补充按桌餐食的每桌人数');
      if (
        item.tableCount != null &&
        (item.unit !== 'table' ||
          item.type !== 'restaurant' ||
          !Number.isInteger(item.tableCount) ||
          item.tableCount < 1 ||
          item.tableCount > 10000)
      )
        invalid('桌数必须为1至10000的整数且仅适用于按桌餐食');
      if (item.unit !== 'table') item.dinerCount = null;
      item.totalCost =
        item.unitCost === null
          ? null
          : item.tableCount != null
            ? multiplyMoney(item.unitCost, item.tableCount)
            : multiplyMoney(
                item.unit === 'table'
                  ? divideMoney(item.unitCost, item.dinerCount!)
                  : item.unitCost,
                item.quantity,
              );
    }
    const hotels = await resources(
      HotelEntity,
      plan.hotelPlans.flatMap((g) => g.hotels.map((h) => h.hotelId)),
    );
    for (const group of plan.hotelPlans) {
      // One hotel per tier and active overnight day; days of one city may differ.
      unique(group.hotels.map((h) => h.dayId ?? ''));
      for (const selection of group.hotels) {
        const day = plan.dailyPlans.find((d) => d.id === selection.dayId);
        if (!day?.overnightDestination) invalid('酒店所属日期没有住宿安排');
        if (day.overnightDestination !== selection.destination)
          invalid('酒店城市与当日住宿城市不一致');
        if (!plan.destinations.includes(selection.destination))
          invalid('酒店城市须属于本行程目的地');
        const old = previous?.hotelPlans
          .find((p) => p.tier === group.tier)
          ?.hotels.find(
            (h) =>
              h.dayId === selection.dayId &&
              h.destination === selection.destination &&
              h.hotelId === selection.hotelId,
          );
        if (old && selection.referenceBasis === old.referenceBasis)
          Object.assign(selection, {
            hotelName: old.hotelName,
            rating: old.rating,
            breakfast: old.breakfast,
            unit: old.unit,
            referencePrice: old.referencePrice ?? null,
            referenceBasis: old.referenceBasis ?? 'unknown',
            unitCost:
              selection.unitCost === null
                ? null
                : roundMoney(selection.unitCost),
          });
        else {
          const hotel = hotels.get(selection.hotelId.toLowerCase());
          if (
            !hotel ||
            hotel.status !== ResourceStatus.Enabled ||
            hotel.city !== selection.destination ||
            hotel.rating !== group.tier
          )
            invalid('请选择与住宿城市及档次一致的酒店');
          const groupRate = selection.referenceBasis === 'hotel_group';
          if (groupRate && hotel.groupPrice == null)
            invalid('该酒店没有可用的成团参考价');
          if (
            !['hotel_group', 'hotel_individual'].includes(
              selection.referenceBasis ?? '',
            )
          )
            invalid('请选择酒店参考价');
          Object.assign(selection, {
            referencePrice: Number(
              groupRate ? hotel.groupPrice : hotel.individualPrice,
            ),
            referenceBasis: groupRate ? 'hotel_group' : 'hotel_individual',
            hotelName: hotel.name,
            rating: hotel.rating,
            breakfast: hotel.breakfast,
            unit: hotel.unit,
            unitCost:
              selection.unitCost === null
                ? null
                : roundMoney(selection.unitCost),
          });
        }
        requirePriceReason(
          selection.unitCost,
          old && (old.referenceBasis ?? 'unknown') === selection.referenceBasis
            ? old.unitCost
            : undefined,
          selection,
          old,
          checkReason,
        );
      }
      const dayIndex = (h: { dayId?: string }) =>
        plan.dailyPlans.findIndex((d) => d.id === h.dayId);
      group.hotels.sort((a, b) => dayIndex(a) - dayIndex(b));
    }
    const itineraryEndDate = dateAt(plan.startDate, plannedDays - 1);
    const transports = await resources(
      TransportEntity,
      plan.vehiclePlans.flatMap((g) =>
        g.arrangements.flatMap((a) =>
          (a.paxPrices ?? []).flatMap((p) =>
            (p.vehicles ?? []).map((v) => v.vehicleId),
          ),
        ),
      ),
    );
    for (const group of plan.vehiclePlans) {
      unique(group.arrangements.map((a) => a.id));
      const old = previous?.vehiclePlans.find((p) => p.tier === group.tier);
      normalizeVehiclePaxPrices(group, plan.paxTiers, old, checkReason);
      group.totalPrice ??= null;
      if (!group.arrangements.length) group.totalPrice = null;
      if (group.totalPrice !== null)
        group.totalPrice = roundMoney(group.totalPrice);
      const knownVehicles = new Map(
        old?.arrangements.flatMap((range) =>
          (range.paxPrices ?? []).flatMap((price) =>
            (price.vehicles ?? []).map(
              (vehicle) => [vehicle.vehicleId, vehicle] as const,
            ),
          ),
        ),
      );
      const assignedRanges: Array<{ startDate: string; endDate: string }> = [];
      for (const arrangement of group.arrangements) {
        arrangement.totalPrice ??= null;
        if (arrangement.totalPrice !== null)
          arrangement.totalPrice = roundMoney(arrangement.totalPrice);
        const hasStartDate = Boolean(arrangement.startDate);
        const hasEndDate = Boolean(arrangement.endDate);
        if (hasStartDate !== hasEndDate)
          invalid('请同时填写用车开始和结束日期');
        if (hasStartDate) {
          if (!plan.startDate)
            invalid('请先填写行程开始日期，再选择具体用车日期');
          if (
            !isCalendarDate(arrangement.startDate) ||
            !isCalendarDate(arrangement.endDate) ||
            arrangement.startDate < plan.startDate ||
            arrangement.endDate > itineraryEndDate ||
            arrangement.startDate > arrangement.endDate
          )
            invalid('用车起止日期须在行程日期内且先后顺序正确');
          if (
            assignedRanges.some(
              (range) =>
                arrangement.startDate <= range.endDate &&
                arrangement.endDate >= range.startDate,
            )
          )
            invalid('同一档车型的用车日期重叠，请调整日期');
          assignedRanges.push(arrangement);
        }
        if (group.quotationMode !== 'itinerary') continue;
        const oldRange = old?.arrangements.find(
          (range) => range.id === arrangement.id,
        );
        for (const price of arrangement.paxPrices!) {
          const previousPrice = oldRange?.paxPrices?.find(
            (item) => item.pax === price.pax,
          );
          const vehicles = price.vehicles!;
          unique(vehicles.map((v) => v.vehicleId));
          for (const vehicle of vehicles) {
            const known =
              previousPrice?.vehicles?.find(
                (v) => v.vehicleId === vehicle.vehicleId,
              ) ?? knownVehicles.get(vehicle.vehicleId);
            if (known) {
              vehicle.vehicleName = known.vehicleName;
              vehicle.seats = known.seats;
            } else {
              const resource = transports.get(vehicle.vehicleId.toLowerCase());
              if (
                !resource ||
                resource.status !== ResourceStatus.Enabled ||
                resource.serviceLevel !== group.tier
              )
                invalid('所选车型不可用，请重新选择');
              vehicle.vehicleName = resource.name;
              vehicle.seats = resource.seats;
              knownVehicles.set(vehicle.vehicleId, vehicle);
            }
          }
          if (!hasStartDate || vehicleSeats(vehicles) >= price.pax) continue;
          // Adding a PAX tier in the separate itinerary form creates an empty assignment.
          // It can stay pending in a draft until the vehicle dialog supplies its fleet.
          if (
            !vehicles.length &&
            oldRange?.startDate &&
            !previousPrice?.vehicles?.length
          )
            continue;
          invalid(
            `${price.pax} 人档所选车辆总座位不足，请增加车辆或选择更大的车型`,
          );
        }
      }
    }
    const guides = await resources(
      GuideEntity,
      plan.guidePlans.map((g) => g.guideId),
    );
    for (const guide of plan.guidePlans) {
      if (!plan.destinations.includes(guide.destination))
        invalid('导游服务城市须属于本行程目的地');
      const old = previous?.guidePlans.find((g) => g.guideId === guide.guideId);
      if (old)
        Object.assign(guide, {
          guideName: old.guideName,
          secondLanguage: old.secondLanguage,
          shopping: old.shopping,
          referencePrice: old.referencePrice ?? null,
          referenceBasis: old.referenceBasis ?? 'unknown',
        });
      else {
        const resource = guides.get(guide.guideId.toLowerCase());
        if (!resource || resource.status !== ResourceStatus.Enabled)
          invalid('所选导游服务不可用，请重新选择');
        Object.assign(guide, {
          guideName: resource.name,
          secondLanguage: resource.secondLanguage,
          shopping: resource.shopping,
          referencePrice: Number(resource.dailyPrice),
          referenceBasis: 'resource_price',
        });
      }
      guide.dailyPrice =
        guide.dailyPrice === null ? null : roundMoney(guide.dailyPrice);
      guide.serviceDays = plannedDays;
      requirePriceReason(
        guide.dailyPrice,
        old?.dailyPrice,
        guide,
        old,
        checkReason,
      );
    }
    const mixedHotels = allowMixedHotels
      ? mixedHotelNights(plan.hotelPlans)
      : undefined;
    const activeHotelPlans = mixedHotels
      ? [{ hotels: mixedHotels }]
      : plan.hotelPlans.filter((p) => p.hotels.length);
    plan.dailyPlans.forEach((day, index) => {
      const overnight = plan.dailyPlans[index - 1]?.overnightDestination;
      const previousDay = plan.dailyPlans[index - 1];
      const hotels = previousDay
        ? activeHotelPlans.map((p) => hotelForDay(p.hotels, previousDay))
        : [];
      day.meals.breakfast = Boolean(
        overnight && hotels.length && hotels.every((h) => Boolean(h)),
      );
    });
    for (const field of [
      'leaderRoomTotal',
      'driverTipTotal',
      'guideLeaderTransportTotal',
      'groundHandlingUnitCost',
    ] as const) {
      const amount =
        plan.quote[field] === undefined
          ? previous?.quote[field]
          : plan.quote[field];
      plan.quote[field] = amount == null ? null : roundMoney(amount);
    }
    const otherCostKinds = [
      { kind: 'meal', label: '餐食' },
      { kind: 'attraction', label: '景点' },
    ] as const;
    for (const { kind, label } of otherCostKinds) {
      const amountKey = `${kind}OtherCost` as const;
      const reasonKey = `${kind}OtherReason` as const;
      plan.quote[amountKey] =
        plan.quote[amountKey] == null
          ? null
          : roundMoney(plan.quote[amountKey]);
      plan.quote[reasonKey] = (plan.quote[reasonKey] ?? '').trim();
      if (
        checkReason &&
        (plan.quote[amountKey] ?? 0) > 0 &&
        !plan.quote[reasonKey]
      )
        invalid(`请填写${label}其它费用原因`);
    }
    unique(plan.quote.paxOtherCosts.map((cost) => String(cost.pax)));
    if (
      plan.quote.paxOtherCosts.some((cost) => !plan.paxTiers.includes(cost.pax))
    )
      invalid('其它费用档位不属于行程');
    plan.quote.paxOtherCosts = plan.paxTiers.map((pax) => {
      const existing = plan.quote.paxOtherCosts.find(
        (cost) => cost.pax === pax,
      );
      const cost = {
        pax,
        guideOtherCost:
          existing?.guideOtherCost == null
            ? null
            : roundMoney(existing.guideOtherCost),
        guideOtherReason: (existing?.guideOtherReason ?? '').trim(),
        staffRoomOtherCost:
          existing?.staffRoomOtherCost == null
            ? null
            : roundMoney(existing.staffRoomOtherCost),
        staffRoomOtherReason: (existing?.staffRoomOtherReason ?? '').trim(),
      };
      if (
        checkReason &&
        (cost.guideOtherCost ?? 0) > 0 &&
        !cost.guideOtherReason
      )
        invalid(`请填写PAX ${pax}导游服务其它费用原因`);
      if (
        checkReason &&
        (cost.staffRoomOtherCost ?? 0) > 0 &&
        !cost.staffRoomOtherReason
      )
        invalid(`请填写PAX ${pax}司陪房其它费用原因`);
      return cost;
    });
    unique(plan.quote.staffRoomCosts.map((cost) => cost.destination));
    if (
      plan.quote.staffRoomCosts.some(
        (cost) => !plan.destinations.includes(cost.destination),
      )
    )
      invalid('司陪房城市不属于行程目的地');
    plan.quote.staffRoomCosts = plan.destinations.map((destination) => {
      const total = plan.quote.staffRoomCosts.find(
        (cost) => cost.destination === destination,
      )?.total;
      return { destination, total: total == null ? null : roundMoney(total) };
    });
    const options = plan.quote.options;
    unique(options.map((o) => `${o.hotelTier}:${o.vehicleTier}`));
    for (const option of options) {
      unique(option.paxPrices.map((price) => String(price.pax)));
      if (option.paxPrices.some((price) => !plan.paxTiers.includes(price.pax)))
        invalid('报价档位不属于行程');
    }
    const hotelTiers: QuoteHotelTier[] = noAccommodation
      ? [null]
      : mixedHotels
        ? ['mixed']
        : plan.hotelPlans.filter((p) => p.hotels.length).map((p) => p.tier);
    plan.quote.options = hotelTiers.flatMap((hotelTier) =>
      plan.vehiclePlans
        .filter((p) => p.arrangements.length)
        .map((v) => {
          const option = options.find(
            (o) => o.hotelTier === hotelTier && o.vehicleTier === v.tier,
          );
          const previousOption = previous?.quote.options.find(
            (o) => o.hotelTier === hotelTier && o.vehicleTier === v.tier,
          );
          return {
            id: option?.id ?? randomUUID(),
            hotelTier,
            vehicleTier: v.tier,
            paxPrices: plan.paxTiers.map((pax) => {
              const price = option?.paxPrices.find((row) => row.pax === pax);
              const supplement =
                price?.singleSupplementQuote === undefined
                  ? previousOption?.paxPrices.find((row) => row.pax === pax)
                      ?.singleSupplementQuote
                  : price.singleSupplementQuote;
              return {
                pax,
                adultUnitPrice:
                  price?.adultUnitPrice == null
                    ? null
                    : roundMoney(price.adultUnitPrice),
                singleSupplementQuote:
                  supplement == null ? null : roundMoney(supplement),
              };
            }),
          };
        }),
    );
    for (const fee of plan.quote.transportFees) {
      if (
        !(
          fee.type === 'flight' ? ['economy', 'business'] : ['first', 'second']
        ).includes(fee.cabin)
      )
        invalid('请选择与交通方式对应的舱位或席别');
      fee.unitPrice = fee.unitPrice == null ? null : roundMoney(fee.unitPrice);
    }
    plan.quote.chineseTip =
      plan.quote.chineseTip == null ? null : roundMoney(plan.quote.chineseTip);
    plan.quote.englishTip =
      plan.quote.englishTip == null ? null : roundMoney(plan.quote.englishTip);
    if (plan.quote.chineseTip !== null && plan.quote.englishTip !== null)
      invalid('中文和第二语言小费只能填写一种');
    return plan;
  }
  assertPdfReady(
    plan: ItineraryInput,
    plannedDays = plan.dailyPlans.length,
    allowMixedHotels = false,
  ) {
    plannedDays = plan.dailyPlans.length;
    const issues: string[] = missingItineraryPrices(plan);
    if (!plan.startDate) issues.unshift('startDate');
    const mixedHotels = allowMixedHotels
      ? mixedHotelNights(plan.hotelPlans)
      : undefined;
    if (
      plan.quote.options.some(
        (option) => (option.hotelTier === 'mixed') !== Boolean(mixedHotels),
      )
    )
      issues.push('hotelVehicleQuote');
    const hotels = mixedHotels
      ? [{ hotels: mixedHotels }]
      : plan.hotelPlans.filter((p) => p.hotels.length);
    if (
      (!hotels.length &&
        !plan.dailyPlans.every((d) => d.overnightDestination === '')) ||
      !plan.vehiclePlans.some(
        (p) =>
          p.arrangements.length &&
          p.paxPrices?.length === plan.paxTiers.length &&
          p.paxPrices.every((price) => price.totalPrice != null),
      ) ||
      !plan.quote.options.length
    )
      issues.push('hotelVehicleQuote');
    for (const vehicle of plan.vehiclePlans)
      if (
        vehicle.arrangements.length &&
        (vehicle.paxPrices?.some((p) => p.totalPrice == null) ||
          vehicle.arrangements.some(
            (a) =>
              !a.startDate ||
              !a.endDate ||
              (vehicle.quotationMode === 'itinerary' &&
                plan.paxTiers.some(
                  (pax) =>
                    vehicleSeats(
                      a.paxPrices?.find((p) => p.pax === pax)?.vehicles ?? [],
                    ) < pax,
                )),
          ))
      )
        issues.push('vehicleDays');
    const itineraryEndDate = dateAt(plan.startDate, plannedDays - 1);
    for (const vehicle of plan.vehiclePlans) {
      const sortedRanges = [...vehicle.arrangements].sort((a, b) =>
        a.startDate.localeCompare(b.startDate),
      );
      if (
        sortedRanges.some(
          (range, index) =>
            !isCalendarDate(range.startDate) ||
            !isCalendarDate(range.endDate) ||
            range.startDate < plan.startDate ||
            range.endDate > itineraryEndDate ||
            range.startDate > range.endDate ||
            (index > 0 && range.startDate <= sortedRanges[index - 1].endDate),
        )
      )
        issues.push('vehicleDays');
    }
    for (const day of plan.dailyPlans) {
      if (!day.description?.trim() || day.overnightDestination === null)
        issues.push(`dailyPlans[${day.id}]`);
      if (
        day.overnightDestination &&
        hotels.some((p) => !hotelForDay(p.hotels, day))
      )
        issues.push(`hotelPlans[${day.id}]`);
      for (const slot of ['lunch', 'dinner'] as const)
        if (
          day.meals[slot] &&
          !day.items.some((i) => i.type === 'restaurant' && i.mealSlot === slot)
        )
          issues.push(`dailyPlans[${day.id}].${slot}`);
    }
    for (const g of plan.guidePlans)
      if (!g.serviceDays) issues.push(`guidePlans[${g.destination}]`);
    for (const fee of plan.quote.transportFees)
      if (
        !fee.departureCity ||
        !fee.arrivalCity ||
        fee.departureCity === fee.arrivalCity ||
        fee.unitPrice === null
      )
        issues.push(`transportFees[${fee.id}]`);
    if (issues.length)
      throw new BusinessException({
        code: 'PDF_NOT_READY',
        message: '行程资料未填完整，请补齐报价所需项目后再导出。',
        status: HttpStatus.BAD_REQUEST,
        details: { issues },
      });
  }
}

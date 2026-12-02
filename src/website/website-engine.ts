import {
  normalizeVehiclePrice,
  websiteQuotationOptions,
} from './website-price';
import {
  nightlyAccommodation,
  nightlyMoney,
  nightlyQuotationPrices,
  nightlyRoomTotal,
  quotedHotelDays,
} from './website-nightly-pricing';
import { addDays } from '../tours/tour-rules';
import { toCents } from '../inquiries/money';
import {
  consecutiveServiceDays,
  sameServiceDates,
  websiteDayDate,
} from './website-service-dates';
import { randomUUID } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import { BusinessException } from '../common/exceptions/business.exception';
import { ErrorCode } from '../common/constants/error-code';
import type {
  FeeState,
  WebsiteConfig,
  WebsiteDay,
  WebsiteInquiry,
  WebsiteItinerary,
  WebsiteItineraryInput,
  WebsiteOutput,
  WebsitePreview,
  WebsiteValidation,
} from './website.types';

function vehicleSeatCount(value: string): string | undefined {
  return /^([1-9]\d*)_seat$/.exec(value)?.[1];
}

/** Format a seat code while leaving authored vehicle names intact. */
export function websiteTransportVehicleLabel(
  value: string,
  language: 'en' | 'zh',
): string {
  const seats = vehicleSeatCount(value);
  if (!seats) return value;
  return language === 'zh' ? `${seats}座` : `${seats}-seat vehicle`;
}

const TEMPLATE_VARIABLES = new Map<string, readonly string[]>([
  ['arrival-basic', ['city']],
  ['after-breakfast', ['attraction']],
  ['later-continue', ['attraction']],
  ['upon-arrival', ['city', 'attraction']],
  ['free-time', []],
  ['departure-basic', ['city']],
  ['overnight', ['city']],
  ['guide', ['language']],
  ['private-driver', []],
  ['hsr-second-class', ['city']],
  ['hotel-breakfast', ['hotel']],
  ['first-entry-ticket', ['attraction']],
  ['included-service', ['service']],
  ['restaurant-recommendation', ['restaurant_or_meal']],
  ['optional-not-included', ['component']],
  ['hotel-substitution', []],
  ['peak-season', []],
  ['no-shopping', []],
]);

const MONEY = /^(0|[1-9]\d{0,9})(\.\d{1,2})?$/;

function invalid(message: string): never {
  throw new BusinessException({
    code: ErrorCode.VALIDATION_ERROR,
    status: HttpStatus.BAD_REQUEST,
    message,
  });
}

function validateBilingualCopy(
  zh: string,
  en: string,
  variables: readonly string[],
  name: string,
) {
  const tokens = (text: string) =>
    [...new Set([...text.matchAll(/\{([^{}]+)\}/g)].map((match) => match[1]))]
      .sort()
      .join(',');
  if (tokens(zh) !== tokens(en)) invalid(`文案 ${name} 的中英文变量必须一致`);
  for (const match of `${zh} ${en}`.matchAll(/\{([^{}]+)\}/g)) {
    if (!variables.includes(match[1]))
      invalid(`文案 ${name} 使用了未支持的变量 ${match[1]}`);
  }
}

/**
 * Validate authored configuration relationships without inventing missing data.
 */
export function validateWebsiteConfig(config: WebsiteConfig): void {
  const groups = [
    config.cities,
    config.attractions,
    config.hotels,
    config.routes,
    config.patterns,
    config.skeletons,
    config.templates,
  ];
  const ids = new Set<string>();
  for (const group of groups) {
    for (const item of group) {
      if (ids.has(item.id)) invalid('配置记录 ID 不可重复');
      ids.add(item.id);
    }
  }
  const cities = new Map(config.cities.map((city) => [city.id, city]));
  const attractions = new Map(
    config.attractions.map((item) => [item.id, item]),
  );
  const patterns = new Map(config.patterns.map((item) => [item.id, item]));
  const codes = new Set<string>();
  for (const template of config.templates) {
    if (codes.has(template.code)) invalid('标准文案编码不可重复');
    codes.add(template.code);
    const variables = TEMPLATE_VARIABLES.get(template.code) ?? [
      'city',
      'attraction',
    ];
    validateBilingualCopy(template.zh, template.en, variables, template.code);
  }
  for (const item of config.attractions) {
    if (typeof item.price !== 'string' || !MONEY.test(item.price))
      invalid('景点价格必须为非负金额，最多两位小数');
    for (const text of [item.descriptionZh, item.descriptionEn]) {
      if (typeof text !== 'string' || !text.trim())
        invalid(`景点 ${item.nameZh} 的中英文文案不能为空`);
      if ([...text].length > 2000)
        invalid(`景点 ${item.nameZh} 的中英文文案各不能超过2000字符`);
    }
    validateBilingualCopy(
      item.descriptionZh,
      item.descriptionEn,
      ['city', 'attraction'],
      item.nameZh,
    );
    if (!cities.has(item.cityId)) invalid('景点必须关联已有独立站城市');
    if (item.parentId) {
      const parent = attractions.get(item.parentId);
      if (!parent || parent.cityId !== item.cityId)
        invalid('父景点必须存在并属于同一城市');
      const visited = new Set([item.id]);
      let current = parent;
      while (current) {
        if (visited.has(current.id)) invalid('景点父子关系不能成环');
        visited.add(current.id);
        if (!current.parentId) break;
        const ancestor = attractions.get(current.parentId);
        if (!ancestor) invalid('父景点不存在');
        current = ancestor;
      }
    }
    if (new Set(item.recommendedMonths).size !== item.recommendedMonths.length)
      invalid('季节推荐月份不可重复');
  }
  for (const hotel of config.hotels) {
    if (!cities.has(hotel.cityId)) invalid('酒店必须关联已有独立站城市');
    if (typeof hotel.price !== 'string' || !MONEY.test(hotel.price))
      invalid('独立站价格必须为非负金额，最多两位小数');
  }
  for (const route of config.routes) {
    if (route.mode !== 'private_vehicle' && route.vehicleOptions !== undefined)
      invalid('非专车交通段不能填写车型');
    if (route.mode === 'private_vehicle' && route.durationMinutes !== undefined)
      invalid('专车预计耗时必须按车型填写');
    if (
      route.mode === 'private_vehicle' &&
      !Array.isArray(route.vehicleOptions)
    )
      invalid('专车必须提供车型时长列表');
    if (
      route.vehicleOptions &&
      new Set(route.vehicleOptions.map((row) => row.vehicleType)).size !==
        route.vehicleOptions.length
    )
      invalid('同一交通段的座位车型不能重复');
    if (!cities.has(route.fromCityId) || !cities.has(route.toCityId))
      invalid('路线的起点和终点必须为已有独立站城市');
  }
  for (const pattern of config.patterns) {
    if (!cities.has(pattern.cityId)) invalid('单日行程模板 城市不存在');
    for (const id of pattern.attractionIds) {
      if (attractions.get(id)?.cityId !== pattern.cityId)
        invalid('单日行程模板 必须引用该城市的景点或组件');
    }
  }
  for (const skeleton of config.skeletons) {
    if (!skeleton.days.length) invalid('城市骨架至少需要一天');
    for (const day of skeleton.days) {
      if (!cities.has(day.cityId)) invalid('城市骨架的城市不存在');
      if (day.patternId && patterns.get(day.patternId)?.cityId !== day.cityId)
        invalid('城市骨架的 单日行程模板 与城市不一致');
    }
  }
}

/**
 * Generate editable days from a specifically selected, enabled configuration.
 */
export function generateWebsiteDraft(
  input: WebsiteItineraryInput,
  config: WebsiteConfig,
  skeletonId: string,
): WebsiteItineraryInput {
  const skeleton = config.skeletons.find(
    (item) => item.id === skeletonId && item.status === 'enabled',
  );
  if (!skeleton) invalid('请选择启用的城市骨架');
  if (skeleton.days.length !== input.duration)
    invalid('城市骨架天数必须与计划天数一致');
  const cities = new Map(config.cities.map((item) => [item.id, item]));
  const days: WebsiteDay[] = [];
  for (const [index, definition] of skeleton.days.entries()) {
    if (cities.get(definition.cityId)?.status !== 'enabled')
      invalid('城市骨架引用的城市已禁用');
    const first =
      index === 0 || !consecutiveServiceDays(input.serviceDates, index + 1);
    const last =
      index === skeleton.days.length - 1 ||
      !consecutiveServiceDays(input.serviceDates, index + 2);
    const pattern = definition.patternId
      ? config.patterns.find(
          (item) =>
            item.id === definition.patternId && item.status === 'enabled',
        )
      : undefined;
    if (definition.patternId && !pattern) invalid('单日行程模板已禁用');
    const departCityId = first
      ? definition.cityId
      : skeleton.days[index - 1].cityId;
    const matchingRoutes = config.routes.filter(
      (item) =>
        item.status === 'enabled' &&
        item.fromCityId === departCityId &&
        item.toCityId === definition.cityId,
    );
    const route = matchingRoutes.length === 1 ? matchingRoutes[0] : undefined;
    const items: WebsiteDay['items'] = [];
    if (pattern) {
      for (const attractionId of pattern.attractionIds) {
        const attraction = config.attractions.find(
          (item) => item.id === attractionId && item.status === 'enabled',
        );
        if (!attraction) invalid('单日行程模板引用的景点或组件已禁用');
        items.push({
          id: randomUUID(),
          attractionId,
          nameZh: attraction.nameZh,
          nameEn: attraction.nameEn,
          descriptionZh: attraction.descriptionZh,
          descriptionEn: attraction.descriptionEn,
          appears: true,
          feeState: 'INCLUDED',
        });
      }
    }
    days.push({
      id: randomUUID(),
      dayNumber: index + 1,
      departCityId,
      endCityId: definition.cityId,
      viaCityIds: [],
      overnightCityId: last ? null : definition.cityId,
      items,
      legs:
        departCityId === definition.cityId || !route
          ? []
          : [
              {
                id: randomUUID(),
                routeId: route.id,
                vehicleType:
                  route.mode === 'private_vehicle' &&
                  route.vehicleOptions?.length === 1
                    ? route.vehicleOptions[0].vehicleType
                    : null,
                distanceKm: route.distanceKm ?? null,
                durationMinutes:
                  route.mode === 'private_vehicle'
                    ? route.vehicleOptions?.length === 1
                      ? route.vehicleOptions[0].durationMinutes
                      : null
                    : (route.durationMinutes ?? null),
                showInMileage: false,
                fromCityId: route.fromCityId,
                toCityId: route.toCityId,
                mode: route.mode,
                nameZh: route.nameZh,
                nameEn: route.nameEn,
                feeState: route.feeState,
              },
            ],
      hotels: last
        ? []
        : [
            {
              id: randomUUID(),
              tier: 'A',
              cityId: definition.cityId,
              configHotelId: null,
              resourceId: null,
              nameZh: '',
              nameEn: '',
              roomType: '',
              breakfastIncluded: true,
            },
          ],
      meals: ['breakfast', 'lunch', 'dinner'].map((slot) => ({
        id: randomUUID(),
        slot: slot as 'breakfast' | 'lunch' | 'dinner',
        resourceId: null,
        restaurantZh: '',
        restaurantEn: '',
        feeState: slot === 'breakfast' && !first ? 'INCLUDED' : 'SELF_PAY',
      })),
      guideLanguage: '',
      services: [],
    });
  }
  return { ...input, configVersion: config.version, days };
}

/**
 * Produce both language projections from the same saved business facts.
 */
export interface WebsiteReportDictionaries {
  languages: { code: string; name: string; englishName: string }[];
  vehicles: { code: string; name: string; englishName: string }[];
}

export function buildWebsitePreview(
  inquiry: WebsiteInquiry,
  itinerary: WebsiteItinerary,
  config: WebsiteConfig,
  dictionaries: WebsiteReportDictionaries = { languages: [], vehicles: [] },
  includeNoShopping = true,
): WebsitePreview {
  const nightly = itinerary.hotelPricingMode === 'nightly';
  const accommodation = nightly
    ? nightlyAccommodation(itinerary.days)
    : undefined;
  const quotationOptions = websiteQuotationOptions(itinerary.days);
  const nightlyPrices = accommodation
    ? nightlyQuotationPrices(itinerary, quotationOptions, accommodation)
    : undefined;
  const groupTotals = new Map(
    nightlyPrices?.map((price) => [price.vehicleType, price.totalPrice]),
  );
  if (nightly) quotationOptions.hotelTiers = [null];
  itinerary = {
    ...itinerary,
    days: quotedHotelDays(itinerary.days, itinerary.hotelPricingMode),
    vehiclePrices:
      nightlyPrices ??
      itinerary.vehiclePrices.map((price) => ({
        ...normalizeVehiclePrice(price),
        includesDriver: quotationOptions.includesDriver,
        includesGuide: quotationOptions.includesGuide,
      })),
  };
  const issues: WebsiteValidation[] = [];
  const seenIssues = new Set<string>();
  function issue(
    code: string,
    severity: WebsiteValidation['severity'],
    message: string,
    dayNumber?: number,
    target?: WebsiteValidation['target'],
    templateCode?: string,
  ) {
    const key = JSON.stringify([code, severity, dayNumber, message, target]);
    if (seenIssues.has(key)) return;
    seenIssues.add(key);
    issues.push({
      code,
      severity,
      message,
      ...(dayNumber ? { dayNumber } : {}),
      ...(target ? { target } : {}),
      ...(templateCode ? { templateCode } : {}),
    });
  }
  if (
    itinerary.days.length !== itinerary.duration ||
    itinerary.days.some((day, index) => day.dayNumber !== index + 1)
  )
    issue(
      'VAL-E01',
      'ERROR',
      '行程日数量须与计划天数一致，且须从第 1 天起连续编号',
      undefined,
      { kind: 'reorder' },
    );
  for (const day of accommodation?.missingDays ?? [])
    issue(
      'VAL-E06',
      'ERROR',
      '请选择当晚实际入住的酒店并填写间数和每间每晚售价',
      day,
      { kind: 'prices' },
    );
  if (nightlyPrices?.some((p) => p.overflow))
    issue('VAL-E07', 'ERROR', '逐晚套餐人均售价超过金额上限', undefined, {
      kind: 'prices',
    });
  if (!itinerary.vehiclePrices.some((price) => price.unitPrice !== null))
    issue(
      'VAL-E07',
      'ERROR',
      nightly
        ? '请补齐逐晚住宿报价的人数及价格'
        : '至少填写一个车型与酒店档次组合的人民币人均售价',
      undefined,
      {
        kind: 'prices',
      },
    );
  if (itinerary.pax === null)
    issue('VAL-E08', 'ERROR', '正式确认前请填写报价人数', undefined, {
      kind: 'basics',
    });
  if (itinerary.configVersion !== config.version)
    issue('CONFIG_NOT_READY', 'ERROR', '行程引用的配置版本不一致');

  const cities = new Map(config.cities.map((city) => [city.id, city]));
  const attractions = new Map(
    config.attractions.map((item) => [item.id, item]),
  );
  const hotels = new Map(config.hotels.map((item) => [item.id, item]));
  const routes = new Map(config.routes.map((route) => [route.id, route]));
  if (!itinerary.title.trim())
    issue('ITINERARY_INVALID', 'ERROR', '请填写行程名称', undefined, {
      kind: 'basics',
    });
  const selectedMileages = itinerary.days.flatMap((day) => {
    const order = [
      ...new Set([...(day.eventOrder ?? []), ...day.legs.map((leg) => leg.id)]),
    ];
    return order.flatMap((id) =>
      day.legs.filter((leg) => leg.id === id && leg.showInMileage),
    );
  });
  const pricedPlans = itinerary.vehiclePrices.filter(
    (price) => price.unitPrice !== null,
  );
  const hasHotels = itinerary.days.some((day) => day.hotels.length > 0);
  for (const price of itinerary.vehiclePrices) {
    if (
      !quotationOptions.vehicleTypes.includes(price.vehicleType) ||
      !quotationOptions.hotelTiers.includes(price.hotelTier)
    )
      issue(
        'VAL-E09',
        'ERROR',
        '报价组合已不在当前行程中，请调整车型或酒店档次',
        undefined,
        { kind: 'prices' },
      );
    if (!hasHotels || price.unitPrice === null || price.hotelTier === null)
      continue;
    for (const day of itinerary.days) {
      if (
        day.overnightCityId &&
        !day.hotels.some(
          (hotel) =>
            hotel.tier === price.hotelTier &&
            hotel.nameZh.trim() &&
            hotel.nameEn.trim(),
        )
      )
        issue(
          'VAL-E09',
          'ERROR',
          `请为已报价的 ${price.hotelTier} 档酒店填写当天的中英文酒店名`,
          day.dayNumber,
          { kind: 'hotel', tier: price.hotelTier },
        );
    }
  }
  const seenAttractions = new Set<string>();
  for (const day of itinerary.days) {
    const date = websiteDayDate(itinerary, day.dayNumber);
    for (const cityId of [
      day.departCityId,
      day.endCityId,
      ...(day.viaCityIds ?? []),
    ]) {
      if (!cityId || cities.get(cityId)?.status !== 'enabled')
        issue(
          'CONFIG_NOT_READY',
          'ERROR',
          '请维护并选择独立站城市',
          day.dayNumber,
        );
    }
    if (day.overnightCityId) {
      if (day.overnightCityId !== day.endCityId)
        issue(
          'VAL-E02',
          'ERROR',
          '住宿城市必须与当日结束城市一致',
          day.dayNumber,
        );
      if (
        !nightly &&
        hasHotels &&
        !day.hotels.some((hotel) => hotel.nameEn.trim() && hotel.nameZh.trim())
      )
        issue(
          'VAL-E06',
          'ERROR',
          '需要住宿的日程必须填写双语酒店名',
          day.dayNumber,
          { kind: 'hotel', tier: day.hotels[0]?.tier },
        );
      for (const hotel of day.hotels) {
        const target = {
          kind: 'hotel' as const,
          tier: hotel.tier,
          ...(nightly ? { id: hotel.id } : {}),
        };
        if (nightly && (!hotel.nameEn.trim() || !hotel.nameZh.trim()))
          issue(
            'VAL-E06',
            'ERROR',
            '请补齐本次入住酒店的中英文名称',
            day.dayNumber,
            target,
          );
        if (hotel.configHotelId) {
          const configured = hotels.get(hotel.configHotelId);
          if (!configured || configured.cityId !== hotel.cityId)
            issue(
              'CONFIG_NOT_READY',
              'ERROR',
              '所选独立站酒店不存在或与住宿城市不一致',
              day.dayNumber,
              target,
            );
        }
        if (hotel.cityId !== day.overnightCityId)
          issue(
            'VAL-E02',
            'ERROR',
            '酒店城市与当日住宿城市不一致',
            day.dayNumber,
            target,
          );
      }
    } else if (day.hotels.length) {
      issue(
        'VAL-E02',
        'ERROR',
        '填写住宿酒店时必须明确住宿城市',
        day.dayNumber,
      );
    }
    const allowedCities = new Set([
      day.departCityId,
      day.endCityId,
      ...(day.viaCityIds ?? []),
      ...day.legs.flatMap((leg) => [leg.fromCityId, leg.toCityId]),
    ]);
    for (const item of day.items) {
      const attraction = attractions.get(item.attractionId ?? '');
      if (attraction && !allowedCities.has(attraction.cityId))
        issue(
          'VAL-E03',
          'ERROR',
          `景点或组件不在当天行程城市：${item.nameZh}`,
          day.dayNumber,
          { kind: 'event', id: item.id },
        );
    }
    let legCity = day.departCityId;
    for (const leg of day.legs) {
      const route = leg.routeId ? routes.get(leg.routeId) : undefined;
      if (
        route &&
        (route.fromCityId !== leg.fromCityId || route.toCityId !== leg.toCityId)
      )
        issue(
          'ITINERARY_INVALID',
          'ERROR',
          '交通段城市与所选路线不一致',
          day.dayNumber,
          { kind: 'event', id: leg.id },
        );
      if (leg.mode === 'private_vehicle' && !leg.vehicleType)
        issue(
          'ITINERARY_INVALID',
          'ERROR',
          '请明确专车交通段车型（例如5座或7座）',
          day.dayNumber,
          { kind: 'event', id: leg.id },
        );
      if (leg.mode !== 'private_vehicle' && leg.vehicleType != null)
        issue(
          'ITINERARY_INVALID',
          'ERROR',
          '非专车交通段不能填写车型',
          day.dayNumber,
          { kind: 'event', id: leg.id },
        );
      if (leg.fromCityId !== legCity)
        issue(
          'VAL-E03',
          'ERROR',
          '交通段必须连续连接当日起终点',
          day.dayNumber,
          { kind: 'event', id: leg.id },
        );
      legCity = leg.toCityId;
    }
    if (legCity !== day.endCityId)
      issue(
        'VAL-E03',
        'ERROR',
        '跨城移动必须有对应交通段',
        day.dayNumber,
        day.legs.length ? undefined : { kind: 'addTransport' },
      );
    if (
      day.dayNumber > 1 &&
      consecutiveServiceDays(itinerary.serviceDates, day.dayNumber)
    ) {
      const previous = itinerary.days[day.dayNumber - 2];
      if (previous && previous.endCityId !== day.departCityId)
        issue(
          'VAL-E03',
          'ERROR',
          '相邻日程的城市移动必须在交通段体现',
          day.dayNumber,
        );
    }
    for (const entry of [
      ...day.items,
      ...day.legs,
      ...day.meals,
      ...day.services,
    ]) {
      if (entry.feeState === 'UNKNOWN')
        issue(
          'VAL-E04',
          'ERROR',
          '正式输出前必须确认服务费用状态',
          day.dayNumber,
          { kind: 'event', id: entry.id },
        );
    }
    for (const service of day.services) {
      if (service.appears && (!service.nameZh.trim() || !service.nameEn.trim()))
        issue(
          'CONFIG_NOT_READY',
          'ERROR',
          '请补齐在每日游览栏显示的其他服务的中英文名称',
          day.dayNumber,
          { kind: 'event', id: service.id },
        );
    }
    for (const item of day.items) {
      if (!item.appears) continue;
      const identity = item.attractionId ?? item.nameEn.trim().toLowerCase();
      if (seenAttractions.has(identity))
        issue(
          'VAL-W01',
          'WARNING',
          `行程中重复安排 ${item.nameZh}`,
          day.dayNumber,
        );
      seenAttractions.add(identity);
      const attraction = item.attractionId
        ? attractions.get(item.attractionId)
        : undefined;
      if (item.attractionId && attraction?.status !== 'enabled')
        issue(
          'CONFIG_NOT_READY',
          'ERROR',
          '景点配置不存在或未启用',
          day.dayNumber,
        );
      if (
        attraction &&
        (!attraction.descriptionZh.trim() || !attraction.descriptionEn.trim())
      )
        issue(
          'CONFIG_NOT_READY',
          'ERROR',
          `请在独立站资源中补齐 ${item.nameZh} 的中英文文案`,
          day.dayNumber,
        );
      // 资源条目保存时已同步资源正文，缺失由上一条提示；此处只检查手填条目。
      if (
        !attraction &&
        (!item.descriptionEn.trim() || !item.descriptionZh.trim())
      )
        issue(
          'CONFIG_NOT_READY',
          'ERROR',
          `请补齐 ${item.nameZh} 的双语文案`,
          day.dayNumber,
          { kind: 'event', id: item.id },
        );
      if (attraction && date && attraction.recommendedMonths.length) {
        const actualMonth = Number(date.slice(5, 7));
        if (!attraction.recommendedMonths.includes(actualMonth))
          issue(
            'VAL-W02',
            'WARNING',
            `${item.nameZh} 不在配置推荐月份内`,
            day.dayNumber,
          );
      }
    }
  }
  if (!sameServiceDates(inquiry.serviceDates, itinerary.serviceDates))
    issue(
      'REQUIREMENTS_MISMATCH',
      'ERROR',
      '行程服务日期与询盘不一致，请核对改期后的逐日安排',
      undefined,
      { kind: 'reschedule' },
    );
  else if (inquiry.startDate && inquiry.startDate !== itinerary.startDate)
    issue(
      'REQUIREMENTS_MISMATCH',
      'ERROR',
      '行程开始日期与询盘已确认日期不一致',
      undefined,
      itinerary.serviceDates ? undefined : { kind: 'basics' },
    );

  function output(language: 'en' | 'zh'): WebsiteOutput {
    const inclusions = new Set<string>();
    const exclusions = new Set<string>();
    const categories = [
      'hotel',
      'meal',
      'entry',
      'service',
      'driver',
      'transport',
    ] as const;
    type Category = (typeof categories)[number];
    const standards = new Map<Category, Set<string>>(
      categories.map((category) => [category, new Set()]),
    );
    const entryTemplates = {
      attraction: 'first-entry-ticket',
      service: 'included-service',
    };
    const entryNames = new Map<keyof typeof entryTemplates, Set<string>>();
    function include(line: string, category: Category) {
      if (!line) return;
      inclusions.add(line);
      standards.get(category)!.add(line);
    }
    const hotelLabels = {
      A: { en: '5-star', zh: '五星' },
      B: { en: '4-star', zh: '四星' },
      C: { en: '3-star', zh: '三星' },
      D: { en: '2-star and below', zh: '二星及以下' },
    };
    const hotelLabel = (tier: keyof typeof hotelLabels | null) =>
      tier
        ? hotelLabels[tier][language]
        : language === 'en'
          ? 'No hotel arranged'
          : '未安排酒店';
    function dictionaryLabel(
      value: string,
      kind: 'languages' | 'vehicles',
    ): string {
      const text = value.trim();
      const entries = dictionaries[kind];
      const byCode =
        kind === 'vehicles'
          ? entries.find((entry) => entry.code === text)
          : undefined;
      const item =
        byCode ??
        entries.find((entry) =>
          kind === 'languages'
            ? [entry.code, entry.name, entry.englishName].includes(text)
            : [entry.name, entry.englishName].includes(text),
        );
      if (item) return language === 'en' ? item.englishName : item.name;
      if (kind === 'vehicles' && vehicleSeatCount(text))
        return websiteTransportVehicleLabel(text, language);
      if (language === 'en' && /[\u3400-\u9fff]/u.test(text)) {
        issue(
          'CONFIG_NOT_READY',
          'ERROR',
          `请在业务分类中维护${kind === 'languages' ? '语言' : '车型'}“${text}”的中英文值`,
        );
        return kind === 'languages'
          ? 'Language translation required'
          : 'Vehicle translation required';
      }
      return text;
    }
    const vehicleLabel = (vehicle: string | null) =>
      vehicle
        ? dictionaryLabel(vehicle, 'vehicles')
        : language === 'en'
          ? 'No private vehicle'
          : '无专车';

    function city(id: string): string {
      const record = cities.get(id);
      return record ? (language === 'en' ? record.nameEn : record.nameZh) : '';
    }
    function template(
      code: string,
      values: Record<string, string> = {},
    ): string {
      const record = config.templates.find(
        (item) => item.code === code && item.status === 'enabled',
      );
      if (!record || !record.en.trim() || !record.zh.trim()) {
        issue(
          'CONFIG_NOT_READY',
          'ERROR',
          `请维护并启用双语文案 ${code}`,
          undefined,
          undefined,
          code,
        );
        return '';
      }
      return interpolate(record[language], values, code);
    }
    function interpolate(
      content: string,
      values: Record<string, string>,
      code: string,
    ): string {
      return content.replace(/\{([^{}]+)\}/g, (_, key: string) => {
        if (!(key in values)) {
          issue(
            'CONFIG_NOT_READY',
            'ERROR',
            `文案 ${code} 的变量 ${key} 缺少值`,
            undefined,
            undefined,
            code,
          );
          return '';
        }
        return values[key];
      });
    }
    function includeService(name: string, state: FeeState, category: Category) {
      if (state === 'INCLUDED')
        include(template('included-service', { service: name }), category);
    }
    const hotelOptions: WebsiteOutput['hotelOptions'] = [];
    const hotelStays = new Map<string, WebsiteOutput['hotelOptions'][number]>();
    const itineraryRows: WebsiteOutput['itinerary'] = [];
    for (const day of itinerary.days) {
      const date = websiteDayDate(itinerary, day.dayNumber);
      const selectedDate = itinerary.serviceDates ? date : null;
      const stayDate = nightly ? date : selectedDate;
      const dailyDescriptions = new Map<string, string>();
      for (const item of day.items) {
        const name = language === 'en' ? item.nameEn : item.nameZh;
        if (item.appears) {
          const attraction = item.attractionId
            ? attractions.get(item.attractionId)
            : undefined;
          dailyDescriptions.set(
            item.id,
            attraction
              ? interpolate(
                  language === 'en' ? item.descriptionEn : item.descriptionZh,
                  { city: city(attraction.cityId), attraction: name },
                  attraction.nameZh,
                )
              : language === 'en'
                ? item.descriptionEn
                : item.descriptionZh,
          );
        }
        if (item.feeState === 'INCLUDED') {
          const attraction = item.attractionId
            ? attractions.get(item.attractionId)
            : undefined;
          const variable =
            attraction?.chargeable && attraction.kind === 'attraction'
              ? 'attraction'
              : 'service';
          const line = template(entryTemplates[variable], { [variable]: name });
          if (!line) continue;
          inclusions.add(line);
          const names = entryNames.get(variable) ?? new Set<string>();
          names.add(name);
          entryNames.set(variable, names);
        }
      }
      if (day.guideLanguage.trim()) {
        const line =
          language === 'en'
            ? `${selectedDate ?? `D${day.dayNumber}`}: Tour guide (${dictionaryLabel(day.guideLanguage, 'languages')}) included.`
            : `${selectedDate ?? `第${day.dayNumber}天`}：包含${dictionaryLabel(day.guideLanguage, 'languages')}导游服务。`;
        inclusions.add(line);
      }
      const orderedLegs = [...day.legs].sort((a, b) => {
        const order = day.eventOrder ?? [];
        const position = (id: string) => {
          const index = order.indexOf(id);
          return index < 0 ? order.length : index;
        };
        return position(a.id) - position(b.id);
      });
      const transportation = orderedLegs.map((leg) => {
        includeService(
          language === 'en' ? leg.nameEn : leg.nameZh,
          leg.feeState,
          'transport',
        );
        if (leg.feeState === 'INCLUDED' && leg.mode === 'hsr') {
          include(
            template('hsr-second-class', { city: city(leg.toCityId) }),
            'transport',
          );
        }
        return {
          hsr: language === 'en' ? 'High-speed train' : '高铁',
          private_vehicle: language === 'en' ? 'Private vehicle' : '专车',
          flight: language === 'en' ? 'Flight' : '航班',
          other: language === 'en' ? 'Other' : '其他',
        }[leg.mode];
      });
      for (const hotel of day.overnightCityId ? day.hotels : []) {
        const name = language === 'en' ? hotel.nameEn : hotel.nameZh;
        const line = nightlyRoomTotal(hotel.nightlyRate, hotel.nightlyRooms);
        const showRate =
          nightly && itinerary.nightlyShowHotelPrice && line !== null;
        const hotelOption: WebsiteOutput['hotelOptions'][number] = {
          ...(nightly && hotel.nightlyRooms != null
            ? { roomCount: hotel.nightlyRooms }
            : {}),
          ...(nightly && date ? { checkoutDate: addDays(date, 1) } : {}),
          ...(showRate
            ? {
                nightlyRate: nightlyMoney(
                  nightlyRoomTotal(hotel.nightlyRate, 1)!,
                ),
                subtotal: nightlyMoney(line),
              }
            : {}),
          tier: hotel.tier,
          city: city(hotel.cityId),
          hotel: name,
          roomType: hotel.roomType,
          tierLabel: hotelLabel(hotel.tier),
          startDay: day.dayNumber,
          endDay: day.dayNumber,
          ...(stayDate ? { startDate: stayDate, endDate: stayDate } : {}),
          nights: 1,
          breakfastIncluded: hotel.breakfastIncluded,
        };
        if (day.overnightCityId) {
          const stayKey = JSON.stringify([
            hotel.tier,
            hotel.cityId,
            hotel.configHotelId,
            hotel.resourceId,
            ...(nightly
              ? [
                  hotel.nameZh,
                  hotel.nameEn,
                  hotel.nightlyRooms,
                  line?.toString(),
                ]
              : [name]),
            hotel.roomType,
            hotel.breakfastIncluded,
          ]);
          const previous = hotelStays.get(stayKey);
          if (
            previous?.endDay === day.dayNumber - 1 &&
            consecutiveServiceDays(itinerary.serviceDates, day.dayNumber)
          ) {
            previous.endDay = day.dayNumber;
            if (stayDate) previous.endDate = stayDate;
            previous.nights = (previous.nights ?? 1) + 1;
            if (hotelOption.checkoutDate)
              previous.checkoutDate = hotelOption.checkoutDate;
            if (showRate)
              previous.subtotal = nightlyMoney(line * BigInt(previous.nights));
          } else {
            hotelOptions.push(hotelOption);
            hotelStays.set(stayKey, hotelOption);
          }
        }
        // 酒店名未确认时由 VAL-E06 报错，不输出空酒店名句；早餐句属于餐食标准。
        if (name.trim()) {
          includeService(name, 'INCLUDED', 'hotel');
          if (hotel.breakfastIncluded)
            include(template('hotel-breakfast', { hotel: name }), 'meal');
        }
      }
      const mealLabels =
        language === 'en'
          ? { breakfast: 'Breakfast', lunch: 'Lunch', dinner: 'Dinner' }
          : { breakfast: '早餐', lunch: '午餐', dinner: '晚餐' };
      for (const meal of day.meals) {
        const restaurant =
          language === 'en' ? meal.restaurantEn : meal.restaurantZh;
        const label = mealLabels[meal.slot];
        includeService(
          restaurant ? `${label}: ${restaurant}` : label,
          meal.feeState,
          'meal',
        );
      }
      const includedMeals = new Set(
        day.meals
          .filter((meal) => meal.feeState === 'INCLUDED')
          .map((meal) => meal.slot),
      );
      if (
        day.overnightCityId &&
        day.hotels.some((hotel) => hotel.breakfastIncluded)
      )
        includedMeals.add('breakfast');
      const meals = (['breakfast', 'lunch', 'dinner'] as const)
        .filter((slot) => includedMeals.has(slot))
        .map((slot) =>
          language === 'en'
            ? { breakfast: 'B', lunch: 'L', dinner: 'D' }[slot]
            : mealLabels[slot],
        );
      for (const service of day.services) {
        if (service.appears) {
          dailyDescriptions.set(
            service.id,
            language === 'en' ? service.nameEn : service.nameZh,
          );
        }
      }
      const orderedDescriptions = (day.eventOrder ?? []).flatMap((id) => {
        const description = dailyDescriptions.get(id);
        dailyDescriptions.delete(id);
        return description ? [description] : [];
      });
      const sightseeing = [
        ...orderedDescriptions,
        ...dailyDescriptions.values(),
      ].filter(Boolean);
      if (inquiry.businessUnit === 'website') {
        const pickup =
          day.dayNumber === 1 && day.legs.find((leg) => leg.isAirportPickup);
        const dropoff =
          day.dayNumber === itinerary.duration &&
          day.legs.find((leg) => leg.isAirportDropoff);
        const pickupText =
          pickup &&
          (language === 'en'
            ? pickup.nameEn.trim() || 'Airport pickup timed to your flight.'
            : pickup.nameZh.trim() || '根据航班时间接机。');
        const dropoffText =
          dropoff &&
          (language === 'en'
            ? dropoff.nameEn.trim() || 'Airport drop-off timed to your flight.'
            : dropoff.nameZh.trim() || '根据航班时间送机。');
        const sameOnlyLine =
          !sightseeing.length &&
          pickup &&
          dropoff &&
          pickup.id === dropoff.id &&
          pickupText === dropoffText;
        if (pickupText) sightseeing.unshift(pickupText);
        if (dropoffText && !sameOnlyLine) sightseeing.push(dropoffText);
      }
      itineraryRows.push({
        day: date ?? `D${day.dayNumber}`,
        depart: city(day.departCityId),
        transportation: [...new Set(transportation)].join('\n'),
        sightseeing: sightseeing.join('\n'),
        hotel: day.overnightCityId ? city(day.overnightCityId) : '',
        meal: meals.join(' / '),
      });
    }
    const entrySeparator = language === 'en' ? ', ' : '、';
    for (const [variable, names] of entryNames) {
      const line = template(entryTemplates[variable], {
        [variable]: [...names].join(entrySeparator),
      });
      if (line) standards.get('entry')!.add(line);
    }
    const guideDays = quotationOptions.guideServices.map(
      ({ dayNumber }) => dayNumber,
    );
    const guideStandard = standards.get('service')!;
    if (!guideDays.length) {
      guideStandard.add(
        language === 'en' ? 'Guide service is not included.' : '全程不包含导游',
      );
    } else if (guideDays.length === itinerary.days.length) {
      guideStandard.add(
        language === 'en'
          ? 'Guide service is included throughout the trip.'
          : '全程包含导游',
      );
    } else {
      const dayLabel = guideDays.length === 1 ? 'day' : 'days';
      guideStandard.add(
        language === 'en'
          ? `Guide service is included on ${dayLabel} ${new Intl.ListFormat('en').format(guideDays.map(String))}.`
          : `第${guideDays.join('、')}天包含导游`,
      );
    }
    if (quotationOptions.includesDriver) {
      const dates = itinerary.serviceDates;
      const days = quotationOptions.driverDays
        .map((day) => dates?.[day - 1] ?? `D${day}`)
        .join(', ');
      const zhDays = dates
        ? quotationOptions.driverDays.map((day) => dates[day - 1]).join('、')
        : `第${quotationOptions.driverDays.join('、')}天`;
      include(
        language === 'en'
          ? `Private driver included on ${days}. The driver provides transportation and ticketing assistance only; guiding and commentary inside scenic areas are not included in the driver's service.`
          : `${zhDays}包含专车司机。司机仅提供交通与票务协助，不提供景区内导览或讲解服务。`,
        'driver',
      );
      include(
        language === 'en'
          ? `Vehicle options: ${quotationOptions.vehicleTypes
              .filter((vehicle): vehicle is string => vehicle !== null)
              .map((vehicle) => vehicleLabel(vehicle))
              .join(' / ')}; see the selected quotation option.`
          : `报价车型：${quotationOptions.vehicleTypes
              .filter((vehicle): vehicle is string => vehicle !== null)
              .map((vehicle) => vehicleLabel(vehicle))
              .join(' / ')}，以选定报价组合为准。`,
        'transport',
      );
    }
    exclusions.add(
      language === 'en'
        ? 'The following default exclusions do not apply to items explicitly listed as included in this quotation.'
        : '以下默认不含项目中，已明确列入本报价包含项的项目除外。',
    );
    exclusions.add(
      language === 'en'
        ? 'International and domestic flights, travel insurance and personal expenses.'
        : '国际及国内机票、旅游保险和个人消费。',
    );
    exclusions.add(
      language === 'en'
        ? 'Lunch and dinner, unless explicitly included in this quotation.'
        : '午餐和晚餐（本报价明确包含的餐食除外）。',
    );
    const optional = template('optional-not-included', {
      component:
        language === 'en' ? 'Optional scenic-area activities' : '景区可选活动',
    });
    if (optional) exclusions.add(optional);
    return {
      title: itinerary.title,
      itinerary: itineraryRows,
      inclusions: [...inclusions],
      exclusions: [...exclusions],
      hotelOptions,
      ...(nightly ? { hotelPricingMode: 'nightly' as const } : {}),
      ...(nightly &&
      itinerary.nightlyShowHotelPrice &&
      accommodation?.total != null
        ? { nightlyHotelTotal: nightlyMoney(accommodation.total) }
        : {}),
      quotationServices: quotationOptions,
      quotation: [...pricedPlans]
        .sort(
          (a, b) =>
            (a.hotelTier ?? '').localeCompare(b.hotelTier ?? '') ||
            (a.vehicleType ?? '').localeCompare(b.vehicleType ?? '', 'en', {
              numeric: true,
            }),
        )
        .map((price) => {
          const cents = BigInt(toCents(Number(price.unitPrice)));
          const money = (value: bigint) =>
            `${value / 100n}.${String(value % 100n).padStart(2, '0')}`;
          const unitPrice = money(cents);
          const services =
            [
              price.includesDriver
                ? language === 'en'
                  ? 'Private driver'
                  : '司机'
                : '',
              price.includesGuide
                ? language === 'en'
                  ? 'Tour guide'
                  : '导游'
                : '',
            ]
              .filter(Boolean)
              .join(' + ') ||
            (language === 'en'
              ? 'No driver or tour guide included'
              : '不含司机及导游');
          return {
            vehicle: vehicleLabel(price.vehicleType),
            vehicleType: price.vehicleType,
            hotelTier: price.hotelTier,
            hotelCategory: nightly
              ? language === 'en'
                ? 'Nightly accommodation'
                : '逐晚住宿'
              : hotelLabel(price.hotelTier),
            includesDriver: price.includesDriver,
            includesGuide: price.includesGuide,
            pax: itinerary.pax,
            unitPrice,
            priceComponents: (price.priceComponents ?? [])
              .filter(
                (component) =>
                  component.showInPdf && component.unitPrice !== null,
              )
              .map((component) => ({
                category: component.category,
                unitPrice: money(BigInt(toCents(Number(component.unitPrice)))),
              })),
            totalPrice: nightly
              ? (groupTotals.get(price.vehicleType) ?? null)
              : itinerary.pax === null
                ? null
                : money(cents * BigInt(itinerary.pax)),
            services,
            price: `RMB ${unitPrice} PP`,
          };
        }),
      teamStandard: categories.map((category) => {
        const lines = [...standards.get(category)!];
        if (
          (category === 'entry' || category === 'transport') &&
          lines.length
        ) {
          return {
            category,
            included: [lines.join(' ').replace(/\s*[\r\n]+\s*/g, ' ')],
          };
        }
        return { category, included: lines };
      }),
      mileage: selectedMileages.flatMap((row) =>
        row
          ? [
              {
                route: `${city(row.fromCityId)} / ${city(row.toCityId)}`,
                distanceKm: row.distanceKm ?? null,
                durationMinutes: row.durationMinutes ?? null,
                vehicleType: row.vehicleType ?? null,
                transport: {
                  hsr: language === 'en' ? 'High-speed train' : '高铁',
                  private_vehicle: row.vehicleType
                    ? dictionaryLabel(row.vehicleType, 'vehicles')
                    : language === 'en'
                      ? 'Private vehicle'
                      : '专车',
                  flight: language === 'en' ? 'Flight' : '航班',
                  other: language === 'en' ? 'Other' : '其他',
                }[row.mode],
              },
            ]
          : [],
      ),
      notes: [template('peak-season'), template('hotel-substitution')].filter(
        Boolean,
      ),
      ...(includeNoShopping ? { noShopping: template('no-shopping') } : {}),
    };
  }
  const english = output('en');
  const chinese = output('zh');
  return {
    itineraryId: itinerary.id,
    includeNoShopping,
    sourceVersion: itinerary.version,
    inquiryVersion: inquiry.version,
    configVersion: config.version,
    schemaVersion: 6,
    validationVersion: nightly ? 9 : itinerary.serviceDates ? 8 : 7,
    ...(itinerary.serviceDates ? { serviceDates: itinerary.serviceDates } : {}),
    issues,
    english,
    chinese,
  };
}

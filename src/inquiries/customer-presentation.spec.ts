import type { EntityManager } from 'typeorm';
import type { ItineraryInput } from './inquiry.dto';
import type { InquiryEntity, CurrentPdfData } from './inquiry.entity';
import {
  buildCustomerPresentation,
  exportSnapshot,
} from './customer-presentation';

it('resolves resource English at preview and leaves missing English blank', async () => {
  const manager = {
    query: jest.fn((sql: string) => {
      if (sql.includes('resource_cities'))
        return Promise.resolve([{ name: '昆明', englishName: 'Kunming' }]);
      if (sql.includes('resource_attractions'))
        return Promise.resolve([
          {
            id: 'a',
            englishName: '',
            englishDescription: 'Visit the stone forest.',
          },
        ]);
      return Promise.resolve([]);
    }),
  } as unknown as EntityManager;
  const plan = {
    title: '中文标题',
    destinations: ['昆明'],
    startDate: '2026-11-11',
    hotelPlans: [],
    dailyPlans: [
      {
        id: 'd1',
        dayNumber: 1,
        date: '2026-11-11',
        departure: '自定义城市',
        destination: '昆明',
        departureEn: 'Old override',
        destinationEn: 'Old destination',
        transport: 'bus',
        transportEn: 'Old transport',
        description: '中文正文',
        descriptionEn: 'Old manual text',
        overnightDestination: '',
        meals: { breakfast: false, lunch: false, dinner: false },
        items: [
          {
            id: 'i',
            type: 'attraction',
            resourceId: 'a',
            resourceName: '石林',
            unit: 'personVisit',
            remark: '',
          },
        ],
      },
    ],
    quote: {
      transportFees: [],
      customerNotes: '',
      holidayRestrictions: '',
      hotelReplacementTerms: '',
    },
  } as unknown as ItineraryInput;
  const presentation = await buildCustomerPresentation(manager, plan, {
    countryOrRegion: '中国',
  } as InquiryEntity);
  expect(presentation.en).toMatchObject({
    title: '',
    country: '',
    days: [
      {
        route: ['Kunming'],
        transport: '',
        description: 'Visit the stone forest.',
        items: [{ name: '' }],
      },
    ],
  });
  const snapshot = { customerPresentation: presentation } as CurrentPdfData;
  expect(exportSnapshot(snapshot, 'en').exportLanguage).toBe('en');
  expect(snapshot).not.toHaveProperty('exportLanguage');
  expect(exportSnapshot({} as CurrentPdfData, 'en').exportLanguage).toBe('en');
});

it('redacts internal costs, profits, adjustment reasons and remarks from exportSnapshot without mutating source', () => {
  const source = {
    inquiry: {
      id: 'inq-1',
      code: 'INQ-1',
      isSeries: false,
      internalRemark: 'SECRET_INTERNAL_REMARK',
      lostReason: 'SECRET_LOST_REASON',
    },
    itinerary: {
      id: 'it-1',
      version: 2,
      dailyPlans: [
        {
          id: 'd1',
          items: [
            {
              id: 'i1',
              resourceName: '石林',
              unitCost: 88,
              totalCost: 176,
              referenceBasis: 'INTERNAL_BASIS',
              referencePrice: 90,
              adjustmentReason: 'SECRET_ITEM_REASON',
            },
          ],
        },
      ],
      hotelPlans: [
        {
          tier: 4,
          hotels: [
            {
              hotelId: 'h1',
              hotelName: 'Hotel A',
              unitCost: 420,
              referencePrice: 400,
              referenceBasis: 'individual',
              adjustmentReason: 'SECRET_HOTEL_REASON',
            },
          ],
        },
      ],
      vehiclePlans: [
        {
          tier: 'standard',
          adjustmentReason: 'INTERNAL_PLAN',
          paxPrices: [{ pax: 4, adjustmentReason: 'INTERNAL_PAX' }],
          arrangements: [
            {
              startDate: '2026-10-01',
              endDate: '2026-10-01',
              vehicles: [{ seats: 7, quantity: 1 }],
              paxPrices: [
                {
                  pax: 4,
                  unitCost: 600,
                  referencePrice: 550,
                  adjustmentReason: 'SECRET_VEHICLE_REASON',
                },
              ],
            },
          ],
        },
      ],
      guidePlans: [
        {
          destination: '昆明',
          guideName: '导游甲',
          dailyPrice: 500,
          referencePrice: 450,
          adjustmentReason: 'SECRET_GUIDE_REASON',
        },
      ],
      deletedDays: [{ day: { id: 'del-1' } }],
      quote: {
        transportFees: [{ id: 'tf-1', type: 'train', unitPrice: 120 }],
        customerNotes: 'PUBLIC_NOTE',
        holidayRestrictions: 'PUBLIC_HOLIDAY',
        hotelReplacementTerms: 'PUBLIC_HOTEL_TERMS',
        chineseTip: 30,
        mealOtherReason: 'SECRET_MEAL_OTHER',
      },
    },
    calculation: {
      dailyResourceCost: 999,
      guideCost: 500,
      options: [
        {
          optionId: 'opt-1',
          hotelTier: 4,
          vehicleTier: 'standard',
          hotelUnitCost: 210,
          paxPrices: [
            {
              pax: 4,
              adultUnitPrice: 1888,
              childUnitPrice: 1500,
              childWithoutBedUnitPrice: 1200,
              singleSupplementUnitCost: 210,
              singleSupplementQuote: 300,
              baseCostPerPerson: 1111,
              profitPerPerson: 777,
              actualMarginRate: 41.15,
            },
          ],
        },
      ],
    },
  } as unknown as CurrentPdfData;
  const exported = exportSnapshot(source, 'zh');
  const serialized = JSON.stringify(exported);
  for (const secret of [
    'SECRET_INTERNAL_REMARK',
    'SECRET_LOST_REASON',
    'SECRET_ITEM_REASON',
    'SECRET_HOTEL_REASON',
    'SECRET_VEHICLE_REASON',
    'SECRET_GUIDE_REASON',
    'SECRET_MEAL_OTHER',
    'INTERNAL_BASIS',
    'totalCost',
    'INTERNAL_PLAN',
    'INTERNAL_PAX',
    'baseCostPerPerson',
    'profitPerPerson',
    'actualMarginRate',
    'chineseTip',
    'dailyResourceCost',
    'hotelUnitCost',
  ]) {
    expect(serialized).not.toContain(secret);
  }
  expect(exported.calculation.options[0].paxPrices[0]).toEqual({
    pax: 4,
    adultUnitPrice: 1888,
    childUnitPrice: 1500,
    childWithoutBedUnitPrice: 1200,
    singleSupplementQuote: 300,
  });
  expect(source.inquiry.internalRemark).toBe('SECRET_INTERNAL_REMARK');
});

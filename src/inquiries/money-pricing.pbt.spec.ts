import fc from 'fast-check';
import {
  divideMoney,
  fromCents,
  multiplyMoney,
  roundMoney,
  sumMoney,
  toCents,
} from './money';
import {
  calculateItineraryQuote,
  missingItineraryPrices,
} from './quote-pricing';
import { requirePriceReason } from './price-adjustments';
import { exportSnapshot } from './customer-presentation';
import type { ItineraryInput } from './inquiry.dto';
import type { CurrentPdfData } from './inquiry.entity';

const centsArb = fc.integer({ min: -50_000_000, max: 50_000_000 });
const moneyArb = centsArb.map((c) => fromCents(c));
const positiveMoneyArb = fc
  .integer({ min: 0, max: 5_000_000 })
  .map((c) => fromCents(c));
const subCentArb = fc.double({
  min: -1e7,
  max: 1e7,
  noNaN: true,
  noDefaultInfinity: true,
});

describe('PBT: monetary arithmetic laws', () => {
  it('enforces symmetry, idempotence, exact cent round-trip and sum permutation invariance', () => {
    fc.assert(
      fc.property(subCentArb, (x) => {
        expect(toCents(-x)).toBe(-toCents(x) || 0);
        expect(roundMoney(-x)).toBe(-roundMoney(x) || 0);
        expect(roundMoney(roundMoney(x))).toBe(roundMoney(x));
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(centsArb, (c) => {
        expect(toCents(fromCents(c))).toBe(c);
        expect(roundMoney(fromCents(c))).toBe(fromCents(c));
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(
        fc.array(moneyArb, { minLength: 0, maxLength: 25 }),
        (values) => {
          const reversed = [...values].reverse();
          expect(sumMoney(values)).toBe(sumMoney(reversed));
          const expectedCents = values.reduce((acc, v) => acc + toCents(v), 0);
          expect(toCents(sumMoney(values))).toBe(expectedCents);
        },
      ),
      { numRuns: 150 },
    );

    fc.assert(
      fc.property(
        moneyArb,
        fc.integer({ min: 1, max: 500 }),
        (amount, divisor) => {
          expect(divideMoney(-amount, divisor)).toBe(
            -divideMoney(amount, divisor) || 0,
          );
          expect(multiplyMoney(amount, 1, divisor)).toBe(
            divideMoney(amount, divisor),
          );
        },
      ),
      { numRuns: 150 },
    );
  });

  it('rejects non-finite values and non-positive divisors', () => {
    fc.assert(
      fc.property(
        moneyArb,
        fc.integer({ min: -100, max: 0 }),
        (amount, badDiv) => {
          expect(() => divideMoney(amount, badDiv)).toThrow(RangeError);
        },
      ),
      { numRuns: 50 },
    );
    for (const bad of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() => toCents(bad)).toThrow(TypeError);
      expect(() => sumMoney([1, bad])).toThrow(TypeError);
    }
  });
});

describe('PBT: ordinary quote calculation invariants', () => {
  it('conserves hotel half-cent allocation, accounting identities, completeness and PAX monotonicity', () => {
    const planArb = fc
      .record({
        nights: fc.integer({ min: 1, max: 6 }),
        hotelCosts: fc.array(fc.option(positiveMoneyArb, { nil: null }), {
          minLength: 6,
          maxLength: 6,
        }),
        mealCosts: fc.array(positiveMoneyArb, { minLength: 1, maxLength: 6 }),
        tableCost: positiveMoneyArb,
        guideDaily: positiveMoneyArb,
        staffRoomCost: positiveMoneyArb,
        vehicleTotal: positiveMoneyArb,
        childRate: fc.integer({ min: 0, max: 100 }),
        childWithoutBedRate: fc.integer({ min: 0, max: 100 }),
        tipKind: fc.constantFrom<'none' | 'zh' | 'en'>('none', 'zh', 'en'),
        tipAmount: positiveMoneyArb,
        pax1: fc.integer({ min: 2, max: 15 }),
        paxDelta: fc.integer({ min: 1, max: 20 }),
        adultMarkup: positiveMoneyArb,
      })
      .map((r) => ({ ...r, pax2: r.pax1 + r.paxDelta }));

    fc.assert(
      fc.property(planArb, (cfg) => {
        const cities = ['昆明', '大理', '丽江'];
        const dailyPlans = Array.from({ length: cfg.nights }, (_, i) => ({
          id: `day-${i + 1}`,
          dayNumber: i + 1,
          date: `2026-10-${String(i + 1).padStart(2, '0')}`,
          departure: cities[i % cities.length],
          destination: cities[(i + 1) % cities.length],
          overnightDestination: cities[(i + 1) % cities.length],
          transport: 'bus',
          description: '行程',
          meals: { breakfast: true, lunch: true, dinner: false },
          items: [
            {
              id: `meal-${i + 1}`,
              type: 'restaurant',
              resourceId: null,
              resourceName: '团队餐',
              priceName: '',
              unit: 'personMeal',
              quantity: 1,
              unitCost: cfg.mealCosts[i % cfg.mealCosts.length],
              totalCost: cfg.mealCosts[i % cfg.mealCosts.length],
              remark: '',
              mealSlot: 'lunch',
            },
            ...(i === 0
              ? [
                  {
                    id: 'table-meal',
                    type: 'restaurant',
                    resourceId: null,
                    resourceName: '桌餐',
                    priceName: '',
                    unit: 'table',
                    quantity: 1,
                    dinerCount: null,
                    tableCount: 1,
                    unitCost: cfg.tableCost,
                    totalCost: cfg.tableCost,
                    remark: '',
                    mealSlot: 'dinner',
                  },
                ]
              : []),
          ],
        }));

        const itinerary = {
          title: 'PBT 行程',
          startDate: '2026-10-01',
          paxTiers: [cfg.pax1, cfg.pax2],
          childRate: cfg.childRate,
          childWithoutBedRate: cfg.childWithoutBedRate,
          destinations: cities,
          dailyPlans,
          hotelPlans: [
            {
              tier: 4,
              hotels: dailyPlans.map((d, i) => ({
                dayId: d.id,
                destination: d.overnightDestination,
                hotelId: `hotel-${i}`,
                hotelName: `Hotel ${i}`,
                rating: 4,
                breakfast: true,
                unit: 'roomNight',
                unitCost: cfg.hotelCosts[i],
                referencePrice: cfg.hotelCosts[i],
                referenceBasis: 'individual',
                adjustmentReason: '',
              })),
            },
          ],
          vehiclePlans: [
            {
              tier: 'standard',
              quotationMode: 'itinerary',
              totalPrice: cfg.vehicleTotal,
              segmentTotal: cfg.vehicleTotal,
              pricingMode: 'auto',
              adjustmentReason: '',
              arrangements: [],
              paxPrices: [
                {
                  pax: cfg.pax1,
                  totalPrice: cfg.vehicleTotal,
                  segmentTotal: cfg.vehicleTotal,
                  pricingMode: 'auto',
                  adjustmentReason: '',
                },
                {
                  pax: cfg.pax2,
                  totalPrice: cfg.vehicleTotal,
                  segmentTotal: cfg.vehicleTotal,
                  pricingMode: 'auto',
                  adjustmentReason: '',
                },
              ],
            },
          ],
          guidePlans: [
            {
              destination: '昆明',
              guideId: 'guide-1',
              guideName: '导游',
              serviceDays: cfg.nights,
              dailyPrice: cfg.guideDaily,
              referencePrice: cfg.guideDaily,
              referenceBasis: 'resource_price',
              adjustmentReason: '',
            },
          ],
          quote: {
            chineseTip: cfg.tipKind === 'zh' ? cfg.tipAmount : null,
            englishTip: cfg.tipKind === 'en' ? cfg.tipAmount : null,
            mealOtherCost: 0,
            attractionOtherCost: 0,
            staffRoomCosts: [
              {
                id: 'sr-1',
                name: '司机房',
                unitCost: cfg.staffRoomCost,
                nights: 1,
                rooms: 1,
              },
            ],
            paxOtherCosts: [],
            options: [
              {
                id: 'opt-1',
                hotelTier: 4,
                vehicleTier: 'standard',
                paxPrices: [
                  {
                    pax: cfg.pax1,
                    adultUnitPrice: null,
                    singleSupplementQuote: null,
                  },
                  {
                    pax: cfg.pax2,
                    adultUnitPrice: roundMoney(cfg.adultMarkup),
                    singleSupplementQuote: null,
                  },
                ],
              },
            ],
            transportFees: [],
            customerNotes: '',
            holidayRestrictions: '',
            hotelReplacementTerms: '',
          },
        } as unknown as ItineraryInput;

        const missing = missingItineraryPrices(itinerary);
        const calc = calculateItineraryQuote(itinerary);
        expect(calc.pricingComplete).toBe(missing.length === 0);

        const opt = calc.options[0];
        if (cfg.hotelCosts.slice(0, cfg.nights).every((c) => c !== null)) {
          // Hotel city-cost sum must strictly equal total hotelUnitCost (no half-cent drift).
          expect(
            sumMoney((opt.hotelCityCosts ?? []).map((c) => c.totalCost!)),
          ).toBe(opt.hotelUnitCost);
        }

        const [p1, p2] = opt.paxPrices;
        for (const p of [p1, p2]) {
          expect(p.profitPerPerson).toBe(
            roundMoney(
              sumMoney([p.adultUnitPrice, p.tipUnitPrice]) -
                p.baseCostPerPerson,
            ),
          );
          expect(p.singleSupplementUnitCost).toBe(opt.hotelUnitCost);
          expect(p.leaderUnitPrice).toBe(opt.hotelUnitCost);
          expect(p.childUnitPrice).toBe(
            multiplyMoney(p.adultUnitPrice, cfg.childRate, 100),
          );
          expect(p.childWithoutBedUnitPrice).toBe(
            multiplyMoney(p.adultUnitPrice, cfg.childWithoutBedRate, 100),
          );
        }

        // Fixed group costs per person must be non-increasing as PAX grows.
        expect(p2.guideServiceUnitCost).toBeLessThanOrEqual(
          p1.guideServiceUnitCost,
        );
        expect(p2.staffRoomUnitCost).toBeLessThanOrEqual(p1.staffRoomUnitCost);
        expect(p2.vehicleUnitCost).toBeLessThanOrEqual(p1.vehicleUnitCost);
      }),
      { numRuns: 100 },
    );
  });

  it('always rejects simultaneous Chinese and English tips', () => {
    fc.assert(
      fc.property(positiveMoneyArb, positiveMoneyArb, (zh, en) => {
        const plan = {
          paxTiers: [10],
          childRate: 80,
          childWithoutBedRate: 60,
          dailyPlans: [],
          hotelPlans: [],
          vehiclePlans: [],
          guidePlans: [],
          quote: {
            chineseTip: zh,
            englishTip: en,
            staffRoomCosts: [],
            paxOtherCosts: [],
            options: [],
            transportFees: [],
          },
        } as unknown as ItineraryInput;
        expect(() => calculateItineraryQuote(plan)).toThrow();
      }),
      { numRuns: 50 },
    );
  });
});

describe('PBT: requirePriceReason and customer export redaction', () => {
  it('enforces exact adjustment reason rules for all price transitions', () => {
    fc.assert(
      fc.property(
        fc.option(positiveMoneyArb, { nil: null }),
        fc.option(positiveMoneyArb, { nil: undefined }),
        fc.option(positiveMoneyArb, { nil: null }),
        fc.boolean(),
        (actual, previous, referencePrice, allowRestoreWithoutReason) => {
          const fields = {
            referencePrice,
            adjustmentReason: '',
          };
          const changed =
            actual !== null &&
            (previous == null || roundMoney(previous) !== roundMoney(actual));
          const restored =
            actual !== null &&
            referencePrice != null &&
            roundMoney(actual) === roundMoney(referencePrice);
          const expectedNeedsReason =
            changed &&
            (!restored || (previous != null && !allowRestoreWithoutReason));

          if (expectedNeedsReason) {
            expect(() =>
              requirePriceReason(
                actual,
                previous,
                fields,
                undefined,
                true,
                allowRestoreWithoutReason,
              ),
            ).toThrow();
          } else {
            expect(() =>
              requirePriceReason(
                actual,
                previous,
                fields,
                undefined,
                true,
                allowRestoreWithoutReason,
              ),
            ).not.toThrow();
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it('never leaks internal canary secrets through exportSnapshot', () => {
    const canaryArb = fc
      .string({ minLength: 8, maxLength: 24 })
      .map((s) => `CANARY_${s.replace(/[^a-zA-Z0-9]/g, 'X')}_SECRET`);

    fc.assert(
      fc.property(
        canaryArb,
        canaryArb,
        canaryArb,
        canaryArb,
        fc.constantFrom<'zh' | 'en'>('zh', 'en'),
        (remark, lost, itemReason, hotelReason, lang) => {
          const snapshot = {
            inquiry: {
              id: 'inq',
              code: 'INQ-1',
              isSeries: false,
              internalRemark: remark,
              lostReason: lost,
            },
            itinerary: {
              id: 'it',
              version: 1,
              dailyPlans: [
                {
                  id: 'd1',
                  items: [
                    {
                      id: 'i1',
                      resourceName: '石林',
                      unitCost: 123,
                      referencePrice: 100,
                      adjustmentReason: itemReason,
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
                      hotelName: 'Hotel',
                      unitCost: 456,
                      referencePrice: 400,
                      adjustmentReason: hotelReason,
                    },
                  ],
                },
              ],
              vehiclePlans: [],
              guidePlans: [
                {
                  guideName: 'Guide',
                  dailyPrice: 500,
                  adjustmentReason: itemReason,
                },
              ],
              deletedDays: [{ day: { id: 'deleted', description: remark } }],
              quote: {
                transportFees: [],
                customerNotes: 'PUBLIC',
                holidayRestrictions: '',
                hotelReplacementTerms: '',
                chineseTip: 30,
                mealOtherReason: lost,
              },
            },
            calculation: {
              dailyResourceCost: 999,
              guideCost: 500,
              options: [
                {
                  optionId: 'o1',
                  hotelTier: 4,
                  vehicleTier: 'standard',
                  hotelUnitCost: 228,
                  paxPrices: [
                    {
                      pax: 4,
                      adultUnitPrice: 2000,
                      childUnitPrice: 1600,
                      childWithoutBedUnitPrice: 1200,
                      singleSupplementUnitCost: 228,
                      singleSupplementQuote: 300,
                      baseCostPerPerson: 1111,
                      profitPerPerson: 889,
                      actualMarginRate: 44.45,
                    },
                  ],
                },
              ],
            },
          } as unknown as CurrentPdfData;

          const output = JSON.stringify(exportSnapshot(snapshot, lang));
          for (const secret of [
            remark,
            lost,
            itemReason,
            hotelReason,
            'baseCostPerPerson',
            'profitPerPerson',
            'actualMarginRate',
            'dailyResourceCost',
          ]) {
            expect(output).not.toContain(secret);
          }
          expect(snapshot.inquiry.internalRemark).toBe(remark);
        },
      ),
      { numRuns: 100 },
    );
  });
});

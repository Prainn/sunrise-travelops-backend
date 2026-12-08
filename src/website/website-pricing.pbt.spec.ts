import fc from 'fast-check';
import {
  WEBSITE_PRICE_CATEGORIES,
  componentUnitPrice,
  websiteQuotationOptions,
} from './website-price';
import {
  nightlyAccommodation,
  nightlyPackage,
  nightlyRoomTotal,
} from './website-nightly-pricing';
import { toCents } from '../inquiries/money';
import type { WebsiteDay, WebsitePriceComponent } from './website.types';

const amountStrArb = fc
  .integer({ min: 0, max: 50_000_000 })
  .map(
    (cents) =>
      `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`,
  );

describe('PBT: website component and nightly pricing invariants', () => {
  it('keeps componentUnitPrice invariant to showInPdf visibility and category ordering', () => {
    const componentsArb = fc
      .tuple(
        fc.option(amountStrArb, { nil: null }),
        fc.option(amountStrArb, { nil: null }),
        fc.option(amountStrArb, { nil: null }),
        fc.option(amountStrArb, { nil: null }),
        fc.option(amountStrArb, { nil: null }),
        fc.tuple(
          fc.boolean(),
          fc.boolean(),
          fc.boolean(),
          fc.boolean(),
          fc.boolean(),
        ),
      )
      .map(([a, b, c, d, e, flags]) => {
        const values = [a, b, c, d, e];
        return WEBSITE_PRICE_CATEGORIES.map<WebsitePriceComponent>(
          (category, idx) => ({
            category,
            unitPrice: values[idx],
            showInPdf: flags[idx],
          }),
        );
      });

    fc.assert(
      fc.property(componentsArb, (components) => {
        const base = componentUnitPrice(components);
        const flipped = componentUnitPrice(
          components.map((c) => ({ ...c, showInPdf: !c.showInPdf })),
        );
        const reversed = componentUnitPrice([...components].reverse());
        expect(flipped).toBe(base);
        expect(reversed).toBe(base);
        const nonNull = components.filter((c) => c.unitPrice !== null);
        if (!nonNull.length) {
          expect(base).toBeNull();
        } else {
          const sumCents = nonNull.reduce(
            (acc, c) => acc + BigInt(toCents(Number(c.unitPrice!))),
            0n,
          );
          expect(base).toBe(
            `${sumCents / 100n}.${String(sumCents % 100n).padStart(2, '0')}`,
          );
        }
      }),
      { numRuns: 150 },
    );
  });

  it('bounds nightlyPackage rounding error to floor(pax / 2) cents and preserves exact group totals', () => {
    const stayArb = fc.record({
      rate: amountStrArb,
      rooms: fc.integer({ min: 1, max: 20 }),
    });

    fc.assert(
      fc.property(
        fc.array(stayArb, { minLength: 1, maxLength: 10 }),
        fc.option(amountStrArb, { nil: null }),
        fc.integer({ min: 1, max: 50 }),
        (stays, otherPerPerson, pax) => {
          const days = stays.map(
            (stay, idx) =>
              ({
                id: `d-${idx}`,
                dayNumber: idx + 1,
                overnightCityId: 'city-1',
                items: [],
                legs: [],
                meals: [],
                services: [],
                guideLanguage: '',
                hotels: [
                  {
                    id: `h-${idx}`,
                    tier: 'A',
                    nightlySelected: true,
                    nightlyRate: stay.rate,
                    nightlyRooms: stay.rooms,
                  },
                ],
              }) as unknown as WebsiteDay,
          );
          const acc = nightlyAccommodation(days);
          expect(acc.missingDays).toEqual([]);
          expect(acc.total).not.toBeNull();
          const expectedTotal = stays.reduce(
            (sum, s) => sum + nightlyRoomTotal(s.rate, s.rooms)!,
            0n,
          );
          expect(acc.total).toBe(expectedTotal);

          const pkg = nightlyPackage(acc, otherPerPerson, pax);
          expect(pkg.overflow).toBe(false);
          expect(pkg.unitPrice).not.toBeNull();
          expect(pkg.totalPrice).not.toBeNull();

          const unitCents = BigInt(toCents(Number(pkg.unitPrice!)));
          const totalCents = BigInt(toCents(Number(pkg.totalPrice!)));
          const diff =
            unitCents * BigInt(pax) >= totalCents
              ? unitCents * BigInt(pax) - totalCents
              : totalCents - unitCents * BigInt(pax);
          expect(diff <= BigInt(Math.floor(pax / 2))).toBe(true);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('trims custom vehicle codes in websiteQuotationOptions without dropping non-blank entries', () => {
    const codeArb = fc
      .string({ minLength: 1, maxLength: 12 })
      .filter((s) => s.trim().length > 0)
      .map((s) => s.trim());

    fc.assert(
      fc.property(
        fc.array(codeArb, { minLength: 1, maxLength: 8 }),
        (codes) => {
          const days = [
            {
              id: 'd1',
              dayNumber: 1,
              overnightCityId: null,
              items: [],
              hotels: [],
              meals: [],
              services: [],
              guideLanguage: '',
              legs: codes.map((code, idx) => ({
                id: `leg-${idx}`,
                mode: 'private_vehicle',
                vehicleType: `  ${code}  `,
              })),
            } as unknown as WebsiteDay,
          ];
          const options = websiteQuotationOptions(days);
          expect(options.vehicleTypes).toEqual([...new Set(codes)]);
        },
      ),
      { numRuns: 100 },
    );
  });
});

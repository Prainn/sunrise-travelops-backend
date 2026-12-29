import type { InquiryRemindersService } from '../src/inquiries/inquiry-reminders.service';
import { FeishuService } from '../src/feishu/feishu.service';
import { AccountLinksService } from '../src/users/account-links.service';
import { MenuPermissionsService } from '../src/roles/menu-permissions.service';
import { allowedMenuKeys } from '../src/roles/menu-definitions';
import { NestFactory } from '@nestjs/core';
import { ValidationPipe } from '@nestjs/common';
import { ApiExceptionFilter } from '../src/common/filters/api-exception.filter';
import { createValidationException } from '../src/common/validation/validation-exception.factory';
/** Explicitly targets the disposable PostgreSQL container on localhost:55439. */
import 'reflect-metadata';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DataSource } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import * as argon2 from 'argon2';
import { UserEntity } from '../src/users/user.entity';
import { UserIdentityEntity } from '../src/users/user-identity.entity';
import { RoleEntity } from '../src/roles/role.entity';
import { AuthService } from '../src/auth/auth.service';
import { UserLoginRecordEntity } from '../src/auth/user-login-record.entity';
import { UserManagementService } from '../src/users/user-management.service';
import { InquiriesService } from '../src/inquiries/inquiries.service';
import { calculateItineraryQuote } from '../src/inquiries/quote-pricing';
import { ItineraryValidation } from '../src/inquiries/itinerary-validation';
import { InquiryQuery } from '../src/inquiries/inquiry.dto';
import {
  type FieldChange,
  ItineraryEntity,
  PdfData,
} from '../src/inquiries/inquiry.entity';
import {
  contextualChanges,
  diffChanges,
  moneyResponse,
} from '../src/inquiries/changes';
import { loadItineraryData } from '../src/inquiries/structured-itinerary';
import { AgenciesService } from '../src/resources/agencies/agencies.service';
import {
  AgencyEntity,
  AgencyContactEntity,
} from '../src/resources/agencies/agency.entity';
import { ResourceValidationService } from '../src/resources/common/resource-validation.service';
import { BusinessDictionaryTypeEntity } from '../src/system/business-dictionaries/business-dictionary-type.entity';
import { BusinessDictionaryItemEntity } from '../src/system/business-dictionaries/business-dictionary-item.entity';
import { CityEntity } from '../src/resources/cities/city.entity';
import { CitiesService } from '../src/resources/cities/cities.service';
import { AuthenticatedUser } from '../src/auth/auth.types';
import type { Request } from 'express';
const connection = {
  type: 'postgres' as const,
  host: '127.0.0.1',
  port: 55439,
  username: 'postgres',
  password: 'isolated-test-only',
};
function checkAuditChanges() {
  const before = {
    dailyPlans: [
      {
        id: 'day-1',
        dayNumber: 1,
        items: [
          { id: 'meal-1', resourceName: '原餐厅', unitCost: 10, quantity: 1 },
          {
            id: 'meal-removed',
            resourceName: '删除餐厅',
            unitCost: 8,
            quantity: 1,
          },
        ],
      },
      { id: 'day-removed', dayNumber: 2, items: [] },
    ],
    hotelPlans: [
      { tier: 'hotel-tier', hotels: [{ destination: '昆明', unitCost: 100 }] },
    ],
    vehiclePlans: [{ tier: 'standard', totalPrice: 1000 }],
    guidePlans: [{ destination: '昆明', dailyPrice: 200 }],
    quote: {
      options: [
        {
          id: 'option-1',
          hotelTier: 'hotel-tier',
          vehicleTier: 'standard',
          paxPrices: [{ pax: 10, adultUnitPrice: 500 }],
        },
        {
          id: 'option-removed',
          hotelTier: 'old-tier',
          vehicleTier: 'vip',
          paxPrices: [],
        },
      ],
    },
    childRate: 70,
  };
  const after = structuredClone(before);
  after.dailyPlans.pop();
  after.dailyPlans[0].items.pop();
  Object.assign(after.dailyPlans[0].items[0], {
    resourceName: '新餐厅',
    unitCost: 12.5,
    quantity: 2,
  });
  after.hotelPlans[0].hotels[0].unitCost = 110;
  after.vehiclePlans[0].totalPrice = 1100;
  after.guidePlans[0].dailyPrice = 220;
  after.quote.options.pop();
  after.quote.options[0].paxPrices[0].adultUnitPrice = 600;
  after.childRate = 65;
  const changes = contextualChanges(before, after);
  const change = (path: string) => {
    const found = changes.find((item) => item.path === path);
    assert.ok(found, path);
    return found;
  };
  const pricePath = 'dailyPlans[day-1].items[meal-1].unitCost';
  assert.deepEqual(change(pricePath).context, { dayNumber: 1, name: '新餐厅' });
  assert.deepEqual(change('dailyPlans[day-removed]').context, { dayNumber: 2 });
  // A removed item in a retained day did not use its old name as context.
  assert.deepEqual(change('dailyPlans[day-1].items[meal-removed]').context, {
    dayNumber: 1,
  });
  assert.deepEqual(
    change('hotelPlans[hotel-tier].hotels[昆明].unitCost').context,
    { destination: '昆明', hotelTier: 'hotel-tier' },
  );
  assert.deepEqual(change('vehiclePlans[standard].totalPrice').context, {
    vehicleTier: 'standard',
  });
  assert.deepEqual(change('guidePlans[昆明].dailyPrice').context, {
    destination: '昆明',
  });
  assert.deepEqual(
    change('quote.options[option-1].paxPrices[10].adultUnitPrice').context,
    { hotelTier: 'hotel-tier', vehicleTier: 'standard' },
  );
  assert.deepEqual(change('quote.options[option-removed]').context, {});
  const response = moneyResponse(changes) as FieldChange[];
  assert.deepEqual(
    response.find((item) => item.path === pricePath),
    {
      ...change(pricePath),
      before: '10.00',
      after: '12.50',
    },
  );
  for (const path of ['dailyPlans[day-1].items[meal-1].quantity', 'childRate'])
    assert.deepEqual(
      response.find((item) => item.path === path),
      change(path),
    );
  assert.equal(change(pricePath).before, 10);
  assert.equal(change(pricePath).after, 12.5);
  assert.deepEqual(
    moneyResponse(diffChanges(undefined, { unitCost: 12.5, quantity: 2 })),
    [
      {
        path: '',
        kind: 'added',
        before: null,
        after: { unitCost: '12.50', quantity: 2 },
      },
    ],
  );
  assert.deepEqual(
    moneyResponse(diffChanges({ unitCost: null }, { unitCost: 0 })),
    [{ path: 'unitCost', kind: 'changed', before: null, after: '0.00' }],
  );
  assert.deepEqual(contextualChanges(before, structuredClone(before)), []);
}
async function main() {
  checkAuditChanges();
  const admin = await new DataSource({
    ...connection,
    database: 'travel_refactor_test',
  }).initialize();
  const database = `travel_refactor_check_${Date.now()}`;
  await admin.query(`CREATE DATABASE ${database}`);
  const emptyDatabase = `${database}_empty`;
  await admin.query(`CREATE DATABASE ${emptyDatabase}`);
  await admin.destroy();
  const empty = await new DataSource({
    ...connection,
    database: emptyDatabase,
    entities: [`${__dirname}/../src/**/*.entity.ts`],
    migrations: [`${__dirname}/../src/migrations/*.ts`],
    synchronize: false,
  }).initialize();
  try {
    const migrations = [...empty.migrations];
    empty.migrations.splice(
      0,
      empty.migrations.length,
      ...migrations.filter(
        (m) =>
          Number((m.name ?? m.constructor.name).slice(-13)) < 1789488200000,
      ),
    );
    await empty.runMigrations();
    assert.deepEqual(
      await empty.query("SELECT name FROM roles WHERE code='ADMIN'"),
      [{ name: '系统管理部' }],
    );
    await empty.query(`INSERT INTO resource_guide_people(code,name,library)
      VALUES ('GPR-OLD','旧导游档案','shengxu')`);
    empty.migrations.splice(0, empty.migrations.length, ...migrations);
    assert(
      (await empty.runMigrations()).some(
        ({ name }) => name === 'AddGuidePersonProfileFields1789488200000',
      ),
    );
    const oldPerson: unknown = await empty.query(`SELECT name, age, contact,
      employment_type, has_labor_contract, remark FROM resource_guide_people
      WHERE code='GPR-OLD'`);
    assert.deepEqual(oldPerson, [
      {
        name: '旧导游档案',
        age: null,
        contact: null,
        employment_type: null,
        has_labor_contract: null,
        remark: null,
      },
    ]);
    assert.deepEqual(
      await empty.query("SELECT name FROM roles WHERE code='ADMIN'"),
      [{ name: '系统管理员' }],
    );
    assert.deepEqual(
      await empty.query('SELECT name FROM departments WHERE id=1'),
      [{ name: '系统管理部' }],
    );
    assert.equal((await empty.runMigrations()).length, 0);
  } finally {
    await empty.destroy();
  }
  const db = await new DataSource({
    ...connection,
    database,
    entities: [`${__dirname}/../src/**/*.entity.ts`],
    migrations: [`${__dirname}/../src/migrations/*.ts`],
    synchronize: false,
  }).initialize();
  try {
    const all = [...db.migrations];
    db.migrations.splice(
      0,
      db.migrations.length,
      ...all.filter(
        (m) =>
          Number((m.name ?? m.constructor.name).slice(-13)) < 1789459200000,
      ),
    );
    await db.runMigrations();
    const ids = Object.fromEntries(
      [
        'root',
        'owner',
        'other',
        'agency',
        'contact',
        'hotel',
        'vehicle',
        'guide',
        'draft',
        'quoted',
        'inquiry',
        'quote',
      ].map((k) => [k, randomUUID()]),
    );
    const passwordHash = await argon2.hash('legacy-password');
    for (const [key, username, dept, role] of [
      ['root', 'mango', 1, 'ROOT'],
      ['owner', 'houyue', 3, 'COORDINATOR'],
      ['other', 'second', 3, 'COORDINATOR'],
    ] as const) {
      await db.query(
        'INSERT INTO users(id,username,nickname,password_hash,dept_id) VALUES($1,$2,$2,$3,$4)',
        [ids[key], username, passwordHash, dept],
      );
      await db.query(
        'INSERT INTO roles(code,name) VALUES($1,$1) ON CONFLICT DO NOTHING',
        [role],
      );
      await db.query(
        'INSERT INTO user_roles SELECT $1,id FROM roles WHERE code=$2',
        [ids[key], role],
      );
    }

    await db.query(
      "INSERT INTO resource_agencies(id,code,name) VALUES($1,'AGY-001','历史旅行社')",
      [ids.agency],
    );
    await db.query(
      "INSERT INTO resource_agency_contacts(id,agency_id,name,name_key) VALUES($1,$2,'联系人','联系人')",
      [ids.contact, ids.agency],
    );
    await db.query(
      "INSERT INTO resource_hotels(id,code,name,city,rating,individual_price,unit) VALUES($1,'HTL-001','历史酒店','昆明','international_five_star',900,'roomNight')",
      [ids.hotel],
    );
    await db.query(
      "INSERT INTO resource_transports(id,code,name,seats,service_level,unit) VALUES($1,'VEH-001','历史车型',50,'standard','vehicleDay')",
      [ids.vehicle],
    );
    await db.query(
      "INSERT INTO resource_guides(id,code,name,daily_price,second_language,shopping) VALUES($1,'GDE-001','历史导游',800,'en',false)",
      [ids.guide],
    );
    const inquiryData = {
      agencyId: ids.agency,
      contactId: ids.contact,
      agencyCode: 'AGY-001',
      agencyName: '历史旅行社',
      contactName: '联系人',
      email: '',
      phone: '',
      countryOrRegion: '',
      sourceChannel: 'Email',
      originalMessage: '保留原始消息\n第二行',
      internalRemark: '内部备注',
      plannedDays: 3,
      nextFollowUpAt: null,
      lostReason: '',
    };
    await db.query(
      "INSERT INTO inquiries(id,code,owner_id,owner,status,creator,data) VALUES($1,'INQ-20260901-01',$2,'侯悦','quoted','houyue',$3)",
      [ids.inquiry, ids.owner, inquiryData],
    );
    const plan = {
      title: '历史方案',
      startDate: '2026-09-14',
      adults: 8,
      childrenCount: 2,
      leaderCount: 1,
      destinations: ['昆明'],
      dailyPlans: [0, 1, 2].map((n) => ({
        id: `day-${n}`,
        dayNumber: n + 1,
        date: `2026-09-${14 + n}`,
        departure: '机场',
        destination: '昆明',
        overnightDestination: n === 2 ? '' : '昆明',
        meals: { breakfast: n > 0, lunch: true, dinner: false },
        transport: 'bus',
        description: '原有日程',
        items: [
          {
            id: `meal-${n}`,
            type: 'restaurant',
            resourceId: null,
            resourceName: '历史自定义餐厅',
            priceName: '',
            quantity: 11,
            unit: 'personMeal',
            unitCost: 85.12,
            totalCost: 936.32,
            remark: '内部餐食备注',
            mealSlot: 'lunch',
          },
        ],
      })),
      hotelPlans: [
        {
          tier: 'international_five_star',
          hotels: [
            {
              destination: '昆明',
              hotelId: ids.hotel,
              hotelName: '历史名称酒店',
              rating: 'international_five_star',
              breakfast: '早餐',
              unit: 'roomNight',
              unitCost: 555.55,
            },
          ],
        },
      ],
      vehiclePlans: [
        {
          tier: 'standard',
          totalPrice: 1234.56,
          arrangements: [
            {
              id: 'range-a',
              startDate: '2026-09-14',
              endDate: '2026-09-14',
              totalPrice: 234.56,
              vehicles: [
                {
                  vehicleId: ids.vehicle,
                  vehicleName: '历史车辆名称',
                  seats: 40,
                  quantity: 1,
                },
              ],
            },
            {
              id: 'range-b',
              startDate: '2026-09-16',
              endDate: '2026-09-16',
              totalPrice: null,
              vehicles: [
                {
                  vehicleId: ids.vehicle,
                  vehicleName: '历史车辆名称',
                  seats: 40,
                  quantity: 1,
                },
              ],
            },
          ],
        },
      ],
      guidePlans: [
        {
          destination: '昆明',
          guideId: ids.guide,
          guideName: '历史导游名称',
          secondLanguage: 'en',
          shopping: false,
          dailyPrice: 333.33,
          serviceDays: 3,
        },
      ],
      quote: {
        customerNotes: '',
        holidayRestrictions: '',
        hotelReplacementTerms: '如所列酒店满房，将调整为同级酒店。',
        chineseTip: 200,
        englishTip: null,
        otherExpenses: 500,
        options: [
          {
            id: 'option-old',
            hotelTier: 'international_five_star',
            vehicleTier: 'standard',
            adultUnitPrice: 2000,
            leaderFocEnabled: false,
          },
        ],
        transportFees: [
          {
            id: 'fee-old',
            type: 'flight',
            departureCity: '昆明',
            arrivalCity: '上海',
            cabin: 'economy',
            unitPrice: 123.45,
          },
        ],
      },
    };
    for (const key of ['draft', 'quoted'])
      await db.query(
        'INSERT INTO itineraries(id,inquiry_id,code,status,creator,data) VALUES($1,$2,$3,$4,$5,$6)',
        [
          ids[key],
          ids.inquiry,
          `ITI-20260901-0${key === 'draft' ? 1 : 2}`,
          key === 'draft' ? 'draft' : 'quoted',
          'houyue',
          plan,
        ],
      );
    const snapshot = {
      inquiry: {
        ...inquiryData,
        id: ids.inquiry,
        code: 'INQ-20260901-01',
        ownerId: ids.owner,
        owner: '侯悦',
        status: 'quoted',
        creator: 'houyue',
        createdAt: '2026-09-01T00:00:00Z',
        updatedAt: '2026-09-01T00:00:00Z',
        version: 1,
      },
      itinerary: {
        ...plan,
        id: ids.quoted,
        inquiryId: ids.inquiry,
        code: 'ITI-20260901-02',
        status: 'quoted',
        creator: 'houyue',
        version: 1,
        createdAt: '2026-09-01T00:00:00Z',
        updatedAt: '2026-09-01T00:00:00Z',
        endDate: '2026-09-16',
        days: 3,
        quoteGeneratedAt: '2026-09-01T00:00:00Z',
      },
      inquiryVersion: 1,
      generatedAt: '2026-09-01T00:00:00Z',
      quoteCode: 'ITI-20260901-02-V1',
      quoteVersion: 1,
      // Frozen pre-PAX calculation: migration fixtures must not use current pricing.
      calculation: {
        hotelGuestCount: 11,
        hotelRoomCount: 6,
        dailyResourceCost: 2808.96,
        guideCost: 999.99,
        options: [
          {
            optionId: 'option-old',
            hotelTier: 'international_five_star',
            vehicleTier: 'standard',
            hotelCost: 6666.6,
            vehicleCost: 1234.56,
            commonGroupCost: 5043.51,
            baseGroupCost: 11710.11,
            baseCostPerPerson: 1245.76,
            singleSupplementUnitCost: 555.55,
            adultUnitPrice: 2000,
            childUnitPrice: 1400,
            totalPrice: 18800,
            profit: 7089.89,
            actualMarginRate: 37.71,
            lines: [
              {
                type: 'adult',
                quantity: 8,
                unitPrice: 2000,
                totalPrice: 16000,
              },
              { type: 'child', quantity: 2, unitPrice: 1400, totalPrice: 2800 },
            ],
          },
        ],
      },
      // Pre-diamond snapshots stored text hotel tiers; PdfData only models later numeric tiers.
    } as unknown as PdfData;
    snapshot.calculation.options[0].profit = -12.34;
    await db.query(
      'INSERT INTO itinerary_quotes(id,itinerary_id,source_version,created_by,snapshot) VALUES($1,$2,1,$3,$4)',
      [ids.quote, ids.quoted, ids.owner, snapshot],
    );
    db.migrations.splice(0, db.migrations.length, ...all);
    await db.query(
      'UPDATE itineraries SET data=data || \'{"unmappedLegacyField":1}\'::jsonb WHERE id=$1',
      [ids.draft],
    );
    await assert.rejects(
      db.runMigrations(),
      /Unmapped fields.*unmappedLegacyField/,
    );
    assert.equal(
      (
        await db.query<Array<{ n: number }>>(
          "SELECT count(*)::int n FROM information_schema.columns WHERE table_name='itineraries' AND column_name='data'",
        )
      )[0].n,
      1,
    );
    await db.query(
      "UPDATE itineraries SET data=data-'unmappedLegacyField' WHERE id=$1",
      [ids.draft],
    );
    db.migrations.splice(
      0,
      db.migrations.length,
      ...all.filter(
        (m) =>
          Number((m.name ?? m.constructor.name).slice(-13)) < 1790006500000,
      ),
    );
    await db.runMigrations();
    await db.query(
      'UPDATE itinerary_quote_options SET staff_room_total=1040 WHERE itinerary_id=$1',
      [ids.draft],
    );
    db.migrations.splice(
      0,
      db.migrations.length,
      ...all.filter(
        (m) =>
          Number((m.name ?? m.constructor.name).slice(-13)) < 1790006600000,
      ),
    );
    await db.runMigrations();
    await db.query(
      `INSERT INTO itinerary_quote_options(itinerary_id,position,id,hotel_tier,vehicle_tier,guide_service_total,staff_room_total)
      SELECT itinerary_id,1,'option-vip',hotel_tier,'vip',guide_service_total+1,staff_room_total
      FROM itinerary_quote_options WHERE itinerary_id=$1`,
      [ids.draft],
    );
    // Legacy quote/vehicle storage is retired in a later phase below.
    const beforeRetirement = all.filter(
      (m) => Number((m.name ?? m.constructor.name).slice(-13)) < 1796256005000,
    );
    db.migrations.splice(0, db.migrations.length, ...beforeRetirement);
    await assert.rejects(db.runMigrations(), /Conflicting shared staff costs/);
    await db.query(
      `UPDATE itinerary_quote_options SET guide_service_total=1499.99 WHERE itinerary_id=$1`,
      [ids.draft],
    );
    // Missing city cost on one option is zero, not an implicit copy of the other.
    await assert.rejects(db.runMigrations(), /Conflicting shared staff costs/);
    await db.query(
      `INSERT INTO itinerary_staff_room_costs(itinerary_id,option_id,position,destination,total)
      SELECT itinerary_id,'option-vip',position,destination,total FROM itinerary_staff_room_costs
      WHERE itinerary_id=$1 AND option_id='option-old'`,
      [ids.draft],
    );
    assert(
      (await db.runMigrations()).some(
        ({ name }) => name === 'ShareItineraryStaffCosts1790006600000',
      ),
    );
    assert.deepEqual(
      await db.query("SELECT name FROM roles WHERE code='ADMIN'"),
      [{ name: '系统管理员' }],
    );
    // Leave the representative plan with its original hotel/vehicle combination.
    await db.query(
      `DELETE FROM itinerary_quote_options WHERE itinerary_id=$1 AND id='option-vip'`,
      [ids.draft],
    );
    assert.equal((await db.runMigrations()).length, 0);
    const migrated = await loadItineraryData(
      db.manager,
      await db.manager.findOneByOrFail(ItineraryEntity, { id: ids.draft }),
    );
    // Keep the migrated legacy snapshot for migration assertions. New saves must
    // submit one use per person and distinct custom restaurant names.
    const editablePlan = structuredClone(migrated.data);
    editablePlan.paxTiers = [10];
    const hotel = editablePlan.hotelPlans[0].hotels[0];
    editablePlan.hotelPlans[0].hotels = editablePlan.dailyPlans
      .filter((day) => day.overnightDestination)
      .map((day) => ({ ...hotel, dayId: day.id }));
    for (const vehicle of editablePlan.vehiclePlans) {
      vehicle.quotationMode = 'itinerary';
      vehicle.totalPrice = null;
      vehicle.paxPrices = [
        { pax: 10, totalPrice: 1234.56, pricingMode: 'manual' },
      ];
      for (const range of vehicle.arrangements) {
        range.paxPrices = [
          {
            pax: 10,
            totalPrice: range.totalPrice ?? 1000,
            vehicles: [
              {
                vehicleId: ids.vehicle,
                vehicleName: '历史车型',
                seats: 50,
                quantity: 1,
              },
            ],
          },
        ];
        range.totalPrice = null;
        range.vehicles = [];
      }
    }
    for (const option of editablePlan.quote.options)
      option.paxPrices = [{ pax: 10, adultUnitPrice: 2000 }];
    editablePlan.dailyPlans.forEach((day, index) => {
      day.items.forEach((item) => {
        item.quantity = 1;
        item.totalCost = item.unitCost;
        if (!item.resourceId) {
          item.resourceName = `历史自定义餐厅-${index + 1}`;
          item.adjustmentReason = '历史自定义餐';
        }
      });
    });
    const pricingPlan = structuredClone(migrated.data);
    pricingPlan.paxTiers = [10, 20];
    pricingPlan.guidePlans[0].dailyPrice = 1000;
    pricingPlan.guidePlans[0].serviceDays = 1;
    pricingPlan.quote.staffRoomCosts = [{ destination: '昆明', total: 400 }];
    pricingPlan.quote.paxOtherCosts = [
      {
        pax: 10,
        guideOtherCost: 2000,
        guideOtherReason: '导游其它费用',
        staffRoomOtherCost: 1000,
        staffRoomOtherReason: '司陪房其它费用',
      },
      {
        pax: 20,
        guideOtherCost: null,
        guideOtherReason: '',
        staffRoomOtherCost: null,
        staffRoomOtherReason: '',
      },
    ];
    pricingPlan.quote.options[0].paxPrices = [];
    pricingPlan.quote.options.push({
      ...pricingPlan.quote.options[0],
      id: 'vip',
      vehicleTier: 'vip',
    });
    const paxVehiclePlan = (
      tier: 'standard' | 'vip',
      totalPrice: number,
    ): (typeof pricingPlan.vehiclePlans)[number] => ({
      ...pricingPlan.vehiclePlans[0],
      tier,
      quotationMode: 'itinerary',
      totalPrice: null,
      paxPrices: pricingPlan.paxTiers.map((pax) => ({
        pax,
        totalPrice,
        pricingMode: 'manual',
      })),
    });
    pricingPlan.vehiclePlans = [
      paxVehiclePlan('standard', 1234.56),
      paxVehiclePlan('vip', 2234.56),
    ];
    pricingPlan.dailyPlans.forEach((day) => {
      day.items = [];
    });
    const meal = {
      ...migrated.data.dailyPlans[0].items[0],
      unit: 'table',
      unitCost: 100.01,
      dinerCount: 3,
      quantity: 2,
    };
    pricingPlan.dailyPlans[0].items = [
      meal,
      {
        ...meal,
        id: 'attraction',
        type: 'attraction',
        unit: 'ticket',
        unitCost: 25.555,
        dinerCount: null,
      },
    ];
    const costs = calculateItineraryQuote(pricingPlan);
    assert.equal(costs.mealCost, 66.68);
    assert.equal(costs.attractionCost, 51.12);
    assert.equal(costs.dailyResourceCost, 117.8);
    assert.equal(costs.guideCost, 1000);
    assert(costs.options.every((option) => option.staffRoomTotal === 400));
    assert.deepEqual(
      costs.options.map((option) =>
        option.paxPrices.map((row) => [
          row.guideServiceUnitCost,
          row.staffRoomUnitCost,
        ]),
      ),
      [
        [
          [300, 140],
          [50, 20],
        ],
        [
          [300, 140],
          [50, 20],
        ],
      ],
    );
    assert.deepEqual(
      costs.options.map((option) =>
        option.paxPrices.map((row) => row.baseCostPerPerson),
      ),
      [
        [1236.81, 805.08],
        [1336.81, 855.08],
      ],
    );
    pricingPlan.guidePlans = [];
    pricingPlan.quote.staffRoomCosts[0].total = null;
    pricingPlan.quote.paxOtherCosts = [];
    assert(
      calculateItineraryQuote(pricingPlan).options.every((option) =>
        option.paxPrices.every(
          (row) =>
            row.guideServiceUnitCost === 0 && row.staffRoomUnitCost === 0,
        ),
      ),
    );
    assert.equal(migrated.data.hotelPlans[0].hotels[0].unitCost, 555.55);
    assert.equal(migrated.data.hotelPlans[0].hotels[0].referencePrice, null);
    assert.deepEqual(
      migrated.data.quote.staffRoomCosts.map((cost) => ({
        ...cost,
      })),
      [{ destination: '昆明', total: 1040 }],
    );
    assert.deepEqual(
      migrated.data.vehiclePlans[0].arrangements.map((a) => [
        a.id,
        a.startDate,
        a.endDate,
        a.totalPrice,
      ]),
      plan.vehiclePlans[0].arrangements.map((a) => [
        a.id,
        a.startDate,
        a.endDate,
        a.totalPrice,
      ]),
    );
    assert.deepEqual(
      (
        await db.query<Array<{ snapshot: PdfData }>>(
          'SELECT snapshot FROM itinerary_quotes WHERE id=$1',
          [ids.quote],
        )
      )[0].snapshot,
      snapshot,
    );
    assert.equal(
      (
        await db.query<Array<{ expected_profit: string }>>(
          'SELECT expected_profit FROM quote_options WHERE quote_id=$1',
          [ids.quote],
        )
      )[0].expected_profit,
      '-12.34',
    );
    assert.equal(
      (
        await db.query<Array<{ n: number }>>(
          "SELECT count(*)::int n FROM information_schema.columns WHERE table_schema='public' AND table_name IN ('inquiries','itineraries') AND column_name='data'",
        )
      )[0].n,
      0,
    );
    const frozenRanges = await db.query<
      Array<{ range_id: string; start_date: string; end_date: string }>
    >(
      'SELECT range_id,start_date,end_date FROM quote_vehicle_ranges WHERE quote_id=$1 ORDER BY position',
      [ids.quote],
    );
    assert.deepEqual(
      frozenRanges.map((r) => [r.range_id, r.start_date, r.end_date]),
      plan.vehiclePlans[0].arrangements.map((r) => [
        r.id,
        r.startDate,
        r.endDate,
      ]),
    );
    db.migrations.splice(0, db.migrations.length, ...all);
    // The retirement explicitly rejects populated legacy projections. The
    // synthetic quote has already proved the backfill. Keep its frozen snapshot.
    await assert.rejects(db.runMigrations(), /Legacy quote columns hold data/);
    await db.query('DELETE FROM quote_lines WHERE quote_id=$1', [ids.quote]);
    await db.query('DELETE FROM quote_options WHERE quote_id=$1', [ids.quote]);
    await db.query(
      'UPDATE itinerary_quotes SET hotel_guest_count=NULL,hotel_room_count=NULL WHERE id=$1',
      [ids.quote],
    );
    assert.equal(
      (await db.runMigrations()).length,
      all.length - beforeRetirement.length,
    );
    assert.equal((await db.runMigrations()).length, 0);
    const auth = new AuthService(
      db.getRepository(UserEntity),
      new JwtService(),
      new ConfigService({
        JWT_SECRET: 'isolated-access-signing-key',
        REFRESH_TOKEN_SECRET: 'isolated-refresh-signing-key',
        JWT_EXPIRES_IN: '15m',
        REFRESH_TOKEN_EXPIRES_IN: '7d',
      }),
      db.getRepository(UserLoginRecordEntity),
      new MenuPermissionsService(db),
      new AccountLinksService(db),
    );
    const current = async (
      id: string,
      scope: 'headquarters' | 'shengxu' | 'linxi' | 'website',
    ) => {
      const identity = await db.manager.findOneOrFail(UserIdentityEntity, {
        where: { userId: id, scope },
        relations: { roles: true },
      });
      // getCurrentUser requires a live account session.
      const sessionId = randomUUID();
      await db.query(
        `INSERT INTO auth_account_sessions(id,user_id,identity_id,version,refresh_token_hash,expires_at)
         VALUES($1,$2,$3,1,'isolated-test',now()+interval '1 day')`,
        [sessionId, id, identity.id],
      );
      return auth.getCurrentUser(
        id,
        identity.id,
        scope,
        allowedMenuKeys(
          scope,
          identity.roles.filter((r) => r.isEnabled).map((r) => r.code),
        ),
        sessionId,
        1,
      );
    };
    const root = await current(ids.root, 'headquarters');
    const owner = await current(ids.owner, 'shengxu');
    const other = await current(ids.other, 'shengxu');
    const management = new UserManagementService(
      db.getRepository(UserEntity),
      db.getRepository(RoleEntity),
      db,
      new FeishuService(new ConfigService({})),
    );
    const role = async (code: string) =>
      (await db.manager.findOneByOrFail(RoleEntity, { code })).id;
    const [{ id: businessGroupId }] = await db.query<{ id: string }[]>(
      'SELECT id FROM business_groups ORDER BY name LIMIT 1',
    );
    let nextCode = 0;
    const createUser = async (
      username: string,
      scope: 'headquarters' | 'shengxu' | 'linxi' | 'website',
      deptId: number,
      code: string,
    ) =>
      management.create(
        {
          username,
          password: 'other-password',
          nickname: username,
          englishName: username,
          tourCode: 'T' + ++nextCode,
          avatar: '',
          gender: 0,
          mobile: '',
          email: '',
          status: 1,
          identities: [
            {
              scope,
              deptId,
              roleIds: [await role(code)],
              ...(scope === 'linxi' ? { businessGroupId } : {}),
            },
          ],
        },
        root,
      );
    const lx = await createUser('houyue', 'linxi', 5, 'COORDINATOR');
    await assert.rejects(createUser('houyue', 'linxi', 5, 'COORDINATOR'), {
      code: '23505',
    });
    const manager = await createUser(
      'manager',
      'shengxu',
      3,
      'BUSINESS_MANAGER',
    );
    const adminUser = await createUser('sysadmin', 'headquarters', 1, 'ADMIN');
    const mixedUser = await createUser('mixed', 'headquarters', 4, 'ADMIN');
    const multipleIdentities = {
      englishName: 'Multi',
      tourCode: 'MU',
      nickname: '多部门账号',
      avatar: '',
      gender: 0,
      mobile: '',
      email: '',
      status: 1,
      identities: [
        {
          scope: 'headquarters' as const,
          deptId: 4,
          roleIds: [await role('ADMIN')],
        },
        {
          scope: 'linxi' as const,
          deptId: 5,
          roleIds: [await role('COORDINATOR')],
        },
      ],
    };
    await assert.rejects(
      management.create(
        {
          ...multipleIdentities,
          username: 'invalid_mixed',
          password: 'other-password',
        },
        root,
      ),
      /一个账号只能有一个业务范围和部门/,
    );
    await assert.rejects(
      management.update(mixedUser.id, multipleIdentities, root),
      /一个账号只能有一个业务范围和部门/,
    );
    assert.equal(
      (await management.getFormData(mixedUser.id, root)).identities.length,
      1,
    );
    // Historical mixed identities remain readable; seed that legacy state directly.
    await db.manager.save(
      UserIdentityEntity,
      db.manager.create(UserIdentityEntity, {
        userId: mixedUser.id,
        username: 'mixed',
        scope: 'linxi',
        deptId: 5,
        roles: [
          await db.manager.findOneByOrFail(RoleEntity, { code: 'COORDINATOR' }),
        ],
      }),
    );
    const system = await current(adminUser.id, 'headquarters');
    const headquartersIdentity = await current(mixedUser.id, 'headquarters');
    assert(!headquartersIdentity.permissions.includes('inquiry:update'));
    assert(
      (await current(mixedUser.id, 'linxi')).permissions.includes(
        'inquiry:update',
      ),
    );
    await assert.rejects(
      auth.login(
        'houyue',
        'legacy-password',
        { ip: '', userAgent: '' },
        'linxi',
      ),
    );
    const tokens = await auth.login(
      'houyue',
      'other-password',
      { ip: '', userAgent: '' },
      'linxi',
    );
    const renewed = await auth.refresh(tokens.refreshToken);
    const decoded = new JwtService().decode<{ scope: string; sub: string }>(
      renewed.accessToken,
    );
    assert.equal(decoded.scope, 'linxi');
    assert.equal(decoded.sub, lx.id);
    const validation = new ItineraryValidation();
    const resourceValidation = new ResourceValidationService(
      db.getRepository(BusinessDictionaryTypeEntity),
      db.getRepository(BusinessDictionaryItemEntity),
      db.getRepository(CityEntity),
    );
    const agencies = new AgenciesService(
      db.getRepository(AgencyEntity),
      db.getRepository(AgencyContactEntity),
      db,
      resourceValidation,
    );
    const service = new InquiriesService(
      db,
      validation,
      agencies,
      {} as InquiryRemindersService,
    );
    const actor = async (user: AuthenticatedUser) =>
      service.actor(user, { ip: '127.0.0.1' } as Request);
    const a = await actor(owner),
      b = await actor(other),
      sys = await actor(system),
      head = await actor(await current(manager.id, 'shengxu'));
    assert.equal((await service.list(new InquiryQuery(), b)).total, 0);
    await assert.rejects(service.detail(ids.inquiry, b));
    await assert.rejects(
      service.detail(ids.inquiry, await actor(await current(lx.id, 'linxi'))),
    );
    assert.equal((await service.list(new InquiryQuery(), sys)).total, 1);
    await assert.rejects(
      service.copy(ids.draft, { version: 1, title: 'blocked' }, sys),
    );
    await assert.rejects(
      service.saveItinerary(ids.draft, { ...migrated.data, version: 1 }, sys),
    );
    await assert.rejects(
      service.confirmPdf(ids.quoted, { version: 1, inquiryVersion: 1 }, sys),
    );
    const exported = await service.pdfData(ids.quoted, sys);
    assert.equal(exported.inquiry.code, snapshot.inquiry.code);
    assert.equal(exported.itinerary.id, snapshot.itinerary.id);
    assert.equal(exported.exportLanguage, 'zh');
    assert(!('profit' in exported.calculation.options[0]));
    assert(!('internalRemark' in exported.inquiry));
    assert.deepEqual(
      (
        await db.query<{ snapshot: unknown }[]>(
          'SELECT snapshot FROM itinerary_quotes WHERE id=$1',
          [ids.quote],
        )
      )[0].snapshot,
      snapshot,
    );
    await assert.rejects(management.getFormData(ids.root, system));
    await assert.rejects(
      management.resetPassword(ids.root, 'bad-password', system),
    );
    assert.deepEqual(await management.inquiryImpact(ids.owner, head), {
      total: 1,
      unfinished: 1,
    });
    const userForm = await management.getFormData(ids.owner, head);
    await assert.rejects(
      management.update(
        ids.owner,
        {
          ...userForm,
          tourCode: userForm.tourCode ?? 'HY',
          identities: userForm.identities.map((i) => ({
            ...i,
            coordinatorDuty: null,
            deptId: i.deptId!,
          })),
          status: 0,
        },
        head,
      ),
    );
    const beforeHistory = (
      await db.query<Array<{ n: number }>>(
        'SELECT count(*)::int n FROM itinerary_price_adjustments',
      )
    )[0].n;
    const changed = structuredClone(editablePlan);
    changed.dailyPlans[0].items[0].unitCost = 90;
    changed.dailyPlans[0].items[0].adjustmentReason = '';
    await assert.rejects(
      service.saveItinerary(ids.draft, { ...changed, version: 1 }, a),
    );
    assert.equal(
      (
        await db.query<Array<{ n: number }>>(
          'SELECT count(*)::int n FROM itinerary_price_adjustments',
        )
      )[0].n,
      beforeHistory,
    );
    changed.dailyPlans[0].items[0].adjustmentReason = '供应商调价';
    await db.query(
      "ALTER TABLE inquiry_logs ADD CONSTRAINT reject_saved_log CHECK(action<>'itinerary_saved') NOT VALID",
    );
    await assert.rejects(
      service.saveItinerary(ids.draft, { ...changed, version: 1 }, a),
      { code: '23514' },
    );
    assert.equal(
      (
        await db.query<Array<{ n: number }>>(
          'SELECT count(*)::int n FROM itinerary_price_adjustments',
        )
      )[0].n,
      beforeHistory,
    );
    assert.equal((await service.itinerary(ids.draft, a)).version, 1);
    assert.equal(
      (await service.itinerary(ids.draft, a)).dailyPlans[0].items[0].unitCost,
      85.12,
    );
    await db.query('ALTER TABLE inquiry_logs DROP CONSTRAINT reject_saved_log');
    let saved = await service.saveItinerary(
      ids.draft,
      { ...changed, version: 1 },
      a,
    );
    assert.equal(saved.dailyPlans[0].items[0].unitCost, 90);
    const [savedLog] = await db.query<Array<{ changes: FieldChange[] }>>(
      "SELECT changes FROM inquiry_logs WHERE target_id=$1 AND action='itinerary_saved' ORDER BY occurred_at DESC,id DESC LIMIT 1",
      [ids.draft],
    );
    const savedPriceChange = savedLog.changes.find((change) =>
      change.path.endsWith('.unitCost'),
    );
    assert.ok(savedPriceChange);
    assert.equal(savedPriceChange.before, 85.12);
    assert.equal(savedPriceChange.after, 90);
    assert.deepEqual(savedPriceChange.context, {
      dayNumber: 1,
      name: saved.dailyPlans[0].items[0].resourceName,
    });
    assert.equal(saved.hotelPlans[0].hotels[0].unitCost, 555.55);
    assert.equal(
      (
        await db.query<Array<{ total: string }>>(
          'SELECT total FROM itinerary_shared_staff_room_costs WHERE itinerary_id=$1',
          [ids.draft],
        )
      )[0].total,
      '1040',
    );
    assert.equal(
      (await service.priceAdjustments(ids.draft, a)).length,
      beforeHistory + 1,
    );
    const priorVersion = saved.version;
    const second = structuredClone(saved);
    second.dailyPlans[0].description = '同一账号再次保存明细';
    saved = await service.saveItinerary(
      ids.draft,
      { ...second, version: priorVersion },
      a,
    );
    assert.equal(saved.version, priorVersion + 1);
    await assert.rejects(
      service.saveItinerary(ids.draft, { ...second, version: priorVersion }, a),
      { code: 'ITINERARY_VERSION_CONFLICT' },
    );
    assert.equal(
      (await service.priceAdjustments(ids.draft, a)).length,
      beforeHistory + 1,
    );
    const copy = await service.copy(
      ids.draft,
      { version: saved.version, title: '复制' },
      a,
    );
    assert.equal(copy.hotelPlans[0].hotels[0].referencePrice, null);
    assert.equal(copy.dailyPlans[0].items[0].adjustmentReason, '供应商调价');
    const frozen = await service.confirmPdf(
      ids.draft,
      {
        version: saved.version,
        inquiryVersion: (await service.detail(ids.inquiry, a)).version,
      },
      a,
    );
    assert(!('unitCost' in frozen.itinerary.dailyPlans[0].items[0]));
    assert.equal(
      (
        await db.query<{ snapshot: PdfData }[]>(
          'SELECT snapshot FROM itinerary_quotes WHERE itinerary_id=$1',
          [ids.draft],
        )
      )[0].snapshot.itinerary.dailyPlans[0].items[0].unitCost,
      90,
    );
    assert.equal(
      (
        await db.query<Array<{ n: number }>>(
          'SELECT count(*)::int n FROM quote_options WHERE quote_id IN (SELECT id FROM itinerary_quotes WHERE itinerary_id=$1)',
          [ids.draft],
        )
      )[0].n,
      1,
    );
    const transferred = await service.transfer(
      ids.inquiry,
      {
        version: (await service.detail(ids.inquiry, a)).version,
        ownerId: ids.other,
        reason: '人员交接',
      },
      head,
    );
    await assert.rejects(service.itinerary(ids.quoted, a));
    assert.equal((await service.itinerary(ids.quoted, b)).id, ids.quoted);
    await management.update(
      ids.owner,
      {
        ...userForm,
        tourCode: userForm.tourCode ?? 'HY',
        identities: userForm.identities.map((i) => ({
          ...i,
          coordinatorDuty: null,
          deptId: i.deptId!,
        })),
        status: 0,
      },
      head,
    );
    assert.equal((await service.transfers(ids.inquiry, b)).length, 1);
    assert.equal(transferred.businessUnit, 'shengxu');
    const cities = new CitiesService(db.getRepository(CityEntity), db);
    const lxActor = await current(lx.id, 'linxi');
    await assert.rejects(
      cities.create(
        { name: '昆明', province: '云南', status: 'enabled' as never },
        root.id,
      ),
    );
    const publicCities = await cities.options();
    assert(publicCities.some((city) => city.name === '昆明'));
    assert(
      publicCities.every(
        (city) =>
          Object.keys(city).sort().join(',') ===
          'englishName,id,name,province,status',
      ),
    );
    await assert.rejects(
      validation.normalize(db.manager, editablePlan, undefined, 3),
    );
    for (const day of editablePlan.dailyPlans)
      for (const item of day.items)
        if (!item.resourceId) item.adjustmentReason = '历史自定义餐';
    const normalized = await validation.normalize(
      db.manager,
      {
        ...editablePlan,
        hotelPlans: [
          {
            ...migrated.data.hotelPlans[0],
            hotels: [
              {
                ...editablePlan.hotelPlans[0].hotels[0],
                unitCost: 900,
                referenceBasis: 'hotel_individual',
              },
            ],
          },
        ],
        guidePlans: [],
        vehiclePlans: [],
        dailyPlans: editablePlan.dailyPlans,
      },
      undefined,
      3,
    );
    assert.equal(normalized.hotelPlans[0].hotels[0].referencePrice, 900);
    const priceChange = structuredClone(normalized);
    priceChange.hotelPlans[0].hotels[0].unitCost = 950;
    priceChange.hotelPlans[0].hotels[0].referencePrice = 950;
    await assert.rejects(
      validation.normalize(db.manager, priceChange, normalized, 3),
    );
    priceChange.hotelPlans[0].hotels[0].adjustmentReason = '旺季价格';
    const adjusted = await validation.normalize(
      db.manager,
      priceChange,
      normalized,
      3,
    );
    assert.equal(adjusted.hotelPlans[0].hotels[0].referencePrice, 900);
    priceChange.hotelPlans[0].hotels[0].unitCost = 900;
    priceChange.hotelPlans[0].hotels[0].adjustmentReason = '';
    await assert.rejects(
      validation.normalize(db.manager, priceChange, adjusted, 3),
    );
    priceChange.hotelPlans[0].hotels[0].adjustmentReason = '恢复参考价';
    assert.equal(
      (await validation.normalize(db.manager, priceChange, adjusted, 3))
        .hotelPlans[0].hotels[0].unitCost,
      900,
    );
    // Exercise both daily resource price queries and preserve their snapshots/errors.
    const restaurantId = randomUUID();
    const attractionId = randomUUID();
    await db.query(
      `INSERT INTO resource_restaurants(id,code,name,city,unit,price,diner_count,description)
       VALUES ($1,'RES-901','验证餐厅','昆明','table',100,8,'验证桌餐')`,
      [restaurantId],
    );
    await db.query(
      `INSERT INTO resource_attractions(id,code,name,area,category,unit,price,description)
       VALUES ($1,'ATT-901','验证景点','昆明','scenic','person',40,'验证门票')`,
      [attractionId],
    );
    const dailyResourcePlan = structuredClone(normalized);
    dailyResourcePlan.hotelPlans = [];
    dailyResourcePlan.vehiclePlans = [];
    dailyResourcePlan.guidePlans = [];
    for (const day of dailyResourcePlan.dailyPlans) day.items = [];
    dailyResourcePlan.dailyPlans[0].meals.lunch = true;
    for (const resource of [
      {
        type: 'restaurant' as const,
        resourceId: restaurantId,
        resourceName: '验证餐厅',
        unit: 'table',
        unitCost: 100,
        dinerCount: 8,
        totalCost: 12.5,
        table: 'resource_restaurants',
        error: 'Invalid restaurant resource',
      },
      {
        type: 'attraction' as const,
        resourceId: attractionId,
        resourceName: '验证景点',
        unit: 'person',
        unitCost: 40,
        dinerCount: null,
        totalCost: 40,
        table: 'resource_attractions',
        error: 'Invalid attraction resource',
      },
    ]) {
      const resourceInput = structuredClone(dailyResourcePlan);
      resourceInput.dailyPlans[0].items = [
        {
          ...normalized.dailyPlans[0].items[0],
          id: 'daily-resource-check',
          type: resource.type,
          resourceId: resource.resourceId,
          resourceName: '客户端资源名称',
          priceName: '客户端价格名称',
          unit: 'personMeal',
          unitCost: resource.unitCost,
          totalCost: 0,
          dinerCount: 9,
          referencePrice: 1,
          referenceBasis: 'unknown',
          adjustmentReason: '',
          mealSlot: resource.type === 'restaurant' ? 'lunch' : undefined,
        },
      ];
      const validateResource = (
        input = resourceInput,
        previous = dailyResourcePlan,
        checkReason = true,
      ) => validation.normalize(db.manager, input, previous, 3, checkReason);
      const validated = await validateResource();
      const item = validated.dailyPlans[0].items[0];
      assert.equal(item.resourceName, resource.resourceName);
      assert.equal(item.priceName, '');
      assert.equal(item.unit, resource.unit);
      assert.equal(item.dinerCount, resource.dinerCount);
      assert.equal(item.referencePrice, resource.unitCost);
      assert.equal(item.referenceBasis, 'resource_price');
      assert.equal(item.totalCost, resource.totalCost);
      const error = { code: 'ITINERARY_INVALID', message: resource.error };
      const wrongParent = structuredClone(resourceInput);
      wrongParent.dailyPlans[0].items[0].resourceId = randomUUID();
      await assert.rejects(validateResource(wrongParent), error);
      const repriced = structuredClone(resourceInput);
      assert.notEqual(repriced.dailyPlans[0].items[0].unitCost, null);
      repriced.dailyPlans[0].items[0].unitCost =
        repriced.dailyPlans[0].items[0].unitCost! + 1;
      await assert.rejects(validateResource(repriced), {
        code: 'ITINERARY_INVALID',
        message: '调整价格必须填写本次原因',
      });
      assert.equal(
        (await validateResource(repriced, dailyResourcePlan, false))
          .dailyPlans[0].items[0].unitCost,
        resource.unitCost + 1,
      );
      await db.query(
        `UPDATE ${resource.table} SET name='已改名资源', status='disabled' WHERE id=$1`,
        [resource.resourceId],
      );
      await assert.rejects(validateResource(), error);
      assert.deepEqual(
        (await validateResource(resourceInput, validated)).dailyPlans[0]
          .items[0],
        item,
      );
      await db.query(
        `UPDATE ${resource.table} SET status='enabled', deleted_at=now() WHERE id=$1`,
        [resource.resourceId],
      );
      await assert.rejects(validateResource(), error);
    }
    // Real controller/guard/interceptor integration against the same disposable database.
    Object.assign(process.env, {
      ENV_FILE: '/dev/null',
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_HOST: connection.host,
      DATABASE_PORT: String(connection.port),
      DATABASE_USER: connection.username,
      DATABASE_PASSWORD: connection.password,
      DATABASE_NAME: database,
      DATABASE_SSL: 'false',
      JWT_SECRET: 'isolated-http-access-secret-at-least-32-chars',
      REFRESH_TOKEN_SECRET: 'isolated-http-refresh-secret-at-least-32-chars',
      JWT_EXPIRES_IN: '15m',
      REFRESH_TOKEN_EXPIRES_IN: '7d',
      WHATSAPP_RESOLVER_TOKEN: 'isolated-http-resolver-token-at-least-32-chars',
      CORS_ORIGIN: 'http://127.0.0.1',
      TRUST_PROXY: 'false',
    });
    const { AppModule } = await import('../src/app.module');
    const app = await NestFactory.create(AppModule, { logger: false });
    app.setGlobalPrefix('api');
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
        exceptionFactory: createValidationException,
      }),
    );
    app.useGlobalFilters(new ApiExceptionFilter());
    await app.listen(0, '127.0.0.1');
    try {
      const endpoint = await app.getUrl();
      const request = async (
        method: string,
        path: string,
        user: AuthenticatedUser,
        body?: unknown,
      ) => {
        const access = await new JwtService().signAsync(
          {
            sub: user.id,
            sid: user.sessionId,
            sv: user.sessionVersion,
            identityId: user.identityId,
            scope: user.scope,
            type: 'access',
            menuKeys: user.menuKeys,
          },
          { secret: process.env.JWT_SECRET, expiresIn: '5m' },
        );
        return fetch(`${endpoint}/api${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${access}`,
            'Content-Type': 'application/json',
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
      };
      const httpData = async <T>(response: Response, status = 200) => {
        assert.equal(response.status, status, await response.clone().text());
        return ((await response.json()) as { data: T }).data;
      };
      const logs = await httpData<{ list: { changes: FieldChange[] }[] }>(
        await request('GET', `/inquiry-logs?inquiryId=${ids.inquiry}`, root),
      );
      const httpPriceChange = logs.list
        .flatMap((log) => log.changes)
        .find((change) => change.path === savedPriceChange.path);
      assert.deepEqual(httpPriceChange, {
        ...savedPriceChange,
        before: '85.12',
        after: '90.00',
      });
      assert.equal(
        (await request('POST', '/inquiries', system, {})).status,
        403,
      );
      assert.equal(
        (await request('PUT', `/inquiries/${ids.inquiry}`, system, {})).status,
        403,
      );
      assert.equal(
        (await request('POST', `/itineraries/${copy.id}/copy`, system, {}))
          .status,
        403,
      );
      assert.equal(
        (await request('PUT', `/itineraries/${copy.id}`, system, {})).status,
        403,
      );
      assert.equal(
        (
          await request(
            'POST',
            `/itineraries/${ids.quoted}/confirm-pdf`,
            system,
            {},
          )
        ).status,
        403,
      );
      assert.equal(
        (await request('GET', `/itineraries/${ids.quoted}/pdf-data`, system))
          .status,
        200,
      );
      assert.equal((await request('POST', '/users', other, {})).status, 403);
      assert.equal(
        (await request('POST', '/resources/hotels', other, {})).status,
        403,
      );
      assert.equal(
        (await request('GET', `/users/${ids.root}`, system)).status,
        404,
      );
      assert.equal(
        (
          await request('POST', `/users/${ids.root}/reset-password`, system, {
            password: 'attempt-123456',
          })
        ).status,
        404,
      );
      const resourceUser = await createUser(
        'shared-resources',
        'website',
        8,
        'RESOURCE_MANAGER',
      );
      const websiteResources = await current(resourceUser.id, 'website');
      const guidePriceBefore = await httpData<{
        id: string;
        dailyPrice: string;
      }>(await request('GET', `/resources/guides/${ids.guide}`, root));
      const frozenBefore: unknown = await db.query(
        'SELECT snapshot FROM itinerary_quotes WHERE itinerary_id=$1',
        [ids.quoted],
      );
      assert.equal(
        (
          await httpData<{ total: number }>(
            await request('GET', '/resources/guide-people', root),
          )
        ).total,
        0,
      );
      const personInput = {
        name: '测试导游',
        age: 36,
        contact: '微信: guide-01',
        employmentType: 'part_time',
        hasLaborContract: false,
        remark: '可周末接团',
        certificateNo: '00123x',
        identityNumber: '临时编号-A01',
        status: 'enabled',
      };
      const personCreate = await request(
        'POST',
        '/resources/guide-people',
        root,
        personInput,
      );
      assert.equal(personCreate.status, 201, await personCreate.clone().text());
      const person = (
        (await personCreate.json()) as {
          data: {
            id: string;
            version: number;
            gender: number;
            age: number | null;
            contact: string | null;
            employmentType: string | null;
            hasLaborContract: boolean | null;
            remark: string | null;
            certificateNo: string | null;
            identityNumber: string | null;
          };
        }
      ).data;
      assert.equal(person.gender, 0);
      assert.equal(person.age, 36);
      assert.equal(person.contact, '微信: guide-01');
      assert.equal(person.employmentType, 'part_time');
      assert.equal(person.hasLaborContract, false);
      assert.equal(person.remark, '可周末接团');
      assert.equal(person.certificateNo, '00123x');
      assert.equal(person.identityNumber, '临时编号-A01');
      const duplicateCreate = await request(
        'POST',
        '/resources/guide-people',
        root,
        personInput,
      );
      assert.equal(duplicateCreate.status, 201);
      const duplicate = (
        (await duplicateCreate.json()) as { data: { id: string } }
      ).data;
      assert.notEqual(duplicate.id, person.id);
      const blankCreate = await request(
        'POST',
        '/resources/guide-people',
        root,
        {
          name: '测试导游',
          certificateNo: '',
          status: 'enabled',
        },
      );
      assert.equal(blankCreate.status, 201);
      const blank = (
        (await blankCreate.json()) as {
          data: {
            age: number | null;
            contact: string | null;
            employmentType: string | null;
            hasLaborContract: boolean | null;
            remark: string | null;
            certificateNo: string | null;
            identityNumber: string | null;
          };
        }
      ).data;
      assert.equal(blank.certificateNo, null);
      assert.equal(blank.identityNumber, null);
      assert.equal(blank.age, null);
      assert.equal(blank.contact, null);
      assert.equal(blank.employmentType, null);
      assert.equal(blank.hasLaborContract, null);
      assert.equal(blank.remark, null);
      assert.equal(
        (
          await httpData<{ total: number }>(
            await request(
              'GET',
              '/resources/guide-people?keyword=guide-01',
              root,
            ),
          )
        ).total,
        2,
      );
      assert.equal(
        (
          await httpData<{ total: number }>(
            await request(
              'GET',
              '/resources/guide-people?keyword=00123x',
              root,
            ),
          )
        ).total,
        2,
      );
      assert.equal(
        (
          await httpData<{ certificateNo: string; identityNumber: string }>(
            await request('GET', `/resources/guide-people/${person.id}`, root),
          )
        ).identityNumber,
        '临时编号-A01',
      );
      const updatedPerson = await httpData<{
        version: number;
        certificateNo: string;
        identityNumber: string;
        age: number | null;
        contact: string | null;
        employmentType: string | null;
        hasLaborContract: boolean | null;
        remark: string | null;
        status: string;
      }>(
        await request('PUT', `/resources/guide-people/${person.id}`, root, {
          ...personInput,
          version: person.version,
          certificateNo: ' 00123x ',
          identityNumber: '临时编号-A01',
          age: null,
          contact: '',
          employmentType: 'full_time',
          hasLaborContract: true,
          remark: '',
          status: 'disabled',
        }),
      );
      assert.equal(updatedPerson.certificateNo, ' 00123x ');
      assert.equal(updatedPerson.identityNumber, '临时编号-A01');
      assert.equal(updatedPerson.age, null);
      assert.equal(updatedPerson.contact, null);
      assert.equal(updatedPerson.employmentType, 'full_time');
      assert.equal(updatedPerson.hasLaborContract, true);
      assert.equal(updatedPerson.remark, null);
      assert.equal(updatedPerson.status, 'disabled');
      assert.ok(updatedPerson.version > person.version);
      assert.equal(
        (await request('POST', '/resources/guide-people', other, personInput))
          .status,
        403,
      );
      assert.equal(
        (await request('GET', `/resources/guide-people/${person.id}`, system))
          .status,
        200,
      );
      assert.equal(
        (
          await request(
            'GET',
            `/resources/guide-people/${person.id}`,
            websiteResources,
          )
        ).status,
        200,
      );
      assert.equal(
        (await request('GET', '/resources/guide-people', websiteResources))
          .status,
        200,
      );
      assert.equal(
        (
          await request('POST', '/resources/guide-people', root, {
            ...personInput,
            certificateNo: 123,
          })
        ).status,
        400,
      );
      for (const invalidField of [
        { age: -1 },
        { employmentType: 'temporary' },
        { hasLaborContract: 'yes' },
      ]) {
        assert.equal(
          (
            await request('POST', '/resources/guide-people', root, {
              ...personInput,
              ...invalidField,
            })
          ).status,
          400,
        );
      }
      assert.equal(
        (await request('DELETE', `/resources/guide-people/${person.id}`, root))
          .status,
        204,
      );
      assert.equal(
        (await request('GET', `/resources/guide-people/${person.id}`, root))
          .status,
        404,
      );
      const sharedPriceInput = {
        secondLanguage: 'en',
        shopping: true,
        dailyPrice: '500',
        status: 'enabled',
      };
      const sharedPriceCreate = await request(
        'POST',
        '/resources/guides',
        websiteResources,
        sharedPriceInput,
      );
      assert.equal(
        sharedPriceCreate.status,
        201,
        await sharedPriceCreate.clone().text(),
      );
      const sharedPrice = (
        (await sharedPriceCreate.json()) as {
          data: { id: string; version: number; status: string };
        }
      ).data;
      assert.equal(sharedPrice.status, 'enabled');
      const disabledPrice = await httpData<{ status: string }>(
        await request(
          'PUT',
          `/resources/guides/${sharedPrice.id}`,
          websiteResources,
          {
            ...sharedPriceInput,
            version: sharedPrice.version,
            status: 'disabled',
          },
        ),
      );
      assert.equal(disabledPrice.status, 'disabled');
      assert.deepEqual(
        await httpData<{ id: string; dailyPrice: string }>(
          await request('GET', `/resources/guides/${ids.guide}`, root),
        ),
        guidePriceBefore,
      );
      assert.deepEqual(
        await db.query(
          'SELECT snapshot FROM itinerary_quotes WHERE itinerary_id=$1',
          [ids.quoted],
        ),
        frozenBefore,
      );
      assert.equal(
        (await request('GET', '/inquiries', websiteResources)).status,
        403,
      );
      assert.equal(
        (await request('GET', `/itineraries/${copy.id}`, websiteResources))
          .status,
        403,
      );
      for (const path of [
        `/resources/agencies/${ids.agency}`,
        `/resources/agencies/${ids.agency}/contacts`,
      ]) {
        for (const user of [websiteResources, lxActor])
          assert.equal((await request('GET', path, user)).status, 403, path);
        assert.equal((await request('GET', path, root)).status, 200, path);
      }
      for (const path of [
        `/resources/hotels/${ids.hotel}`,
        `/resources/transports/${ids.vehicle}`,
      ])
        assert.equal(
          (await request('GET', path, websiteResources)).status,
          200,
          path,
        );
      assert.equal(
        (await request('GET', '/resources/selections/hotels', websiteResources))
          .status,
        200,
      );
      assert.equal(
        (await request('GET', '/resources/hotels', websiteResources)).status,
        200,
      );
      const sameCities = await httpData<Array<{ id: string }>>(
        await request('GET', '/resources/cities/options', websiteResources),
      );
      assert.equal(
        sameCities
          .map((c) => c.id)
          .sort()
          .join(),
        publicCities
          .map((c) => c.id)
          .sort()
          .join(),
      );
      const [country] = await db.query<{ id: string }[]>(
        `INSERT INTO system_business_dictionary_items(type_id,code,name,english_name)
         SELECT id,'CHN','中国','China' FROM system_business_dictionary_types WHERE code='country-region' RETURNING id`,
      );
      const sharedAgencyResponse = await request(
        'POST',
        '/resources/agencies',
        root,
        {
          businessUnit: 'shengxu',
          coordinatorId: other.id,
          name: '共享旅行社',
          city: '昆明',
          countryItemId: country.id,
          email: '',
          status: 'enabled',
          remark: '',
        },
      );
      assert.equal(
        sharedAgencyResponse.status,
        201,
        await sharedAgencyResponse.clone().text(),
      );
      const sharedAgency = (
        (await sharedAgencyResponse.json()) as {
          data: { id: string; version: number; code: string };
        }
      ).data;
      assert.equal(
        (
          await request(
            'GET',
            `/resources/agencies/${sharedAgency.id}`,
            lxActor,
          )
        ).status,
        403,
      );
      const contactResponse = await request(
        'POST',
        `/inquiries/contacts/${sharedAgency.id}`,
        other,
        { name: '共享联系人', phone: '123456' },
      );
      assert.equal(
        contactResponse.status,
        201,
        await contactResponse.clone().text(),
      );
      const sharedContact = (
        (await contactResponse.json()) as { data: { id: string } }
      ).data;
      const sharedInquiryResponse = await request('POST', '/inquiries', other, {
        agencyId: sharedAgency.id,
        contactId: sharedContact.id,
        sourceChannel: 'Email',
        originalMessage: '共享资源，询盘独立',
        countryItemId: country.id,
        plannedDays: 3,
        internalRemark: '',
        lostReason: '',
      });
      assert.equal(
        sharedInquiryResponse.status,
        201,
        await sharedInquiryResponse.clone().text(),
      );
      const sharedInquiry = (
        (await sharedInquiryResponse.json()) as { data: { id: string } }
      ).data;
      const previousInquiry = await httpData<Record<string, unknown>>(
        await request('GET', `/inquiries/${sharedInquiry.id}`, other),
      );
      const agencyCoordinator = await createUser(
        'agency-move-coordinator',
        'shengxu',
        3,
        'COORDINATOR',
      );
      const changedAgency = await request(
        'PUT',
        `/resources/agencies/${sharedAgency.id}`,
        root,
        {
          version: sharedAgency.version,
          businessUnit: 'shengxu',
          coordinatorId: agencyCoordinator.id,
          name: '变更计调后的旅行社',
          city: '昆明',
          countryItemId: null,
          email: 'new@example.com',
          status: 'enabled',
          remark: '',
        },
      );
      assert.equal(
        changedAgency.status,
        200,
        await changedAgency.clone().text(),
      );
      // Simulate a historical cross-business reference. New agencies are Shengxu only.
      await db.query(
        "UPDATE resource_agencies SET business_unit='linxi',coordinator_id=$1 WHERE id=$2",
        [lx.id, sharedAgency.id],
      );
      const newContact = await httpData<{ id: string }>(
        await request('POST', `/inquiries/contacts/${sharedAgency.id}`, other, {
          inquiryId: sharedInquiry.id,
          name: '旧询盘新联系人',
          phone: '654321',
        }),
        201,
      );
      const contactUpdate = {
        version: previousInquiry.version,
        agencyId: sharedAgency.id,
        contactId: newContact.id,
        sourceChannel: 'Email',
        originalMessage: '共享资源，询盘独立',
        countryItemId: country.id,
        plannedDays: 3,
        internalRemark: '',
        lostReason: '',
      };
      const maintained = await httpData<Record<string, unknown>>(
        await request(
          'PUT',
          `/inquiries/${sharedInquiry.id}`,
          other,
          contactUpdate,
        ),
      );
      for (const field of [
        'businessUnit',
        'ownerId',
        'agencyId',
        'agencyCode',
        'agencyName',
        'email',
        'countryItemId',
      ])
        assert.equal(maintained[field], previousInquiry[field], field);
      assert.equal(maintained.contactId, newContact.id);
      assert.equal(maintained.contactName, '旧询盘新联系人');
      assert.equal(maintained.phone, '654321');
      const foreignContact = await request(
        'PUT',
        `/inquiries/${sharedInquiry.id}`,
        other,
        {
          ...contactUpdate,
          version: maintained.version,
          contactId: ids.contact,
        },
      );
      assert.equal(foreignContact.status, 400);
      const foreignAgency = await request(
        'PUT',
        `/inquiries/${sharedInquiry.id}`,
        other,
        {
          ...contactUpdate,
          version: maintained.version,
          agencyId: ids.agency,
          contactId: ids.contact,
        },
      );
      assert.equal(foreignAgency.status, 400);
      const newInquiry = await request('POST', '/inquiries', other, {
        ...contactUpdate,
        version: undefined,
      });
      assert.equal(newInquiry.status, 400);
      const websiteUser = await createUser(
        'web-coordinator',
        'website',
        7,
        'COORDINATOR',
      );
      const webActor = await current(websiteUser.id, 'website');
      assert.equal(
        (
          await request(
            'GET',
            `/resources/agencies/${sharedAgency.id}`,
            webActor,
          )
        ).status,
        403,
      );
      assert.equal(
        (await request('GET', `/inquiries/${sharedInquiry.id}`, webActor))
          .status,
        403,
      );
      assert.equal(
        (await request('GET', `/inquiries/${sharedInquiry.id}`, lxActor))
          .status,
        404,
      );
      assert.equal(
        (await request('GET', `/inquiries/${sharedInquiry.id}`, system)).status,
        200,
      );
      assert.equal(
        (
          await request(
            'GET',
            `/users/${mixedUser.id}`,
            await current(manager.id, 'shengxu'),
          )
        ).status,
        404,
      );
      const profile = await httpData<{ scope: string; deptId: number }>(
        await request('GET', '/auth/me', lxActor),
      );
      assert.equal(profile.scope, 'linxi');
      assert.equal(profile.deptId, 5);
      const [coordinatorRole] = await db.query<{ id: string }[]>(
        "SELECT id FROM roles WHERE code='COORDINATOR'",
      );
      const userInput = {
        username: 'request_cleanup',
        nickname: '请求字段验证',
        englishName: 'Cleanup',
        tourCode: 'CL',
        identities: [
          {
            scope: 'linxi',
            deptId: 5,
            roleIds: [coordinatorRole.id],
            businessGroupId,
          },
        ],
      };
      assert.equal(
        (
          await request('POST', '/users', root, {
            ...userInput,
            id: randomUUID(),
          })
        ).status,
        400,
      );
      const createdUser = await httpData<{
        id: string;
        identities: { id: string }[];
      }>(await request('POST', '/users', root, userInput), 201);
      const userUpdate = {
        nickname: '更新姓名',
        englishName: 'Cleanup',
        tourCode: 'CL',
        identities: [
          { ...userInput.identities[0], id: createdUser.identities[0].id },
        ],
      };
      assert.equal(
        (
          await request('PUT', `/users/${createdUser.id}`, root, {
            ...userUpdate,
            id: createdUser.id,
          })
        ).status,
        400,
      );
      const updatedUser = await httpData<{ identities: { id: string }[] }>(
        await request('PUT', `/users/${createdUser.id}`, root, userUpdate),
      );
      assert.equal(updatedUser.identities[0].id, createdUser.identities[0].id);
      const typeInput = {
        name: '请求字段验证分类',
        dictCode: 'request_cleanup',
        status: 1,
      };
      assert.equal(
        (
          await request('POST', '/system/dictionaries', root, {
            ...typeInput,
            id: randomUUID(),
          })
        ).status,
        400,
      );
      const createdType = await httpData<{ id: string }>(
        await request('POST', '/system/dictionaries', root, typeInput),
        201,
      );
      assert.equal(
        (
          await request(
            'PUT',
            `/system/dictionaries/${createdType.id}`,
            root,
            typeInput,
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await request('PUT', `/system/dictionaries/${createdType.id}`, root, {
            ...typeInput,
            id: createdType.id,
          })
        ).status,
        400,
      );
      const itemInput = {
        label: '验证项',
        value: 'one',
        status: 1,
        sort: 1,
        tagType: '',
      };
      for (const obsolete of [
        { id: randomUUID() },
        { dictCode: typeInput.dictCode },
      ])
        assert.equal(
          (
            await request(
              'POST',
              `/system/dictionaries/${typeInput.dictCode}/items`,
              root,
              { ...itemInput, ...obsolete },
            )
          ).status,
          400,
        );
      const createdItem = await httpData<{ id: string }>(
        await request(
          'POST',
          `/system/dictionaries/${typeInput.dictCode}/items`,
          root,
          itemInput,
        ),
        201,
      );
      const itemPath = `/system/dictionaries/${typeInput.dictCode}/items/${createdItem.id}`;
      assert.equal(
        (await request('PUT', itemPath, root, itemInput)).status,
        200,
      );
      for (const obsolete of [
        { id: createdItem.id },
        { dictCode: typeInput.dictCode },
      ])
        assert.equal(
          (await request('PUT', itemPath, root, { ...itemInput, ...obsolete }))
            .status,
          400,
        );
    } finally {
      await app.close();
    }

    console.log(
      `PASS: empty chain, rejected unmapped data rollback, legacy migration, repeat migration, guide-person text/duplicates/soft-delete/scope, guide-price status, HTTP permissions, shared resources, transaction rollback, consecutive-save versions, scoped identities, read-only access, resource isolation, price history, save/copy/freeze, transfer and disable. Isolated database: ${database}`,
    );
  } finally {
    await db.destroy();
  }
}
void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

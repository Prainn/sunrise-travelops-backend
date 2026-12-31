import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DataSource, EntityManager } from 'typeorm';
import { effectivePermissions } from '../auth/identity-permissions';
import { AuthenticatedUser } from '../auth/auth.types';
import {
  CreateTourDto,
  UpdateTourDto,
  TourQueryDto,
  RatingQueryDto,
} from './tour.dto';
import { ToursService } from './tours.service';

const actor = '10000000-0000-4000-8000-000000000001';
const other = '10000000-0000-4000-8000-000000000002';
const user: AuthenticatedUser = {
  id: actor,
  username: 'test',
  nickname: 'Test',
  identityId: actor,
  scope: 'shengxu',
  scopeName: '',
  deptId: null,
  deptName: '',
  roles: ['COORDINATOR'],
  menuKeys: [],
  permissions: [
    'resource:agency:list',
    'tour:list',
    'tour:create',
    'tour:update',
    'tour:rating:update',
  ],
};
const input = (): CreateTourDto =>
  plainToInstance(CreateTourDto, {
    sourceModule: 'manual',
    scheduleMode: 'manual',
    operatorId: actor,
    adults: 0,
    children: 0,
    leaders: 0,
    shopping: false,
    language: 'English',
    guideServices: [],
    pickupAt: '2026-10-25 09:00',
    dropAt: '2026-10-28 08:00',
    manualSource: {
      businessUnit: 'shengxu',
      countryItemId: other,
      collectCoordinatorId: actor,
      agencyId: other,
      itinerarySummary: '昆大丽',
      startDate: '2026-10-25',
      days: 3,
    },
  });

type Row = Record<string, unknown>;
function setup(
  tour?: Row,
  rating?: Row,
  country = { code: 'MYS', name: '马来西亚' },
) {
  const query = jest.fn(
    async (sql: string, params?: unknown[]): Promise<Row[]> => {
      await Promise.resolve();
      if (sql.includes('FOR UPDATE') && sql.includes('FROM tours'))
        return tour ? [tour] : [];
      if (sql.includes('FROM tour_ratings'))
        return rating ? [{ guide_id: other, ...rating }] : [];
      if (sql.includes('FROM tour_guide_services WHERE tour_id'))
        return tour
          ? [
              {
                id: other,
                guide_id: other,
                guide_name: 'Booked name',
                guide_code: 'GPR-001',
                language: 'English',
                service_start_at: '2026-10-25 09:00',
                service_end_at: '2026-10-28 08:00',
                remark: '',
              },
            ]
          : [];
      if (sql.includes('FROM users u'))
        return [{ id: params?.[0], name: 'Coordinator' }];
      if (sql.includes('FROM system_business_dictionary_items'))
        return [country];
      if (sql.includes('SELECT tour_code')) return [{ tour_code: 'AS' }];
      if (sql.includes('INSERT INTO tour_number_counters'))
        return [{ last_value: 1 }];
      if (sql.includes('INSERT INTO tours')) return [{ id: other }];
      if (sql.includes('FROM resource_agencies')) return [{ name: 'Agency' }];
      if (sql.includes('FROM resource_guide_people'))
        return [
          {
            id: other,
            name: 'Current name',
            code: 'GPR-001',
            language: 'English',
            status: 'enabled',
            deleted_at: null,
          },
        ];
      if (sql.includes('SELECT count(*)')) return [{ count: '1' }];
      if (sql.includes('FROM tours t'))
        return [
          {
            id: other,
            status: tour?.status ?? 'active',
            businessUnit: tour?.business_unit ?? 'shengxu',
            creatorId: tour?.creator_id ?? actor,
            collectCoordinatorId: tour?.collect_coordinator_id ?? actor,
            operatorId: tour?.operator_id ?? actor,
            guideName: 'Booked name',
          },
        ];
      return [];
    },
  );
  const manager = { query } as unknown as EntityManager;
  const db = {
    query,
    manager,
    transaction: async <T>(work: (m: EntityManager) => Promise<T>) =>
      work(manager),
  } as unknown as DataSource;
  return { service: new ToursService(db), query };
}
const savedTour = (): Row => ({
  id: other,
  source_module: 'manual',
  business_unit: 'shengxu',
  status: 'active',
  version: 1,
  country_item_id: other,
  country_code: 'MYS',
  country_name: '马来西亚',
  creator_id: actor,
  collect_coordinator_id: actor,
  collect_coordinator_name: 'Collector',
  operator_id: actor,
  operator_name: 'Operator',
  start_date: '2026-10-25',
  days: 3,
  pickup_at: '2026-10-25 09:00',
  drop_at: '2026-10-28 08:00',
  pickup_flight_id: null,
  drop_flight_id: null,
  pickup_flight: null,
  drop_flight: null,
  guide_id: other,
  guide_name: 'Booked name',
  guide_code: 'GPR-001',
  itinerary_summary: '昆大丽',
  agency_id: other,
  agency_name: 'Agency',
  language: 'English',
  contact_name: '',
});
const updateInput = (): UpdateTourDto => {
  const values: Partial<CreateTourDto> = { ...input() };
  delete values.sourceModule;
  return Object.assign(new UpdateTourDto(), values, {
    version: 1,
    guideServices: [
      {
        id: other,
        guideId: other,
        language: 'English',
        serviceStartDate: '2026-10-25',
        serviceEndDate: '2026-10-28',
        remark: '',
      },
    ],
  });
};

describe('manual tour contract and scope', () => {
  it('returns no specific reason for a generic permission denial', async () => {
    const { service, query } = setup();
    await expect(
      service.list(new TourQueryDto(), { ...user, permissions: [] }),
    ).rejects.toMatchObject({
      response: { code: 'AUTH_FORBIDDEN', message: '', details: {} },
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('accepts manual source and zero counts without inquiry or flights', async () => {
    expect(
      await validate(input(), { whitelist: true, forbidNonWhitelisted: true }),
    ).toEqual([]);
    const { service, query } = setup();
    await service.create(input(), user);
    const write = query.mock.calls.find(([sql]) =>
      sql.includes('INSERT INTO tours'),
    )!;
    expect(write[1]?.slice(1, 9)).toEqual([
      'manual',
      'shengxu',
      null,
      null,
      null,
      null,
      null,
      null,
    ]);
    expect(write[1]?.slice(32, 36)).toEqual([null, null, null, null]);
    expect(
      // 创建手工团不解析询盘；写入后的通用详情 SQL 按来源分支读取冻结标题。
      query.mock.calls
        .slice(0, query.mock.calls.indexOf(write))
        .some(([sql]) =>
          /FROM (inquiries|website_inquiries|itinerary_quotes)/.test(sql),
        ),
    ).toBe(false);
  });
  it.each(['UNKNOWN', 'custom-region-123', 'C'.repeat(100)])(
    'persists %s and keeps the complete country suffix for a manual tour',
    async (code) => {
      const { service, query } = setup(undefined, undefined, {
        code,
        name: '未知/待确认',
      });
      await service.create(input(), user);
      const write = query.mock.calls.find(([sql]) =>
        sql.includes('INSERT INTO tours'),
      )!;
      expect(write[1]).toContain(code);
      expect(write[1]).toContain('未知/待确认');
      expect(String(write[1]?.[0]).endsWith(`-${code}`)).toBe(true);
    },
  );
  it.each(['inquiryId', 'quoteId'])(
    'rejects a hidden %s on manual creation',
    async (field) => {
      const { service } = setup();
      await expect(
        service.create({ ...input(), [field]: other }, user),
      ).rejects.toMatchObject({ status: 400 });
    },
  );
  it('rejects another business and another collector for coordinators', async () => {
    const { service } = setup();
    const cross = input();
    cross.manualSource!.businessUnit = 'linxi';
    await expect(service.create(cross, user)).rejects.toMatchObject({
      status: 403,
    });
    const collector = input();
    collector.manualSource!.collectCoordinatorId = other;
    await expect(service.create(collector, user)).rejects.toMatchObject({
      status: 403,
    });
  });
  it('requires linked source IDs and rejects malformed nested manual data', async () => {
    const linked = plainToInstance(CreateTourDto, {
      ...input(),
      sourceModule: 'standard',
      manualSource: undefined,
    });
    expect((await validate(linked)).map((e) => e.property)).toEqual(
      expect.arrayContaining(['inquiryId', 'quoteId']),
    );
    const bad = input();
    bad.manualSource!.days = 0;
    expect((await validate(bad)).map((e) => e.property)).toContain(
      'manualSource',
    );
  });
  it('rejects flight IDs mixed with manual times', async () => {
    const { service } = setup();
    await expect(
      service.create({ ...input(), pickupFlightId: other }, user),
    ).rejects.toMatchObject({ status: 400 });
  });
  it('requires a confirmed quote and rejects manual times on a linked standard inquiry', async () => {
    const { service, query } = setup();
    const linked: CreateTourDto = {
      ...input(),
      sourceModule: 'standard',
      manualSource: undefined,
      inquiryId: other,
      quoteId: other,
    };
    const source = { id: other, business_unit: user.scope, owner_id: user.id };
    query.mockResolvedValueOnce([source]).mockResolvedValueOnce([]);
    await expect(service.create(linked, user)).rejects.toMatchObject({
      status: 409,
      response: { message: '询盘没有已确认报价' },
    });
    query.mockResolvedValueOnce([source]).mockResolvedValueOnce([
      {
        id: other,
        snapshot: { itinerary: { startDate: '2026-10-25', days: 3 } },
      },
    ]);
    await expect(service.create(linked, user)).rejects.toMatchObject({
      status: 400,
      response: { message: '此关联来源须选择接送航班' },
    });
  });
  it('keeps source unit and country immutable when editing', async () => {
    const { service } = setup(savedTour());
    const patch = updateInput();
    patch.manualSource!.countryItemId = actor;
    await expect(service.update(other, patch, user)).rejects.toMatchObject({
      status: 400,
    });
  });
  it('recomputes manual occupancy from edited dates', async () => {
    const { service, query } = setup(savedTour());
    const patch = updateInput();
    patch.manualSource!.startDate = '2026-10-26';
    patch.pickupAt = '2026-10-26 09:00';
    await service.update(other, patch, user);
    const write = query.mock.calls.find(([sql]) =>
      sql.startsWith('UPDATE tours'),
    )!;
    expect(write[1]?.slice(12, 16)).toEqual([
      '2026-10-26 09:00',
      '2026-10-28 08:00',
      '2026-10-26',
      '2026-10-28',
    ]);
    expect(
      query.mock.calls.some(
        ([sql]) =>
          sql.includes('FROM resource_guide_people') &&
          sql.includes('FOR UPDATE'),
      ),
    ).toBe(true);
  });
  it('preserves booked guide labels under the shared guide lock without reassigning unchanged services', async () => {
    const { service, query } = setup(savedTour());
    await service.update(other, updateInput(), user);
    expect(
      query.mock.calls.some(
        ([sql]) =>
          sql.includes('FROM resource_guide_people') &&
          sql.includes('FOR UPDATE'),
      ),
    ).toBe(true);
    expect(
      query.mock.calls.some(([sql]) =>
        sql.includes('INSERT INTO tour_guide_services'),
      ),
    ).toBe(false);
  });
  it('still forbids clearing a rated guide when its score is zero', async () => {
    const { service } = setup(savedTour(), { self_score: 0 });
    await expect(
      service.update(other, { ...updateInput(), guideServices: [] }, user),
    ).rejects.toMatchObject({ status: 409 });
  });
  it('gives headquarters ROOT write access and canEdit while rejecting ADMIN', async () => {
    const { service } = setup(savedTour());
    const root = {
      ...user,
      id: 'root',
      scope: 'headquarters' as const,
      roles: ['ROOT'],
    };
    await expect(
      service.saveRating(other, other, { version: 0, selfScore: 0 }, root),
    ).resolves.toMatchObject({ canEdit: true, guideName: 'Booked name' });
    await expect(
      service.saveRating(
        other,
        other,
        { version: 0, selfScore: 0 },
        { ...root, roles: ['ADMIN'] },
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

describe('tour and independent rating access', () => {
  const identity = (
    scope: 'shengxu' | 'linxi' | 'website',
    duty: 'reception' | 'operation' | 'both' | null,
    roles = ['COORDINATOR'],
  ): AuthenticatedUser => ({
    ...user,
    scope,
    roles,
    permissions: effectivePermissions(scope, roles, duty),
  });

  it.each(['shengxu', 'linxi', 'website'] as const)(
    '%s coordinators can create own manual tours for every duty',
    async (scope) => {
      for (const duty of ['reception', 'operation', 'both', null] as const) {
        const { service, query } = setup();
        const values = input();
        values.manualSource!.businessUnit = scope;
        if (scope !== 'shengxu') delete values.manualSource!.agencyId;
        const current = identity(scope, duty);
        await service.create(values, current);
        expect(
          query.mock.calls.some(([sql]) => sql.includes('INSERT INTO tours')),
        ).toBe(true);
      }
    },
  );

  it.each(['shengxu', 'linxi', 'website'] as const)(
    '%s coordinators can edit related tours but cannot cancel for any duty',
    async (scope) => {
      for (const duty of ['reception', 'operation', 'both', null] as const) {
        const { service, query } = setup({
          ...savedTour(),
          business_unit: scope,
        });
        const current = identity(scope, duty);
        await expect(
          service.list(new TourQueryDto(), current),
        ).resolves.toMatchObject({ total: 1 });
        await expect(service.get(other, current)).resolves.toMatchObject({
          id: other,
          canEdit: true,
          canAssignGuide: true,
          canCancel: false,
        });
        const [sql, params] = query.mock.calls.at(-1)!;
        expect(params).toEqual([other, scope, actor]);
        expect(sql).toContain('t.business_unit = $2');
        expect(sql).toContain(
          '(t.collect_coordinator_id = $3 OR t.operator_id = $3 OR t.creator_id = $3)',
        );
        const edit = updateInput();
        edit.manualSource!.businessUnit = scope;
        if (scope !== 'shengxu') delete edit.manualSource!.agencyId;
        await service.update(other, edit, current);
        expect(
          query.mock.calls.some(([sql]) => sql.includes('UPDATE tours SET')),
        ).toBe(true);
        await expect(
          service.cancel(other, { version: 1, reason: '取消' }, current),
        ).rejects.toMatchObject({ status: 403 });
      }
    },
  );

  it('uses the assigned operator, not creator, collector or account duty, for guide changes', async () => {
    for (const collectId of [actor, other]) {
      const { service } = setup({
        ...savedTour(),
        collect_coordinator_id: collectId,
        operator_id: other,
      });
      const current = identity('shengxu', 'operation');
      const page = await service.list(new TourQueryDto(), current);
      expect(page.list[0]).toMatchObject({
        canEdit: true,
        canAssignGuide: false,
      });
      await expect(
        service.update(
          other,
          {
            ...updateInput(),
            manualSource: undefined,
            operatorId: actor,
            guideServices: [],
          },
          current,
        ),
      ).rejects.toMatchObject({ status: 403 });
    }
  });

  it('blocks assignment during creation when another coordinator operates the tour', async () => {
    const { service } = setup();
    await expect(
      service.create(
        {
          ...input(),
          operatorId: other,
          guideServices: [{ ...updateInput().guideServices[0], id: undefined }],
        },
        user,
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it.each([
    { id: actor },
    { guideId: actor },
    { language: 'French' },
    { serviceStartDate: '2026-10-26' },
    { serviceEndDate: '2026-10-29' },
    { remark: '新备注' },
    { scheduleConflictToken: 'a'.repeat(64) },
  ])(
    'rejects read-only guide edits %j before writing the tour',
    async (change) => {
      const { service, query } = setup({ ...savedTour(), operator_id: other });
      const patch = updateInput();
      patch.operatorId = other;
      Object.assign(patch.guideServices[0], change);
      await expect(service.update(other, patch, user)).rejects.toMatchObject({
        status: 403,
        code: 'AUTH_FORBIDDEN',
      });
      expect(
        query.mock.calls.some(([sql]) => sql.includes('UPDATE tours')),
      ).toBe(false);
    },
  );

  it('respects manager access, update permission and cancellation', async () => {
    const tour = { ...savedTour(), operator_id: other };
    const { service } = setup(tour);
    const manager = identity('shengxu', 'reception', [
      'BUSINESS_MANAGER',
      'COORDINATOR',
    ]);
    for (const current of [
      manager,
      { ...user, scope: 'headquarters' as const, roles: ['ROOT'] },
    ]) {
      await expect(service.get(other, current)).resolves.toMatchObject({
        canAssignGuide: true,
      });
      await service.update(
        other,
        { ...updateInput(), operatorId: other, guideServices: [] },
        current,
      );
    }
    await expect(
      service.get(other, { ...manager, permissions: ['tour:list'] }),
    ).resolves.toMatchObject({ canAssignGuide: false });
    const cancelled = setup({ ...tour, status: 'cancelled' });
    await expect(cancelled.service.get(other, manager)).resolves.toMatchObject({
      canAssignGuide: false,
    });
  });

  it.each(['shengxu', 'linxi', 'website'] as const)(
    '%s coordinator tour access preserves own rating writes',
    async (scope) => {
      const { service, query } = setup({
        ...savedTour(),
        business_unit: scope,
      });
      const current = identity(scope, 'reception');
      await expect(
        service.ratings(new RatingQueryDto(), current),
      ).resolves.toMatchObject({ total: 1 });
      await expect(
        service.saveRating(
          other,
          other,
          { version: 0, collectScore: 88 },
          current,
        ),
      ).resolves.toMatchObject({ canEdit: true });
      expect(
        query.mock.calls.some(([sql]) =>
          sql.includes('INSERT INTO tour_ratings'),
        ),
      ).toBe(true);
    },
  );

  it.each(['linxi', 'website'] as const)(
    '%s manager creates a tour for another collector',
    async (scope) => {
      const { service, query } = setup();
      const values = input();
      values.manualSource!.businessUnit = scope;
      values.manualSource!.collectCoordinatorId = other;
      delete values.manualSource!.agencyId;
      await service.create(
        values,
        identity(scope, 'reception', ['BUSINESS_MANAGER', 'COORDINATOR']),
      );
      const write = query.mock.calls.find(([sql]) =>
        sql.includes('INSERT INTO tours'),
      );
      expect(write?.[1]).toContain(scope);
      expect(write?.[1]).toContain(other);
    },
  );

  it('rating writes still reject other-business, unrelated, creator-only and cancelled tours', async () => {
    const current = identity('linxi', 'reception');
    for (const [patch, status] of [
      [{ business_unit: 'website' }, 404],
      [{ collect_coordinator_id: other, operator_id: other }, 403],
      [
        {
          collect_coordinator_id: other,
          operator_id: other,
          creator_id: other,
        },
        403,
      ],
      [{ status: 'cancelled' }, 409],
    ] as const) {
      const { service } = setup(
        Object.assign(savedTour(), { business_unit: 'linxi' }, patch),
      );
      await expect(
        service.saveRating(
          other,
          other,
          { version: 0, collectScore: 88 },
          current,
        ),
      ).rejects.toMatchObject({ status });
    }
  });

  it('tour read permission alone cannot read ratings', async () => {
    const { service } = setup();
    await expect(
      service.ratings(new RatingQueryDto(), {
        ...user,
        permissions: ['tour:list'],
      }),
    ).rejects.toMatchObject({ status: 403 });
  });
});

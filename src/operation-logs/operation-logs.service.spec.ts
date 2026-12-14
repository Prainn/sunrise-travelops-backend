import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { DataSource, In } from 'typeorm';
import { UserEntity } from '../users/user.entity';
import { OperationLogEntity } from './operation-log.entity';
import {
  OperationLogQueryDto,
  OperationLogsController,
} from './operation-logs.controller';
import { OperationLogsService } from './operation-logs.service';

// Build real PostgreSQL queries without opening a database connection.
class QueryDataSource extends DataSource {
  prepare() {
    return this.buildMetadatas();
  }
}

describe('Operation log filters', () => {
  const snapshotAt = '2026-11-25T04:00:00.000Z';
  beforeAll(() => jest.useFakeTimers({ now: new Date(snapshotAt) }));
  afterAll(() => jest.useRealTimers());
  const db = new QueryDataSource({
    type: 'postgres',
    entities: [OperationLogEntity],
  });
  const repository = db.getRepository(OperationLogEntity);
  const service = new OperationLogsService(repository);
  const controller = new OperationLogsController(service);
  const findAndCount = jest.spyOn(repository, 'findAndCount');
  const findActors = jest.spyOn(repository.manager, 'find');

  beforeAll(() => db.prepare());
  beforeEach(() => {
    findActors.mockReset();
    findActors.mockResolvedValue([]);
    findAndCount.mockReset();
    findAndCount.mockResolvedValue([[], 0]);
  });

  function querySql() {
    const options = findAndCount.mock.calls[0][0]!;
    return repository
      .createQueryBuilder('log')
      .setFindOptions(options)
      .getQueryAndParameters();
  }

  it('separates historical ledger labels using the saved scope without rewriting stored rows', async () => {
    const rows = [
      { category: 'ledger', scope: 'linxi', action: '新增霖熹/独立站台账' },
      {
        category: 'ledger',
        scope: 'website',
        action: '保存霖熹/独立站台账操作信息',
      },
      {
        category: 'ledger',
        scope: 'headquarters',
        action: '新增霖熹/独立站台账',
      },
      { category: 'ledger', scope: null, action: '编辑霖熹/独立站台账' },
      { category: 'ledger', scope: 'website', action: '新增独立站台账' },
      { category: 'inquiry', scope: 'linxi', action: '新增霖熹/独立站台账' },
      { category: 'tour', scope: 'headquarters', action: '编辑旅行团' },
      { category: 'resource', scope: 'shengxu', action: '停用旅行社' },
      { category: 'quotation', scope: 'website', action: '冻结独立站报价' },
      { category: 'mail', scope: 'website', action: '删除系统内邮件' },
    ].map((row) => Object.assign(new OperationLogEntity(), row));
    findAndCount.mockResolvedValue([rows, rows.length]);
    const result = await service.page(1, 20);
    expect(result.list.map((row) => row.action)).toEqual([
      '新增霖熹台账',
      '保存独立站台账操作信息',
      '新增霖熹/独立站台账',
      '编辑霖熹/独立站台账',
      '新增独立站台账',
      '新增霖熹/独立站台账',
      '编辑成团记录',
      '禁用组团社',
      '确认独立站报价',
      '删除邮件',
    ]);
    expect(rows[0].action).toBe('新增霖熹/独立站台账');
    expect(result.total).toBe(rows.length);
  });

  it('looks up only distinct verified IDs on the page and keeps the recorded account', async () => {
    const rows = ['old', 'old', 'missing', null].map((actorId) =>
      Object.assign(new OperationLogEntity(), { actorId, actorName: 'linlin' }),
    );
    findAndCount.mockResolvedValue([rows, 50]);
    findActors.mockResolvedValue([{ id: 'old', nickname: ' 林琳 ' }]);
    const result = await service.page(2, 4);
    expect(findActors).toHaveBeenCalledTimes(1);
    expect(findActors).toHaveBeenCalledWith(UserEntity, {
      select: { id: true, nickname: true },
      where: { id: In(['old', 'missing']) },
      withDeleted: true,
    });
    expect(result.list.map((row) => row.actorNickname)).toEqual([
      '林琳',
      '林琳',
      null,
      null,
    ]);
    expect(result.list.every((row) => row.actorName === 'linlin')).toBe(true);
    expect(result.total).toBe(50);
  });

  it('does not resolve an unauthenticated login by the submitted name', async () => {
    const row = Object.assign(new OperationLogEntity(), {
      category: 'login',
      result: 'denied',
      actorId: null,
      actorName: '林琳',
    });
    findAndCount.mockResolvedValue([[row], 1]);
    const result = await service.page(1, 20);
    expect(findActors).not.toHaveBeenCalled();
    expect(result.list[0]).toMatchObject({
      actorName: '林琳',
      actorNickname: null,
    });
  });

  it('combines all filters in the database query before counting and paging', async () => {
    const query = plainToInstance(OperationLogQueryDto, {
      page: '2',
      pageSize: '10',
      category: 'login',
      scope: 'website',
      start: '2026-10-25',
      end: '2026-10-26',
      actorName: '  A%_\\lice  ',
    });
    expect(validateSync(query)).toEqual([]);
    expect(await controller.list(query)).toEqual({
      list: [],
      total: 0,
      snapshotAt,
      page: 2,
      pageSize: 10,
    });
    const [sql, parameters] = querySql();
    expect(sql).toContain('"log"."category" = $1');
    expect(sql).toContain('"log"."scope" = $2');
    expect(sql).toContain('"log"."actor_name" ILIKE $3');
    expect(sql).toContain('OR actor_id IN');
    expect(sql).toContain('SELECT id FROM users WHERE nickname ILIKE $3');
    expect(sql).toContain('"log"."time" >= $4::timestamptz');
    expect(sql).toContain(
      '"log"."time" < $5::timestamptz + interval \'24 hours\'',
    );
    expect(sql).toContain(
      'ORDER BY "log"."time" DESC, "log"."id" DESC LIMIT 10 OFFSET 10',
    );
    expect(parameters).toEqual([
      'login',
      'website',
      '%A\\%\\_\\\\lice%',
      '2026-10-25T00:00:00+08:00',
      '2026-10-26T00:00:00+08:00',
      snapshotAt,
    ]);
  });

  it('allows a same-day range and uses an exclusive next-day boundary', async () => {
    await controller.list(
      plainToInstance(OperationLogQueryDto, {
        start: '2026-10-26',
        end: '2026-10-26',
      }),
    );
    const [sql, parameters] = querySql();
    expect(sql).toContain('"log"."time" >= $1::timestamptz');
    expect(sql).toContain(
      '"log"."time" < $2::timestamptz + interval \'24 hours\'',
    );
    expect(parameters).toEqual([
      '2026-10-26T00:00:00+08:00',
      '2026-10-26T00:00:00+08:00',
      snapshotAt,
    ]);
  });

  it.each(['start', 'end'])(
    'supports an independent %s boundary',
    async (field) => {
      await controller.list(
        plainToInstance(OperationLogQueryDto, { [field]: '2026-10-26' }),
      );
      const [sql, parameters] = querySql();
      expect(sql).toContain(
        field === 'start' ? '"log"."time" >= $1' : '"log"."time" < $1',
      );
      expect(parameters).toEqual(['2026-10-26T00:00:00+08:00', snapshotAt]);
    },
  );

  it('clears all conditions and ignores a whitespace-only operator', async () => {
    await controller.list(
      plainToInstance(OperationLogQueryDto, { actorName: '   ' }),
    );
    const [sql, parameters] = querySql();
    expect(sql).toContain('WHERE');
    expect(parameters).toEqual([snapshotAt]);
  });

  it('rejects reversed dates before accessing the repository', async () => {
    await expect(
      controller.list(
        plainToInstance(OperationLogQueryDto, {
          start: '2026-10-27',
          end: '2026-10-26',
        }),
      ),
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(findAndCount).not.toHaveBeenCalled();
  });

  it.each([
    { start: '2026-02-30' },
    { end: '2026-10-26T00:00:00Z' },
    { start: 'invalid' },
    { actorName: ['Alice'] },
    { actorName: 'a'.repeat(81) },
  ])('rejects invalid query input %j', (values) => {
    expect(
      validateSync(plainToInstance(OperationLogQueryDto, values)).length,
    ).toBeGreaterThan(0);
  });
});

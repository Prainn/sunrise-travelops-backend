import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.types';
import { WebsiteService } from '../website/website.service';
import { LanguageService } from './language.service';
import { ReviewMaterials } from './review-materials';
import { ReviewSettings } from './review-settings.service';
import { ReviewService } from './review.service';

describe('AI review availability', () => {
  const reviewSource = jest.fn();
  const current = jest.fn();
  const assertManager = jest.fn();
  const dbQuery = jest.fn().mockResolvedValue([]);
  let service: ReviewService;
  let languageService: LanguageService;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [
        ReviewService,
        LanguageService,
        {
          provide: DataSource,
          useValue: {
            manager: { query: jest.fn() },
            query: dbQuery,
          },
        },
        { provide: WebsiteService, useValue: { reviewSource } },
        {
          provide: ReviewMaterials,
          useValue: {
            links: jest.fn().mockResolvedValue({ mail: [], whatsapp: [] }),
          },
        },
        { provide: ReviewSettings, useValue: { current, assertManager } },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    service = module.get(ReviewService);
    languageService = module.get(LanguageService);
  });

  beforeEach(() => {
    dbQuery.mockReset().mockResolvedValue([]);
    assertManager.mockReset();
  });

  function availability({
    canEdit = true,
    locked = false,
    enabled = true,
    hasKey = true,
    valid = true,
  } = {}) {
    reviewSource.mockResolvedValue({
      inquiry: {
        id: 'inquiry',
        version: 1,
        destinations: [],
        hasActiveTour: locked,
      },
      itinerary: { version: 2, status: 'draft', days: [] },
      preview: { issues: [{ severity: valid ? 'WARNING' : 'ERROR' }] },
      config: {
        cities: [],
        hotels: [],
        attractions: [],
        routes: [],
        patterns: [],
      },
    });
    current.mockResolvedValue({
      enabled,
      encrypted_key: hasKey ? 'fixture' : null,
    });
    return service.availability('itinerary', {
      permissions: canEdit ? ['website:itinerary:update'] : [],
    } as AuthenticatedUser);
  }

  it('returns empty arrays when only a warning remains', async () => {
    await expect(availability()).resolves.toMatchObject({
      eligible: true,
      reasons: [],
      reasonCodes: [],
      warnings: [{ severity: 'WARNING' }],
    });
  });

  it.each([
    [{ canEdit: false }, 'no_permission', '无行程操作权限'],
    [{ locked: true }, 'locked', '行程或询盘已锁定'],
    [{ enabled: false }, 'disabled', 'AI 审查已停用'],
    [{ hasKey: false }, 'missing_api_key', '未配置 DeepSeek API Key'],
    [{ valid: false }, 'validation_errors', '当前版本未通过全部行程校验'],
  ] as const)(
    'maps %j to its reason code and message',
    async (conditions, code, message) => {
      await expect(availability(conditions)).resolves.toMatchObject({
        eligible: false,
        reasonCodes: [code],
        reasons: [message],
      });
    },
  );

  it('keeps simultaneous reasons in their original order', async () => {
    await expect(
      availability({
        canEdit: false,
        locked: true,
        enabled: false,
        hasKey: false,
        valid: false,
      }),
    ).resolves.toMatchObject({
      eligible: false,
      reasonCodes: [
        'no_permission',
        'locked',
        'disabled',
        'missing_api_key',
        'validation_errors',
      ],
      reasons: [
        '无行程操作权限',
        '行程或询盘已锁定',
        'AI 审查已停用',
        '未配置 DeepSeek API Key',
        '当前版本未通过全部行程校验',
      ],
    });
  });

  it('filters review records by actor nickname, recorded name or username', async () => {
    dbQuery
      .mockResolvedValueOnce([{ total: 1 }])
      .mockResolvedValueOnce([{ id: 'r1' }]);
    const res = await service.list(
      { page: 1, pageSize: 20, actor: '  mango  ', status: 'completed' },
      {} as AuthenticatedUser,
    );
    expect(res).toEqual({
      list: [{ id: 'r1' }],
      total: 1,
      page: 1,
      pageSize: 20,
    });
    const [countSql, countParams] = dbQuery.mock.calls[0] as [
      string,
      unknown[],
    ];
    expect(countSql).toContain('LEFT JOIN users au ON au.id=r.actor_id');
    expect(countSql).toContain('strpos(lower(au.nickname),lower($1))>0');
    expect(countSql).toContain('strpos(lower(r.actor_name),lower($1))>0');
    expect(countSql).toContain('strpos(lower(au.username),lower($1))>0');
    expect(countSql).toContain('r.status=$2');
    expect(countParams).toEqual(['mango', 'completed']);
  });

  it('filters language records by status', async () => {
    dbQuery
      .mockResolvedValueOnce([{ total: 2 }])
      .mockResolvedValueOnce([{ id: 'l1' }]);
    const res = await languageService.list(
      {
        page: 2,
        pageSize: 10,
        mode: 'translate',
        status: 'failed',
        actor: 'mango',
      },
      {} as AuthenticatedUser,
    );
    expect(res).toEqual({
      list: [{ id: 'l1' }],
      total: 2,
      page: 2,
      pageSize: 10,
    });
    const [countSql, countParams] = dbQuery.mock.calls[0] as [
      string,
      unknown[],
    ];
    const [listSql, listParams] = dbQuery.mock.calls[1] as [string, unknown[]];
    expect(countSql).toContain('AND ($2::text IS NULL OR t.status=$2)');
    expect(countParams).toEqual([
      'translate',
      'failed',
      null,
      null,
      'mango',
      '',
    ]);
    expect(listSql).toContain('LIMIT $7 OFFSET $8');
    expect(listParams).toEqual([
      'translate',
      'failed',
      null,
      null,
      'mango',
      '',
      10,
      10,
    ]);
  });
});

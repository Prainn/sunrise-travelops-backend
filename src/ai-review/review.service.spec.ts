import { Test } from '@nestjs/testing';
import { DataSource } from 'typeorm';
import type { AuthenticatedUser } from '../auth/auth.types';
import { WebsiteService } from '../website/website.service';
import { ReviewMaterials } from './review-materials';
import { ReviewSettings } from './review-settings.service';
import { ReviewService } from './review.service';

describe('AI review availability', () => {
  const reviewSource = jest.fn();
  const current = jest.fn();
  let service: ReviewService;
  beforeAll(async () => {
    const module = await Test.createTestingModule({
      providers: [
        ReviewService,
        {
          provide: DataSource,
          useValue: {
            manager: { query: jest.fn() },
            query: jest.fn().mockResolvedValue([]),
          },
        },
        { provide: WebsiteService, useValue: { reviewSource } },
        {
          provide: ReviewMaterials,
          useValue: {
            links: jest.fn().mockResolvedValue({ mail: [], whatsapp: [] }),
          },
        },
        { provide: ReviewSettings, useValue: { current } },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    service = module.get(ReviewService);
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
});

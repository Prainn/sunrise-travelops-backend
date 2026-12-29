import { QueryFailedError } from 'typeorm';
import { normalizeDatabaseError } from '../common/filters/api-exception.filter';
import {
  CallHandler,
  CanActivate,
  ExecutionContext,
  HttpException,
  Injectable,
  Logger,
  NestInterceptor,
} from '@nestjs/common';
import { Observable, catchError, from, mergeMap, throwError } from 'rxjs';
import { LOGIN_SCOPES } from '../users/user-identity.entity';
import {
  additionalCommand,
  isUserAction,
  writesOwnSuccess,
} from './operation-routes';
import { Request } from 'express';
import { AuthenticatedUser } from '../auth/auth.types';
import { BusinessException } from '../common/exceptions/business.exception';
import {
  OperationCategory,
  OperationEntry,
  OperationResult,
  OperationLogsService,
} from './operation-logs.service';

export type AuditActor = Pick<AuthenticatedUser, 'id' | 'username' | 'scope'>;
export type AuditRequest = Request & {
  auditActor?: AuditActor;
  auditGuardFailure?: (status: number, code: string) => Promise<void>;
  user?: AuthenticatedUser;
  menuPermissionChange?: unknown;
  tourGuideServiceChange?: unknown;
};
type Action = {
  category: OperationCategory;
  label: string;
  parentKey?: string;
  resultId?: boolean;
  uploadId?: 'assetId' | 'imageId';
  pending?: boolean;
};

const resources: Record<string, string> = {
  AgenciesController: '组团社',
  CitiesController: '城市',
  HotelsController: '酒店',
  RestaurantsController: '餐厅',
  AttractionsController: '景点',
  TransportsController: '车型',
  GuidesController: '导游价格',
  GuidePeopleController: '导游',
  FlightsController: '航班信息',
};

function actionFor(
  controller: string,
  handler: string,
  body: Record<string, unknown>,
  ledgerUnit?: unknown,
): Action | null {
  if (
    controller === 'MediaController' &&
    ['create', 'update', 'remove', 'retry'].includes(handler)
  )
    return {
      category: 'system-category',
      label: (
        {
          create: '上传OSS资源',
          update: '编辑OSS资源',
          remove: '删除OSS资源',
          retry: '重新归档媒体文件',
        } as Record<string, string>
      )[handler],
      resultId: handler === 'create',
    };
  if (controller === 'WhatsappController' && handler === 'uploadBatch')
    return {
      category: 'business-category',
      label: '批量上传WhatsApp图片草稿',
      parentKey: 'id',
    };
  if (controller === 'WhatsappController' && handler === 'retryEvent')
    return { category: 'system-category', label: '重新处理接收事件' };
  if (
    controller === 'WhatsappController' &&
    (handler === 'uploadImage' || handler === 'uploadDocument')
  )
    return {
      category: 'business-category',
      label:
        handler === 'uploadImage'
          ? '上传WhatsApp图片草稿'
          : '上传WhatsApp文件草稿',
      resultId: true,
      parentKey: 'id',
    };
  if (controller === 'WhatsappController' && handler === 'updateRuntime')
    return { category: 'system-category', label: '修改WhatsApp收发开关' };
  if (controller === 'WhatsappQuickRepliesController') {
    if (handler === 'create')
      return {
        category: 'business-category',
        label: '新增WhatsApp快捷回复',
        resultId: true,
      };
    if (handler === 'update')
      return { category: 'business-category', label: '编辑WhatsApp快捷回复' };
  }
  if (controller === 'NotificationSettingsController' && handler === 'update')
    return { category: 'system-category', label: '配置飞书通知开关' };
  if (controller === 'MenuPermissionsController' && handler === 'save')
    return { category: 'system-category', label: '配置菜单权限' };
  if (controller === 'AuthController') {
    if (handler === 'login') return { category: 'login', label: '登录' };
    if (handler === 'logout') return { category: 'login', label: '退出登录' };
    if (handler === 'changePassword')
      return { category: 'user', label: '本人修改密码' };
    if (handler === 'updateProfile')
      return { category: 'user', label: '编辑本人资料' };
  }
  if (
    controller === 'ShengxuLedgersController' ||
    controller === 'DirectLedgersController'
  ) {
    const ledger =
      controller === 'ShengxuLedgersController'
        ? '盛旭台账'
        : ledgerUnit === 'linxi'
          ? '霖熹台账'
          : ledgerUnit === 'website'
            ? '独立站台账'
            : '直客台账';
    const labels: Record<string, string> = {
      create: `新增${ledger}`,
      update: `编辑${ledger}`,
      delete: `删除${ledger}`,
      ...(controller === 'DirectLedgersController'
        ? {
            review: `审核${ledger}`,
            operate: `保存${ledger}操作信息`,
            convert: `${ledger}成团`,
          }
        : {}),
    };
    return labels[handler]
      ? { category: 'ledger', label: labels[handler] }
      : null;
  }
  if (controller === 'WebsiteVisitsController') {
    if (handler === 'confirm')
      return { category: 'website-visit', label: '确认独立站访问记录' };
    if (handler === 'create')
      return {
        category: 'website-visit',
        label: '从访问记录新增询盘',
        parentKey: 'id',
        resultId: true,
      };
    if (handler === 'export')
      return { category: 'website-visit', label: '导出独立站访问记录' };
  }
  if (controller === 'InquiriesController') {
    const actions: Record<string, Action> = {
      create: { category: 'inquiry', label: '新增询盘', resultId: true },
      update: { category: 'inquiry', label: '编辑询盘' },
      addFollowUp: { category: 'inquiry', label: '新增询盘跟进' },
      transfer: { category: 'inquiry', label: '转交询盘' },
      archive: { category: 'inquiry', label: '归档询盘' },
      delete: { category: 'inquiry', label: '删除询盘' },
      parseDocument: { category: 'inquiry', label: '解析询盘文档' },
      contact: {
        category: 'resource',
        label: '新增组团社联系人',
        parentKey: 'id',
        resultId: true,
      },
      createPlan: {
        category: 'itinerary',
        label: '新增行程',
        parentKey: 'id',
        resultId: true,
      },
    };
    return actions[handler] ?? null;
  }
  if (controller === 'ItinerariesController') {
    const actions: Record<string, Action> = {
      save: { category: 'itinerary', label: '保存行程' },
      copy: {
        category: 'itinerary',
        label: '复制行程',
        parentKey: 'id',
        resultId: true,
      },
      confirm: { category: 'quotation', label: '确认报价' },
      downloadClick: { category: 'quotation', label: '报价下载点击' },
    };
    return actions[handler] ?? null;
  }
  if (controller === 'TripCardsController') {
    const actions: Record<string, Action> = {
      upload: {
        category: 'trip-card',
        label: '上传行程卡片图片',
        uploadId: 'imageId',
      },
      select: {
        category: 'trip-card',
        label: body.previousCardId
          ? '更换行程卡片采用方案'
          : '确认行程卡片采用方案',
        parentKey: 'id',
        resultId: true,
      },
      createManual: {
        category: 'trip-card',
        label: '手动新建行程卡片',
        resultId: true,
      },
      updateManual: { category: 'trip-card', label: '编辑手动行程卡片记录' },
      save: { category: 'trip-card', label: '编辑行程卡片' },
      changeVisitImages: {
        category: 'trip-card',
        label: '更新行程卡片景点图片',
      },
      changeCityImages: {
        category: 'trip-card',
        label: '更新行程卡片城市图片',
      },
      generate: { category: 'trip-card', label: '生成行程卡片文案' },
      publish: {
        category: 'trip-card',
        label: '提交发布行程卡片',
        pending: true,
      },
      revoke: { category: 'trip-card', label: '撤销行程卡片' },
    };
    return actions[handler] ?? null;
  }
  if (controller === 'VehicleGalleryController') {
    const actions: Record<string, Action> = {
      uploadBatch: {
        category: 'website-config',
        label: '批量上传独立站车型照片',
      },
      upload: {
        category: 'website-config',
        label: '上传独立站车型照片',
        uploadId: 'assetId',
      },
      create: {
        category: 'website-config',
        label: '新增独立站车型',
        resultId: true,
      },
      save: { category: 'website-config', label: '编辑独立站车型' },
      remove: { category: 'website-config', label: '删除独立站车型' },
    };
    return actions[handler] ?? null;
  }
  if (controller === 'CustomersController') {
    const actions: Record<string, Action> = {
      update: { category: 'customer', label: '编辑客户资料' },
      mail: {
        category: 'customer',
        label: '编辑客户邮件来源',
        parentKey: 'messageId',
      },
      whatsapp: {
        category: 'customer',
        label: '编辑客户 WhatsApp 来源',
        parentKey: 'conversationId',
      },
    };
    return actions[handler] ?? null;
  }
  if (controller === 'AssistantController') {
    const labels: Record<string, string> = {
      saveSettings: '修改助手配置',
      check: '检查模型连接',
      createEntry: '新增知识草稿',
      editEntry: '修改知识草稿',
      batchSubmit: '批量提交知识',
      batchApprove: '批量审核知识',
      batchPublish: '批量发布知识',
      submitEntry: '提交知识',
      approveEntry: '审核知识',
      returnEntry: '退回知识',
      publishEntry: '发布知识',
      disableEntry: '停用知识',
      recheckEntry: '复核知识',
      upload: '上传知识资料',
      download: '下载知识原件',
      removeFile: '移除知识原件',
      extract: '提取候选',
      decide: '处理候选',
      resources: '确认资源导入',
      newSession: '新建助手会话',
      editSession: '修改会话',
      removeSession: '删除会话',
      send: '发送助手消息',
      stop: '停止等待',
      feedback: '反馈助手回答',
      start: '核对定稿',
      changeForm: '处理建单任务',
      confirm: '确认创建行程',
    };
    return Object.hasOwn(labels, handler)
      ? { category: 'ai', label: labels[handler] }
      : null;
  }
  if (controller === 'ReviewController') {
    const actions: Record<string, Action> = {
      startLanguage: {
        category: 'ai',
        label: '提交语言助手任务',
        resultId: true,
        pending: true,
      },
      submitDocument: {
        category: 'ai',
        label: '提交文档审查',
        resultId: true,
        pending: true,
      },
      start: {
        category: 'ai',
        label: '提交行程审查',
        parentKey: 'id',
        resultId: true,
        pending: true,
      },
      save: { category: 'ai', label: '修改 AI 服务设置' },
      check: { category: 'ai', label: '测试 AI 服务连接' },
    };
    return actions[handler] ?? null;
  }
  if (controller === 'WhatsappAssistantController') {
    if (handler === 'preference')
      return { category: 'whatsapp', label: '设置 WhatsApp 会话助手' };
    if (handler === 'translate')
      return { category: 'whatsapp', label: '翻译 WhatsApp 消息' };
  }
  if (controller === 'WebsiteController') {
    const actions: Record<string, Action> = {
      create: { category: 'inquiry', label: '新增独立站询盘', resultId: true },
      update: { category: 'inquiry', label: '编辑独立站询盘' },
      transfer: { category: 'inquiry', label: '转交独立站询盘' },
      archive: { category: 'inquiry', label: '归档独立站询盘' },
      delete: { category: 'inquiry', label: '删除独立站询盘' },
      createItinerary: {
        category: 'itinerary',
        label: '新增独立站行程',
        parentKey: 'id',
        resultId: true,
      },
      saveItinerary: { category: 'itinerary', label: '保存独立站行程' },
      validateItinerary: { category: 'itinerary', label: '校验独立站行程' },
      copy: {
        category: 'itinerary',
        label: '复制独立站行程',
        parentKey: 'id',
        resultId: true,
      },
      generate: { category: 'itinerary', label: '生成独立站行程' },
      confirm: { category: 'quotation', label: '确认独立站报价' },
      downloadClick: { category: 'quotation', label: '独立站报价下载点击' },
      saveConfig: { category: 'website-config', label: '保存独立站资源' },
      createConfigRecord: {
        category: 'website-config',
        label: '新增独立站资源',
        resultId: true,
      },
      updateConfigRecord: {
        category: 'website-config',
        label: '编辑独立站资源',
      },
      deleteConfigRecord: {
        category: 'website-config',
        label: '删除独立站资源',
      },
    };
    return actions[handler] ?? null;
  }
  if (controller === 'ToursController') {
    if (handler === 'saveRating')
      return { category: 'guide-rating', label: '保存导游评分' };
    const labels: Record<string, string> = {
      create: '新增成团记录',
      update: '编辑成团记录',
      cancel: '撤销成团记录',
    };
    return labels[handler]
      ? { category: 'tour', label: labels[handler] }
      : null;
  }
  if (controller === 'GuideLeavesController') {
    const labels: Record<string, string> = {
      create: '新增导游请假',
      update: '编辑导游请假',
      delete: '删除导游请假',
    };
    return labels[handler]
      ? { category: 'guide-leave', label: labels[handler] }
      : null;
  }
  if (controller === 'UserManagementController') {
    const labels: Record<string, string> = {
      create: '新增用户',
      update: '编辑用户',
      delete: '删除用户',
      forceLogout: '强制用户下线',
      resetPassword: '重置用户密码',
      testFeishu: '发送飞书测试消息',
      updateCoordinatorDuty: '设置计调分工',
      updateBusinessGroup: '调整业务组成员',
    };
    if (labels[handler]) return { category: 'user', label: labels[handler] };
  }
  if (
    controller === 'BusinessGroupsController' &&
    ['create', 'update'].includes(handler)
  )
    return {
      category: 'user',
      label: handler === 'create' ? '新增业务组' : '维护业务组',
    };
  const dictionary =
    controller === 'SystemDictionariesController'
      ? '系统'
      : controller === 'SystemBusinessDictionariesController'
        ? '业务'
        : null;
  if (dictionary) {
    const verb = handler.startsWith('create')
      ? '新增'
      : handler.startsWith('update')
        ? '编辑'
        : handler.startsWith('delete')
          ? '删除'
          : null;
    if (verb)
      return {
        category:
          dictionary === '系统' ? 'system-category' : 'business-category',
        label: `${verb}${dictionary}分类${handler.includes('Item') ? '选项' : ''}`,
        parentKey: handler.includes('Item')
          ? dictionary === '系统'
            ? 'dictCode'
            : 'typeCode'
          : undefined,
      };
  }
  const resource = resources[controller];
  if (!resource) return null;
  const suffix = handler.includes('Price')
    ? '价格'
    : handler.includes('Contact')
      ? '联系人'
      : '';
  const verb = handler.startsWith('create')
    ? '新增'
    : handler.startsWith('update')
      ? '编辑'
      : handler.startsWith('delete')
        ? '删除'
        : null;
  if (!verb) return null;
  const statusOnly =
    handler === 'update' &&
    'status' in body &&
    Object.keys(body).every((key) => ['status', 'version'].includes(key));
  const label = statusOnly
    ? `${body.status === 'enabled' || body.status === 1 ? '启用' : '禁用'}${resource}`
    : `${verb}${resource}${suffix}`;
  const parentKey =
    suffix === '价格'
      ? controller === 'RestaurantsController'
        ? 'restaurantId'
        : 'attractionId'
      : suffix === '联系人'
        ? 'agencyId'
        : undefined;
  return { category: 'resource', label, parentKey };
}

function safeId(value: unknown): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const id = String(value);
  return /^(?:[0-9]{1,16}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(
    id,
  )
    ? id
    : undefined;
}

function safeCode(value: unknown) {
  return typeof value === 'string' &&
    /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)
    ? value
    : undefined;
}

function identity(req: AuditRequest, controller: string, handler: string) {
  const actor = req.auditActor ?? req.user;
  if (actor)
    return { actorId: actor.id, actorName: actor.username, scope: actor.scope };
  if (controller === 'AuthController' && handler === 'login') {
    const body = (req.body ?? {}) as Record<string, unknown>;
    return {
      actorId: null,
      actorName:
        typeof body.username === 'string' && body.username.trim()
          ? body.username.trim().slice(0, 80)
          : '未认证访客',
      scope: LOGIN_SCOPES.find((scope) => scope === body.scope) ?? 'unknown',
    };
  }
  return {
    actorId: null,
    actorName: '未认证访客',
    scope: 'unknown',
  };
}

function sendOutcome(item: Record<string, unknown>) {
  const messages: unknown[] = Array.isArray(item.messages)
    ? item.messages
    : [item];
  const states = new Set<string>();
  const ids: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== 'object') continue;
    const state = 'status' in message ? message.status : undefined;
    if (
      typeof state === 'string' &&
      [
        'queued',
        'sending',
        'accepted',
        'sent',
        'delivered',
        'read',
        'failed',
        'unknown',
      ].includes(state)
    )
      states.add(state);
    const id = safeId('id' in message ? message.id : undefined);
    if (id) ids.push(id);
  }
  let result: OperationResult = 'success';
  if (states.has('failed')) result = 'failure';
  else if (!states.size || states.has('unknown')) result = 'unknown';
  else if (['queued', 'sending', 'accepted'].some((s) => states.has(s)))
    result = 'pending';
  return {
    result,
    detail: { stage: 'send_requested', states: [...states], messageIds: ids },
  };
}

@Injectable()
export class OperationLogInterceptor implements CanActivate, NestInterceptor {
  private readonly logger = new Logger(OperationLogInterceptor.name);
  constructor(private readonly logs: OperationLogsService) {}

  // Nest guards precede interceptors. The exception filter finishes this attempt if a guard rejects it.
  canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<AuditRequest>();
    if (!isUserAction(req)) return true;
    req.auditGuardFailure = (status, code) =>
      this.record(context, undefined, { status, code, guard: true });
    return true;
  }

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest<AuditRequest>();
    delete request.auditGuardFailure;
    if (!isUserAction(request)) return next.handle();
    const direct = writesOwnSuccess(
      context.getClass().name,
      context.getHandler().name,
    );
    return next.handle().pipe(
      catchError((error: unknown) => {
        const dbError =
          error instanceof QueryFailedError
            ? normalizeDatabaseError(error.driverError)
            : undefined;
        const status =
          error instanceof HttpException
            ? error.getStatus()
            : (dbError?.status ?? 500);
        const code =
          error instanceof BusinessException ? error.code : dbError?.code;
        // Preserve the original error, including when both audit stores are unavailable.
        return from(
          this.record(context, undefined, { status, code }).catch(() =>
            this.logger.error('Failed to persist the rejected operation'),
          ),
        ).pipe(mergeMap(() => throwError(() => error)));
      }),
      mergeMap((result: unknown) =>
        direct
          ? [result]
          : from(this.record(context, result).then(() => result)),
      ),
    );
  }

  private async record(
    context: ExecutionContext,
    response: unknown,
    error?: { status: number; code?: string; guard?: boolean },
  ) {
    const req = context.switchToHttp().getRequest<AuditRequest>();
    const controller = context.getClass().name;
    const handler = context.getHandler().name;
    const body = (
      req.body && typeof req.body === 'object' ? req.body : {}
    ) as Record<string, unknown>;
    const params = req.params ?? {};
    const query = req.query ?? {};
    const value =
      response && typeof response === 'object' && 'data' in response
        ? response.data
        : response;
    const item = (value && typeof value === 'object' ? value : {}) as Record<
      string,
      unknown
    >;
    const unit =
      item.businessUnit ??
      (req.user?.scope === 'headquarters'
        ? handler === 'create'
          ? body.businessUnit
          : undefined
        : req.user?.scope);
    const action: Action | null =
      actionFor(controller, handler, body, unit) ??
      additionalCommand(controller, handler);
    if (!action) return;
    const actor = identity(req, controller, handler);
    let result: OperationEntry['result'] = error
      ? [401, 403, 429].includes(error.status)
        ? 'denied'
        : 'failure'
      : action.pending
        ? 'pending'
        : 'success';
    const details: Record<string, unknown> = {};
    if (handler === 'uploadBatch' && Array.isArray(value)) {
      const rows = value as {
        ok: boolean;
        value?: { id?: string; assetId?: string };
      }[];
      details.total = rows.length;
      details.failed = rows.filter((row) => !row.ok).length;
      details.completed = rows.filter((row) => row.ok).length;
      details.assetIds = rows
        .filter((row) => row.ok)
        .map((row) => safeId(row.value?.id ?? row.value?.assetId));
      if (details.completed === 0) result = 'failure';
    }
    const parent = action.parentKey ? params[action.parentKey] : undefined;
    if (parent)
      details.parentId = ['dictCode', 'typeCode'].includes(action.parentKey!)
        ? safeCode(parent)
        : safeId(parent);
    if (
      controller === 'NotificationSettingsController' &&
      handler === 'update'
    ) {
      details.notificationType = safeCode(params.type);
      if (typeof body.enabled === 'boolean')
        details.enabled = String(body.enabled);
      if (typeof body.version === 'number') details.version = body.version;
      if (body.sendWindow === null) details.sendWindow = '全天';
      else if (body.sendWindow && typeof body.sendWindow === 'object') {
        const window = body.sendWindow as Record<string, unknown>;
        const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
        if (
          typeof window.start === 'string' &&
          typeof window.end === 'string' &&
          clock.test(window.start) &&
          clock.test(window.end)
        )
          details.sendWindow = `${window.start}–${window.end}`;
      }
    }
    if (req.menuPermissionChange && !error)
      Object.assign(details, req.menuPermissionChange);
    if (
      controller === 'ToursController' &&
      !error &&
      req.tourGuideServiceChange
    )
      Object.assign(details, req.tourGuideServiceChange);
    if (handler === 'saveRating') details.guideId = safeId(params.guideId);
    if (controller === 'TripCardsController') {
      if (handler === 'select') {
        details.itineraryId = safeId(body.itineraryId);
        if (body.previousCardId)
          details.previousCardId = safeId(body.previousCardId);
      }
      if (
        [
          'save',
          'updateManual',
          'changeCityImages',
          'changeVisitImages',
          'publish',
          'revoke',
          'generate',
        ].includes(handler)
      ) {
        const version =
          !error &&
          [
            'save',
            'updateManual',
            'changeCityImages',
            'changeVisitImages',
            'publish',
          ].includes(handler)
            ? item.version
            : body.version;
        if (typeof version === 'number' && Number.isSafeInteger(version))
          details.version = version;
      }
    }
    if (
      !error &&
      ['ReviewController', 'AssistantController'].includes(controller) &&
      handler === 'check'
    )
      result =
        item.ok === true
          ? 'success'
          : item.ok === false
            ? 'failure'
            : 'unknown';
    if (
      controller === 'AssistantController' &&
      ['batchSubmit', 'batchApprove', 'batchPublish'].includes(handler)
    ) {
      if (Array.isArray(body.items)) details.total = body.items.length;
      if (!error && Array.isArray(item.failed)) {
        details.completed = item.completed;
        details.failed = item.failed.length;
        details.pending = item.pending;
        if (item.completed === 0) result = 'failure';
      }
    }
    if (controller === 'WhatsappAssistantController' && handler === 'translate')
      details.messageId = safeId(params.messageId);
    if (
      (controller === 'MailController' ||
        controller === 'WhatsappController') &&
      handler === 'linkBusiness'
    ) {
      details.inquiryId = safeId(body.inquiryId);
      if (body.ledgerId) details.ledgerId = safeId(body.ledgerId);
    }
    if (controller === 'WebsiteController' && handler.endsWith('ConfigRecord'))
      details.group = safeCode(params.group);
    if (!error && controller === 'MailController' && handler === 'send') {
      const outcome = sendOutcome({
        id: item.id,
        status: item.state === 'preparing' ? 'queued' : item.state,
      });
      result = outcome.result;
      if (
        body.asNew === true &&
        safeId(item.threadId) &&
        item.threadId !== params.id
      ) {
        action.label = '转为新邮件并发送';
        details.newThreadId = safeId(item.threadId);
      }
      Object.assign(details, outcome.detail);
    }
    if (controller === 'WhatsappController' && params.messageId)
      details.messageId = safeId(params.messageId);
    if (controller === 'MenuPermissionsController' && error)
      details.roleCode = safeCode(params.roleCode);
    if (controller === 'WebsiteVisitsController' && handler === 'export') {
      for (const key of ['start', 'end'])
        if (
          typeof query[key] === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(query[key])
        )
          details[key] = query[key];
      if (!error) details.stage = 'stream_started';
    }
    if (!error && controller === 'WhatsappController') {
      if (
        [
          'send',
          'sendVehicle',
          'sendDocument',
          'sendImageBatch',
          'retry',
          'react',
        ].includes(handler)
      ) {
        const outcome = sendOutcome(item);
        Object.assign(details, outcome.detail);
        result = outcome.result;
      }
      if (handler === 'documentDownload') details.stage = 'link_issued';
    }
    if (!error && handler === 'downloadClick')
      details.stage = 'download_requested';
    if (error) {
      details.statusCode = error.status;
      if (error.code) details.errorCode = error.code;
      if (error.guard) details.stage = 'guard';
    }
    const id = safeId(
      action.uploadId
        ? item[action.uploadId]
        : action.resultId
          ? item.id
          : (params.id ??
            params.priceId ??
            params.contactId ??
            params.messageId ??
            item.id ??
            (controller === 'AuthController' ? actor.actorId : undefined)),
    );
    const data = { ...(id ? { recordId: id } : {}), ...details };
    if (!Object.values(data).some((v) => v !== undefined) || (!id && !error))
      Object.assign(data, { operation: controller + '.' + handler });
    await this.logs.append([
      {
        ...actor,
        category: action.category,
        action: action.label,
        success: result === 'success',
        result,
        ip: (req.ip ?? '').slice(0, 64),
        detail: JSON.stringify(data),
      },
    ]);
  }
}

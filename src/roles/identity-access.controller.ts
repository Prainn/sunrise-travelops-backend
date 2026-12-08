import { identityNotificationItems } from '../notifications/identity-notifications';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Put,
} from '@nestjs/common';
import { IsInt, IsObject, Min } from 'class-validator';
import { DataSource, EntityManager } from 'typeorm';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { Permissions } from '../auth/decorators/permissions.decorator';
import { isFullAdministrator } from '../auth/account-access';
import type { AuthenticatedUser } from '../auth/auth.types';
import { PERMISSION_DEFINITIONS } from '../auth/permissions';
import { OperationLogEntity } from '../operation-logs/operation-log.entity';
import { UserIdentityEntity } from '../users/user-identity.entity';
import { BusinessException } from '../common/exceptions/business.exception';
import { MenuPermissionsService } from './menu-permissions.service';
import { MENU_GROUPS } from './menu-definitions';
import {
  expandInquirySettings,
  personalPageKey,
  identityDefaults,
  resolveIdentityAccess,
  type AccessSettings,
} from './identity-access';

class SaveIdentityAccessDto {
  @IsInt() @Min(0) version: number;
  @IsObject() settings: AccessSettings;
}

@Controller('system/identity-access')
export class IdentityAccessController {
  constructor(
    private readonly db: DataSource,
    private readonly menus: MenuPermissionsService,
  ) {}

  private async context(
    manager: EntityManager,
    id: string,
    actor: AuthenticatedUser,
  ) {
    if (!isFullAdministrator(actor))
      throw new BusinessException({
        code: 'AUTH_FORBIDDEN',
        status: 403,
        message: '没有个人权限管理资格',
      });
    const identity = await manager.findOne(UserIdentityEntity, {
      where: { id },
      relations: { roles: true, user: true },
    });
    if (
      !identity ||
      identity.user.deletedAt ||
      isFullAdministrator({
        ...identity,
        roles: identity.roles.map((r) => r.code),
      })
    )
      throw new BusinessException({
        code: 'NOT_FOUND',
        status: 404,
        message: '无可配置身份',
      });
    const stored = (
      await manager.query<{ version: number; settings: AccessSettings }[]>(
        'SELECT version,settings FROM identity_access_settings WHERE identity_id=$1',
        [id],
      )
    )[0];
    const { roles, eligible, permissions } = identityDefaults(identity);
    const roleMenus = await this.menus.snapshot(identity.scope, roles, manager);
    const settings = stored?.settings ?? {};
    const effective = resolveIdentityAccess(identity, roleMenus, settings);
    const pages = MENU_GROUPS.flatMap((group) =>
      group.children
        .filter(
          (node) =>
            node.scopes.includes(identity.scope) &&
            node.permissions.some((code) => eligible.has(code)),
        )
        .map((node) => ({
          key: personalPageKey(node),
          group: group.title,
          title: node.title,
          inherited: roleMenus.includes(node.menuKey),
          effective: effective.allowedRoutes.includes(node.routeName),
        })),
    );
    const actions = [...eligible].map((key) => ({
      key,
      label: PERMISSION_DEFINITIONS[key],
      inherited: permissions.includes(key),
      effective: effective.permissions.includes(key),
    }));
    const notifications = identityNotificationItems(identity.scope, {
      roles,
      username: identity.username,
      settings,
    });
    const keys = new Set(
      [...pages, ...actions, ...notifications].map((entry) => entry.key),
    );
    const visibleSettings = Object.fromEntries(
      Object.entries(expandInquirySettings(settings)).filter(([key]) =>
        keys.has(key),
      ),
    );
    return {
      version: stored?.version ?? 0,
      settings: visibleSettings,
      pages,
      actions,
      notifications,
    };
  }

  @Get(':id')
  @Permissions('sys:identity-access:manage')
  get(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.context(this.db.manager, id, actor);
  }

  @Put(':id')
  @Permissions('sys:identity-access:manage')
  save(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() input: SaveIdentityAccessDto,
    @CurrentUser() actor: AuthenticatedUser,
  ) {
    return this.db.transaction(async (manager) => {
      if (!isFullAdministrator(actor))
        throw new BusinessException({
          code: 'AUTH_FORBIDDEN',
          status: 403,
          message: '没有个人权限管理资格',
        });
      await manager.query(
        'SELECT id FROM user_identities WHERE id=$1 FOR UPDATE',
        [id],
      );
      const before = await this.context(manager, id, actor);
      if (before.version !== input.version)
        throw new BusinessException({
          code: 'CONFLICT',
          status: 409,
          message: '权限设置已更新，请重新打开',
        });
      const keys = new Set(
        [...before.pages, ...before.actions, ...before.notifications].map(
          (row) => row.key,
        ),
      );
      if (
        Object.entries(input.settings).some(
          ([key, value]) => !keys.has(key) || typeof value !== 'boolean',
        )
      )
        throw new BusinessException({
          code: 'VALIDATION_ERROR',
          status: 400,
          message: '权限设置包含无效项目',
        });
      await manager.query(
        'INSERT INTO identity_access_settings(identity_id,version,settings) VALUES($1,1,$2::jsonb) ON CONFLICT(identity_id) DO UPDATE SET version=identity_access_settings.version+1,settings=excluded.settings',
        [id, JSON.stringify(input.settings)],
      );
      await manager.query(
        'DELETE FROM auth_account_sessions WHERE identity_id=$1',
        [id],
      );
      await manager.insert(OperationLogEntity, {
        category: 'system',
        action: '设置个人权限',
        success: true,
        result: 'success',
        actorId: actor.id,
        actorName: actor.username,
        scope: actor.scope,
        detail: JSON.stringify({
          identityId: id,
          before: before.settings,
          after: input.settings,
        }),
      });
      return this.context(manager, id, actor);
    });
  }
}

import { AccountLinksService } from '../users/account-links.service';
import { lockAccountLinks } from '../users/account-links.rules';
import { OperationLogEntity } from '../operation-logs/operation-log.entity';
import { UpdateProfileDto } from './dto/update-profile.dto';
import {
  UserIdentityEntity,
  LoginScope,
  SCOPE_NAMES,
} from '../users/user-identity.entity';
import { chatManager } from '../whatsapp/whatsapp.policy';
import {
  resolveIdentityAccess,
  type AccessSettings,
} from '../roles/identity-access';
import { PERMISSION_DEFINITIONS } from './permissions';
import { UserLoginRecordEntity } from './user-login-record.entity';
import { DEPARTMENT_OPTIONS } from '../users/user-management.constants';
import {
  UserProfileResponse,
  ProfileSecurityResponse,
} from './dto/auth-response.dto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { JwtService, JwtSignOptions } from '@nestjs/jwt';
import { InjectRepository } from '@nestjs/typeorm';
import * as argon2 from 'argon2';
import { EntityManager, IsNull, Repository } from 'typeorm';
import { ErrorCode } from '../common/constants/error-code';
import { BusinessException } from '../common/exceptions/business.exception';
import { UserEntity, UserStatus } from '../users/user.entity';
import type { AuditActor } from '../operation-logs/operation-log.interceptor';
import { AuthenticatedUser, AuthTokens, JwtPayload } from './auth.types';
import { MenuPermissionsService } from '../roles/menu-permissions.service';
import { allowedMenuKeys, validMenuSnapshot } from '../roles/menu-definitions';
import {
  isHeadquartersBoss,
  isHeadquartersBusinessAdmin,
} from './account-access';

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(UserEntity)
    private readonly users: Repository<UserEntity>,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    @InjectRepository(UserLoginRecordEntity)
    private readonly loginRecords: Repository<UserLoginRecordEntity>,
    private readonly menus: MenuPermissionsService,
    private readonly links: AccountLinksService,
  ) {}

  async login(
    username: string,
    password: string,
    client: { ip: string; userAgent: string },
    scope: LoginScope,
    onAuthenticated?: (actor: AuditActor) => void,
  ): Promise<AuthTokens> {
    const identity = await this.users.manager.findOne(UserIdentityEntity, {
      where: { username, scope },
      relations: { user: true, roles: true },
    });
    const user = identity?.user;
    if (
      !user ||
      user.deletedAt ||
      user.status !== UserStatus.Enabled ||
      !identity?.roles.some((r) => r.isEnabled) ||
      !(await argon2.verify(user.passwordHash, password))
    ) {
      throw new BusinessException({
        code: ErrorCode.AUTH_INVALID_CREDENTIALS,
        message: '用户名或密码错误',
        status: HttpStatus.UNAUTHORIZED,
      });
    }
    const tokens = await this.users.manager.transaction(async (manager) => {
      await lockAccountLinks(manager);
      const current = await manager.findOne(UserIdentityEntity, {
        where: { id: identity.id },
        relations: { user: true, roles: true },
      });
      if (
        !current?.user ||
        current.user.deletedAt ||
        current.user.status !== UserStatus.Enabled ||
        current.user.passwordHash !== user.passwordHash ||
        !current.roles.some((r) => r.isEnabled)
      )
        throw new BusinessException({
          code: 'AUTH_INVALID_CREDENTIALS',
          message: '用户名或密码错误',
          status: HttpStatus.UNAUTHORIZED,
        });
      return this.issueTokens(current.user, current, undefined, manager);
    });
    await this.loginRecords.save(
      this.loginRecords.create({
        userId: user.id,
        ip: client.ip.slice(0, 64),
        userAgent: client.userAgent.slice(0, 512),
      }),
    );
    onAuthenticated?.({
      id: user.id,
      username: identity.username,
      scope: identity.scope,
    });
    return tokens;
  }

  async refresh(refreshToken: string): Promise<AuthTokens> {
    let payload: JwtPayload;
    try {
      payload = await this.jwt.verifyAsync<JwtPayload>(refreshToken, {
        secret: this.config.getOrThrow<string>('REFRESH_TOKEN_SECRET'),
      });
    } catch {
      throw this.invalidRefreshToken();
    }

    if (
      payload.type !== 'refresh' ||
      !payload.identityId ||
      !payload.scope ||
      !validMenuSnapshot(payload.menuKeys)
    ) {
      throw this.invalidRefreshToken();
    }

    return this.users.manager.transaction(async (manager) => {
      const session = await this.requireSession(manager, payload, true);
      const identity = await manager.findOne(UserIdentityEntity, {
        where: {
          id: payload.identityId,
          userId: payload.sub,
          scope: payload.scope,
        },
        relations: { user: true, roles: true },
      });
      if (
        !identity?.user ||
        identity.user.deletedAt ||
        identity.user.status !== UserStatus.Enabled ||
        !identity.roles.some((r) => r.isEnabled) ||
        !(await this.verifyRefreshTokenHash(
          session.refreshTokenHash,
          refreshToken,
        ))
      )
        throw this.invalidRefreshToken();
      return this.issueTokens(
        identity.user,
        identity,
        undefined,
        manager,
        { id: payload.sid!, version: payload.sv! },
        undefined,
        session.originUserId ?? identity.user.id,
      );
    });
  }

  private hashRefreshToken(refreshToken: string): string {
    const secret = this.config.getOrThrow<string>('REFRESH_TOKEN_SECRET');
    return `hmac-sha256:${createHmac('sha256', secret).update(refreshToken).digest('hex')}`;
  }

  private async verifyRefreshTokenHash(
    storedHash: string,
    refreshToken: string,
  ): Promise<boolean> {
    if (storedHash.startsWith('hmac-sha256:')) {
      const expected = Buffer.from(this.hashRefreshToken(refreshToken), 'utf8');
      const actual = Buffer.from(storedHash, 'utf8');
      return (
        expected.length === actual.length && timingSafeEqual(expected, actual)
      );
    }
    if (storedHash.startsWith('$argon2')) {
      return argon2.verify(storedHash, refreshToken);
    }
    return false;
  }

  private async requireSession(
    manager: EntityManager,
    payload: Pick<JwtPayload, 'sid' | 'sv' | 'sub' | 'identityId'>,
    forUpdate = false,
  ) {
    if (!payload.sid || !Number.isInteger(payload.sv))
      throw this.invalidRefreshToken();
    const [session] = await manager.query<
      {
        refreshTokenHash: string;
        accessSettings: AccessSettings;
        originUserId: string | null;
      }[]
    >(
      `SELECT access_settings AS "accessSettings", refresh_token_hash AS "refreshTokenHash", origin_user_id AS "originUserId" FROM auth_account_sessions WHERE id=$1 AND version=$2 AND user_id=$3 AND identity_id=$4 AND expires_at>now()${forUpdate ? ' FOR UPDATE' : ''}`,
      [payload.sid, payload.sv, payload.sub, payload.identityId],
    );
    if (!session) throw this.invalidRefreshToken();
    return session;
  }

  async logout(actor: AuthenticatedUser): Promise<void> {
    await this.users.manager.query(
      'DELETE FROM auth_account_sessions WHERE id=$1 AND user_id=$2 AND version=$3',
      [actor.sessionId, actor.id, actor.sessionVersion],
    );
  }

  linkedAccounts(actor: AuthenticatedUser) {
    return this.links.switchTargets(actor);
  }

  async switchAccount(
    actor: AuthenticatedUser,
    targetUserId: string,
    ip: string | undefined,
  ): Promise<AuthTokens> {
    return this.users.manager.transaction(async (manager) => {
      await lockAccountLinks(manager);
      const currentSession = await this.requireSession(
        manager,
        {
          sid: actor.sessionId,
          sv: actor.sessionVersion,
          sub: actor.id,
          identityId: actor.identityId,
        },
        true,
      );
      const target = await this.links.requireTarget(
        manager,
        actor,
        targetUserId,
      );
      const tokens = await this.issueTokens(
        target.user,
        target,
        undefined,
        manager,
        { id: actor.sessionId!, version: actor.sessionVersion! + 1 },
        undefined,
        currentSession.originUserId ?? actor.id,
      );
      if (ip !== undefined)
        await manager.insert(OperationLogEntity, {
          category: 'login',
          action: '切换账号',
          success: true,
          result: 'success',
          actorId: actor.id,
          actorName: actor.username,
          scope: actor.scope,
          ip: ip.slice(0, 64),
          detail: JSON.stringify({
            sessionId: actor.sessionId,
            fromUserId: actor.id,
            fromIdentityId: actor.identityId,
            toUserId: target.userId,
            toIdentityId: target.id,
            toScope: target.scope,
          }),
        });
      return tokens;
    });
  }

  async getCurrentUser(
    userId: string,
    identityId: string,
    scope: LoginScope,
    menuKeys: string[],
    sessionId?: string,
    sessionVersion?: number,
  ): Promise<AuthenticatedUser> {
    if (!identityId || !scope) throw this.invalidRefreshToken();
    let settings: AccessSettings;
    try {
      const session = await this.requireSession(this.users.manager, {
        sid: sessionId,
        sv: sessionVersion,
        sub: userId,
        identityId,
      });
      settings = session.accessSettings;
    } catch (error) {
      if (!(error instanceof BusinessException)) throw error;
      throw new BusinessException({
        code: 'AUTH_TOKEN_INVALID',
        message: '访问令牌无效，请重新登录',
        status: HttpStatus.UNAUTHORIZED,
      });
    }
    const identity = await this.users.manager.findOne(UserIdentityEntity, {
      where: { id: identityId, userId, scope },
      relations: { user: true, roles: true },
    });
    const user = identity?.user;
    if (
      !user ||
      user.deletedAt ||
      user.status !== UserStatus.Enabled ||
      !identity.roles.some((r) => r.isEnabled)
    ) {
      throw new BusinessException({
        code: ErrorCode.AUTH_TOKEN_INVALID,
        message: '访问令牌无效',
        status: HttpStatus.UNAUTHORIZED,
      });
    }
    const roles = identity.roles.filter((r) => r.isEnabled).map((r) => r.code);
    const allowed = isHeadquartersBoss({ scope, roles })
      ? new Set(allowedMenuKeys(scope, roles))
      : undefined;
    const baseMenus = allowed
      ? menuKeys.filter((key) => allowed.has(key))
      : menuKeys;
    const access = resolveIdentityAccess(identity, baseMenus, settings);
    return {
      id: user.id,
      username: user.username,
      nickname: user.nickname,
      sessionId,
      sessionVersion,
      identityId: identity.id,
      scope,
      scopeName: SCOPE_NAMES[scope],
      deptId: identity.deptId,
      deptName:
        DEPARTMENT_OPTIONS.find((d) => d.value === identity.deptId)?.label ??
        '',
      roles,
      ...access,
      formAccess: {
        viewAllWhatsapp:
          access.permissions.includes('whatsapp:conversation:list') &&
          chatManager({ scope, roles, permissions: access.permissions }),
        assignSeriesOwner:
          access.permissions.includes('inquiry:create') &&
          (isHeadquartersBusinessAdmin({ scope, roles }) ||
            (scope === 'shengxu' &&
              roles.includes('BUSINESS_MANAGER') &&
              !roles.includes('COORDINATOR'))),
        assignTourCollector:
          (access.permissions.includes('tour:create') ||
            access.permissions.includes('tour:update')) &&
          (isHeadquartersBusinessAdmin({ scope, roles }) ||
            roles.includes('BUSINESS_MANAGER')),
        delegateDirectLedger:
          isHeadquartersBusinessAdmin({ scope, roles }) &&
          access.permissions.includes('ledger:direct:create'),
        delegateShengxuLedger:
          isHeadquartersBusinessAdmin({ scope, roles }) &&
          access.permissions.includes('ledger:shengxu:create'),
      },
    };
  }

  async updateProfile(
    actor: AuthenticatedUser,
    input: UpdateProfileDto,
  ): Promise<void> {
    // Reject identifiers (and all other non-profile fields), even for direct callers.
    // Never spread request data into the persistence update or its target criteria.
    const unexpected = Object.keys(input).filter(
      (key) => !['nickname', 'englishName', 'avatar', 'gender'].includes(key),
    );
    if (unexpected.length)
      throw new BusinessException({
        code: ErrorCode.VALIDATION_ERROR,
        message: '个人资料只允许修改昵称、英文名、头像和性别',
        status: HttpStatus.BAD_REQUEST,
      });
    const { nickname, englishName, avatar, gender } = input;
    const result = await this.users.update(
      { id: actor.id, status: UserStatus.Enabled, deletedAt: IsNull() },
      { nickname, englishName, avatar, gender, updatedBy: actor.id },
    );
    if (!result.affected)
      throw new BusinessException({
        code: ErrorCode.AUTH_TOKEN_INVALID,
        message: '账号不可用',
        status: HttpStatus.UNAUTHORIZED,
      });
  }

  async changePassword(
    userId: string,
    oldPassword: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.users.manager.findOne(UserEntity, {
      where: { id: userId, status: UserStatus.Enabled },
    });
    if (!user) {
      throw new BusinessException({
        code: ErrorCode.AUTH_TOKEN_INVALID,
        message: '访问令牌无效',
        status: HttpStatus.UNAUTHORIZED,
      });
    }
    const incorrectPassword = () =>
      new BusinessException({
        code: ErrorCode.AUTH_PASSWORD_INCORRECT,
        message: '原密码不正确，请重新输入',
        status: HttpStatus.BAD_REQUEST,
      });
    if (!(await argon2.verify(user.passwordHash, oldPassword)))
      throw incorrectPassword();
    const nextPasswordHash = await argon2.hash(newPassword);
    await this.users.manager.transaction(async (manager) => {
      await lockAccountLinks(manager);
      const result = await manager.update(
        UserEntity,
        {
          id: userId,
          status: UserStatus.Enabled,
          passwordHash: user.passwordHash,
        },
        {
          passwordHash: nextPasswordHash,
          updatedBy: userId,
        },
      );
      if (!result.affected) throw incorrectPassword();
      await manager.query(
        'DELETE FROM auth_account_sessions WHERE user_id=$1 OR origin_user_id=$1',
        [userId],
      );
    });
  }

  async getProfile(actor: AuthenticatedUser): Promise<UserProfileResponse> {
    const user = await this.users.findOne({
      where: { id: actor.id, status: UserStatus.Enabled },
    });
    if (!user) {
      throw new BusinessException({
        code: ErrorCode.AUTH_TOKEN_INVALID,
        message: '访问令牌无效',
        status: HttpStatus.UNAUTHORIZED,
      });
    }
    return {
      id: user.id,
      username: user.username,
      nickname: user.nickname,
      englishName: user.englishName,
      avatar: user.avatar,
      gender: user.gender,
      mobile: user.mobile,
      email: user.email,
      deptName: actor.deptName,
      createTime: user.createdAt.toISOString(),
    };
  }

  async getProfileSecurity(
    actor: AuthenticatedUser,
  ): Promise<ProfileSecurityResponse> {
    const user = await this.users.findOne({
      where: { id: actor.id, status: UserStatus.Enabled },
    });
    if (!user) {
      throw new BusinessException({
        code: ErrorCode.AUTH_TOKEN_INVALID,
        message: '访问令牌无效',
        status: HttpStatus.UNAUTHORIZED,
      });
    }
    const identity = await this.users.manager.findOneOrFail(
      UserIdentityEntity,
      { where: { id: actor.identityId }, relations: { roles: true } },
    );
    const roles = identity.roles
      .filter((role) => role.isEnabled && actor.roles.includes(role.code))
      .sort((left, right) => left.code.localeCompare(right.code));
    const records = await this.loginRecords.find({
      where: { userId: actor.id },
      order: { time: 'DESC', id: 'DESC' },
      take: 3,
    });
    return {
      roles: roles.map(({ code, name }) => ({ code, name })),
      permissions: [...new Set(actor.permissions)].sort().map((code) => ({
        code,
        name: PERMISSION_DEFINITIONS[code],
      })),
      recentLogins: records.map(({ id, time, ip, userAgent }) => ({
        id,
        time: time.toISOString(),
        ip,
        userAgent,
      })),
    };
  }

  private async issueTokens(
    user: UserEntity,
    identity: UserIdentityEntity,
    snapshot?: string[],
    manager = this.users.manager,
    session: { id: string; version: number } = { id: randomUUID(), version: 1 },
    previousSettings?: AccessSettings,
    originUserId = user.id,
  ): Promise<AuthTokens> {
    const menuKeys =
      snapshot ??
      (await this.menus.snapshot(
        identity.scope,
        identity.roles
          .filter((role) => role.isEnabled)
          .map((role) => role.code),
        manager,
      ));
    const settings =
      previousSettings ??
      (
        await manager.query<{ settings: AccessSettings }[]>(
          'SELECT settings FROM identity_access_settings WHERE identity_id=$1',
          [identity.id],
        )
      )[0]?.settings ??
      {};
    const accessPayload: JwtPayload = {
      sub: user.id,
      identityId: identity.id,
      scope: identity.scope,
      type: 'access',
      sid: session.id,
      sv: session.version,
      menuKeys,
    };
    const refreshPayload: JwtPayload = {
      sub: user.id,
      identityId: identity.id,
      scope: identity.scope,
      type: 'refresh',
      sid: session.id,
      sv: session.version,
      menuKeys,
    };
    const accessExpiresIn = this.config.getOrThrow<string>('JWT_EXPIRES_IN');

    const [accessToken, refreshToken] = await Promise.all([
      this.jwt.signAsync(accessPayload, {
        secret: this.config.getOrThrow<string>('JWT_SECRET'),
        expiresIn: accessExpiresIn as JwtSignOptions['expiresIn'],
        jwtid: randomUUID(),
      }),
      this.jwt.signAsync(refreshPayload, {
        secret: this.config.getOrThrow<string>('REFRESH_TOKEN_SECRET'),
        expiresIn: this.config.getOrThrow<string>(
          'REFRESH_TOKEN_EXPIRES_IN',
        ) as JwtSignOptions['expiresIn'],
        jwtid: randomUUID(),
      }),
    ]);

    const refreshHash = this.hashRefreshToken(refreshToken);
    const refreshExpiry = this.jwt.decode<{ exp: number }>(refreshToken).exp;
    await manager.query(
      `INSERT INTO auth_account_sessions(id,user_id,origin_user_id,identity_id,version,refresh_token_hash,expires_at,access_settings)
      VALUES($1,$2,$3,$4,$5,$6,to_timestamp($7),$8::jsonb) ON CONFLICT(id) DO UPDATE SET user_id=excluded.user_id,origin_user_id=COALESCE(auth_account_sessions.origin_user_id,excluded.origin_user_id),identity_id=excluded.identity_id,
      version=excluded.version,refresh_token_hash=excluded.refresh_token_hash,expires_at=excluded.expires_at,access_settings=excluded.access_settings`,
      [
        session.id,
        user.id,
        originUserId,
        identity.id,
        session.version,
        refreshHash,
        refreshExpiry,
        JSON.stringify(settings),
      ],
    );

    const decoded = this.jwt.decode<{
      exp: number;
      iat: number;
    }>(accessToken);
    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: decoded.exp - decoded.iat,
    };
  }

  private invalidRefreshToken(): BusinessException {
    return new BusinessException({
      code: ErrorCode.AUTH_REFRESH_TOKEN_INVALID,
      message: '刷新令牌无效',
      status: HttpStatus.UNAUTHORIZED,
    });
  }
}

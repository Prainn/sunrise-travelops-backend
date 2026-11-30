import type { MenuNavigationGroup } from '../roles/menu-definitions';
import { LoginScope } from '../users/user-identity.entity';
export interface AuthenticatedUser {
  /** Verified access-token expiry in epoch milliseconds; never exposed as a token. */
  accessExpiresAt?: number;
  formAccess?: {
    viewAllWhatsapp: boolean;
    assignSeriesOwner: boolean;
    assignTourCollector: boolean;
    delegateDirectLedger: boolean;
    delegateShengxuLedger: boolean;
  };
  allowedRoutes?: string[];
  navigation?: MenuNavigationGroup[];
  sessionId?: string;
  sessionVersion?: number;
  id: string;
  username: string;
  permissions: string[];
  nickname: string;
  identityId: string;
  scope: LoginScope;
  scopeName: string;
  deptId: number | null;
  deptName: string;
  roles: string[];
  menuKeys: string[];
}

export interface JwtPayload {
  exp?: number;
  sid?: string;
  sv?: number;
  sub: string;
  type: 'access' | 'refresh';
  identityId: string;
  scope: LoginScope;
  menuKeys: string[];
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

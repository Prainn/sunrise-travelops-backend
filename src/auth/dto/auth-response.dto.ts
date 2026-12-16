import { ApiProperty } from '@nestjs/swagger';
import type { AuthenticatedUser } from '../auth.types';
import { MenuNavigationGroupResponse } from '../../roles/menu-navigation.dto';
import { LoginScope } from '../../users/user-identity.entity';
export class AuthTokensResponse {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

class FormAccessResponse implements NonNullable<
  AuthenticatedUser['formAccess']
> {
  viewAllWhatsapp: boolean;
  assignSeriesOwner: boolean;
  assignTourCollector: boolean;
  delegateDirectLedger: boolean;
  delegateShengxuLedger: boolean;
}

export class AuthenticatedUserResponse {
  sessionId: string;
  sessionVersion: number;
  id: string;
  username: string;
  nickname: string;
  identityId: string;
  scope: LoginScope;
  scopeName: string;
  deptId: number | null;
  deptName: string;
  roles: string[];
  permissions: string[];
  menuKeys: string[];
  allowedRoutes: string[];
  @ApiProperty({ type: [MenuNavigationGroupResponse] })
  navigation: AuthenticatedUser['navigation'];
  @ApiProperty({ type: FormAccessResponse })
  formAccess: AuthenticatedUser['formAccess'];
}

export class ProfileRoleResponse {
  code: string;
  name: string;
}

export class ProfileLoginResponse {
  id: string;
  time: string;
  ip: string;
  userAgent: string;
}

export class ProfileSecurityResponse {
  roles: ProfileRoleResponse[];
  permissions: ProfileRoleResponse[];
  recentLogins: ProfileLoginResponse[];
}

export class UserProfileResponse {
  id: string;
  username: string;
  nickname: string;
  englishName: string;
  avatar: string;
  gender: number;
  mobile: string;
  email: string;
  deptName: string;
  createTime: string;
}

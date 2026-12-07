import { AuthenticatedUser } from '../auth/auth.types';
import { isFullAdministrator } from '../auth/account-access';
import { BusinessException } from '../common/exceptions/business.exception';

export function customerManager(user: AuthenticatedUser) {
  if (isFullAdministrator(user)) return true;
  if (user.scope === 'website' && user.roles.includes('BUSINESS_MANAGER'))
    return true;
  if (user.scope === 'website' && user.roles.includes('COORDINATOR'))
    return false;
  throw new BusinessException({
    code: 'AUTH_FORBIDDEN',
    message: '无独立站客户管理权限',
    status: 403,
  });
}

// Row scope is shared by pagination, changes and selection at booking time.
export const teamJoin = `JOIN LATERAL (
  SELECT t.collect_coordinator_id,t.operator_id,t.country_name FROM tours t
  WHERE t.website_customer_id=c.id ORDER BY (t.status='active') DESC,t.created_at DESC,t.id DESC LIMIT 1
) team ON true`;
export const editable =
  '($2::boolean OR $1::uuid IN (team.collect_coordinator_id,team.operator_id))';
export const readable = `(${editable} OR EXISTS(SELECT 1 FROM website_customer_followers f
  WHERE f.customer_id=c.id AND f.user_id=$1) OR EXISTS(SELECT 1 FROM website_customer_replies r
  WHERE r.customer_id=c.id AND r.actor_id=$1))`;

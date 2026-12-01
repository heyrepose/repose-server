import {
  applyDecorators,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { Public } from '../../common/decorators/public.decorator';
import { AdminPermission, can, StaffPrincipal } from './admin.permissions';
import { StaffPasswordChangeRequiredException } from './admin.errors';

type Access =
  | { kind: 'permission'; permission: AdminPermission }
  | { kind: 'superAdmin' }
  /** Any signed-in staff member, even before changing a temporary password. */
  | { kind: 'self' };

const ACCESS_KEY = 'adminAccess';

/** The permission an admin route needs. */
export const Permission = (permission: AdminPermission) =>
  SetMetadata(ACCESS_KEY, { kind: 'permission', permission } as Access);
export const SuperAdminOnly = () =>
  SetMetadata(ACCESS_KEY, { kind: 'superAdmin' } as Access);
export const OwnAccount = () =>
  SetMetadata(ACCESS_KEY, { kind: 'self' } as Access);

/** Verifies the staff sign-in token (never a buyer's or seller's). */
@Injectable()
export class StaffAuthGuard extends AuthGuard('staff-jwt') {
  handleRequest<TUser>(err: unknown, user: TUser): TUser {
    if (err || !user) {
      throw err instanceof Error ? err : new UnauthorizedException();
    }
    return user;
  }
}

/** Fails closed: a route that declares no access rule is refused. */
@Injectable()
export class PermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const access = this.reflector.get<Access | undefined>(
      ACCESS_KEY,
      context.getHandler(),
    );
    const staff: StaffPrincipal | undefined = context
      .switchToHttp()
      .getRequest().user;
    if (!staff || !access) throw new ForbiddenException();
    if (access.kind === 'self') return true;
    if (staff.mustChangePassword) {
      throw new StaffPasswordChangeRequiredException();
    }
    const allowed =
      access.kind === 'superAdmin'
        ? staff.isSuperAdmin
        : can(staff, access.permission);
    if (!allowed) {
      throw new ForbiddenException('Your role does not allow this');
    }
    return true;
  }
}

/**
 * A staff-only controller: the shop's sign-in guard is skipped and the staff
 * guard takes its place. Use this on every admin controller.
 */
export const StaffOnly = () =>
  applyDecorators(Public(), UseGuards(StaffAuthGuard, PermissionGuard));

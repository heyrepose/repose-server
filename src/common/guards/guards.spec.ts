import { ExecutionContext, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { HttpThrottlerGuard } from './http-throttler.guard';
import { JwtAuthGuard } from './jwt-auth.guard';
import { RolesGuard } from './roles.guard';

type Meta = { roles?: UserRole[]; isPublic?: boolean; isSoft?: boolean };

/** Reflector stub returning metadata by key name. */
const reflectorWith = (meta: Meta): Reflector =>
  ({
    getAllAndOverride: (key: string) => {
      if (key === 'roles') return meta.roles;
      if (key === 'isPublic') return meta.isPublic;
      if (key === 'isSoftAuth') return meta.isSoft;
      return undefined;
    },
  }) as unknown as Reflector;

const ctx = (user?: { role: string }, type: string = 'http'): ExecutionContext =>
  ({
    getHandler: () => undefined,
    getClass: () => undefined,
    getType: () => type,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as unknown as ExecutionContext;

describe('RolesGuard', () => {
  it('allows routes with no role requirement', () => {
    expect(new RolesGuard(reflectorWith({})).canActivate(ctx())).toBe(true);
  });

  it('allows a matching role', () => {
    const guard = new RolesGuard(reflectorWith({ roles: [UserRole.ADMIN] }));
    expect(guard.canActivate(ctx({ role: 'ADMIN' }))).toBe(true);
  });

  it('forbids a non-matching role and anonymous callers', () => {
    const guard = new RolesGuard(reflectorWith({ roles: [UserRole.ADMIN] }));
    expect(() => guard.canActivate(ctx({ role: 'USER' }))).toThrow(ForbiddenException);
    expect(() => guard.canActivate(ctx())).toThrow(ForbiddenException);
  });
});

describe('JwtAuthGuard.handleRequest', () => {
  const user = { id: 'u1' };

  it('rejects when there is no user on a protected route', () => {
    const guard = new JwtAuthGuard(reflectorWith({}));
    expect(() => guard.handleRequest(null, undefined, null, ctx())).toThrow(UnauthorizedException);
  });

  it('rethrows a strategy error on a protected route', () => {
    const guard = new JwtAuthGuard(reflectorWith({}));
    const err = new UnauthorizedException('revoked');
    expect(() => guard.handleRequest(err, undefined, null, ctx())).toThrow(err);
  });

  it('returns the user when present', () => {
    const guard = new JwtAuthGuard(reflectorWith({}));
    expect(guard.handleRequest(null, user, null, ctx())).toBe(user);
  });

  it('never rejects on soft-auth routes (browse without an account)', () => {
    const guard = new JwtAuthGuard(reflectorWith({ isSoft: true }));
    expect(guard.handleRequest(new Error('bad token'), undefined, null, ctx())).toBeUndefined();
  });

  it('skips authentication entirely on @Public() routes', () => {
    const guard = new JwtAuthGuard(reflectorWith({ isPublic: true }));
    expect(guard.canActivate(ctx())).toBe(true);
  });
});

describe('HttpThrottlerGuard', () => {
  it('does not rate-limit WebSocket (Socket.IO) contexts', async () => {
    const guard = Object.create(HttpThrottlerGuard.prototype) as HttpThrottlerGuard;
    await expect(guard.canActivate(ctx(undefined, 'ws'))).resolves.toBe(true);
  });
});

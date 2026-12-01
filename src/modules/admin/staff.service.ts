import { Injectable } from '@nestjs/common';
import { Prisma, Staff, StaffRole, StaffStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { TokensService } from '../auth/tokens.service';
import { AdminActivityService } from './admin-activity.service';
import { effectivePermissions } from './admin.permissions';
import {
  LastSuperAdminException,
  RoleInUseException,
  RoleNameTakenException,
  RoleNotFoundException,
  StaffEmailTakenException,
  StaffNotFoundException,
  StaffSelfChangeException,
  SystemRoleException,
} from './admin.errors';
import {
  CreateStaffDto,
  RoleDto,
  StaffQueryDto,
  UpdateStaffDto,
} from './dto/staff.dto';
import { temporaryPassword } from './temporary-password';

type StaffWithRole = Staff & { role: StaffRole };

function serialize(staff: StaffWithRole) {
  return {
    id: staff.id,
    fullName: staff.fullName,
    email: staff.email,
    phone: staff.phone,
    status: staff.status,
    role: {
      id: staff.role.id,
      name: staff.role.name,
      isSystem: staff.role.isSystem,
    },
    mustChangePassword: staff.mustChangePassword,
    lastLoginAt: staff.lastLoginAt?.toISOString() ?? null,
    createdAt: staff.createdAt.toISOString(),
  };
}

function isUniqueError(err: unknown) {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'
  );
}

/** Staff accounts and roles. Every caller here is a Super Admin. */
@Injectable()
export class StaffService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokensService,
    private readonly activity: AdminActivityService,
  ) {}

  // ───────────────────────────── Staff ─────────────────────────────

  async list(query: StaffQueryDto) {
    const limit = query.limit ?? 20;
    const q = query.q?.trim();
    const match = { contains: q, mode: 'insensitive' as const };

    const rows = await this.prisma.staff.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        ...(query.roleId ? { roleId: query.roleId } : {}),
        ...(q
          ? { OR: [{ fullName: match }, { email: match }, { phone: match }] }
          : {}),
      },
      include: { role: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);

    const [total, active, superAdmins] = await Promise.all([
      this.prisma.staff.count(),
      this.prisma.staff.count({ where: { status: StaffStatus.ACTIVE } }),
      this.prisma.staff.count({ where: { role: { isSystem: true } } }),
    ]);

    return {
      data: page.map(serialize),
      meta: {
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
        counts: {
          ALL: total,
          ACTIVE: active,
          DEACTIVATED: total - active,
          SUPER_ADMIN: superAdmins,
        },
      },
    };
  }

  private async require(id: string): Promise<StaffWithRole> {
    const staff = await this.prisma.staff.findUnique({
      where: { id },
      include: { role: true },
    });
    if (!staff) throw new StaffNotFoundException();
    return staff;
  }

  private async requireRole(id: string) {
    const role = await this.prisma.staffRole.findUnique({ where: { id } });
    if (!role) throw new RoleNotFoundException();
    return role;
  }

  async get(id: string) {
    const staff = await this.require(id);
    const recent = await this.prisma.adminActivity.findMany({
      where: { actorId: id },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });
    return {
      ...serialize(staff),
      permissions: effectivePermissions(staff.role),
      recentActivity: recent.map((r) => ({
        id: r.id,
        action: r.action,
        targetType: r.targetType,
        targetId: r.targetId,
        details: r.details,
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  /** Returns the temporary password once; only its hash is kept. */
  async create(dto: CreateStaffDto, actorId: string) {
    await this.requireRole(dto.roleId);
    const password = temporaryPassword();
    let staff: StaffWithRole;
    try {
      staff = await this.prisma.staff.create({
        data: {
          email: dto.email,
          fullName: dto.fullName,
          phone: dto.phone || null,
          roleId: dto.roleId,
          passwordHash: await bcrypt.hash(password, 12),
          createdById: actorId,
        },
        include: { role: true },
      });
    } catch (err) {
      if (isUniqueError(err)) throw new StaffEmailTakenException();
      throw err;
    }
    await this.record(actorId, 'staff.create', staff.id, {
      name: staff.fullName,
      role: staff.role.name,
    });
    return { ...serialize(staff), temporaryPassword: password };
  }

  async update(id: string, dto: UpdateStaffDto, actorId: string) {
    const existing = await this.require(id);
    const roleChange = dto.roleId && dto.roleId !== existing.roleId;
    if (roleChange && id === actorId) throw new StaffSelfChangeException();
    const role = roleChange ? await this.requireRole(dto.roleId!) : null;

    const staff = await this.guardSuperAdmins(
      existing.role.isSystem && role !== null && !role.isSystem,
      (tx) =>
        tx.staff.update({
          where: { id },
          data: {
            fullName: dto.fullName,
            ...(dto.phone !== undefined ? { phone: dto.phone || null } : {}),
            ...(role ? { roleId: role.id } : {}),
          },
          include: { role: true },
        }),
    );
    await this.record(actorId, 'staff.update', id, {
      name: staff.fullName,
      ...(role ? { role: role.name, previousRole: existing.role.name } : {}),
    });
    return serialize(staff);
  }

  async setStatus(id: string, status: StaffStatus, actorId: string) {
    const existing = await this.require(id);
    if (id === actorId) throw new StaffSelfChangeException();
    const staff = await this.guardSuperAdmins(
      existing.role.isSystem && status !== StaffStatus.ACTIVE,
      (tx) =>
        tx.staff.update({
          where: { id },
          data: { status },
          include: { role: true },
        }),
    );
    if (status !== StaffStatus.ACTIVE) await this.tokens.endAllSessions(id);
    await this.record(actorId, 'staff.status', id, {
      name: staff.fullName,
      to: status,
    });
    return serialize(staff);
  }

  async resetPassword(id: string, actorId: string) {
    const existing = await this.require(id);
    if (id === actorId) throw new StaffSelfChangeException();
    const password = temporaryPassword();
    await this.prisma.staff.update({
      where: { id },
      data: {
        passwordHash: await bcrypt.hash(password, 12),
        mustChangePassword: true,
      },
    });
    await this.tokens.endAllSessions(id);
    await this.record(actorId, 'staff.password_reset', id, {
      name: existing.fullName,
    });
    return { temporaryPassword: password };
  }

  async signOut(id: string, actorId: string): Promise<void> {
    const existing = await this.require(id);
    await this.tokens.endAllSessions(id);
    await this.record(actorId, 'staff.logout', id, { name: existing.fullName });
  }

  /** Refuses a change that would leave no active Super Admin. */
  private guardSuperAdmins<T>(
    removesOne: boolean,
    change: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    return this.prisma.$transaction(
      async (tx) => {
        const result = await change(tx);
        if (removesOne) {
          const left = await tx.staff.count({
            where: { status: StaffStatus.ACTIVE, role: { isSystem: true } },
          });
          if (left === 0) throw new LastSuperAdminException();
        }
        return result;
      },
      // Two Super Admins removing each other at once must not both succeed.
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  private record(
    actorId: string,
    action: string,
    targetId: string,
    details: Record<string, unknown>,
  ) {
    return this.activity.record({
      actorId,
      action,
      targetType: action.startsWith('role.') ? 'role' : 'staff',
      targetId,
      details,
    });
  }

  // ───────────────────────────── Roles ─────────────────────────────

  async listRoles() {
    const roles = await this.prisma.staffRole.findMany({
      include: { _count: { select: { staff: true } } },
      orderBy: [{ isSystem: 'desc' }, { name: 'asc' }],
    });
    return roles.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      isSystem: r.isSystem,
      permissions: effectivePermissions(r),
      staffCount: r._count.staff,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }

  async createRole(dto: RoleDto, actorId: string) {
    await this.assertNameFree(dto.name);
    const role = await this.prisma.staffRole.create({
      data: {
        name: dto.name,
        description: dto.description || null,
        permissions: dto.permissions,
      },
    });
    await this.record(actorId, 'role.create', role.id, { name: role.name });
    return role;
  }

  async updateRole(id: string, dto: RoleDto, actorId: string) {
    const existing = await this.requireRole(id);
    if (existing.isSystem) throw new SystemRoleException();
    await this.assertNameFree(dto.name, id);
    const role = await this.prisma.staffRole.update({
      where: { id },
      data: {
        name: dto.name,
        description: dto.description || null,
        permissions: dto.permissions,
      },
    });
    await this.record(actorId, 'role.update', id, {
      name: role.name,
      added: dto.permissions.filter((p) => !existing.permissions.includes(p)),
      removed: existing.permissions.filter((p) => !dto.permissions.includes(p)),
    });
    return role;
  }

  async deleteRole(id: string, actorId: string): Promise<void> {
    const existing = await this.requireRole(id);
    if (existing.isSystem) throw new SystemRoleException();
    if (await this.prisma.staff.count({ where: { roleId: id } })) {
      throw new RoleInUseException();
    }
    await this.prisma.staffRole.delete({ where: { id } });
    await this.record(actorId, 'role.delete', id, { name: existing.name });
  }

  private async assertNameFree(name: string, exceptId?: string) {
    const other = await this.prisma.staffRole.findFirst({
      where: { name: { equals: name, mode: 'insensitive' } },
    });
    if (other && other.id !== exceptId) throw new RoleNameTakenException();
  }
}

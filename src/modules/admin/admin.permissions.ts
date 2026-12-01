/**
 * The permission catalogue, named `resource:action`. It lives in code because
 * each entry must match a real check on a route; roles (stored in the database)
 * pick from it. Super Admins hold everything, including managing staff and roles,
 * which no role can grant.
 */
export const PERMISSION_GROUPS = [
  {
    group: 'Dashboard',
    permissions: [
      { key: 'dashboard:view', label: 'See the dashboard' },
    ],
  },
  {
    group: 'Orders',
    permissions: [
      { key: 'orders:view', label: 'See orders and their history' },
      {
        key: 'disputes:resolve',
        label: 'Settle disputes: refund the buyer or pay the seller',
      },
    ],
  },
  {
    group: 'Buyers and sellers',
    permissions: [
      { key: 'customers:view', label: 'See customer accounts' },
      {
        key: 'customers:contact',
        label: 'See full email, phone and delivery addresses',
      },
      { key: 'customers:suspend', label: 'Suspend and reactivate accounts' },
      { key: 'customers:ban', label: 'Ban accounts and lift bans' },
    ],
  },
  {
    group: 'Listings',
    permissions: [
      { key: 'listings:view', label: 'See all listings' },
      {
        key: 'listings:moderate',
        label: 'Review reports, remove and restore listings',
      },
      { key: 'categories:manage', label: 'Show and hide categories' },
    ],
  },
  {
    group: 'Finance',
    permissions: [
      { key: 'finance:view', label: 'See money totals and sales reports' },
      { key: 'finance:export', label: 'Download sales reports' },
    ],
  },
  {
    group: 'Records',
    permissions: [
      { key: 'activity:view', label: 'See what staff have done' },
    ],
  },
] as const;

export type AdminPermission =
  (typeof PERMISSION_GROUPS)[number]['permissions'][number]['key'];

export const ALL_PERMISSIONS: AdminPermission[] = PERMISSION_GROUPS.flatMap(
  (g) => g.permissions.map((p) => p.key),
);

/** The signed-in staff member, as attached to each admin request. */
export interface StaffPrincipal {
  id: string;
  fullName: string;
  email: string;
  roleName: string;
  isSuperAdmin: boolean;
  permissions: AdminPermission[];
  mustChangePassword: boolean;
}

export function can(
  staff: Pick<StaffPrincipal, 'permissions'>,
  permission: AdminPermission,
): boolean {
  return staff.permissions.includes(permission);
}

/** A role's effective permissions; unknown stored keys grant nothing. */
export function effectivePermissions(role: {
  isSystem: boolean;
  permissions: string[];
}): AdminPermission[] {
  if (role.isSystem) return [...ALL_PERMISSIONS];
  return ALL_PERMISSIONS.filter((p) => role.permissions.includes(p));
}

/** `amara@repose.ae` → `a•••@repose.ae` */
export function maskEmail(email: string | null): string | null {
  if (!email) return null;
  const [name, domain] = email.split('@');
  return domain ? `${name.charAt(0)}•••@${domain}` : '•••';
}

/** `+971501234567` → `+971•••••67` */
export function maskPhone(phone: string | null): string | null {
  if (!phone) return null;
  return `${phone.slice(0, 4)}•••••${phone.slice(-2)}`;
}

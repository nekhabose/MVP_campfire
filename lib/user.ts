/**
 * Who is acting.
 *
 * There is no auth in this MVP, and pretending otherwise by scattering `'system'` through
 * the audit log would be worse than admitting it. Every human action is attributed to one
 * demo controller. When real auth arrives, this is the single function that changes, and
 * the audit trail's shape does not.
 */
export const CURRENT_USER = 'ada@lanterndata.com'

export const CURRENT_USER_NAME = 'Ada Whitfield'
export const CURRENT_USER_ROLE = 'Controller'

export const COMPANY_NAME = 'Lantern Data, Inc.'

/** Initials for the avatar, derived rather than duplicated. */
export function initialsOf(name: string): string {
  return name
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? '')
    .join('')
}

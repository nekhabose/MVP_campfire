'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { BookOpenText, CheckCircle2, Flame, History, Inbox, LayoutDashboard, Sparkles } from 'lucide-react'
import { cn } from '@/lib/cn'
import { COMPANY_NAME, CURRENT_USER_NAME, CURRENT_USER_ROLE, initialsOf } from '@/lib/user'

const LINKS = [
  { href: '/', label: 'Overview', icon: LayoutDashboard },
  { href: '/review', label: 'Review queue', icon: Inbox },
  { href: '/ledger', label: 'Ledger', icon: BookOpenText },
  { href: '/close', label: 'Close', icon: CheckCircle2 },
  { href: '/ask', label: 'Ask', icon: Sparkles },
  { href: '/audit', label: 'Audit trail', icon: History },
] as const

export function Nav({ pendingCount, offline, providerLabel }: { pendingCount: number; offline: boolean; providerLabel: string }) {
  const pathname = usePathname()

  return (
    /*
     * `h-screen`, not `h-full`. `h-full` is `height: 100%`, which resolves against a parent
     * that has no explicit height — so it collapses to the content and the moss column
     * stops halfway down the page. Sticky keeps it in place while the ledger scrolls.
     */
    <nav className="sticky top-0 flex h-screen w-[232px] shrink-0 flex-col bg-moss">
      <div className="flex items-center gap-2.5 px-5 pb-6 pt-6">
        <span className="flex size-7 items-center justify-center rounded-md bg-forest-deep">
          <Flame className="size-4 text-ember" strokeWidth={2.25} />
        </span>
        <div className="leading-tight">
          <div className="font-display text-[15px] font-semibold tracking-[-0.01em] text-cream">Ledger</div>
          <div className="text-[11.5px] text-cream-muted">{COMPANY_NAME}</div>
        </div>
      </div>

      <ul className="flex-1 space-y-0.5 overflow-y-auto px-3">
        {LINKS.map(({ href, label, icon: Icon }) => {
          const active = href === '/' ? pathname === '/' : pathname.startsWith(href)
          return (
            <li key={href}>
              <Link
                href={href}
                className={cn(
                  'group flex items-center gap-2.5 rounded-md px-2.5 py-[7px] text-[13.5px] font-medium',
                  'transition-colors duration-150',
                  active ? 'bg-moss-deep text-cream' : 'text-cream-muted hover:bg-moss-deep/50 hover:text-cream',
                )}
                aria-current={active ? 'page' : undefined}
              >
                <Icon
                  className={cn('size-[15px] shrink-0', active ? 'text-lime' : 'text-cream-muted group-hover:text-cream')}
                  strokeWidth={2}
                />
                <span className="flex-1">{label}</span>
                {href === '/review' && pendingCount > 0 ? (
                  <span className="tnum rounded-full bg-ember px-1.5 py-px text-[11px] font-semibold leading-4 text-white">
                    {pendingCount}
                  </span>
                ) : null}
              </Link>
            </li>
          )
        })}
      </ul>

      {/* Which brain is actually running. Silence here would let a demo look like a model. */}
      <div className="mx-3 mb-2 mt-3 flex items-center gap-2 rounded-md bg-moss-deep/40 px-2.5 py-1.5">
        <span
          className={cn('size-1.5 shrink-0 rounded-full', offline ? 'bg-ember' : 'bg-lime')}
          aria-hidden
        />
        <span className="truncate text-[11.5px] text-cream-muted">
          {providerLabel}
        </span>
      </div>

      <div className="m-3 mt-0 flex items-center gap-2.5 rounded-md bg-moss-deep/60 px-2.5 py-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-lime text-[11px] font-semibold text-ink-strong">
          {initialsOf(CURRENT_USER_NAME)}
        </span>
        <div className="min-w-0 leading-tight">
          <div className="truncate text-[12.5px] font-medium text-cream">{CURRENT_USER_NAME}</div>
          <div className="text-[11.5px] text-cream-muted">{CURRENT_USER_ROLE}</div>
        </div>
      </div>
    </nav>
  )
}

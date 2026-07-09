/**
 * The primitives. Everything visible in this application is built from these six things.
 *
 * Two rules hold the design together:
 *   1. Lime marks the affirmative — the one action per screen you should take next.
 *      Moss carries the chrome. Ember is held back for small marks, so it still lands.
 *   2. Lavender marks anything a machine produced. A number in lavender was proposed;
 *      a number in ink was posted. A reviewer should never have to ask which they are
 *      looking at.
 */
import type { ReactNode } from 'react'
import { cn } from '@/lib/cn'
import * as Money from '@/lib/money'

// --- Surfaces ----------------------------------------------------------------

export function Card({
  className,
  children,
  as: Tag = 'div',
}: {
  className?: string
  children: ReactNode
  as?: 'div' | 'section' | 'article' | 'li'
}) {
  return (
    <Tag
      className={cn(
        'rounded-lg border border-line bg-surface shadow-card',
        'transition-shadow duration-200',
        className,
      )}
    >
      {children}
    </Tag>
  )
}

export function CardHeader({
  title,
  subtitle,
  action,
  className,
}: {
  title: ReactNode
  subtitle?: ReactNode
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={cn('flex items-start justify-between gap-4 border-b border-line px-5 py-4', className)}>
      <div className="min-w-0">
        <h2 className="font-display text-[15px] font-semibold tracking-[-0.01em] text-ink">{title}</h2>
        {subtitle ? <p className="mt-0.5 text-[13px] leading-snug text-ink-muted">{subtitle}</p> : null}
      </div>
      {action ? <div className="shrink-0">{action}</div> : null}
    </div>
  )
}

// --- Button ------------------------------------------------------------------

type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'agent'

/**
 * Primary is lime with near-black text, as Campfire's own Submit button is. Orange is
 * held back for marks and icons: an accent that appears on every button is not an accent.
 */
const BUTTON_VARIANTS: Record<ButtonVariant, string> = {
  primary: 'bg-lime text-ink-strong hover:bg-lime-deep active:bg-lime-deep shadow-card',
  secondary: 'bg-surface text-ink border border-line-strong hover:bg-surface-muted',
  ghost: 'text-ink-muted hover:bg-surface-muted hover:text-ink',
  danger: 'bg-surface text-critical border border-critical-line hover:bg-critical-wash',
  agent: 'bg-moss text-cream hover:bg-moss-deep shadow-card',
}

export function Button({
  variant = 'secondary',
  size = 'md',
  className,
  children,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant; size?: 'sm' | 'md' }) {
  return (
    <button
      className={cn(
        'inline-flex items-center justify-center gap-1.5 rounded-md font-medium',
        'transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45',
        size === 'sm' ? 'h-7 px-2.5 text-[12.5px]' : 'h-9 px-3.5 text-[13.5px]',
        BUTTON_VARIANTS[variant],
        className,
      )}
      {...props}
    >
      {children}
    </button>
  )
}

// --- Badge -------------------------------------------------------------------

type Tone = 'neutral' | 'positive' | 'critical' | 'caution' | 'agent' | 'ember'

const TONES: Record<Tone, string> = {
  neutral: 'bg-surface-muted text-ink-muted border-line',
  positive: 'bg-positive-wash text-positive border-positive-line',
  critical: 'bg-critical-wash text-critical border-critical-line',
  caution: 'bg-caution-wash text-caution-ink border-caution-line',
  agent: 'bg-agent-wash text-agent border-agent-line',
  ember: 'bg-ember-wash text-ember border-ember-soft/50',
}

export function Badge({ tone = 'neutral', className, children }: { tone?: Tone; className?: string; children: ReactNode }) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-sm border px-1.5 py-0.5',
        'text-[11px] font-medium leading-4 tracking-[0.01em] whitespace-nowrap',
        TONES[tone],
        className,
      )}
    >
      {children}
    </span>
  )
}

/** Proposal and period statuses share one vocabulary of colour across every page. */
export function StatusBadge({ status }: { status: string }) {
  const tone: Tone =
    status === 'approved' || status === 'complete' || status === 'matched' || status === 'closed'
      ? 'positive'
      : status === 'rejected' || status === 'duplicate'
        ? 'critical'
        : status === 'auto_applied'
          ? 'agent'
          : status === 'pending' || status === 'awaiting_review' || status === 'unreconciled'
            ? 'caution'
            : 'neutral'

  return <Badge tone={tone}>{status.replace(/_/g, ' ')}</Badge>
}

// --- Money -------------------------------------------------------------------

/**
 * Every currency figure on every screen renders through here: tabular, right-aligned,
 * rounded once, at the boundary. Nothing upstream of this component has ever seen a float.
 */
export function Amount({
  value,
  className,
  signed = false,
  parens = false,
  compact = false,
  places,
  colorize = false,
}: {
  /** A decimal string from Postgres, or a Money bigint. */
  value: string | Money.Money
  className?: string
  signed?: boolean
  parens?: boolean
  compact?: boolean
  places?: 0 | 2
  colorize?: boolean
}) {
  const money = typeof value === 'string' ? Money.fromPg(value) : value
  const tone = !colorize
    ? ''
    : money > 0n
      ? 'text-positive'
      : money < 0n
        ? 'text-critical'
        : 'text-ink-faint'

  return (
    <span className={cn('tnum tabular-nums', tone, className)}>
      {Money.format(money, { signed, parens, compact, ...(places === undefined ? {} : { places }) })}
    </span>
  )
}

/** A percentage, or an em dash when the base was zero and the ratio is meaningless. */
export function Percent({ value, className }: { value: number | null; className?: string }) {
  const tone = value === null ? 'text-ink-faint' : value > 0 ? 'text-critical' : value < 0 ? 'text-positive' : 'text-ink-faint'
  return <span className={cn('tnum', tone, className)}>{Money.formatPct(value)}</span>
}

// --- Confidence --------------------------------------------------------------

/**
 * A confidence, shown as what it is: the agent's own report of how sure it is, on a bar,
 * next to the number. Deliberately not a percentage in prose — "95% confident" reads as a
 * probability, and it is not one.
 */
export function Confidence({ value, className }: { value: string | number; className?: string }) {
  const pct = Math.round(Number(value) * 100)
  const tone = pct >= 90 ? 'bg-moss' : pct >= 70 ? 'bg-ember' : 'bg-line-strong'

  return (
    <div className={cn('flex items-center gap-2', className)} title={`Agent-reported confidence: ${pct}%`}>
      <div className="h-1 w-12 overflow-hidden rounded-full bg-surface-muted">
        <div className={cn('h-full rounded-full', tone)} style={{ width: `${pct}%` }} />
      </div>
      <span className="tnum text-[12px] text-ink-muted">{pct}%</span>
    </div>
  )
}

// --- Layout helpers ----------------------------------------------------------

export function PageHeader({
  title,
  description,
  action,
}: {
  title: string
  description?: ReactNode
  action?: ReactNode
}) {
  return (
    <header className="mb-7 flex items-end justify-between gap-6">
      <div className="min-w-0">
        <h1 className="font-display text-[26px] font-semibold leading-tight tracking-[-0.02em] text-ink">{title}</h1>
        {description ? <p className="mt-1.5 max-w-2xl text-[14px] leading-relaxed text-ink-muted">{description}</p> : null}
      </div>
      {action ? <div className="shrink-0 pb-1">{action}</div> : null}
    </header>
  )
}

export function Stat({
  label,
  value,
  hint,
  tone,
}: {
  label: string
  value: ReactNode
  hint?: ReactNode
  tone?: 'default' | 'attention'
}) {
  return (
    <div className="px-5 py-4">
      <div className="text-[12px] font-medium uppercase tracking-[0.06em] text-ink-faint">{label}</div>
      <div
        className={cn(
          'mt-1.5 font-display text-[24px] font-semibold leading-none tracking-[-0.02em]',
          tone === 'attention' ? 'text-ember' : 'text-ink',
        )}
      >
        {value}
      </div>
      {hint ? <div className="mt-1.5 text-[12.5px] leading-snug text-ink-faint">{hint}</div> : null}
    </div>
  )
}

export function EmptyState({ title, children, icon }: { title: string; children?: ReactNode; icon?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
      {icon ? <div className="mb-3 text-ink-faint/50">{icon}</div> : null}
      <p className="font-display text-[15px] font-medium text-ink">{title}</p>
      {children ? <p className="mt-1.5 max-w-sm text-[13.5px] leading-relaxed text-ink-muted">{children}</p> : null}
    </div>
  )
}

// --- Table -------------------------------------------------------------------

export function Table({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className="overflow-x-auto">
      <table className={cn('w-full border-collapse text-[13.5px]', className)}>{children}</table>
    </div>
  )
}

export function Th({ children, align = 'left', className }: { children?: ReactNode; align?: 'left' | 'right'; className?: string }) {
  return (
    <th
      className={cn(
        'border-b border-line px-4 py-2.5 text-[11.5px] font-medium uppercase tracking-[0.06em] text-ink-faint',
        align === 'right' ? 'text-right' : 'text-left',
        className,
      )}
    >
      {children}
    </th>
  )
}

export function Td({ children, align = 'left', className }: { children?: ReactNode; align?: 'left' | 'right'; className?: string }) {
  return (
    <td className={cn('border-b border-line/70 px-4 py-2.5 align-top text-ink', align === 'right' ? 'text-right' : '', className)}>
      {children}
    </td>
  )
}

/** The one thing a reviewer must never mistake: this row came from a machine. */
export function AgentMark({ agent }: { agent: string }) {
  return (
    <Badge tone="agent">
      <span className="size-1.5 rounded-full bg-agent-soft" aria-hidden />
      {agent}
    </Badge>
  )
}

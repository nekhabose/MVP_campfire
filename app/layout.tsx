import type { Metadata } from 'next'
import { Inter, Inter_Tight } from 'next/font/google'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/db/client'
import { proposals } from '@/db/schema'
import { Nav } from '@/components/nav'
import { isOffline, providerLabel } from '@/lib/llm/client'
import './globals.css'

// Campfire sets its type in `denim`, which is proprietary. Inter Tight for display and
// Inter for text is the closest widely-licensed pairing: same grotesque skeleton, same
// tight display tracking.
const inter = Inter({ subsets: ['latin'], variable: '--font-inter', display: 'swap' })
const interTight = Inter_Tight({ subsets: ['latin'], variable: '--font-inter-tight', display: 'swap' })

export const metadata: Metadata = {
  title: 'Ledger — agentic accounting',
  description:
    'A double-entry general ledger with agentic teammates. Agents propose; the database will not let them post.',
}

async function pendingProposalCount(): Promise<number> {
  try {
    const rows = await db
      .select({ n: sql<string>`COUNT(*)` })
      .from(proposals)
      .where(and(eq(proposals.status, 'pending')))
    return Number(rows[0]?.n ?? 0)
  } catch {
    // The shell must render even when the database is not up yet, or the developer sees
    // a stack trace instead of the instructions for starting Postgres.
    return 0
  }
}

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const pending = await pendingProposalCount()

  return (
    <html lang="en" className={`${inter.variable} ${interTight.variable}`}>
      <body className="min-h-screen antialiased">
        <div className="flex min-h-screen items-start">
          <Nav pendingCount={pending} offline={isOffline()} providerLabel={providerLabel()} />
          <main className="min-w-0 flex-1 bg-canvas">
            <div className="mx-auto max-w-[1180px] px-8 py-9">{children}</div>
          </main>
        </div>
      </body>
    </html>
  )
}

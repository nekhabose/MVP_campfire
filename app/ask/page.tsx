import { Sparkles } from 'lucide-react'
import { AskConsole } from '@/components/ask-console'
import { PageHeader } from '@/components/ui'
import { SUGGESTED_QUESTIONS } from '@/lib/agents/ask'
import { isOffline } from '@/lib/llm/client'

export const dynamic = 'force-dynamic'

export default function AskPage() {
  return (
    <>
      <PageHeader
        title="Ask"
        description="Questions about the books, answered from the books. The model reaches the ledger through five read-only queries and nothing else — it cannot post, propose, or approve, and it never does arithmetic. Every figure it states is checked against a query result before you see it."
      />

      {isOffline() ? (
        <div className="mb-6 flex gap-2.5 rounded-md border border-caution-line bg-caution-wash px-4 py-3">
          <Sparkles className="mt-0.5 size-4 shrink-0 text-caution-ink" />
          <p className="text-[13px] leading-relaxed text-caution-ink">
            <strong className="font-semibold">No API key.</strong> Ask is the one feature that requires{' '}
            <code className="font-mono text-[12px]">ANTHROPIC_API_KEY</code>. The ledger, the agents, the approval gate,
            and the close all work without one — the agents fall back to deterministic rules and report lower confidence.
          </p>
        </div>
      ) : null}

      <AskConsole suggestions={SUGGESTED_QUESTIONS} />
    </>
  )
}

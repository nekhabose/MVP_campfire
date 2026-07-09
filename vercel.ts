import type { VercelConfig } from '@vercel/config/v1'

/**
 * The continuous agents run on a timer. They propose; they never post.
 *
 * The endpoint is bearer-authorized with `CRON_SECRET`. Every fifteen minutes is often
 * enough that a controller's queue is warm when they open it, and rare enough that a
 * model bill stays boring.
 */
export const config: VercelConfig = {
  framework: 'nextjs',
  crons: [{ path: '/api/cron/continuous', schedule: '*/15 * * * *' }],
}

import type { Context } from '@deepseek-ai/cordis'

const minimumContextWindow = 1_000_000

/** Request configuration rejection only; it neither disables a managed Session nor permits maintenance. */
export class RuntimeContextWindowUnavailable extends TypeError {}

/** Read-only observation through DSH's validated exact-model boundary; no route inference or caching. */
export async function readContextWindowRejection(
  ctx: Context,
  route: { readonly provider: string; readonly model: string },
  signal: AbortSignal,
): Promise<string | undefined> {
  const info = await ctx.llm.resolveModelInfo(route.provider, route.model, signal)
  signal.throwIfAborted()
  const window = info.context?.contextWindow
  if (window !== undefined && window >= minimumContextWindow) return undefined
  return window === undefined
    ? '模型未提供上下文窗口；Shutter 要求上下文窗口至少为 1,000,000 token'
    : `模型上下文窗口为 ${window.toLocaleString('en-US')} token；Shutter 要求至少 1,000,000 token`
}

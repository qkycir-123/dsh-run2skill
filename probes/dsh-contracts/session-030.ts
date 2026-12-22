import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionHeaderMeta, SessionId } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionStore from '@deepseek-ai/dsh-session-store'

export default async function mountSessionStore(ctx: Context) {
  const data = await ctx.plugin(PersistedSessionDataService)
  const store = await ctx.plugin(SessionStore)
  return {
    async dispose() {
      await store.dispose()
      await data.dispose()
    },
  }
}

/** Match the host's prepare → enter → announce lifecycle with real persisted data. */
export async function createSession(ctx: Context, id: SessionId, options?: { meta: SessionHeaderMeta }) {
  const data = await ctx.get('sessionData')!.create(id, options?.meta)
  let detach: (() => void) | undefined
  try {
    const session = ctx.sessions.prepare(data, { mode: 'create' })
    await data.flush()
    detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    ctx.effect(() => async () => {
      try { await data.close() } finally { detach?.() }
    }, 'Run2Skill contract Session')
    return session
  } catch (error) {
    detach?.()
    await data.close()
    throw error
  }
}

export function requestHeader(session: Session) {
  return session.requestHeader()
}

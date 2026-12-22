import type { Context } from '@deepseek-ai/cordis'
import SessionStore, { foldRequestHeader, type Session, type SessionId } from '@deepseek-ai/dsh-session'

export default async function mountSessionStore(ctx: Context) {
  return await ctx.plugin(SessionStore)
}

export async function createSession(ctx: Context, id: SessionId, options?: Parameters<Context['sessions']['create']>[1]) {
  const session = ctx.sessions.create(id, options)
  await ctx.get('sessionPersistence')?.create(session.header)
  return session
}

export function requestHeader(session: Session) {
  return foldRequestHeader(session.snapshotEvents())
}

/** Sessions that save to the same context take turns, as the last to end undoes what the others saved. */
import * as Array from "effect/Array"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import type * as Scope from "effect/Scope"
import * as Semaphore from "effect/Semaphore"
import { list } from "./sessions.ts"

/**
 * Holds a context for one session until the scope closes. The layers here take it before they make a session with
 * `persist: true`. This one knows of the sessions of its own program. Those of others are asked for at Browserbase, but
 * two programs that ask at the same moment both find a context free. Give such programs a lock that they share, as in a
 * database: `Effect.provideService(Browserbase.ContextLock, (contextId) => …)`.
 */
export const ContextLock = /*#__PURE__*/ Context.Reference<
  (contextId: string) => Effect.Effect<unknown, never, Scope.Scope>
>("@effect-browser/browserbase/Browserbase/ContextLock", {
  defaultValue: () => {
    const locks = new Map<string, Semaphore.Semaphore>()
    return (contextId) =>
      Effect.suspend(() => {
        const lock = locks.get(contextId) ?? Semaphore.makeUnsafe(1)
        locks.set(contextId, lock)
        return Semaphore.takeScoped(lock, 1)
      })
  }
})

/** Marks a session that saves, so that it is found after its end too. */
export const savesTo = (contextId: string) => ({ savesTo: contextId })
/** The sessions that use a context, or ended so lately that they may still save to it. Browserbase doesn't tell. */
const users = Effect.fnUntraced(function*(contextId: string) {
  const [running, pending, marked] = yield* Effect.all([
    list({ status: "RUNNING" }),
    list({ status: "PENDING" }),
    list({ q: `user_metadata['savesTo']:'${contextId}'` })
  ], { concurrency: 3 })
  const lately = DateTime.add(yield* DateTime.now, { seconds: -10 })
  return Array.filter([...running, ...pending, ...marked], (session) =>
    session.endedAt == null
      ? session.contextId === contextId && (session.status === "RUNNING" || session.status === "PENDING")
      : DateTime.isGreaterThan(session.endedAt, lately))
})

/** Waits until no other session uses a context, and holds it until the scope closes. */
export const hold = Effect.fnUntraced(function*(contextId: string) {
  yield* (yield* ContextLock)(contextId)
  const [other] = yield* users(contextId)
  if (other === undefined) return
  yield* Effect.logWarning(`This waits for session ${other.id}, which uses the same context, to end.`)
  yield* users(contextId).pipe(Effect.delay("5 seconds"), Effect.repeat({ until: Array.isReadonlyArrayEmpty }))
})

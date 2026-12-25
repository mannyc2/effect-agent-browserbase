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
 * `persist: true`. This one is for the sessions of one program. Several programs also ask Browserbase who uses a context, but
 * two that ask at the same moment both find it free. Give those a lock that they share, such as one in a database:
 * `Effect.provideService(Browserbase.ContextLock, (contextId) => …)`.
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
/** The sessions that use a context, or ended so lately that they may not have saved yet. Browserbase doesn't tell when they have. */
const users = Effect.fnUntraced(function*(contextId: string) {
  const [running, pending, marked] = yield* Effect.all([
    list({ status: "RUNNING" }),
    list({ status: "PENDING" }),
    list({ q: `user_metadata['savesTo']:'${contextId}'` })
  ], { concurrency: 3 })
  const lately = DateTime.add(yield* DateTime.now, { seconds: -10 })
  return [
    ...Array.filter([...running, ...pending], (session) => session.contextId === contextId),
    ...Array.filter(marked, ({ endedAt }) => endedAt != null && DateTime.isGreaterThan(endedAt, lately))
  ]
})

/** Waits until no other session uses a context, and holds it until the scope closes. */
export const hold = Effect.fnUntraced(function*(contextId: string) {
  yield* (yield* ContextLock)(contextId)
  const [other] = yield* users(contextId)
  if (other === undefined) return
  yield* Effect.logWarning(`This waits for session ${other.id}, which uses the same context, to end.`)
  yield* users(contextId).pipe(Effect.delay("5 seconds"), Effect.repeat({ until: Array.isReadonlyArrayEmpty }))
})

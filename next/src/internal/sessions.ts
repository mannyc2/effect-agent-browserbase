/** A session at Browserbase: made without ever making two, read, listed and ended. */
import * as Distilled from "@distilled.cloud/browserbase"
import * as Array from "effect/Array"
import * as Clock from "effect/Clock"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Predicate from "effect/Predicate"
import * as Random from "effect/Random"
import * as Schedule from "effect/Schedule"
import * as Schema from "effect/Schema"
import { asked, BrowserbaseError, isFull, isRefused, unreadable } from "./api.ts"

// What is used of the answers. distilled gives each the type that it should have, without a look at it.
const Running = /*#__PURE__*/ Schema.Struct({
  id: Schema.String,
  status: /*#__PURE__*/ Schema.Literals(["PENDING", "RUNNING"]),
  expiresAt: Schema.DateTimeUtcFromString,
  connectUrl: /*#__PURE__*/ Schema.RedactedFromValue(
    /*#__PURE__*/ Schema.String.check(/*#__PURE__*/ Schema.isPattern(/^wss?:\/\//))
  )
})
const Listed = /*#__PURE__*/ Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  contextId: /*#__PURE__*/ Schema.optional(/*#__PURE__*/ Schema.NullOr(Schema.String)),
  endedAt: /*#__PURE__*/ Schema.optional(/*#__PURE__*/ Schema.NullOr(Schema.DateTimeUtcFromString))
})
const running = /*#__PURE__*/ Schema.decodeUnknownOption(Running)
const idOf = /*#__PURE__*/ Schema.decodeUnknownOption(/*#__PURE__*/ Schema.Struct({ id: Schema.String }))
const statusOf = /*#__PURE__*/ Schema.decodeUnknownOption(/*#__PURE__*/ Schema.Struct({ status: Schema.String }))
const allListed = /*#__PURE__*/ Schema.decodeUnknownOption(/*#__PURE__*/ Schema.Array(Listed))
const liveUrls = /*#__PURE__*/ Schema.decodeUnknownOption(
  /*#__PURE__*/ Schema.Struct({ debuggerFullscreenUrl: /*#__PURE__*/ Schema.RedactedFromValue(Schema.String) })
)
/** The part of an answer that is used, if it is as it should be. */
const only = <A>(what: string, part: (answer: unknown) => Option.Option<A>) => (answer: unknown) =>
  Effect.mapError(Effect.fromOption(part(answer)), () => unreadable(what))

export const list = Effect.fnUntraced(function*(query: Distilled.ListSessionsRequest) {
  const what = "Browserbase's sessions couldn't be listed"
  return yield* Effect.flatMap(asked(what, Distilled.listSessions(query)), only(what, allListed))
})

/** A session that runs, with the address of its browser. */
export const read = Effect.fnUntraced(function*(id: string) {
  const what = `Session ${id} can't be used`
  const answer = yield* asked(what, Distilled.getSession({ id }))
  const { status } = yield* only(what, statusOf)(answer)
  return yield* Effect.mapError(
    Effect.fromOption(running(answer)),
    () => new BrowserbaseError({ message: `${what}: its status is ${status}, and its browser has no address now.` })
  )
})

export const liveView = Effect.fnUntraced(function*(id: string) {
  const what = `Session ${id} can't be watched`
  const answer = yield* asked(what, Distilled.getSessionDebug({ id }))
  return (yield* only(what, liveUrls)(answer)).debuggerFullscreenUrl
})

/** The session that a create made, though no answer came. Browserbase may list a new one a moment late. */
const madeWith = (createNonce: string) =>
  list({ q: `user_metadata['createNonce']:'${createNonce}'` }).pipe(
    Effect.flatMap((sessions) => Effect.fromOption(Array.head(sessions))),
    Effect.retry(Schedule.upTo(Schedule.exponential("1 second"), { duration: "30 seconds" }))
  )
/**
 * A create is sent once, as each may make a session that costs money. If it isn't known what came of it, this looks for the
 * session by a mark that the create gave it, and goes on with that one.
 */
const create = Effect.fnUntraced(function*(session: Distilled.CreateSessionRequest) {
  const what = "No session was made"
  // With the time, as a program may choose its own seed for what is random.
  const createNonce = `${yield* Clock.currentTimeMillis}-${yield* Random.nextInt}`
  const userMetadata = { ...session.userMetadata, createNonce }
  return yield* asked(what, Distilled.createSession({ ...session, userMetadata })).pipe(
    Distilled.Retry.none,
    Effect.flatMap((answer) =>
      Effect.map(only(what, idOf)(answer), ({ id }) => ({ id, ready: running(answer) }))
    ),
    Effect.catchIf(Predicate.not(isRefused), ({ cause, message }) =>
      Effect.mapBoth(madeWith(createNonce), {
        onSuccess: ({ id }) => ({ id, ready: Option.none() }),
        onFailure: () =>
          new BrowserbaseError({
            message: `${message} Browserbase lists none either. It wasn't asked again, as that could make two.`,
            cause
          })
      }))
  )
})

/** Ends a session, and with it what it costs. */
const release = (id: string) =>
  asked(
    `Session ${id} wasn't ended`,
    Distilled.updateSession({ id, status: "REQUEST_RELEASE" }),
    "10 seconds"
  ).pipe(
    Effect.retry(Schedule.upTo(Schedule.exponential("1 second"), { duration: "1 minute" })),
    Effect.ignore({ log: "Warn", message: `Session ${id} couldn't be ended. It costs money until its timeout.` })
  )

const untilRoom = /*#__PURE__*/ Schedule.jittered(
  /*#__PURE__*/ Schedule.min([
    /*#__PURE__*/ Schedule.exponential("1 second"),
    /*#__PURE__*/ Schedule.spaced("30 seconds")
  ])
)
/**
 * A new session, ended with the scope. While Browserbase has no room for another, this waits. Only the wait can be interrupted:
 * a create under way comes to its end first, so that what it made is ended too.
 */
export const make = Effect.fnUntraced(function*(session: Distilled.CreateSessionRequest) {
  const { id, ready } = yield* Effect.acquireRelease(create(session), ({ id }) => release(id)).pipe(
    Effect.tapError((error) =>
      isFull(error) ? Effect.logWarning(`${error.message} This waits until there is room.`) : Effect.void
    ),
    Effect.retry({ while: isFull, schedule: untilRoom })
  )
  return yield* Option.match(ready, { onNone: () => read(id), onSome: Effect.succeed })
})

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
import { asked, BrowserbaseError, isFull, isRefused } from "./api.ts"

const Running = /*#__PURE__*/ Schema.Struct({
  id: Schema.String,
  status: /*#__PURE__*/ Schema.Literals(["PENDING", "RUNNING"]),
  expiresAt: Schema.DateTimeUtcFromString,
  connectUrl: /*#__PURE__*/ Schema.RedactedFromValue(
    /*#__PURE__*/ Schema.String.check(/*#__PURE__*/ Schema.isPattern(/^wss?:\/\//))
  )
})
/** A session that can be connected to. */
export type Running = typeof Running.Type
const Listed = /*#__PURE__*/ Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  contextId: /*#__PURE__*/ Schema.optional(/*#__PURE__*/ Schema.NullOr(Schema.String)),
  endedAt: /*#__PURE__*/ Schema.optional(/*#__PURE__*/ Schema.NullOr(Schema.DateTimeUtcFromString))
})
const running = /*#__PURE__*/ Schema.decodeUnknownOption(Running)
const allListed = /*#__PURE__*/ Schema.decodeUnknownOption(/*#__PURE__*/ Schema.Array(Listed))
const idOf = /*#__PURE__*/ Schema.decodeUnknownOption(/*#__PURE__*/ Schema.Struct({ id: Schema.String }))
const statusOf = /*#__PURE__*/ Schema.decodeUnknownOption(/*#__PURE__*/ Schema.Struct({ status: Schema.String }))
const liveUrls = /*#__PURE__*/ Schema.decodeUnknownOption(
  /*#__PURE__*/ Schema.Struct({ debuggerFullscreenUrl: /*#__PURE__*/ Schema.RedactedFromValue(Schema.String) })
)

export const list = (query: Distilled.ListSessionsRequest) =>
  asked("Browserbase's sessions couldn't be listed", Distilled.listSessions(query), allListed)

export const liveView = (id: string) =>
  Effect.map(
    asked(`Session ${id} can't be watched`, Distilled.getSessionDebug({ id }), liveUrls),
    ({ debuggerFullscreenUrl }) => debuggerFullscreenUrl
  )

/** A session that runs, with the address of its browser. */
export const read = Effect.fnUntraced(function*(id: string) {
  const what = `Session ${id} can't be used`
  const { ready, status } = yield* asked(
    what,
    Distilled.getSession({ id }),
    (answer) => Option.map(statusOf(answer), ({ status }) => ({ status, ready: running(answer) }))
  )
  return yield* Effect.mapError(
    Effect.fromOption(ready),
    () => new BrowserbaseError({ message: `${what}: its status is ${status}, and its browser has no address now.` })
  )
})

/** The session that a create made, though no answer came. Browserbase may list a new one a moment late. */
const madeWith = (createNonce: string) =>
  list({ q: `user_metadata['createNonce']:'${createNonce}'` }).pipe(
    Effect.flatMap((sessions) => Effect.fromOption(Array.head(sessions))),
    Effect.retry(Schedule.upTo(Schedule.exponential("1 second"), { duration: "30 seconds" }))
  )
/**
 * A create is sent once, as each may make a session that costs money. If no answer says what came of it, this looks for
 * the session by a mark that the create gave it, and goes on with that one.
 */
const createOnce = Effect.fnUntraced(function*(session: Distilled.CreateSessionRequest) {
  // With the time, as a program may choose its own seed for what is random.
  const createNonce = `${yield* Clock.currentTimeMillis}-${yield* Random.nextInt}`
  const userMetadata = { ...session.userMetadata, createNonce }
  return yield* asked(
    "No session was made",
    Distilled.createSession({ ...session, userMetadata }),
    (answer) => Option.map(idOf(answer), ({ id }) => ({ id, ready: running(answer) }))
  ).pipe(
    Distilled.Retry.none,
    Effect.catchIf(Predicate.not(isRefused), ({ cause, message }) =>
      Effect.mapBoth(madeWith(createNonce), {
        onSuccess: ({ id }) => ({ id, ready: Option.none<Running>() }),
        onFailure: ({ _tag }) => {
          const found = _tag === "BrowserbaseError"
            ? "It couldn't be looked for either, so one may run."
            : "Browserbase lists none either."
          return new BrowserbaseError({
            message: `${message} ${found} It wasn't asked again, as that could make two.`,
            cause
          })
        }
      }))
  )
})

/** Ends a session, and with it what it costs. */
const release = (id: string) =>
  asked(
    `Session ${id} wasn't ended`,
    Distilled.updateSession({ id, status: "REQUEST_RELEASE" }),
    Option.some,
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
/** Tries again while Browserbase has no room for another session. */
const withRoom = <A, R>(creating: Effect.Effect<A, BrowserbaseError, R>) =>
  creating.pipe(
    Effect.tapError((error) =>
      isFull(error) ? Effect.logWarning(`${error.message} This waits until there is room.`) : Effect.void
    ),
    Effect.retry({ while: isFull, schedule: untilRoom })
  )

/** A new session that nobody ends. A create under way comes to its end, so that its session is known. */
export const create = (session: Distilled.CreateSessionRequest) =>
  withRoom(Effect.uninterruptible(Effect.map(createOnce(session), ({ id }) => id)))
/** A new session, ended with the scope. The wait for room can be interrupted, and a create under way ends first here too. */
export const make = Effect.fnUntraced(function*(session: Distilled.CreateSessionRequest) {
  const { id, ready } = yield* withRoom(Effect.acquireRelease(createOnce(session), ({ id }) => release(id)))
  return yield* Option.match(ready, {
    // One that was found may still be starting.
    onNone: () => Effect.retry(read(id), Schedule.upTo(Schedule.spaced("1 second"), { duration: "30 seconds" })),
    onSome: Effect.succeed
  })
})

/** What distilled's operations leave out: a limit, a word on what failed, and secrets that stay secret. */
import * as Distilled from "@distilled.cloud/browserbase"
import * as Category from "@distilled.cloud/core/category"
import * as ResponseStatus from "@distilled.cloud/core/response-status"
import * as ResponseValidation from "@distilled.cloud/core/response-validation"
import * as Telemetry from "@distilled.cloud/core/telemetry"
import * as Config from "effect/Config"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import type * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as String from "effect/String"

/**
 * Browserbase gave no browser, or not what else was asked of it. `message` says why. `cause` is distilled's error for a
 * request, or effect-browser's `BrowserLost`.
 */
export class BrowserbaseError extends Schema.TaggedError<BrowserbaseError, { readonly brand: unique symbol }>(
  "@effect-browser/browserbase/Browserbase/BrowserbaseError"
)("BrowserbaseError", { message: Schema.String, cause: Schema.optional(Schema.Defect()) }) {}

const key = /*#__PURE__*/ Config.all({
  apiKey: /*#__PURE__*/ Config.Redacted("BROWSERBASE_API_KEY"),
  baseUrl: /*#__PURE__*/ Config.String("BROWSERBASE_BASE_URL").pipe(
    /*#__PURE__*/ Config.withDefault(Distilled.DEFAULT_BASE_URL),
    /*#__PURE__*/ Config.map(/*#__PURE__*/ String.replace(/\/+$/, ""))
  )
})
/**
 * Gives requests the key from the program's `Config`. distilled's own layer calls each problem with that a missing key.
 */
export const withKey = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | Config.ConfigError, Exclude<R, Distilled.Credentials>> =>
  Effect.flatMap(key, (config) => Effect.provideService(effect, Distilled.Credentials, Effect.succeed(config)))

const inWords = (what: string) => (cause: Distilled.BrowserbaseOpError) =>
  new BrowserbaseError(
    // distilled keeps the answer to itself, as it may hold a session's address, and its error says nothing else.
    Category.isParseError(cause)
      ? { message: `${what}: Browserbase's answer can't be read.` }
      : { message: `${what}: ${cause.message || cause._tag}`, cause }
  )

/**
 * One request, whose failure begins with `what`, and the `part` of its answer that is used. distilled gives each answer
 * the type that it should have, without a look at it. A program's own distilled `Retry` holds here, but not distilled's
 * debug log, which writes down whole answers, and with them addresses that work without a key.
 */
export const asked = <A, R>(
  what: string,
  operation: Effect.Effect<unknown, Distilled.BrowserbaseOpError, R>,
  part: (answer: unknown) => Option.Option<A>,
  limit: Duration.Input = "30 seconds"
): Effect.Effect<A, BrowserbaseError, R> =>
  operation.pipe(
    Effect.provideService(Telemetry.Debug, undefined),
    Effect.provideService(ResponseValidation.ResponseValidation, "lenient"),
    Effect.mapError(inWords(what)),
    Effect.flatMap((answer) =>
      Effect.mapError(
        Effect.fromOption(part(answer)),
        () => new BrowserbaseError({ message: `${what}: Browserbase's answer lacks something.` })
      )
    ),
    Effect.timeoutOrElse({
      duration: limit,
      orElse: () => Effect.fail(new BrowserbaseError({ message: `${what}: Browserbase didn't answer in time.` }))
    })
  )

/** Too much was asked for now, such as another session than the plan has at once. Nothing came of the request. */
export const isFull = ({ cause }: BrowserbaseError): boolean => Category.isThrottling(cause)
/** Browserbase said no, so nothing came of the request. After any other failure, something may have. */
export const isRefused = ({ cause }: BrowserbaseError): boolean => {
  const status = ResponseStatus.responseStatusOf(cause) ?? 0
  return status >= 400 && status < 500 && status !== 408
}

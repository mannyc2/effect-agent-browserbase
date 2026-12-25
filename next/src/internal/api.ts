/** Browserbase's API by distilled's operations, with what those leave out: a limit, checked answers, and kept secrets. */
import * as Distilled from "@distilled.cloud/browserbase"
import * as Category from "@distilled.cloud/core/category"
import * as ResponseStatus from "@distilled.cloud/core/response-status"
import * as ResponseValidation from "@distilled.cloud/core/response-validation"
import * as Telemetry from "@distilled.cloud/core/telemetry"
import * as Array from "effect/Array"
import * as Config from "effect/Config"
import type * as Duration from "effect/Duration"
import * as Effect from "effect/Effect"
import * as Headers from "effect/http/Headers"
import * as Schema from "effect/Schema"
import * as String from "effect/String"

/**
 * Browserbase gave no browser, or not what else was asked of it. `message` says why. `cause` is distilled's error, if
 * Browserbase refused or didn't get the request.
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
/** Gives requests the key from the program's configuration. distilled's own layer calls every problem with it a missing key. */
export const withKey = <A, E, R>(
  effect: Effect.Effect<A, E, R>
): Effect.Effect<A, E | Config.ConfigError, Exclude<R, Distilled.Credentials>> =>
  Effect.flatMap(key, (config) => Effect.provideService(effect, Distilled.Credentials, Effect.succeed(config)))

/** For an answer that isn't as it should be. The answer itself may hold a session's address, so it isn't told. */
export const unreadable = (what: string): BrowserbaseError =>
  new BrowserbaseError({ message: `${what}: Browserbase's answer can't be read.` })
const inWords = (what: string) => (cause: Distilled.BrowserbaseOpError) =>
  Category.isParseError(cause)
    ? unreadable(what)
    : new BrowserbaseError({ message: `${what}: ${cause.message || cause._tag}`, cause })

/**
 * One request, whose failure begins with `what`. A program's own distilled `Retry` holds for it. distilled's debug log is off
 * here, as it writes answers down, and they hold addresses that need no key.
 */
export const asked = <A, R>(
  what: string,
  operation: Effect.Effect<A, Distilled.BrowserbaseOpError, R>,
  limit: Duration.Input = "30 seconds"
): Effect.Effect<A, BrowserbaseError, R> =>
  operation.pipe(
    Effect.provideService(Telemetry.Debug, undefined),
    Effect.provideService(ResponseValidation.ResponseValidation, "lenient"),
    Effect.updateService(Headers.CurrentRedactedNames, Array.append("x-bb-api-key")),
    Effect.mapError(inWords(what)),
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

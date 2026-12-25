/**
 * Browsers that Browserbase runs, by layers that stand where `Chromium.layer` does for one on this machine. Each time
 * one of them is provided, it makes a session, which costs money until the layer's scope closes. To share one, provide
 * it once around all that use it.
 *
 * The key is `BROWSERBASE_API_KEY` in the program's configuration. What else Browserbase does, such as contexts,
 * extensions, recordings and downloads, is in distilled's `@distilled.cloud/browserbase`.
 */
import type { CreateSessionRequest } from "@distilled.cloud/browserbase"
import * as Browser from "effect-browser/Browser"
import type * as Page from "effect-browser/Page"
import type * as Config from "effect/Config"
import * as Context from "effect/Context"
import type * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import type * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import type * as Redacted from "effect/Redacted"
import * as Socket from "effect/socket/Socket"
import { BrowserbaseError, withKey } from "./internal/api.ts"
import { hold, savesTo } from "./internal/contexts.ts"
import { dial, layerConstructor } from "./internal/dial.ts"
import * as Sessions from "./internal/sessions.ts"

export { BrowserbaseError } from "./internal/api.ts"
export { ContextLock } from "./internal/contexts.ts"

/** Browserbase gave no browser, or the program's configuration has no key for it. */
export type Failure = BrowserbaseError | Config.ConfigError

/** The session behind the browser. Save its `id` for `layerId`, or for distilled to ask more about it. */
export class Session extends /*#__PURE__*/ Context.Service<Session, {
  readonly id: string
  /** When Browserbase ends it, whatever it is doing. */
  readonly expiresAt: DateTime.Utc
}>()("@effect-browser/browserbase/Browserbase/Session") {}

/**
 * Where a person can watch the session's browser and use it, while it runs. Whoever has this address can do so without
 * a key. Each tab has one of its own too, by distilled's `getSessionDebug`.
 */
export const liveView: Effect.Effect<Redacted.Redacted, Failure, Session | HttpClient.HttpClient> = /*#__PURE__*/ Effect
  .flatMap(Session, ({ id }) => Sessions.liveView(id)).pipe(
    withKey,
    /*#__PURE__*/ Effect.withSpan("@effect-browser/browserbase/Browserbase/liveView")
  )

/** A socket to the browser of a session, and the session. */
const over = <R>(running: Effect.Effect<Sessions.Running, BrowserbaseError, R>) =>
  Layer.effectContext(
    Effect.gen(function*() {
      const { connectUrl, expiresAt, id } = yield* withKey(running)
      const session = Session.of({ id, expiresAt })
      return Context.make(Session, session).pipe(Context.add(Socket.Socket, yield* dial(connectUrl)))
    })
  ).pipe(Layer.provide(layerConstructor))
type Provider = Layer.Layer<Socket.Socket | Session, Failure, HttpClient.HttpClient>

/** The provider itself, for `Browser.layer`: a socket to a new session, which `layerSession` tells about. */
export const socket = (session: CreateSessionRequest): Provider =>
  over(
    Effect.gen(function*() {
      const context = session.browserSettings?.context
      if (context?.persist !== true) return yield* Sessions.make(session)
      yield* hold(context.id)
      const userMetadata = { ...session.userMetadata, ...savesTo(context.id) }
      return yield* Sessions.make({ ...session, userMetadata })
    })
  )

/** Opens the browser of a session, or says why that can't be. */
const opened = /*#__PURE__*/ Effect.gen(function*() {
  const session = yield* Session
  const failed = (why: string, cause?: unknown) =>
    new BrowserbaseError({ message: `The browser of session ${session.id} can't be used: ${why}`, cause })
  const browser = yield* Layer.build(Browser.layer).pipe(
    Effect.mapError((lost) => failed(lost.message, lost)),
    Effect.timeoutOrElse({
      duration: "1 minute",
      orElse: () => Effect.fail(failed("it didn't answer within a minute."))
    })
  )
  return Context.add(browser, Session, session)
})
const browserOver = (provider: Provider) => Layer.fresh(Layer.provide(Layer.effectContext(opened), provider))

/**
 * A new session with options of your own, which are distilled's: a context, proxies, a region, a window, an extension.
 * It ends with the layer's scope, or after its `timeout` in seconds, which is your project's unless you say. While
 * Browserbase has no room for another session, this waits. If you can't, bound it with `Effect.timeout`.
 *
 * With `browserSettings: { context: { id, persist: true } }` it saves to that context as it ends. Then it first waits
 * until no other session uses the context, and the last one has saved.
 */
export const layerSession = (
  session: CreateSessionRequest
): Layer.Layer<Browser.Browser | Page.Page | Session, Failure, HttpClient.HttpClient> => browserOver(socket(session))

/** A new session and its first page. */
export const layer: Layer.Layer<Browser.Browser | Page.Page | Session, Failure, HttpClient.HttpClient> =
  /*#__PURE__*/ layerSession({})

/**
 * Makes a session that outlives the program, and gives its id for `layerId`. Pass `keepAlive: true`, or it ends with the
 * first connection. Nothing here ends it: that takes distilled's `updateSession`. It is never made twice, and waits
 * where there is no room, as with `layerSession`.
 */
export const create: (session: CreateSessionRequest) => Effect.Effect<string, Failure, HttpClient.HttpClient> =
  /*#__PURE__*/ Effect.fn("@effect-browser/browserbase/Browserbase/create")((session) =>
    withKey(Sessions.create(session))
  )

/**
 * A session that runs already, by its id, and its first page. It doesn't end with the layer's scope, and goes on if it
 * was made with `keepAlive`, as by `create`.
 */
export const layerId = (
  id: string
): Layer.Layer<Browser.Browser | Page.Page | Session, Failure, HttpClient.HttpClient> =>
  browserOver(over(Sessions.read(id)))

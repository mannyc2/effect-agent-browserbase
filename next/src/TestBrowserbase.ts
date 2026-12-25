/**
 * Browserbase's sessions in memory, for tests of what a program does with them: no network, no key and no cost. For one
 * that only needs a browser, effect-browser's `TestBrowser.layer` is enough.
 */
import * as Array from "effect/Array"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Context from "effect/Context"
import * as DateTime from "effect/DateTime"
import * as Effect from "effect/Effect"
import * as HttpClient from "effect/http/HttpClient"
import * as HttpClientError from "effect/http/HttpClientError"
import type * as HttpClientRequest from "effect/http/HttpClientRequest"
import * as HttpClientResponse from "effect/http/HttpClientResponse"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as Socket from "effect/socket/Socket"
import * as String from "effect/String"

/** A request that came, such as `POST /v1/sessions` or `GET /v1/sessions/:id`, and its body. */
export interface Sent {
  readonly asked: string
  readonly body: unknown
}
/** What a test can ask of its Browserbase. */
export class TestBrowserbase extends /*#__PURE__*/ Context.Service<TestBrowserbase, {
  readonly sent: Effect.Effect<ReadonlyArray<Sent>>
  /** The ids of the sessions that run now, and so would cost money. */
  readonly running: Effect.Effect<ReadonlyArray<string>>
}>()("@effect-browser/browserbase/TestBrowserbase/TestBrowserbase") {}

export interface Options {
  /**
   * Where sessions say that their browser is, such as a Chrome on this machine. Without it, connecting to one fails.
   */
  readonly connectUrl?: string
  /**
   * Stands between each request and its answer. Give `answer` for what should go well, another response for a refusal,
   * and `Effect.andThen(answer, Effect.fail("dropped"))` for what is done, though the program never hears of it.
   */
  readonly through?: (asked: string, answer: Effect.Effect<Response>) => Effect.Effect<Response, string>
}

const Create = /*#__PURE__*/ Schema.Struct({
  timeout: /*#__PURE__*/ Schema.optional(Schema.Finite),
  browserSettings: /*#__PURE__*/ Schema.optional(/*#__PURE__*/ Schema.Struct({
    context: /*#__PURE__*/ Schema.optional(/*#__PURE__*/ Schema.Struct({ id: Schema.String }))
  })),
  userMetadata: /*#__PURE__*/ Schema.optional(/*#__PURE__*/ Schema.Record(Schema.String, Schema.Unknown))
})
const isCreate = /*#__PURE__*/ Schema.is(Create)
const json = /*#__PURE__*/ Schema.decodeUnknownOption(/*#__PURE__*/ Schema.fromJsonString(Schema.Unknown))
const bodyOf = ({ body }: HttpClientRequest.HttpClientRequest) =>
  body._tag === "Uint8Array" ? Option.getOrUndefined(json(body.text ?? new TextDecoder().decode(body.body))) : undefined

interface Made {
  readonly id: string
  readonly asked: typeof Create.Type
  readonly createdAt: number
  readonly expiresAt: number
  releasedAt: number | undefined
}
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis))
/** A session as Browserbase lists it. */
const listed = ({ asked, createdAt, expiresAt, id, releasedAt }: Made, now: number) => {
  const endedAt = releasedAt ?? (now < expiresAt ? undefined : expiresAt)
  return {
    id,
    status: endedAt === undefined ? "RUNNING" : releasedAt === undefined ? "TIMED_OUT" : "COMPLETED",
    createdAt: iso(createdAt),
    expiresAt: iso(expiresAt),
    ...(endedAt !== undefined && { endedAt: iso(endedAt) }),
    contextId: asked.browserSettings?.context?.id,
    userMetadata: asked.userMetadata
  }
}
const refusal = (status: number, message: string) => Response.json({ message }, { status })
const query = /^user_metadata\['(\w+)'\]:'([^']*)'$/

/** Browserbase's sessions as they answer at the moment. */
const makeSessions = (connectUrl: string | undefined) => {
  const all: Array<Made> = []
  /** Only the answers to a create and to a read of one session have its address. */
  const withAddress = (made: Made, now: number) => ({
    ...listed(made, now),
    connectUrl: connectUrl ?? `wss://connect.example/${made.id}?signingKey=secret`,
    signingKey: "secret"
  })
  const running = (now: number) => Array.filter(all, (made) => listed(made, now).status === "RUNNING")
  const answer = (asked: string, id: string | undefined, search: URLSearchParams, body: unknown, now: number) => {
    if (asked === "POST /v1/sessions") {
      if (!isCreate(body)) return refusal(400, "The options are wrong.")
      const made: Made = {
        id: `00000000-0000-4000-8000-${String.padStart(12, "0")(`${all.length + 1}`)}`,
        asked: body,
        createdAt: now,
        expiresAt: now + (body.timeout ?? 300) * 1000,
        releasedAt: undefined
      }
      all.push(made)
      return Response.json(withAddress(made, now))
    }
    if (asked === "GET /v1/sessions") {
      const [, name = "", value] = query.exec(search.get("q") ?? "") ?? []
      const status = search.get("status")
      const isAsked = (session: ReturnType<typeof listed>) =>
        (status === null || session.status === status) &&
        (value === undefined || session.userMetadata?.[name] === value)
      return Response.json(Array.filter(Array.map(all, (made) => listed(made, now)), isAsked))
    }
    const made = Option.getOrUndefined(Array.findFirst(all, (session) => session.id === id))
    if (made === undefined) return refusal(404, "There is no such session.")
    if (asked === "GET /v1/sessions/:id") return Response.json(withAddress(made, now))
    if (asked === "GET /v1/sessions/:id/debug") {
      const url = `https://live.example/${made.id}?token=secret`
      return Response.json({ debuggerFullscreenUrl: url, debuggerUrl: url, pages: [], wsUrl: "wss://live.example" })
    }
    if (asked !== "POST /v1/sessions/:id") return refusal(404, `TestBrowserbase doesn't have ${asked}.`)
    if (now < made.expiresAt) made.releasedAt ??= now
    return Response.json(listed(made, now))
  }
  return { answer, running }
}

/** Browserbase for a test. It takes the place of the program's `HttpClient` and of the key in its configuration. */
export const layer = (
  { connectUrl, through = (_, answer) => answer }: Options = {}
): Layer.Layer<HttpClient.HttpClient | Socket.WebSocketConstructor | TestBrowserbase> =>
  Layer.mergeAll(
    Layer.effectContext(Effect.sync(() => {
      const sent: Array<Sent> = []
      const sessions = makeSessions(connectUrl)
      const client = HttpClient.make((request, url) =>
        Effect.suspend(() => {
          const [, , , id] = String.split(url.pathname, "/")
          const path = id === undefined ? url.pathname : String.replace(url.pathname, id, ":id")
          const asked = `${request.method} ${path}`
          const body = bodyOf(request)
          sent.push({ asked, body })
          const answer = Effect.map(
            Clock.currentTimeMillis,
            (now) => sessions.answer(asked, id, url.searchParams, body, now)
          )
          return through(asked, answer)
        }).pipe(
          Effect.mapBoth({
            onSuccess: (response) => HttpClientResponse.fromWeb(request, response),
            onFailure: (description) =>
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({ request, description })
              })
          })
        )
      )
      const service = TestBrowserbase.of({
        sent: Effect.sync(() => Array.copy(sent)),
        running: Effect.map(Clock.currentTimeMillis, (now) => Array.map(sessions.running(now), ({ id }) => id))
      })
      return Context.make(HttpClient.HttpClient, client).pipe(Context.add(TestBrowserbase, service))
    })),
    connectUrl === undefined
      ? Layer.succeed(
        Socket.WebSocketConstructor,
        Socket.WebSocketConstructor.of(() => ({
          readyState: 3, // closed
          addEventListener: () => {},
          removeEventListener: () => {},
          close: () => {},
          send: () => {}
        }))
      )
      : Socket.layerWebSocketConstructorGlobal,
    ConfigProvider.layerAdd(ConfigProvider.fromUnknown({ BROWSERBASE_API_KEY: "key-of-a-test" }), { asPrimary: true })
  )

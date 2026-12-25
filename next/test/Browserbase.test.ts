/** What becomes of a session, whatever goes wrong around it. */
import * as Distilled from "@distilled.cloud/browserbase"
import { Browserbase, TestBrowserbase } from "@effect-browser/browserbase"
import { assert, describe, it } from "@effect/vitest"
import * as Page from "effect-browser/Page"
import * as Array from "effect/Array"
import * as Clock from "effect/Clock"
import * as ConfigProvider from "effect/ConfigProvider"
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as Fiber from "effect/Fiber"
import * as Formatter from "effect/Formatter"
import * as HttpClient from "effect/http/HttpClient"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Record from "effect/Record"
import * as Redacted from "effect/Redacted"
import * as Socket from "effect/socket/Socket"
import * as Tracer from "effect/Tracer"
import { inspect } from "node:util"
import { passing } from "./passing.ts"

const browserbase = TestBrowserbase.layer
const sent = Effect.flatMap(TestBrowserbase.TestBrowserbase, ({ sent }) => sent)
const asked = Effect.map(sent, Array.map(({ asked }) => asked))
const running = Effect.flatMap(TestBrowserbase.TestBrowserbase, ({ running }) => running)
const create = "POST /v1/sessions"
const end = "POST /v1/sessions/:id"
const refusal = (status: number) => Effect.succeed(Response.json({ message: "Not now." }, { status }))
type Through = (answer: Effect.Effect<Response>) => Effect.Effect<Response, string>
/** Puts something between a request and its answer, for one kind of request. */
const at = (request: string, through: Through): TestBrowserbase.Options => ({
  through: (asked, answer) => asked === request ? through(answer) : answer
})

/** A program with a session, which gives how many sessions there are while it runs. It doesn't open the browser. */
const during = (options: Distilled.CreateSessionRequest = {}) =>
  Effect.scoped(Effect.andThen(Layer.build(Browserbase.socket(options)), Effect.map(running, Array.length)))

describe("a session", () => {
  it.effect("is made with the program's options, and ends with the scope", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* passing(during({ proxies: true, userMetadata: { job: "a" } })), 1)
      assert.deepStrictEqual(yield* running, [])
      const [made] = yield* sent
      const { userMetadata, ...options } = made!.body as Distilled.CreateSessionRequest
      assert.deepStrictEqual([options, userMetadata?.["job"]], [{ proxies: true }, "a"])
      assert.deepStrictEqual(yield* asked, [create, end])
    }).pipe(Effect.provide(browserbase())))

  it.effect("ends when the program is interrupted", () =>
    Effect.gen(function*() {
      const open = yield* Deferred.make<void>()
      const program = Layer.build(Browserbase.socket({})).pipe(
        Effect.andThen(Deferred.succeed(open, undefined)),
        Effect.andThen(Effect.never),
        Effect.scoped
      )
      const fiber = yield* Effect.forkChild(program, { startImmediately: true })
      yield* passing(Deferred.await(open))
      assert.strictEqual((yield* running).length, 1)
      yield* passing(Fiber.interrupt(fiber))
      assert.deepStrictEqual(yield* running, [])
    }).pipe(Effect.provide(browserbase())))

  const came = Deferred.makeUnsafe<void>()
  const goOn = Deferred.makeUnsafe<void>()
  it.effect("ends when the program is interrupted before Browserbase answers", () =>
    Effect.gen(function*() {
      const fiber = yield* Effect.forkChild(during(), { startImmediately: true })
      yield* Deferred.await(came)
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true })
      assert.strictEqual((yield* running).length, 1)
      yield* Deferred.succeed(goOn, undefined)
      yield* passing(Fiber.join(interrupting))
      assert.deepStrictEqual([yield* running, yield* asked], [[], [create, end]])
    }).pipe(Effect.provide(browserbase(at(create, (answer) =>
      answer.pipe(
        Effect.tap(() => Deferred.succeed(came, undefined)),
        Effect.tap(() => Deferred.await(goOn))
      ))))))

  let refusals = 0
  it.effect("is asked to end until Browserbase takes it", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* passing(during()), 1)
      assert.deepStrictEqual(yield* running, [])
    }).pipe(Effect.provide(browserbase(at(end, (answer) => ++refusals < 6 ? refusal(500) : answer)))))

  it.effect("that can't be ended doesn't change what the program gives", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* passing(during()), 1)
      assert.strictEqual((yield* running).length, 1)
    }).pipe(Effect.provide(browserbase(at(end, () => Effect.never)))))
})

describe("a create", () => {
  const lost: ReadonlyArray<readonly [string, Through]> = [
    ["whose answer is lost", (answer) => Effect.andThen(answer, Effect.fail("dropped"))],
    ["that is never answered", (answer) => Effect.andThen(answer, Effect.never)],
    ["answered by a fault", (answer) => Effect.andThen(answer, refusal(502))],
    ["with an answer that isn't JSON", (answer) => Effect.as(answer, new Response("<html>"))],
    ["with an answer without an id", (answer) => Effect.as(answer, Response.json({ status: "RUNNING" }))]
  ]
  for (const [name, through] of lost) {
    it.effect(`${name} isn't sent again: the session is found`, () =>
      Effect.gen(function*() {
        assert.strictEqual(yield* passing(during()), 1)
        assert.deepStrictEqual(yield* running, [])
        assert.deepStrictEqual(yield* asked, [create, "GET /v1/sessions", "GET /v1/sessions/:id", end])
      }).pipe(Effect.provide(browserbase(at(create, through)))))
  }

  it.effect("that made nothing, as far as can be known, fails and isn't sent again", () =>
    Effect.gen(function*() {
      const error = yield* passing(Effect.flip(during()))
      assert.include(error.message, "Browserbase lists none either. It wasn't asked again")
      assert.notInclude(inspect(error, { depth: 20, showHidden: true }), "key-of-a-test")
      assert.strictEqual(Array.filter(yield* asked, (each) => each === create).length, 1)
    }).pipe(Effect.provide(browserbase(at(create, () => refusal(500))))))

  it.effect("that can't be looked for says that a session may run", () =>
    Effect.gen(function*() {
      const error = yield* passing(Effect.flip(during()))
      assert.include(error.message, "so one may run")
    }).pipe(Effect.provide(browserbase({ through: () => refusal(500) }))))

  it.effect("whose session is found is waited for while that starts", () => {
    let reads = 0
    const through: NonNullable<TestBrowserbase.Options["through"]> = (asked, answer) => {
      if (asked === create) return Effect.andThen(answer, Effect.fail("dropped"))
      return asked === "GET /v1/sessions/:id" && ++reads < 3
        ? Effect.succeed(Response.json({ id: "a", status: "PENDING" }))
        : answer
    }
    return Effect.gen(function*() {
      assert.strictEqual(yield* passing(during()), 1)
      assert.deepStrictEqual([yield* running, reads], [[], 3])
    }).pipe(Effect.provide(browserbase({ through })))
  })

  it.effect("for a session that outlives the program gives its id, and ends nothing", () =>
    Effect.gen(function*() {
      const id = yield* passing(Browserbase.create({ keepAlive: true }))
      assert.deepStrictEqual([yield* running, yield* asked], [[id], [create]])
    }).pipe(Effect.provide(browserbase())))

  it.effect("that is refused fails at once, with Browserbase's words", () =>
    Effect.gen(function*() {
      const error = yield* passing(Effect.flip(during()))
      assert.strictEqual(error.message, "No session was made: Not now.")
      assert.deepStrictEqual(yield* asked, [create])
    }).pipe(Effect.provide(browserbase(at(create, () => refusal(401))))))

  let full = 0
  it.effect("waits while there is no room", () =>
    Effect.gen(function*() {
      assert.strictEqual(yield* passing(during()), 1)
      assert.deepStrictEqual(yield* asked, [create, create, create, end])
    }).pipe(Effect.provide(browserbase(at(create, (answer) => ++full < 3 ? refusal(429) : answer)))))

  it.effect("can be given up while there is no room", () =>
    Effect.gen(function*() {
      assert.isTrue(Option.isNone(yield* passing(Effect.timeoutOption(during(), "10 minutes"))))
    }).pipe(Effect.provide(browserbase(at(create, () => refusal(429))))))

  it.effect("isn't sent without a key", () =>
    Effect.gen(function*() {
      const error = yield* Effect.flip(during()).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown({}))
      )
      assert.strictEqual(error._tag, "ConfigError")
      assert.include(error.message, "BROWSERBASE_API_KEY")
      assert.deepStrictEqual(yield* asked, [])
    }).pipe(Effect.provide(browserbase())))
})

describe("a context", () => {
  const saving = { timeout: 60, browserSettings: { context: { id: "a", persist: true } } }
  /** When each session was asked for, and when each ended. */
  const watched = () => {
    const times: Array<readonly [string, number]> = []
    const through = (asked: string, answer: Effect.Effect<Response>) =>
      Effect.tap(answer, () => Effect.map(Clock.currentTimeMillis, (now) => times.push([asked, now])))
    const of = (request: string) => Array.map(Array.filter(times, ([asked]) => asked === request), ([, at]) => at)
    return { of, options: { through } }
  }

  const turns = watched()
  it.effect("is saved to by one session at a time, once the last one has saved", () =>
    Effect.gen(function*() {
      const all = yield* passing(Effect.all([during(saving), during(saving)], { concurrency: 2 }))
      assert.deepStrictEqual(all, [1, 1])
      const [, second = 0] = turns.of(create)
      const [first = 0] = turns.of(end)
      assert.isAtLeast(second - first, 10_000)
    }).pipe(Effect.provide(browserbase(turns.options))))

  const other = watched()
  it.effect("is waited for while a session that isn't this program's uses it", () =>
    Effect.gen(function*() {
      yield* passing(
        Distilled.createSession(saving).pipe(
          Effect.provide(Distilled.fromApiKey({ apiKey: Redacted.make("key-of-a-test") }))
        )
      )
      yield* passing(during(saving))
      const [first = 0, second = 0] = other.of(create)
      assert.isAtLeast(second - first, 60_000)
    }).pipe(Effect.provide(browserbase(other.options))))

  it.effect("that isn't saved to needs no turn", () =>
    Effect.gen(function*() {
      const reading = during({ browserSettings: { context: { id: "a" } } })
      const both = Effect.all([reading, reading], { concurrency: 2 })
      yield* passing(both)
      assert.notInclude(yield* asked, "GET /v1/sessions")
    }).pipe(Effect.provide(browserbase())))
})

describe("a browser that can't be reached", () => {
  const made = Distilled.createSession({}).pipe(
    Effect.provide(Distilled.fromApiKey({ apiKey: Redacted.make("key-of-a-test") }))
  )
  const ignore = () => {}
  /** What platforms do with an address they can't connect to. Some tell it, and it holds the key to the session. */
  const platforms: Readonly<{ [name: string]: Socket.WebSocketConstructor["Service"] }> = {
    "is told of": (url) => ({
      readyState: 0,
      addEventListener: (type, listener) => {
        const event = { type, target: { url }, message: `can't connect to ${url}` }
        if (type === "error") queueMicrotask(() => listener(event))
      },
      removeEventListener: ignore,
      close: ignore,
      send: ignore
    }),
    "throws": (url) => {
      throw new SyntaxError(`can't connect to ${url}`)
    },
    "never opens": () => ({
      readyState: 0,
      addEventListener: ignore,
      removeEventListener: ignore,
      close: ignore,
      send: ignore
    })
  }
  for (const [name, constructor] of Record.toEntries(platforms)) {
    it.effect(`costs no session, and no secret gets out, where the connection ${name}`, () =>
      Effect.gen(function*() {
        const program = Page.title.pipe(
          Effect.provide(Browserbase.layer),
          Effect.provideService(Socket.WebSocketConstructor, constructor),
          Effect.flip
        )
        const error = yield* passing(program)
        assert.strictEqual(error._tag, "BrowserbaseError")
        assert.include(error.message, "can't be used")
        assert.notInclude(inspect(error, { depth: 20, showHidden: true }), "signingKey")
        assert.deepStrictEqual(yield* running, [])
      }).pipe(Effect.provide(browserbase())))
  }

  it.effect("goes on if it isn't this program's session", () =>
    Effect.gen(function*() {
      const { id } = yield* passing(made)
      const error = yield* passing(Effect.flip(Effect.provide(Page.title, Browserbase.layerId(id))))
      assert.include(error.message, id)
      assert.deepStrictEqual([yield* running, yield* asked], [[id], [create, "GET /v1/sessions/:id"]])
    }).pipe(Effect.provide(browserbase())))

  it.effect("says so if the session has ended", () =>
    Effect.gen(function*() {
      const { id } = yield* passing(made)
      const error = yield* passing(
        Effect.flip(Effect.delay(Effect.provide(Page.title, Browserbase.layerId(id)), "10 minutes"))
      )
      assert.include(error.message, "its status is TIMED_OUT")
    }).pipe(Effect.provide(browserbase())))
})

it.effect("the live view is a secret, and spans hold none", () => {
  const spans: Array<Tracer.Span> = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      spans.push(span)
      return span
    }
  })
  return Effect.gen(function*() {
    const url = yield* passing(
      Browserbase.liveView.pipe(
        Effect.provide(Browserbase.socket({})),
        Effect.provideService(Tracer.Tracer, tracer),
        Effect.provideService(HttpClient.TracerHeaderFilter, () => true)
      )
    )
    assert.include(Redacted.value(url), "https://live.example/")
    assert.notInclude(`${Formatter.formatJson(url)} ${inspect(url)}`, "live.example")
    assert.isAbove(spans.length, 3)
    // What an exporter sends. That a request succeeded is told, and not with what.
    const failures = ({ status }: Tracer.Span) => status._tag === "Ended" && Exit.isFailure(status.exit) ? status : ""
    const told = Array.join(Array.map(spans, (span) => inspect([span.attributes, failures(span)], { depth: 20 })), "\n")
    for (const secret of ["key-of-a-test", "signingKey", "token="]) assert.notInclude(told, secret)
  }).pipe(Effect.provide(browserbase()))
})

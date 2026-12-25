/**
 * Runs one program on a Chrome of this machine, and then as if on Browserbase: its API is made up, and the browser of
 * each session is another Chrome here. Nothing leaves this machine. `bun checks/local.ts`
 */
import { Browserbase, TestBrowserbase } from "@effect-browser/browserbase"
import { Chromium } from "@effect-browser/chromium"
import { NodeServices } from "@effect/platform-node"
import { Effect, Layer, Random, Redacted, Schema } from "effect"
import { Browser, Locator, Page } from "effect-browser"
import { FetchHttpClient, HttpClient, HttpClientResponse, HttpServerResponse } from "effect/http"
import { ChildProcess } from "effect/process"
import { inspect, isDeepStrictEqual } from "node:util"

/** Buys something, and gives what the page says of it. */
const program = Effect.gen(function*() {
  yield* Page.goto("https://shop.example/")
  yield* Page.click(Locator.role("button", { name: "Buy" }))
  yield* Page.waitFor(Locator.text("Bought"))
  return yield* Page.title
}).pipe(
  Browser.onRequest(
    "https://shop.example/*",
    HttpServerResponse.html(
      `<title>Shop</title><button onclick="document.title = this.textContent = 'Bought'">Buy</button>`
    )
  )
)

/** A Chrome that also listens at an address, which this gives. */
const listening = Effect.gen(function*() {
  const port = yield* Random.nextIntBetween(20_000, 50_000)
  const { args, command } = yield* Chromium.headless
  yield* Layer.build(
    Chromium.layerCommand(ChildProcess.make(command, [...args, `--remote-debugging-port=${port}`]))
  )
  const answer = yield* HttpClient.get(`http://127.0.0.1:${port}/json/version`)
  const Version = Schema.Struct({ webSocketDebuggerUrl: Schema.String })
  return (yield* HttpClientResponse.schemaBodyJson(Version)(answer)).webSocketDebuggerUrl
}).pipe(Effect.provide(FetchHttpClient.layer))

const running = Effect.flatMap(TestBrowserbase.TestBrowserbase, ({ running }) => running)
const ends = Effect.flatMap(
  TestBrowserbase.TestBrowserbase,
  ({ sent }) => Effect.map(sent, (all) => all.filter(({ asked }) => asked === "POST /v1/sessions/:id").length)
)
type Check = Effect.Effect<
  ReadonlyArray<unknown>,
  unknown,
  HttpClient.HttpClient | TestBrowserbase.TestBrowserbase | Chromium.Needs
>
/** What each saw, and what it should have seen. */
const checks = (address: string): Record<string, Check> => ({
  "the same program, by another layer": Effect.gen(function*() {
    const here = yield* Effect.provide(program, Chromium.layer)
    const there = yield* Effect.provide(program, Browserbase.layer)
    return [[here, there, yield* running], ["Bought", "Bought", []]]
  }),
  "a tab of a session that runs, from another part of the program": Effect.gen(function*() {
    yield* program
    const [{ id: tab }, { id: session }] = [yield* Page.Page, yield* Browserbase.Session]
    const again = yield* Page.title.pipe(
      Effect.provide(Page.layerId(tab)),
      Effect.provide(Browserbase.layerId(session))
    )
    const still = yield* Page.title
    return [[again, still, yield* running], ["Bought", "Bought", [session]]]
  }).pipe(Effect.provide(Browserbase.layer)),
  "a live view": Effect.gen(function*() {
    const url = Redacted.value(yield* Browserbase.liveView)
    return [url.startsWith("https://live.example/"), true]
  }).pipe(Effect.provide(Browserbase.layer)),
  // The last one, as it ends the Chrome.
  "a browser that is lost": Effect.gen(function*() {
    const crash = Effect.andThen(Effect.ignore(Browser.send("Browser.crash")), Effect.never)
    const lost = yield* Effect.provide(Browser.untilLost(crash), Browserbase.layer)
    const tellsAddress = inspect(lost, { depth: 20 }).includes(address)
    // Each of the four checks made one session, and ended it once.
    return [[lost._tag, tellsAddress, yield* running, yield* ends], ["BrowserLost", false, [], 4]]
  })
})

const all = Effect.gen(function*() {
  const address = yield* listening
  let failures = 0
  yield* Effect.forEach(Object.entries(checks(address)), ([name, check]) =>
    check.pipe(
      Effect.timeout("60 seconds"),
      Effect.exit,
      Effect.map((exit) => {
        const isFine = exit._tag === "Success" && isDeepStrictEqual(exit.value[0], exit.value[1])
        if (!isFine) failures++
        console.log(`${isFine ? "ok  " : "FAIL"} ${name}${isFine ? "" : `\n     ${inspect(exit, { depth: 6 })}`}`)
      })
    ), { concurrency: 1, discard: true }).pipe(Effect.provide(TestBrowserbase.layer({ connectUrl: address })))
  return failures
})
process.exit(await Effect.runPromise(all.pipe(Effect.scoped, Effect.provide(NodeServices.layer))))

# @effect-browser/browserbase

Runs programs of [effect-browser](https://github.com/mannyc2/effect-browser) on
[Browserbase](https://www.browserbase.com), whose browsers run in the cloud. Only the layer changes:

```ts
import { Browserbase } from "@effect-browser/browserbase"
import { NodeRuntime } from "@effect/platform-node"
import { Console, Effect } from "effect"
import { Page } from "effect-browser"
import { FetchHttpClient } from "effect/http"

const program = Effect.gen(function*() {
  yield* Page.goto("https://news.example")
  yield* Console.log(yield* Page.title)
})

program.pipe(Effect.provide(Browserbase.layer), Effect.provide(FetchHttpClient.layer), NodeRuntime.runMain)
```

```sh
npm install @effect-browser/browserbase@alpha effect-browser@alpha @effect-browser/cdp@alpha \
  effect @effect/platform-node
```

The key is `BROWSERBASE_API_KEY` in the program's configuration, so in the environment unless you give another
`ConfigProvider`. effect-browser's README is the manual for the rest.

**A session costs money while it runs.** Each time you provide one of the layers, it makes a session. To share one,
provide it once around all that use it.

## Sessions

- `layer` makes a session, and gives its first page.
- `layerSession(options)` makes one with
  [Browserbase's options](https://docs.browserbase.com/reference/api/create-a-session):

  ```ts
  const abroad = Browserbase.layerSession({ proxies: true, region: "eu-central-1", timeout: 600 })
  const small = Browserbase.layerSession({ browserSettings: { viewport: { width: 1280, height: 720 } } })
  ```

- `layerId(id)` is a session that runs already. It doesn't end it.
- `socket(options)` is the provider alone, for `Browser.layer` or another client of Chrome's protocol.
- `Browserbase.Session` is the session at hand: its `id`, and when it `expiresAt`.
- `liveView` is an address where a person can watch the browser and use it. It is `Redacted`, as it needs no key.

What fails is a `BrowserbaseError`, or a `ConfigError` for the key. `message` says why, and `cause` has the error of
[distilled](https://github.com/alchemy-run/distilled), the client this is made with.

## What you can count on

- **A session ends with the layer's scope:** when the program is done, fails or is interrupted, and when its browser
  can't be reached or is lost. If Browserbase doesn't take that at once, it is asked again for a minute, and then a
  warning names the session. A program that is killed can't end its session. Browserbase then does, as its connection is
  gone, or after the `timeout` if it was made with `keepAlive`.
- **No session is made twice.** If the answer to a create is lost, the session is looked for by a mark in its
  `userMetadata`, and used. If there is none, the layer fails, and says that it didn't try again.
- **Nothing hangs,** but one thing waits: while Browserbase has no room for another session, a layer logs a warning and
  tries again. Bound the program with `Effect.timeout` if it can't wait.
- **Keys stay secret.** No error, log or span has the key, the address of a browser or that of a live view.

Unless you say, a session may take 6 hours, the longest that Browserbase allows. For longer programs,
`Browser.keep(Browserbase.layer)` opens the next one when the last is gone.

## Contexts

A context keeps cookies and storage from one session to the next. Make one with distilled, once, and save its id:

```ts
import * as Distilled from "@distilled.cloud/browserbase"

const newContext = Distilled.createContext({}).pipe(
  Distilled.Retry.none, // or a lost answer makes several
  Effect.timeout("30 seconds"),
  Effect.map(({ id }) => id),
  Effect.provide(Distilled.CredentialsFromEnv)
)
const signedIn = (id: string) => Browserbase.layerSession({ browserSettings: { context: { id, persist: true } } })
```

Sessions with `persist: true` take turns, as the last to end undoes what the others saved. Such a layer waits until no
other session uses the context, and 10 seconds more for the last one to save. So don't `refresh` one from
`Browser.keep`: the new session would wait for the old one, which goes only once the new one is open.

Programs that run at the same time should also share a lock, or two that start at the same moment both find the context
free: `Effect.provideService(Browserbase.ContextLock, (contextId) => lockInYourDatabase(contextId))`.

## A session that outlives the program

```ts
const resumable = Effect.gen(function*() {
  const { id } = yield* Distilled.createSession({ keepAlive: true, timeout: 3600 }).pipe(
    Distilled.Retry.none,
    Effect.timeout("30 seconds")
  )
  yield* program.pipe(Effect.provide(Browserbase.layerId(id)))
  return id // save it, and give it to `layerId` again
}).pipe(Effect.provide(Distilled.CredentialsFromEnv))
```

It costs money until you end it, with `Distilled.updateSession({ id, status: "REQUEST_RELEASE" })`.

## The rest of Browserbase

Extensions, uploads, downloads, recordings, logs, search and page fetches are operations of
`@distilled.cloud/browserbase`. Take the id from `Browserbase.Session`. Give each a limit, and `Retry.none` to what
shouldn't happen twice.

## Tests

A program that only needs a browser takes effect-browser's `TestBrowser.layer` in its tests. For what it does with
sessions, `TestBrowserbase.layer()` is a Browserbase in memory, with no network and no cost. Its service tells which
sessions are `running`, and what was `sent`. Its option `through` can refuse a request, or lose the answer.

## Working on this package

`bun run types`, `bun run lint` and `bun run test` need no browser and no network. `bun run local` runs a program on a
Chrome of this machine, by way of a made-up Browserbase. Nothing here asks the real one.

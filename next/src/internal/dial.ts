/** The connection to a session's browser. */
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import * as Socket from "effect/socket/Socket"

const broken = (why: string) => new Socket.SocketError({ reason: new Socket.SocketReadError({ cause: why }) })
/** The platform's own error holds the address, and so the key to the session. Effect's words for it don't. */
const withoutAddress = (error: Socket.SocketError) =>
  error.reason._tag === "SocketCloseError" ? error : broken(error.reason.message)

/** A socket to an address that carries a key. */
export const dial = (address: Redacted.Redacted): Effect.Effect<Socket.Socket, never, Socket.WebSocketConstructor> =>
  Effect.map(
    Socket.makeWebSocket(Redacted.value(address), { openTimeout: "30 seconds" }),
    ({ reader, writer }) =>
      Socket.make({
        reader: reader.pipe(
          Effect.mapError(withoutAddress),
          // A platform throws on an address that it can't take, and quotes it.
          Effect.catchDefect(() => Effect.fail(broken("The platform can't connect to the address."))),
          Effect.map((connection) => ({ ...connection, pull: Effect.mapError(connection.pull, withoutAddress) }))
        ),
        writer
      })
  )

/** The program's own way to connect, if it has one, or the platform's. */
export const layerConstructor: Layer.Layer<Socket.WebSocketConstructor> = /*#__PURE__*/ Layer.unwrap(
  /*#__PURE__*/ Effect.map(
    /*#__PURE__*/ Effect.serviceOption(Socket.WebSocketConstructor),
    /*#__PURE__*/ Option.match({
      onNone: () => Socket.layerWebSocketConstructorGlobal,
      onSome: (own: Socket.WebSocketConstructor["Service"]) => Layer.succeed(Socket.WebSocketConstructor, own)
    })
  )
)

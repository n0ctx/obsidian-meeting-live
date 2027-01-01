import assert from "node:assert/strict"
import { createServer as createHttp } from "node:http"
import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import { after, mock, test } from "node:test"
import type WebSocket from "ws"
import { parseRoutes, systemWebSocket } from "../src/asr/providers/network.ts"
import { fakeWs } from "./support/fakeWs.ts"

const open: { close(): unknown }[] = []
after(() => open.forEach((server) => server.close()))
const listen = async (server: ReturnType<typeof createServer> | ReturnType<typeof createHttp>) => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  server.unref()
  open.push(server)
  return (server.address() as AddressInfo).port
}

/** The service is only known by this name to the proxies, as behind a real one: a connection that goes around them cannot work. */
const HOST = "speech.invalid"
const pipe = (a: Socket, b: Socket) => (a.pipe(b).pipe(a), a.on("error", () => b.destroy()), b.on("error", () => a.destroy()))

async function httpProxy(target: number, status = 200) {
  const asked: string[] = []
  const server = createHttp()
  server.on("connect", (request, socket, head) => {
    asked.push(request.url ?? "")
    if (status !== 200) return socket.end(`HTTP/1.1 ${status} No\r\n\r\n`)
    const upstream = connect(target, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n")
      upstream.write(head)
      pipe(socket as Socket, upstream)
    })
  })
  return { port: await listen(server), asked }
}

async function socksProxy(target: number) {
  const asked: string[] = []
  const server = createServer((socket) => {
    socket.once("data", () => {
      socket.write(Buffer.from([5, 0]))
      socket.once("data", (request: Buffer) => {
        asked.push(`${request.subarray(5, 5 + request[4]).toString()}:${request.readUInt16BE(5 + request[4])}`)
        const upstream = connect(target, "127.0.0.1", () => {
          socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
          pipe(socket, upstream)
        })
      })
    })
  })
  return { port: await listen(server), asked }
}

/** What the socket heard first, or how it failed. */
const outcome = (socket: WebSocket) =>
  new Promise<string>((resolve) => {
    socket.on("message", (data) => (resolve(String(data)), socket.terminate()))
    socket.on("error", (error) => resolve(`error: ${error.message}`))
  })
const greeting = () => fakeWs((ws) => ws.send("hello"))

test("a PAC answer is read in order, with the kinds that are not spoken left out", () => {
  assert.deepEqual(parseRoutes("DIRECT"), [undefined])
  assert.deepEqual(parseRoutes(""), [undefined])
  assert.deepEqual(parseRoutes("PROXY p.example:8080; SOCKS5 [::1]:1081; SOCKS old:1; HTTPS s.example; DIRECT"), [
    { kind: "http", host: "p.example", port: 8080 },
    { kind: "socks5", host: "::1", port: 1081 },
    { kind: "https", host: "s.example", port: 443 },
    undefined,
  ])
})

test("a live socket goes through the system's HTTP proxy, headers and the server's first frame included", async () => {
  const service = await greeting()
  const proxy = await httpProxy(service.port)
  const urls: string[] = []
  const socket = systemWebSocket(`ws://${HOST}:1234/live`, { headers: { Authorization: "Token k" } }, async (url) => (urls.push(url), `PROXY 127.0.0.1:${proxy.port}`))
  assert.equal(await outcome(socket), "hello")
  assert.deepEqual([urls, proxy.asked], [[`http://${HOST}:1234/live`], [`${HOST}:1234`]])
  assert.equal(service.seen.headers.authorization, "Token k")
})

test("a live socket goes through a SOCKS 5 proxy, which is given the name and not an address", async () => {
  const service = await greeting()
  const proxy = await socksProxy(service.port)
  assert.equal(await outcome(systemWebSocket(`ws://${HOST}:1234/`, {}, async () => `SOCKS5 127.0.0.1:${proxy.port}`)), "hello")
  assert.deepEqual(proxy.asked, [`${HOST}:1234`])
})

test("the next route is taken when one fails, and the last failure is told when all do", async () => {
  const service = await greeting()
  const refusing = await httpProxy(service.port, 407)
  const working = await httpProxy(service.port)
  assert.equal(await outcome(systemWebSocket(`ws://${HOST}/`, {}, async () => `PROXY 127.0.0.1:${refusing.port}; PROXY 127.0.0.1:${working.port}`)), "hello")
  assert.match(await outcome(systemWebSocket(`ws://${HOST}/`, {}, async () => `PROXY 127.0.0.1:${refusing.port}`)), /asks for a login \(407\)/)
  assert.match(await outcome(systemWebSocket(`ws://${HOST}/`, {}, async () => "SOCKS old:1080")), /not supported/)
})

test("a recognizer on this computer is never looked for through a proxy, and without a way to ask the connection is direct", async () => {
  const service = await greeting()
  const never = async (): Promise<string> => assert.fail("asked for a proxy")
  assert.equal(await outcome(systemWebSocket(service.url, {}, never)), "hello")
  const gone = createServer()
  const port = await listen(gone)
  await new Promise((resolve) => gone.close(resolve))
  // Not 127.0.0.1, which takes the short way: 0.0.0.0 reaches the same closed port as a server elsewhere would be reached.
  assert.match(await outcome(systemWebSocket(`ws://0.0.0.0:${port}/`, {})), /ECONNREFUSED/)
})

test("closing a socket that is still waiting for its proxy leaves no connection behind", async () => {
  let connections = 0
  const silent = createServer((socket) => (connections++, socket.on("error", () => undefined).on("close", () => connections--).resume()))
  const port = await listen(silent)
  const socket = systemWebSocket(`ws://${HOST}/`, {}, async () => `PROXY 127.0.0.1:${port}`)
  const ended = outcome(socket)
  while (!connections) await new Promise((r) => setTimeout(r, 5))
  socket.terminate()
  assert.match(await ended, /closed before the connection/)
  while (connections) await new Promise((r) => setTimeout(r, 5))
})

test("a server that takes the connection and never answers ends in the handshake's time limit, and so does a proxy lookup that hangs", async () => {
  const silent = createServer((socket) => socket.on("error", () => undefined).resume())
  const port = await listen(silent)
  assert.match(await outcome(systemWebSocket(`ws://0.0.0.0:${port}/`, { handshakeTimeout: 200 }, async () => "DIRECT")), /timed out/)
  const service = await greeting()
  mock.timers.enable({ apis: ["setTimeout"] })
  const heard = outcome(systemWebSocket(service.url.replace("127.0.0.1", "0.0.0.0"), {}, () => new Promise(() => undefined)))
  await new Promise((resolve) => setImmediate(resolve))
  mock.timers.tick(10_000)
  mock.timers.reset()
  assert.equal(await heard, "hello")
})

// The live recognizers need request headers a browser WebSocket cannot send, so their sockets are Node's, and Node does not know the proxy
// set up in the operating system. Obsidian's own requests (recorded files, summaries, key checks) go through it; this makes the sockets do
// the same. Certificates a company adds to the system stay unknown to them: inside Obsidian, Node lists none (tls.getCACertificates).
import * as net from "node:net"
import * as tls from "node:tls"
import WebSocket, { type ClientOptions } from "ws"
import { hostOf, isLoopbackHost } from "../../url.ts"

/** The proxies for an address, in the form of a PAC file's answer: "PROXY host:port; DIRECT". */
export type ResolveProxy = (url: string) => Promise<string>

/** One way to reach a server: undefined is a direct connection. */
export type Route = { kind: "http" | "https" | "socks5"; host: string; port: number } | undefined

const ROUTE_TIMEOUT_MS = 10_000
const KINDS: Record<string, { kind: NonNullable<Route>["kind"]; port: number }> = {
  PROXY: { kind: "http", port: 80 },
  HTTP: { kind: "http", port: 80 },
  HTTPS: { kind: "https", port: 443 },
  SOCKS5: { kind: "socks5", port: 1080 },
}

/** The routes a PAC answer lists, in order. Kinds that are not spoken here (SOCKS 4) are left out; an empty answer means direct. */
export function parseRoutes(answer: string): Route[] {
  const entries = answer.split(";").map((entry) => entry.trim()).filter(Boolean)
  if (entries.length === 0) return [undefined]
  return entries.flatMap((entry): Route[] => {
    if (/^DIRECT$/i.test(entry)) return [undefined]
    const m = /^(\w+)\s+(?:\[([^\]]+)\]|([^\s:]+))(?::(\d+))?$/.exec(entry)
    const known = m && KINDS[m[1].toUpperCase()]
    return known ? [{ kind: known.kind, host: m[2] ?? m[3], port: m[4] ? Number(m[4]) : known.port }] : []
  })
}

/** Asks Chromium, which knows the system's settings on every platform. Where it cannot be asked the connection is direct, as it always was. */
const systemProxy: ResolveProxy = async (url) => {
  const electron = (window as unknown as { require?(m: "electron"): { remote?: { session?: { defaultSession?: { resolveProxy(url: string): Promise<string> } } } } }).require?.("electron")
  return (await electron?.remote?.session?.defaultSession?.resolveProxy(url)) ?? "DIRECT"
}

/** Told of every connection as it is attempted; throws when nobody wants one any more. */
type Opened = (socket: net.Socket) => void

/** Resolves once `socket` has fired `event`; an error, a close or too long a wait rejects. */
function settled(socket: net.Socket, event: "connect" | "secureConnect"): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (error?: Error) => {
      socket.off(event, ok).off("error", done).off("close", closed).off("timeout", late).setTimeout(0)
      if (error) reject((socket.destroy(), error))
      else resolve()
    }
    const ok = () => done()
    const closed = () => done(new Error("the connection was closed"))
    const late = () => done(new Error("the connection timed out"))
    socket.on(event, ok).on("error", done).on("close", closed).on("timeout", late).setTimeout(ROUTE_TIMEOUT_MS)
  })
}

/** Reads from `socket` until `complete` says how many bytes the answer takes; what follows stays in the socket. */
function answer(socket: net.Socket, complete: (data: Buffer) => number | undefined): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let data: Buffer = Buffer.alloc(0)
    const stop = (error?: Error) => {
      socket.off("readable", read).off("error", stop).off("close", closed).off("timeout", late).setTimeout(0)
      if (error) reject((socket.destroy(), error))
    }
    const read = () => {
      for (let chunk: Buffer | null; (chunk = socket.read() as Buffer | null); ) data = Buffer.concat([data, chunk])
      const length = complete(data)
      if (length === undefined) return data.length > 16_384 ? stop(new Error("the proxy's answer is not understood")) : undefined
      stop()
      if (data.length > length) socket.unshift(data.subarray(length))
      resolve(data.subarray(0, length))
    }
    const closed = () => stop(new Error("the proxy closed the connection"))
    const late = () => stop(new Error("the proxy did not answer"))
    socket.on("readable", read).on("error", stop).on("close", closed).on("timeout", late).setTimeout(ROUTE_TIMEOUT_MS)
  })
}

async function tunnel(route: NonNullable<Route>, host: string, port: number, opened: Opened): Promise<net.Socket> {
  const socket = route.kind === "https" ? tls.connect({ host: route.host, port: route.port, servername: net.isIP(route.host) ? "" : route.host }) : net.connect({ host: route.host, port: route.port })
  opened(socket)
  await settled(socket, route.kind === "https" ? "secureConnect" : "connect")
  if (route.kind === "socks5") {
    socket.write(Buffer.from([5, 1, 0]))
    const method = await answer(socket, (data) => (data.length >= 2 ? 2 : undefined))
    if (method[0] !== 5 || method[1] !== 0) throw (socket.destroy(), new Error("the proxy asks for a login"))
    // The name goes to the proxy unresolved: behind one, this computer's DNS may not know it.
    const name = Buffer.from(host)
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]))
    const reply = await answer(socket, (data) => {
      const length = data.length < 5 ? Infinity : data[3] === 1 ? 10 : data[3] === 4 ? 22 : 7 + data[4]
      return data.length >= length ? length : undefined
    })
    if (reply[1] !== 0) throw (socket.destroy(), new Error(`the proxy could not reach ${host} (${reply[1]})`))
    return socket
  }
  const target = `${net.isIPv6(host) ? `[${host}]` : host}:${port}`
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
  const head = (await answer(socket, (data) => (data.includes("\r\n\r\n") ? data.indexOf("\r\n\r\n") + 4 : undefined))).toString("latin1")
  const status = Number(/^HTTP\/1\.\d (\d{3})/.exec(head)?.[1])
  if (status !== 200) throw (socket.destroy(), new Error(status === 407 ? "the proxy asks for a login (407)" : `the proxy refused the connection (${status || "no status"})`))
  return socket
}

/** Connects along the first route that works. */
async function connect(routes: Route[], host: string, port: number, secure: boolean, opened: Opened): Promise<net.Socket> {
  let failure = new Error("the system's proxy is of a kind that is not supported (SOCKS 4)")
  for (const route of routes) {
    try {
      const raw = route ? await tunnel(route, host, port, opened) : net.connect({ host, port })
      if (!route) await settled((opened(raw), raw), "connect")
      if (!secure) return raw
      const socket = tls.connect({ socket: raw, servername: net.isIP(host) ? "" : host })
      await settled(socket, "secureConnect")
      return socket
    } catch (error) {
      failure = error as Error
    }
  }
  throw failure
}

/** A WebSocket that takes the way out of this network the system says. Nothing on this computer is ever asked for through a proxy. */
export function systemWebSocket(url: string, options: ClientOptions, resolveProxy: ResolveProxy = systemProxy): WebSocket {
  const http = url.replace(/^ws/i, "http")
  if (isLoopbackHost(hostOf(http))) return new WebSocket(url, options)
  let attempt: net.Socket | undefined
  let over = false
  const opened = (socket: net.Socket) => {
    attempt = socket
    if (over) throw (socket.destroy(), new Error("the connection was given up"))
  }
  const createConnection = (_options: unknown, done: (error: Error | null, socket?: net.Socket) => void): undefined => {
    const { protocol, hostname, port } = new URL(http)
    const secure = protocol === "https:"
    let timer: number | undefined
    const unanswered = new Promise<string>((resolve) => (timer = window.setTimeout(() => resolve("DIRECT"), ROUTE_TIMEOUT_MS)))
    Promise.race([resolveProxy(http), unanswered])
      .catch(() => "DIRECT")
      .finally(() => window.clearTimeout(timer))
      .then((answer) => connect(parseRoutes(answer), hostname.replace(/^\[|\]$/g, ""), Number(port) || (secure ? 443 : 80), secure, opened))
      // Node leaves the time limit of the handshake to whoever makes the connection.
      .then((socket) => (socket.setTimeout(options.handshakeTimeout ?? 0), done(null, socket)), (error: Error) => done(error))
  }
  const socket = new WebSocket(url, { ...options, createConnection } as unknown as ClientOptions)
  // Given up while still on its way through a proxy: the socket does not know that connection yet, so it is closed here.
  socket.once("close", () => ((over = true), attempt?.destroy()))
  return socket
}

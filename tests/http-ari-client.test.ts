import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { HttpAriClient } from "../src/ari/http-ari-client.js";

function recordingFetch(body: unknown = {}) {
  const calls: { url: string; method: string; auth: string | null }[] = [];
  const impl = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: input.toString(), method: init?.method ?? "GET", auth: headers.get("authorization") });
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;
  return { calls, impl };
}

describe("HttpAriClient", () => {
  const base = { url: "http://pbx.local:8088", username: "ari", password: "s3cret", app: "call-events" };

  it("builds the events websocket URL for the Stasis app", () => {
    const c = new HttpAriClient(base);
    expect(c.eventsUrl()).toBe("ws://pbx.local:8088/ari/events?app=call-events&subscribeAll=false");
    expect(new HttpAriClient({ ...base, url: "https://pbx.local" }).eventsUrl()).toMatch(/^wss:/);
  });

  it("sends ARI REST commands with basic auth", async () => {
    const { calls, impl } = recordingFetch({ id: "pb-1" });
    const c = new HttpAriClient({ ...base, fetchImpl: impl });
    await c.answer("chan/1");
    const pb = await c.play("chan/1", "sound:hello-world");
    await c.continueInDialplan("chan/1", "queues", "sales");
    await c.hangup("chan/1");

    expect(pb).toBe("pb-1");
    expect(calls.map((x) => `${x.method} ${x.url}`)).toEqual([
      "POST http://pbx.local:8088/ari/channels/chan%2F1/answer",
      "POST http://pbx.local:8088/ari/channels/chan%2F1/play?media=sound%3Ahello-world",
      "POST http://pbx.local:8088/ari/channels/chan%2F1/continue?context=queues&extension=sales&priority=1",
      "DELETE http://pbx.local:8088/ari/channels/chan%2F1?reason=normal",
    ]);
    expect(calls[0]!.auth).toBe("Basic " + Buffer.from("ari:s3cret").toString("base64"));
  });

  it("keeps a base path such as the http.conf prefix", async () => {
    const { calls, impl } = recordingFetch();
    const c = new HttpAriClient({ ...base, url: "http://pbx.local:8088/asterisk/", fetchImpl: impl });
    expect(c.eventsUrl()).toBe("ws://pbx.local:8088/asterisk/ari/events?app=call-events&subscribeAll=false");
    await c.answer("chan-2");
    expect(calls[0]!.url).toBe("http://pbx.local:8088/asterisk/ari/channels/chan-2/answer");
  });

  it("throws on non-2xx responses", async () => {
    const impl = (async () => new Response("nope", { status: 404 })) as unknown as typeof fetch;
    await expect(new HttpAriClient({ ...base, fetchImpl: impl }).answer("x")).rejects.toThrow(/404/);
  });
});

const RECONNECT_DELAY_MS = 150;

interface AriEventsServer {
  url: string;
  connectionCount: () => number;
  openClientCount: () => number;
  dropClients: () => Promise<void>;
  holdNextHandshake: () => Promise<void>;
  releaseHandshake: () => void;
  waitForConnections: (count: number, timeoutMs: number) => Promise<void>;
  close: () => Promise<void>;
}

async function listenAriEventsServer(): Promise<AriEventsServer> {
  const httpServer: Server = createServer();
  let holdHandshake = false;
  let releaseHeldHandshake: (() => void) | undefined;
  let notifyHandshakeHeld: (() => void) | undefined;

  const wss = new WebSocketServer({
    server: httpServer,
    path: "/ari/events",
    verifyClient: (_info, done) => {
      if (!holdHandshake) {
        done(true);
        return;
      }
      holdHandshake = false;
      releaseHeldHandshake = () => done(true);
      notifyHandshakeHeld?.();
    },
  });

  let connections = 0;
  let closes = 0;
  const connectionWaiters: { count: number; resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  const closeWaiters: { count: number; resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }[] = [];

  const notify = (
    waiters: { count: number; resolve: () => void; timer: ReturnType<typeof setTimeout> }[],
    current: number,
  ) => {
    for (let i = waiters.length - 1; i >= 0; i--) {
      const waiter = waiters[i]!;
      if (current >= waiter.count) {
        waiters.splice(i, 1);
        clearTimeout(waiter.timer);
        waiter.resolve();
      }
    }
  };

  wss.on("connection", (socket: WebSocket) => {
    connections += 1;
    notify(connectionWaiters, connections);
    socket.on("close", () => {
      closes += 1;
      notify(closeWaiters, closes);
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const { port } = httpServer.address() as AddressInfo;

  const waitFor = (
    waiters: { count: number; resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }[],
    current: () => number,
    count: number,
    timeoutMs: number,
    label: string,
  ) => {
    if (current() >= count) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.timer === timer);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`timed out waiting for ${count} ${label} (got ${current()})`));
      }, timeoutMs);
      waiters.push({ count, resolve, reject, timer });
    });
  };

  return {
    url: `http://127.0.0.1:${port}`,
    connectionCount: () => connections,
    openClientCount: () => wss.clients.size,
    dropClients: async () => {
      const targetCloses = closes + wss.clients.size;
      for (const socket of wss.clients) socket.terminate();
      await waitFor(closeWaiters, () => closes, targetCloses, 2000, "ARI websocket closes");
      // Let the client process the close event and schedule reconnect before the test continues.
      await new Promise((resolve) => setTimeout(resolve, 30));
    },
    holdNextHandshake: () => {
      holdHandshake = true;
      return new Promise<void>((resolve) => {
        notifyHandshakeHeld = resolve;
      });
    },
    releaseHandshake: () => {
      releaseHeldHandshake?.();
      releaseHeldHandshake = undefined;
    },
    waitForConnections: (count, timeoutMs) => waitFor(connectionWaiters, () => connections, count, timeoutMs, "ARI websocket connections"),
    close: async () => {
      for (const socket of wss.clients) socket.terminate();
      await new Promise<void>((resolve, reject) => wss.close((err) => (err ? reject(err) : resolve())));
      await new Promise<void>((resolve, reject) => httpServer.close((err) => (err ? reject(err) : resolve())));
    },
  };
}

describe("HttpAriClient reconnect", () => {
  let events: AriEventsServer | undefined;
  let client: HttpAriClient | undefined;

  afterEach(async () => {
    await client?.close();
    await events?.close();
    client = undefined;
    events = undefined;
  });

  async function connectedClient(): Promise<{ events: AriEventsServer; client: HttpAriClient }> {
    events = await listenAriEventsServer();
    client = new HttpAriClient({
      url: events.url,
      username: "ari",
      password: "s3cret",
      app: "call-events",
      reconnectDelayMs: RECONNECT_DELAY_MS,
    });
    await client.connect();
    await events.waitForConnections(1, 2000);
    return { events, client };
  }

  async function expectNoFurtherConnections(server: AriEventsServer, current: number): Promise<void> {
    await expect(server.waitForConnections(current + 1, RECONNECT_DELAY_MS * 4)).rejects.toThrow(/timed out/);
    expect(server.connectionCount()).toBe(current);
  }

  it("does not reconnect after close() during the reconnect delay", async () => {
    const { events, client } = await connectedClient();

    await events.dropClients();
    expect(events.connectionCount()).toBe(1);

    await client.close();
    await expectNoFurtherConnections(events, 1);
  });

  it("reconnects after the event socket drops", async () => {
    const { events } = await connectedClient();

    await events.dropClients();
    await events.waitForConnections(2, 2000);

    expect(events.connectionCount()).toBe(2);
  });

  it("does not keep a reconnect that is still connecting when close() is called", async () => {
    const { events, client } = await connectedClient();

    await events.dropClients();
    const handshakeHeld = events.holdNextHandshake();
    await handshakeHeld;

    await client.close();
    events.releaseHandshake();
    await events.waitForConnections(2, 2000);
    await expectNoFurtherConnections(events, 2);
    expect(events.openClientCount()).toBe(0);
  });

  it("connects again after close() when connect() is called explicitly", async () => {
    const { events, client } = await connectedClient();

    await client.close();
    await client.connect();
    await events.waitForConnections(2, 2000);

    expect(events.connectionCount()).toBe(2);
    await vi.waitFor(() => expect(events.openClientCount()).toBe(1));
  });
});

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const { once } = require("events");

const redisUrl = process.env.REDIS_TEST_URL;

test(
  "delivers worker events through the Socket.IO Redis adapter",
  { skip: !redisUrl },
  async () => {
    const { Server } = require("socket.io");
    const { io: createSocketClient } = require("socket.io-client");
    const { createAdapter } = require("@socket.io/redis-adapter");
    const { Emitter } = require("@socket.io/redis-emitter");
    const { createClient } = require("redis");

    const server = http.createServer();
    const io = new Server(server);
    const pubClient = createClient({ url: redisUrl });
    const subClient = pubClient.duplicate();
    const emitterClient = pubClient.duplicate();

    await Promise.all([
      pubClient.connect(),
      subClient.connect(),
      emitterClient.connect(),
    ]);
    io.adapter(createAdapter(pubClient, subClient));
    io.on("connection", (socket) => socket.join("integration-user"));

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    const client = createSocketClient(`http://127.0.0.1:${address.port}`, {
      transports: ["websocket"],
    });
    await once(client, "connect");

    const received = once(client, "worker:result");
    new Emitter(emitterClient)
      .to("integration-user")
      .emit("worker:result", { delivered: true });
    const [payload] = await received;
    assert.deepEqual(payload, { delivered: true });

    client.disconnect();
    await new Promise((resolve) => io.close(resolve));
    await Promise.all([
      pubClient.quit(),
      subClient.quit(),
      emitterClient.quit(),
    ]);
  }
);

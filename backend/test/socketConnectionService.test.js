const test = require("node:test");
const assert = require("node:assert/strict");

delete process.env.REDIS_URL;
process.env.MAX_SOCKETS_PER_USER = "2";

const {
  clearLocalConnections,
  registerSocketConnection,
  removeSocketConnection,
} = require("../src/services/socketConnectionService");

test.afterEach(() => {
  clearLocalConnections();
});

test("limits simultaneous sockets for one user", async () => {
  assert.equal(await registerSocketConnection("user-1", "socket-1"), true);
  assert.equal(await registerSocketConnection("user-1", "socket-2"), true);
  assert.equal(await registerSocketConnection("user-1", "socket-3"), false);
});

test("refreshes an existing socket without consuming another slot", async () => {
  assert.equal(await registerSocketConnection("user-1", "socket-1"), true);
  assert.equal(await registerSocketConnection("user-1", "socket-1"), true);
  assert.equal(await registerSocketConnection("user-1", "socket-2"), true);
});

test("allows another socket after disconnect cleanup", async () => {
  await registerSocketConnection("user-1", "socket-1");
  await registerSocketConnection("user-1", "socket-2");
  await removeSocketConnection("user-1", "socket-1");
  assert.equal(await registerSocketConnection("user-1", "socket-3"), true);
});

test("applies limits independently to each user", async () => {
  await registerSocketConnection("user-1", "socket-1");
  await registerSocketConnection("user-1", "socket-2");
  assert.equal(await registerSocketConnection("user-2", "socket-3"), true);
});

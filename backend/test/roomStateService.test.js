const test = require("node:test");
const assert = require("node:assert/strict");

delete process.env.REDIS_URL;

const activeRooms = require("../src/sockets/roomManager");
const {
  addSocket,
  deleteRoomState,
  getCode,
  removeSocket,
  saveCode,
} = require("../src/services/roomStateService");

test("tracks multiple sockets for one user without overwriting them", async () => {
  await addSocket("ABC123", "user-1", "socket-1");
  await addSocket("ABC123", "user-1", "socket-2");

  assert.equal(activeRooms.get("ABC123").players.get("user-1").size, 2);

  await removeSocket("ABC123", "user-1", "socket-1");
  assert.equal(activeRooms.get("ABC123").players.get("user-1").size, 1);

  await removeSocket("ABC123", "user-1", "socket-2");
  assert.equal(activeRooms.get("ABC123").players.has("user-1"), false);
  await deleteRoomState("ABC123");
});

test("stores and restores the latest code snapshot", async () => {
  await saveCode("XYZ789", "user-2", "console.log('ready')");
  assert.equal(
    await getCode("XYZ789", "user-2"),
    "console.log('ready')"
  );
  await deleteRoomState("XYZ789");
  assert.equal(await getCode("XYZ789", "user-2"), null);
});

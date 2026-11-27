const test = require("node:test");
const assert = require("node:assert/strict");

delete process.env.REDIS_URL;

const {
  getCached,
  invalidateNamespace,
  setCached,
} = require("../src/services/cacheService");

test("returns a cached value for equivalent parameter order", async () => {
  await setCached("test-leaderboard", { page: "1", limit: "20" }, { users: [1] });
  const cached = await getCached("test-leaderboard", {
    limit: "20",
    page: "1",
  });
  assert.deepEqual(cached, { users: [1] });
});

test("invalidates a complete cache namespace", async () => {
  await setCached("test-colleges", { page: "1" }, { colleges: [1] });
  await invalidateNamespace("test-colleges");
  assert.equal(await getCached("test-colleges", { page: "1" }), null);
});

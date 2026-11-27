const test = require("node:test");
const assert = require("node:assert/strict");

const redisUrl = process.env.REDIS_TEST_URL;

test(
  "shares socket presence and code snapshots through Redis",
  { skip: !redisUrl },
  async () => {
    process.env.REDIS_URL = redisUrl;
    const { connectRedis, closeRedis, getRedisClient } = require("../src/config/redis");
    const {
      addSocket,
      deleteRoomState,
      getCode,
      removeSocket,
      saveCode,
    } = require("../src/services/roomStateService");
    const {
      getCached,
      invalidateNamespace,
      setCached,
    } = require("../src/services/cacheService");
    const { consumeSubmissionLimit } = require("../src/services/submissionRateService");

    await connectRedis();
    await addSocket("RED123", "redis-user", "socket-a");
    await addSocket("RED123", "redis-user", "socket-b");
    await saveCode("RED123", "redis-user", "return 42");

    const redis = getRedisClient();
    assert.equal(
      await redis.sCard("room:RED123:user:redis-user:sockets"),
      2
    );
    assert.equal(await getCode("RED123", "redis-user"), "return 42");

    await setCached("redis-test", { page: "1" }, { users: [1] });
    assert.deepEqual(await getCached("redis-test", { page: "1" }), {
      users: [1],
    });
    await invalidateNamespace("redis-test");
    assert.equal(await getCached("redis-test", { page: "1" }), null);

    process.env.SUBMISSION_RATE_MAX = "2";
    const firstLimit = await consumeSubmissionLimit("redis-rate-user");
    const secondLimit = await consumeSubmissionLimit("redis-rate-user");
    const thirdLimit = await consumeSubmissionLimit("redis-rate-user");
    assert.equal(firstLimit.allowed, true);
    assert.equal(secondLimit.allowed, true);
    assert.equal(thirdLimit.allowed, false);

    await removeSocket("RED123", "redis-user", "socket-a");
    assert.equal(
      await redis.sCard("room:RED123:user:redis-user:sockets"),
      1
    );

    await deleteRoomState("RED123");
    const rateKeys = await redis.keys("rate:submission:redis-rate-user:*");
    if (rateKeys.length > 0) await redis.del(rateKeys);
    await closeRedis();
  }
);

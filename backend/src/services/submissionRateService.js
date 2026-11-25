const { getRedisClient } = require("../config/redis");
const logger = require("../utils/logger");

const consumeSubmissionLimit = async (userId) => {
  const redis = getRedisClient();
  if (!redis?.isReady) {
    return { allowed: true, remaining: null };
  }

  const windowSeconds = Number(process.env.SUBMISSION_RATE_WINDOW_SECONDS) || 60;
  const maximum = Number(process.env.SUBMISSION_RATE_MAX) || 10;
  const window = Math.floor(Date.now() / (windowSeconds * 1000));
  const key = `rate:submission:${userId}:${window}`;
  try {
    const count = await redis.incr(key);

    if (count === 1) {
      await redis.expire(key, windowSeconds + 1);
    }

    return {
      allowed: count <= maximum,
      remaining: Math.max(0, maximum - count),
    };
  } catch (error) {
    logger.error(`Redis submission rate limit failed: ${error.message}`);
    return { allowed: true, remaining: null };
  }
};

module.exports = { consumeSubmissionLimit };

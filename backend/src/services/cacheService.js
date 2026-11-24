const { getRedisClient } = require("../config/redis");
const logger = require("../utils/logger");

const memoryCache = new Map();
const memoryVersions = new Map();
const DEFAULT_TTL_SECONDS = Number(process.env.CACHE_TTL_SECONDS) || 30;

const serializeKey = (namespace, version, parameters) => {
  const normalized = Object.keys(parameters || {})
    .sort()
    .reduce((result, key) => {
      result[key] = parameters[key];
      return result;
    }, {});
  return `cache:${namespace}:v${version}:${Buffer.from(
    JSON.stringify(normalized)
  ).toString("base64url")}`;
};

const getVersion = async (namespace) => {
  const redis = getRedisClient();
  if (redis?.isReady) {
    try {
      return (await redis.get(`cache:${namespace}:version`)) || "0";
    } catch (error) {
      logger.error(`Redis cache version read failed: ${error.message}`);
    }
  }
  return memoryVersions.get(namespace) || 0;
};

const getCached = async (namespace, parameters) => {
  const version = await getVersion(namespace);
  const key = serializeKey(namespace, version, parameters);
  const redis = getRedisClient();

  if (redis?.isReady) {
    try {
      const value = await redis.get(key);
      return value ? JSON.parse(value) : null;
    } catch (error) {
      logger.error(`Redis cache read failed: ${error.message}`);
    }
  }

  const cached = memoryCache.get(key);
  if (!cached || cached.expiresAt <= Date.now()) {
    memoryCache.delete(key);
    return null;
  }
  return cached.value;
};

const setCached = async (
  namespace,
  parameters,
  value,
  ttlSeconds = DEFAULT_TTL_SECONDS
) => {
  const version = await getVersion(namespace);
  const key = serializeKey(namespace, version, parameters);
  const redis = getRedisClient();

  if (redis?.isReady) {
    try {
      await redis.set(key, JSON.stringify(value), { EX: ttlSeconds });
      return;
    } catch (error) {
      logger.error(`Redis cache write failed: ${error.message}`);
    }
  }

  memoryCache.set(key, {
    value,
    expiresAt: Date.now() + ttlSeconds * 1000,
  });
};

const invalidateNamespace = async (namespace) => {
  const redis = getRedisClient();
  if (redis?.isReady) {
    try {
      await redis.incr(`cache:${namespace}:version`);
      return;
    } catch (error) {
      logger.error(`Redis cache invalidation failed: ${error.message}`);
    }
  }

  memoryVersions.set(namespace, (memoryVersions.get(namespace) || 0) + 1);
};

const invalidateLeaderboardCaches = async () => {
  await Promise.all([
    invalidateNamespace("leaderboard"),
    invalidateNamespace("college-leaderboard"),
  ]);
};

module.exports = {
  getCached,
  invalidateLeaderboardCaches,
  invalidateNamespace,
  setCached,
};

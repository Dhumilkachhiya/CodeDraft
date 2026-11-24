const { getRedisClient } = require("../config/redis");

const MAX_SOCKETS_PER_USER = Math.max(
  1,
  Number(process.env.MAX_SOCKETS_PER_USER) || 5
);
const SOCKET_CONNECTION_TTL_SECONDS = Math.max(
  30,
  Number(process.env.SOCKET_CONNECTION_TTL_SECONDS) || 90
);
const SOCKET_CONNECTION_TTL_MS = SOCKET_CONNECTION_TTL_SECONDS * 1000;
const localConnections = new Map();

const connectionKey = (userId) => `user:${userId}:sockets`;

const registerScript = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
if redis.call('ZSCORE', KEYS[1], ARGV[2]) then
  redis.call('ZADD', KEYS[1], ARGV[3], ARGV[2])
  redis.call('EXPIRE', KEYS[1], ARGV[4])
  return 1
end
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[5]) then
  return 0
end
redis.call('ZADD', KEYS[1], ARGV[3], ARGV[2])
redis.call('EXPIRE', KEYS[1], ARGV[4])
return 1
`;

const removeScript = `
redis.call('ZREM', KEYS[1], ARGV[1])
if redis.call('ZCARD', KEYS[1]) == 0 then
  redis.call('DEL', KEYS[1])
end
return 1
`;

const pruneLocalConnections = (userId, now) => {
  const normalizedUserId = userId.toString();
  const sockets = localConnections.get(normalizedUserId);
  if (!sockets) return null;

  for (const [socketId, expiresAt] of sockets) {
    if (expiresAt <= now) sockets.delete(socketId);
  }

  if (sockets.size === 0) {
    localConnections.delete(normalizedUserId);
    return null;
  }

  return sockets;
};

const registerSocketConnection = async (userId, socketId) => {
  const normalizedUserId = userId.toString();
  const now = Date.now();
  const expiresAt = now + SOCKET_CONNECTION_TTL_MS;
  const redis = getRedisClient();

  if (redis?.isReady) {
    const accepted = await redis.eval(registerScript, {
      keys: [connectionKey(normalizedUserId)],
      arguments: [
        now.toString(),
        socketId,
        expiresAt.toString(),
        (SOCKET_CONNECTION_TTL_SECONDS + 60).toString(),
        MAX_SOCKETS_PER_USER.toString(),
      ],
    });
    return Number(accepted) === 1;
  }

  let sockets = pruneLocalConnections(normalizedUserId, now);
  if (!sockets) {
    sockets = new Map();
    localConnections.set(normalizedUserId, sockets);
  }

  if (!sockets.has(socketId) && sockets.size >= MAX_SOCKETS_PER_USER) {
    return false;
  }

  sockets.set(socketId, expiresAt);
  return true;
};

const removeSocketConnection = async (userId, socketId) => {
  const normalizedUserId = userId.toString();
  const redis = getRedisClient();

  if (redis?.isReady) {
    const key = connectionKey(normalizedUserId);
    await redis.eval(removeScript, {
      keys: [key],
      arguments: [socketId],
    });
    return;
  }

  const sockets = localConnections.get(normalizedUserId);
  if (!sockets) return;
  sockets.delete(socketId);
  if (sockets.size === 0) localConnections.delete(normalizedUserId);
};

const clearLocalConnections = () => {
  localConnections.clear();
};

module.exports = {
  MAX_SOCKETS_PER_USER,
  SOCKET_CONNECTION_TTL_SECONDS,
  clearLocalConnections,
  registerSocketConnection,
  removeSocketConnection,
};

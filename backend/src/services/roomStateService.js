const activeRooms = require("../sockets/roomManager");
const { getRedisClient } = require("../config/redis");

const ROOM_TTL_SECONDS = Number(process.env.ROOM_STATE_TTL_SECONDS) || 3600;

const socketKey = (roomId, userId) => `room:${roomId}:user:${userId}:sockets`;
const codeKey = (roomId, userId) => `room:${roomId}:code:${userId}`;
const membersKey = (roomId) => `room:${roomId}:members`;

const getFallbackRoom = (roomId) => {
  if (!activeRooms.has(roomId)) {
    activeRooms.set(roomId, {
      players: new Map(),
      playerCodes: new Map(),
    });
  }
  return activeRooms.get(roomId);
};

const addSocket = async (roomId, userId, socketId) => {
  const redis = getRedisClient();
  const normalizedUserId = userId.toString();

  if (redis?.isReady) {
    const multi = redis.multi();
    multi.sAdd(socketKey(roomId, normalizedUserId), socketId);
    multi.expire(socketKey(roomId, normalizedUserId), ROOM_TTL_SECONDS);
    multi.sAdd(membersKey(roomId), normalizedUserId);
    multi.expire(membersKey(roomId), ROOM_TTL_SECONDS);
    await multi.exec();
    return;
  }

  const room = getFallbackRoom(roomId);
  if (!room.players.has(normalizedUserId)) {
    room.players.set(normalizedUserId, new Set());
  }
  room.players.get(normalizedUserId).add(socketId);
};

const removeSocket = async (roomId, userId, socketId) => {
  const redis = getRedisClient();
  const normalizedUserId = userId.toString();

  if (redis?.isReady) {
    const key = socketKey(roomId, normalizedUserId);
    await redis.sRem(key, socketId);
    if ((await redis.sCard(key)) === 0) {
      await redis.del(key);
      await redis.sRem(membersKey(roomId), normalizedUserId);
    }
    return;
  }

  const room = activeRooms.get(roomId);
  const sockets = room?.players?.get(normalizedUserId);
  if (!sockets) return;
  sockets.delete(socketId);
  if (sockets.size === 0) {
    room.players.delete(normalizedUserId);
  }
};

const saveCode = async (roomId, userId, sourceCode) => {
  const redis = getRedisClient();
  const normalizedUserId = userId.toString();

  if (redis?.isReady) {
    await redis.set(codeKey(roomId, normalizedUserId), sourceCode, {
      EX: ROOM_TTL_SECONDS,
    });
    return;
  }

  getFallbackRoom(roomId).playerCodes.set(normalizedUserId, sourceCode);
};

const getCode = async (roomId, userId) => {
  const redis = getRedisClient();
  const normalizedUserId = userId.toString();

  if (redis?.isReady) {
    return redis.get(codeKey(roomId, normalizedUserId));
  }

  return activeRooms.get(roomId)?.playerCodes?.get(normalizedUserId) || null;
};

const deleteRoomState = async (roomId) => {
  const redis = getRedisClient();

  if (redis?.isReady) {
    const members = await redis.sMembers(membersKey(roomId));
    const keys = [
      membersKey(roomId),
      ...members.map((userId) => socketKey(roomId, userId)),
      ...members.map((userId) => codeKey(roomId, userId)),
    ];
    if (keys.length > 0) {
      await redis.del(keys);
    }
  }

  activeRooms.delete(roomId);
};

module.exports = {
  addSocket,
  deleteRoomState,
  getCode,
  removeSocket,
  saveCode,
};

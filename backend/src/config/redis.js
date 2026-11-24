const { createClient } = require("redis");
const IORedis = require("ioredis");
const logger = require("../utils/logger");

let commandClient;
let pubClient;
let subClient;

const isRedisEnabled = () => Boolean(process.env.REDIS_URL);

const createNodeRedisClient = () => {
  const client = createClient({ url: process.env.REDIS_URL });
  client.on("error", (error) => logger.error(`Redis error: ${error.message}`));
  return client;
};

const connectRedis = async () => {
  if (!isRedisEnabled()) {
    logger.info("Redis is disabled because REDIS_URL is not configured");
    return null;
  }

  if (commandClient?.isOpen) {
    return { commandClient, pubClient, subClient };
  }

  commandClient = createNodeRedisClient();
  pubClient = createNodeRedisClient();
  subClient = createNodeRedisClient();

  await Promise.all([
    commandClient.connect(),
    pubClient.connect(),
    subClient.connect(),
  ]);

  logger.info("Redis connected");
  return { commandClient, pubClient, subClient };
};

const getRedisClient = () => commandClient;

const getRedisAdapterClients = () => ({ pubClient, subClient });

const createBullConnection = () => {
  if (!isRedisEnabled()) {
    return null;
  }

  return new IORedis(process.env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
  });
};

const closeRedis = async () => {
  const clients = [commandClient, pubClient, subClient].filter(
    (client) => client?.isOpen
  );
  await Promise.all(clients.map((client) => client.quit()));
  commandClient = undefined;
  pubClient = undefined;
  subClient = undefined;
};

module.exports = {
  closeRedis,
  connectRedis,
  createBullConnection,
  getRedisAdapterClients,
  getRedisClient,
  isRedisEnabled,
};

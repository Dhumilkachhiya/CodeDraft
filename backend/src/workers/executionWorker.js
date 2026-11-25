const { Worker, UnrecoverableError } = require("bullmq");
const { createClient } = require("redis");
const { Emitter } = require("@socket.io/redis-emitter");
const connectDB = require("../config/db");
const { createBullConnection } = require("../config/redis");
const {
  QUEUE_NAME,
  enqueueSubmission,
} = require("../queues/executionQueue");
const Submission = require("../models/Submission");
const { processBattleSubmission } = require("../services/battleSubmissionService");
const logger = require("../utils/logger");

let worker;
let bullConnection;
let emitterClient;
let startPromise;

const handleFailedJob = async (job, error, emitter) => {
  if (!job) return;
  const attempts = Number(job.opts.attempts) || 1;
  const isFinalFailure =
    error.name === "UnrecoverableError" || job.attemptsMade >= attempts;
  const status = isFinalFailure ? "failed" : "queued";

  await Submission.findByIdAndUpdate(job.data.submissionId, {
    $set: { status, error: error.message },
  });

  if (isFinalFailure) {
    emitter.to(job.data.userId.toString()).emit("battle:submissionError", {
      submissionId: job.data.submissionId,
      message: error.message || "Code execution failed after multiple attempts",
    });
  }

  logger.error(`Submission job ${job.id} failed: ${error.message}`);
};

const startWorker = async ({ connectDatabase = true } = {}) => {
  if (worker) return worker;
  if (startPromise) return startPromise;
  if (!process.env.REDIS_URL) {
    throw new Error("REDIS_URL is required for the execution worker");
  }

  startPromise = (async () => {
    if (connectDatabase) await connectDB();

    emitterClient = createClient({ url: process.env.REDIS_URL });
    emitterClient.on("error", (error) =>
      logger.error(`Worker Redis emitter error: ${error.message}`)
    );
    await emitterClient.connect();

    const emitter = new Emitter(emitterClient);
    bullConnection = createBullConnection();
    worker = new Worker(
      QUEUE_NAME,
      async (job) => {
        await Submission.findByIdAndUpdate(job.data.submissionId, {
          $set: {
            status: "processing",
            startedAt: new Date(),
            attempts: job.attemptsMade + 1,
            error: "",
          },
        });

        try {
          return await processBattleSubmission(job.data, emitter);
        } catch (error) {
          if (["INVALID_SUBMISSION", "UNSUPPORTED_LANGUAGE"].includes(error.code)) {
            throw new UnrecoverableError(error.message);
          }
          throw error;
        }
      },
      {
        connection: bullConnection,
        concurrency: Number(process.env.EXECUTION_WORKER_CONCURRENCY) || 5,
        limiter: {
          max: Number(process.env.EXECUTION_RATE_LIMIT_MAX) || 20,
          duration: Number(process.env.EXECUTION_RATE_LIMIT_DURATION_MS) || 1000,
        },
      }
    );

    worker.on("completed", (job) => {
      logger.info(`Submission job ${job.id} completed`);
    });

    worker.on("failed", (job, error) => {
      handleFailedJob(job, error, emitter).catch((handlerError) => {
        logger.error(`Failed to persist job failure: ${handlerError.message}`);
      });
    });

    worker.on("error", (error) => {
      logger.error(`Execution worker error: ${error.message}`);
    });

    const unfinished = await Submission.find({
      status: { $in: ["queued", "processing"] },
    }).select("+sourceCode");
    for (const submission of unfinished) {
      await Submission.findByIdAndUpdate(submission._id, {
        $set: { status: "queued", error: "" },
      });
      await enqueueSubmission(submission);
    }

    logger.info(
      `Execution worker started and recovered ${unfinished.length} unfinished submissions`
    );
    return worker;
  })();

  try {
    return await startPromise;
  } finally {
    startPromise = undefined;
  }
};

const stopWorker = async () => {
  if (worker) await worker.close();
  if (emitterClient?.isOpen) await emitterClient.quit();
  if (bullConnection && !["end", "close"].includes(bullConnection.status)) {
    await bullConnection.quit();
  }
  worker = undefined;
  emitterClient = undefined;
  bullConnection = undefined;
};

const isWorkerRunning = () => Boolean(worker && !worker.closing);

if (require.main === module) {
  require("dotenv").config();
  const validateEnv = require("../config/validateEnv");
  validateEnv();

  const shutdown = async () => {
    await stopWorker();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  startWorker().catch((error) => {
    logger.error(`Failed to start execution worker: ${error.message}`);
    process.exit(1);
  });
}

module.exports = { isWorkerRunning, startWorker, stopWorker };

const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("crypto");

const redisUrl = process.env.REDIS_TEST_URL;

test(
  "moves a submission from BullMQ to an execution worker",
  { skip: !redisUrl },
  async () => {
    process.env.REDIS_URL = redisUrl;
    process.env.SUBMISSION_QUEUE_ENABLED = "true";

    const { Worker } = require("bullmq");
    const { createBullConnection } = require("../src/config/redis");
    const {
      QUEUE_NAME,
      closeExecutionQueue,
      enqueueSubmission,
      getExecutionQueue,
    } = require("../src/queues/executionQueue");

    const workerConnection = createBullConnection();
    const worker = new Worker(
      QUEUE_NAME,
      async (job) => ({ submissionId: job.data.submissionId }),
      { connection: workerConnection, concurrency: 1 }
    );

    const submissionId = randomUUID().replaceAll("-", "");
    const completed = new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("BullMQ integration test timed out")),
        10000
      );
      worker.on("completed", (job, result) => {
        if (job.id !== submissionId) return;
        clearTimeout(timeout);
        resolve(result);
      });
      worker.on("error", reject);
    });

    await enqueueSubmission({
      _id: { toString: () => submissionId },
      roomId: "QUE123",
      userId: { toString: () => "queue-user" },
      sourceCode: "return 42",
      language: "javascript",
    });

    assert.deepEqual(await completed, { submissionId });

    const queue = getExecutionQueue();
    await queue.drain(true);
    await worker.close();
    await workerConnection.quit();
    await closeExecutionQueue();
  }
);

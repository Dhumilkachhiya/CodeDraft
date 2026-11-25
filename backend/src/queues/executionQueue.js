const { Queue } = require("bullmq");
const { createBullConnection, isRedisEnabled } = require("../config/redis");

const QUEUE_NAME = "code-execution";
let queue;
let connection;

const isSubmissionQueueEnabled = () =>
  process.env.SUBMISSION_QUEUE_ENABLED === "true" && isRedisEnabled();

const getExecutionQueue = () => {
  if (!isSubmissionQueueEnabled()) {
    return null;
  }

  if (!queue) {
    connection = createBullConnection();
    queue = new Queue(QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: Number(process.env.SUBMISSION_JOB_ATTEMPTS) || 3,
        backoff: {
          type: "exponential",
          delay: Number(process.env.SUBMISSION_RETRY_DELAY_MS) || 2000,
        },
        removeOnComplete: { age: 3600, count: 1000 },
        removeOnFail: { age: 86400, count: 5000 },
      },
    });
  }

  return queue;
};

const enqueueSubmission = async (submission) => {
  const executionQueue = getExecutionQueue();
  if (!executionQueue) {
    return null;
  }

  const maximumDepth = Number(process.env.SUBMISSION_QUEUE_MAX_DEPTH) || 10000;
  const counts = await executionQueue.getJobCounts("waiting", "active", "delayed");
  if (counts.waiting + counts.active + counts.delayed >= maximumDepth) {
    const error = new Error("The execution queue is currently full. Please try again shortly.");
    error.code = "QUEUE_FULL";
    throw error;
  }

  return executionQueue.add(
    "evaluate-submission",
    {
      submissionId: submission._id.toString(),
      roomId: submission.roomId,
      userId: submission.userId.toString(),
      sourceCode: submission.sourceCode,
      language: submission.language,
    },
    { jobId: submission._id.toString() }
  );
};

const closeExecutionQueue = async () => {
  if (queue) await queue.close();
  if (connection && !["end", "close"].includes(connection.status)) {
    await connection.quit();
  }
  queue = undefined;
  connection = undefined;
};

module.exports = {
  QUEUE_NAME,
  closeExecutionQueue,
  enqueueSubmission,
  getExecutionQueue,
  isSubmissionQueueEnabled,
};

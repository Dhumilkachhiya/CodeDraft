const Room = require("../models/Room");
const Submission = require("../models/Submission");
const Notification = require("../models/Notification");
const logger = require("../utils/logger");
const { executeJS, executePython, executeCPP, executeC } = require("../utils/codeExecutor");
const { executeWithJudge0 } = require("../utils/judge0Executor");
const { invalidateLeaderboardCaches } = require("./cacheService");

const runLocally = async (language, code, input) => {
  if (language === "javascript") return executeJS(code, input);
  if (language === "python") return executePython(code, input);
  if (language === "cpp") return executeCPP(code, input);
  if (language === "c") return executeC(code, input);
  return null;
};

const emitToUser = (emitter, userId, event, payload) => {
  emitter.to(userId.toString()).emit(event, payload);
};

const completeSubmission = async (submissionId, values) =>
  Submission.findByIdAndUpdate(submissionId, {
    $set: {
      status: "completed",
      completedAt: new Date(),
      error: "",
      ...values,
    },
  });

const evaluateTestCases = async (sourceCode, language, testCases) => {
  const results = [];
  let allPassed = true;

  for (const testCase of testCases) {
    let executionResult;

    try {
      executionResult = await executeWithJudge0(sourceCode, language, testCase.input);
    } catch (error) {
      if (error.code === "UNSUPPORTED_LANGUAGE") {
        const unsupported = new Error("Unsupported programming language");
        unsupported.code = "UNSUPPORTED_LANGUAGE";
        throw unsupported;
      }

      logger.error(`Judge0 API error during battle submit: ${error.message}`);
      executionResult = await runLocally(language, sourceCode, testCase.input);

      if (!executionResult) {
        const unavailable = new Error(
          `Judge0 is currently unavailable and ${language} has no local fallback. Please try again in a moment or switch to JavaScript, Python, C++, or C.`
        );
        unavailable.code = "EXECUTION_UNAVAILABLE";
        throw unavailable;
      }

      if (
        language === "javascript" &&
        executionResult.error?.includes("permission sandbox")
      ) {
        const unavailable = new Error(executionResult.error);
        unavailable.code = "EXECUTION_UNAVAILABLE";
        throw unavailable;
      }

      logger.info(`Judge0 unavailable; used local executor for ${language}`);
    }

    const actualOutput = (executionResult.output || "").trim();
    const passed =
      executionResult.success && actualOutput === testCase.expectedOutput.trim();
    if (!passed) allPassed = false;
    results.push({ passed });
  }

  return { allPassed, results };
};

const applyEloChanges = async (room, winnerId, roomId) => {
  const eloChanges = {};

  if (room.battleFormat === "2v2") {
    const winningTeam = room.teamA.some(
      (player) => player._id.toString() === winnerId.toString()
    )
      ? "A"
      : "B";
    room.winningTeam = winningTeam;

    const avgA =
      room.teamA.reduce((sum, player) => sum + player.eloRating, 0) /
      room.teamA.length;
    const avgB =
      room.teamB.reduce((sum, player) => sum + player.eloRating, 0) /
      room.teamB.length;
    const avgWinners = winningTeam === "A" ? avgA : avgB;
    const avgLosers = winningTeam === "A" ? avgB : avgA;
    const expectedWinners =
      1 / (1 + Math.pow(10, (avgLosers - avgWinners) / 400));
    const winnerDelta = Math.round(32 * (1 - expectedWinners));
    const loserDelta = Math.round(32 * (0 - (1 - expectedWinners)));
    const winners = winningTeam === "A" ? room.teamA : room.teamB;
    const losers = winningTeam === "A" ? room.teamB : room.teamA;

    for (const player of winners) {
      let delta = winnerDelta;
      if (
        player._id.toString() === room.creatorId.toString() &&
        room.creatorCompeting
      ) {
        delta = Math.max(0, delta - 5);
      }
      player.eloRating += delta;
      player.wins += 1;
      player.matchesPlayed += 1;
      player.eloHistory = player.eloHistory || [];
      player.eloHistory.push({
        eloRating: player.eloRating,
        roomId,
        createdAt: new Date(),
      });
      if (player.eloHistory.length > 50) {
        player.eloHistory = player.eloHistory.slice(-50);
      }
      await player.save();
      eloChanges[player._id.toString()] = delta;
    }

    for (const player of losers) {
      const newElo = Math.max(100, player.eloRating + loserDelta);
      const delta = newElo - player.eloRating;
      player.eloRating = newElo;
      player.losses += 1;
      player.matchesPlayed += 1;
      player.eloHistory = player.eloHistory || [];
      player.eloHistory.push({ eloRating: newElo, roomId, createdAt: new Date() });
      if (player.eloHistory.length > 50) {
        player.eloHistory = player.eloHistory.slice(-50);
      }
      await player.save();
      eloChanges[player._id.toString()] = delta;
    }

    return eloChanges;
  }

  const opponent = room.players.find(
    (player) => player._id.toString() !== winnerId.toString()
  );
  const winner = room.players.find(
    (player) => player._id.toString() === winnerId.toString()
  );

  if (!opponent) {
    winner.wins += 1;
    winner.matchesPlayed += 1;
    await winner.save();
    eloChanges[winnerId.toString()] = 0;
    return eloChanges;
  }

  const expectedWinner =
    1 / (1 + Math.pow(10, (opponent.eloRating - winner.eloRating) / 400));
  let winnerDelta = Math.round(32 * (1 - expectedWinner));
  const loserDelta = Math.round(32 * (0 - (1 - expectedWinner)));

  if (
    winnerId.toString() === room.creatorId.toString() &&
    room.creatorCompeting
  ) {
    winnerDelta = Math.max(0, winnerDelta - 5);
  }

  winner.eloRating += winnerDelta;
  winner.wins += 1;
  winner.matchesPlayed += 1;
  winner.eloHistory = winner.eloHistory || [];
  winner.eloHistory.push({
    eloRating: winner.eloRating,
    roomId,
    createdAt: new Date(),
  });
  if (winner.eloHistory.length > 50) {
    winner.eloHistory = winner.eloHistory.slice(-50);
  }
  await winner.save();

  const newLoserElo = Math.max(100, opponent.eloRating + loserDelta);
  const appliedLoserDelta = newLoserElo - opponent.eloRating;
  opponent.eloRating = newLoserElo;
  opponent.losses += 1;
  opponent.matchesPlayed += 1;
  opponent.eloHistory = opponent.eloHistory || [];
  opponent.eloHistory.push({
    eloRating: newLoserElo,
    roomId,
    createdAt: new Date(),
  });
  if (opponent.eloHistory.length > 50) {
    opponent.eloHistory = opponent.eloHistory.slice(-50);
  }
  await opponent.save();

  eloChanges[winnerId.toString()] = winnerDelta;
  eloChanges[opponent._id.toString()] = appliedLoserDelta;
  return eloChanges;
};

const createMatchNotifications = async (room, winnerId, eloChanges, emitter) => {
  if (room.battleFormat === "2v2") {
    const winners = room.winningTeam === "A" ? room.teamA : room.teamB;
    const losers = room.winningTeam === "A" ? room.teamB : room.teamA;

    for (const player of winners) {
      const delta = eloChanges[player._id.toString()] || 0;
      const notification = await Notification.create({
        recipientId: player._id,
        senderId: winnerId,
        type: "match_result",
        title: "Victory!",
        message: `Your team won the 2v2 battle! Gained ${delta >= 0 ? "+" : ""}${delta} ELO`,
        payload: { roomId: room.roomId, result: "win", eloChange: delta },
      });
      emitToUser(emitter, player._id, "notification:new", { notification });
    }

    for (const player of losers) {
      const delta = eloChanges[player._id.toString()] || 0;
      const notification = await Notification.create({
        recipientId: player._id,
        senderId: winnerId,
        type: "match_result",
        title: "Defeat",
        message: `Your team lost the 2v2 battle. ${delta} ELO`,
        payload: { roomId: room.roomId, result: "loss", eloChange: delta },
      });
      emitToUser(emitter, player._id, "notification:new", { notification });
    }
    return;
  }

  const winner = room.players.find(
    (player) => player._id.toString() === winnerId.toString()
  );
  const loser = room.players.find(
    (player) => player._id.toString() !== winnerId.toString()
  );
  const winnerDelta = eloChanges[winnerId.toString()] || 0;
  const loserDelta = loser ? eloChanges[loser._id.toString()] || 0 : 0;
  const winnerNotification = await Notification.create({
    recipientId: winnerId,
    senderId: loser?._id || null,
    type: "match_result",
    title: "Victory!",
    message: `You defeated ${loser?.username || "your opponent"} and gained ${winnerDelta >= 0 ? "+" : ""}${winnerDelta} ELO`,
    payload: { roomId: room.roomId, result: "win", eloChange: winnerDelta },
  });
  emitToUser(emitter, winnerId, "notification:new", {
    notification: winnerNotification,
  });

  if (loser) {
    const loserNotification = await Notification.create({
      recipientId: loser._id,
      senderId: winnerId,
      type: "match_result",
      title: "Defeat",
      message: `${winner?.username || "Your opponent"} solved it first. ${loserDelta} ELO`,
      payload: { roomId: room.roomId, result: "loss", eloChange: loserDelta },
    });
    emitToUser(emitter, loser._id, "notification:new", {
      notification: loserNotification,
    });
  }
};

const processBattleSubmission = async (data, emitter) => {
  const { submissionId, roomId, userId, sourceCode, language } = data;
  if (
    typeof sourceCode !== "string" ||
    Buffer.byteLength(sourceCode, "utf8") >
      (Number(process.env.MAX_SUBMISSION_CODE_BYTES) || 100000)
  ) {
    const error = new Error("Submission code is invalid or too large");
    error.code = "INVALID_SUBMISSION";
    throw error;
  }
  let room = await Room.findOne({ roomId })
    .populate("players", "username eloRating wins losses matchesPlayed eloHistory")
    .populate("teamA", "username eloRating wins losses matchesPlayed eloHistory")
    .populate("teamB", "username eloRating wins losses matchesPlayed eloHistory");

  if (!room) {
    const error = new Error("Room not found");
    error.code = "INVALID_SUBMISSION";
    throw error;
  }

  if (room.status !== "active") {
    await Submission.findByIdAndUpdate(submissionId, {
      $set: { status: "cancelled", error: "This battle arena is not active" },
    });
    emitToUser(emitter, userId, "battle:submissionError", {
      submissionId,
      message: "This battle arena is not active",
    });
    return { cancelled: true };
  }

  const competitor = room.players.some(
    (player) => player._id.toString() === userId.toString()
  );
  if (!competitor) {
    const error = new Error("You are not registered as a competitor in this match");
    error.code = "INVALID_SUBMISSION";
    throw error;
  }

  const isTeamA = room.teamA.some(
    (player) => player._id.toString() === userId.toString()
  );
  const targetProblem = isTeamA ? room.problemB : room.problemA;
  if (!targetProblem?.hiddenTestCases?.length) {
    const error = new Error("The opposing problem is not ready for evaluation");
    error.code = "INVALID_SUBMISSION";
    throw error;
  }
  if (
    targetProblem.allowedLanguages?.length > 0 &&
    !targetProblem.allowedLanguages.includes(language)
  ) {
    const error = new Error("This language is not allowed for the current problem");
    error.code = "INVALID_SUBMISSION";
    throw error;
  }
  const { allPassed, results } = await evaluateTestCases(
    sourceCode,
    language,
    targetProblem.hiddenTestCases
  );

  if (!allPassed) {
    await Room.findOneAndUpdate(
      { roomId },
      {
        $push: {
          eventTimeline: {
            eventType: "submission_attempt",
            userId,
            payload: { language, passed: false },
            timestamp: new Date(),
          },
        },
      }
    );
    await completeSubmission(submissionId, { results, allPassed: false });
    emitToUser(emitter, userId, "battle:submitResult", {
      submissionId,
      success: false,
      results,
    });
    return { allPassed: false, results };
  }

  const winnerId = userId;
  const updatedRoom = await Room.findOneAndUpdate(
    { roomId, status: "active" },
    {
      $set: {
        status: "finished",
        finishedAt: new Date(),
        winnerId,
      },
    },
    { new: true }
  )
    .populate("players", "username eloRating wins losses matchesPlayed eloHistory")
    .populate("teamA", "username eloRating wins losses matchesPlayed eloHistory")
    .populate("teamB", "username eloRating wins losses matchesPlayed eloHistory");

  if (!updatedRoom) {
    await completeSubmission(submissionId, {
      results,
      allPassed: true,
      winnerClaimed: false,
    });
    emitToUser(emitter, userId, "battle:submissionError", {
      submissionId,
      message: "This battle has already been won by someone else",
    });
    return { allPassed: true, winnerClaimed: false, results };
  }

  room = updatedRoom;
  const eloChanges = await applyEloChanges(room, winnerId, roomId);
  room.eloChanges = eloChanges;
  room.eventTimeline.push({
    eventType: "submission_attempt",
    userId,
    payload: { language, passed: true },
    timestamp: new Date(),
  });
  room.eventTimeline.push({
    eventType: "match_finished",
    userId: winnerId,
    payload: { eloChanges },
    timestamp: new Date(),
  });
  await room.save();
  await invalidateLeaderboardCaches();

  await completeSubmission(submissionId, {
    results,
    allPassed: true,
    winnerClaimed: true,
  });

  emitter.to(roomId).emit("battle:finished", {
    winnerId: winnerId.toString(),
    eloChanges,
    submissionId,
  });

  const winner = room.players.find(
    (player) => player._id.toString() === winnerId.toString()
  );
  const winnerDelta = eloChanges[winnerId.toString()] || 0;
  emitter.emit("global:activity", {
    type: "battle_finish",
    message: `${winner?.username || "A challenger"} won the battle in Room ${roomId} (${winnerDelta >= 0 ? "+" : ""}${winnerDelta} ELO)`,
    timestamp: new Date(),
  });

  try {
    await createMatchNotifications(room, winnerId, eloChanges, emitter);
  } catch (error) {
    logger.error(`Failed to create match result notifications: ${error.message}`);
  }

  logger.info(`Battle Arena roomId ${roomId} finished. Winner: ${winnerId}`);
  return { allPassed: true, winnerClaimed: true, results, eloChanges };
};

module.exports = { processBattleSubmission };

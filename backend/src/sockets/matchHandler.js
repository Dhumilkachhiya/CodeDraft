const Room = require("../models/Room");
const Notification = require("../models/Notification");
const logger = require("../utils/logger");
const { executeJS, executePython, executeCPP, executeC } = require("../utils/codeExecutor");
const { executeWithJudge0 } = require("../utils/judge0Executor");
const generateRoomId = require("../utils/generateRoomId");
const { randomUUID } = require("crypto");
const Submission = require("../models/Submission");
const {
  enqueueSubmission,
  isSubmissionQueueEnabled,
} = require("../queues/executionQueue");
const {
  addSocket,
  getCode,
  removeSocket,
  saveCode,
} = require("../services/roomStateService");
const { consumeSubmissionLimit } = require("../services/submissionRateService");
const { invalidateLeaderboardCaches } = require("../services/cacheService");

/**
 * runLocally — local sandbox fallback when Judge0 is unavailable.
 *
 * Supported languages and their local executors:
 *   javascript → executeJS()  (Node child process + permission sandbox)
 *   python     → executePython() (python3 installed in Dockerfile)
 *   cpp        → executeCPP()    (g++ installed in Dockerfile)
 *   c          → executeC()      (gcc installed in Dockerfile)
 *
 * Java, Go, Rust have NO local fallback — they require heavy runtimes
 * (JDK, Go toolchain, Rust compiler) which are not installed in the Docker image.
 * If Judge0 goes down for those languages, we return an error to the user
 * rather than silently marking correct submissions as failed.
 *
 * @param {string} language  - One of: javascript, python, cpp, c
 * @param {string} code      - User-submitted source code
 * @param {string} input     - stdin for the test case
 * @returns {{ success, output, error }} — same shape as codeExecutor functions
 */
const runLocally = async (language, code, input) => {
  switch (language) {
    case "javascript": return executeJS(code, input);
    case "python":     return executePython(code, input);
    case "cpp":        return executeCPP(code, input);
    case "c":          return executeC(code, input);
    default:           return null; // language has no local runtime installed
  }
};

const FALLBACK_CHALLENGES = {
  easy: {
    title: "Two Sum",
    statement: "Given an array of integers nums and an integer target, return indices of the two numbers such that they add up to target.\n\nYou may assume that each input would have exactly one solution, and you may not use the same element twice.\n\nYou can return the answer in any order.",
    visibleExamples: [
      { input: "[2,7,11,15]\n9", output: "[0,1]", explanation: "Because nums[0] + nums[1] == 9, we return [0, 1]." }
    ],
    hiddenTestCases: [
      { input: "[2,7,11,15]\n9", expectedOutput: "[0,1]" },
      { input: "[3,2,4]\n6", expectedOutput: "[1,2]" },
      { input: "[3,3]\n6", expectedOutput: "[0,1]" },
      { input: "[1,5,3,7]\n12", expectedOutput: "[1,3]" }
    ],
    timeLimit: 10,
    difficulty: "easy",
    allowedLanguages: ["javascript", "python", "cpp"]
  },
  medium: {
    title: "Reverse Integer",
    statement: "Given a signed 32-bit integer x, return x with its digits reversed. If reversing x causes the value to go outside the signed 32-bit integer range [-2^31, 2^31 - 1], then return 0.",
    visibleExamples: [
      { input: "123", output: "321", explanation: "123 reversed is 321." }
    ],
    hiddenTestCases: [
      { input: "123", expectedOutput: "321" },
      { input: "-123", expectedOutput: "-321" },
      { input: "120", expectedOutput: "21" },
      { input: "1534236469", expectedOutput: "0" }
    ],
    timeLimit: 10,
    difficulty: "medium",
    allowedLanguages: ["javascript", "python", "cpp"]
  },
  hard: {
    title: "Regular Expression Matching",
    statement: "Given an input string s and a pattern p, implement regular expression matching with support for '.' and '*' where '.' matches any single character and '*' matches zero or more of the preceding element.",
    visibleExamples: [
      { input: "aa\na", output: "false", explanation: "'a' does not match the entire string 'aa'." }
    ],
    hiddenTestCases: [
      { input: "aa\na", expectedOutput: "false" },
      { input: "aa\na*", expectedOutput: "true" },
      { input: "ab\n.*", expectedOutput: "true" },
      { input: "aab\nc*a*b", expectedOutput: "true" }
    ],
    timeLimit: 15,
    difficulty: "hard",
    allowedLanguages: ["javascript", "python", "cpp"]
  }
};

const registerMatchHandlers = (io, socket) => {
  socket.on("room:join", async ({ roomId }) => {
    try {
      if (!roomId) {
        return socket.emit("error", { message: "Room ID is required" });
      }

      const room = await Room.findOne({ roomId });
      if (!room) {
        return socket.emit("error", { message: "Lobby not found" });
      }

      if (room.status === "expired" || (room.status === "setting_up" && room.setupExpiresAt <= new Date())) {
        if (room.status !== "expired") {
          room.status = "expired";
          await room.save();
        }
        return socket.emit("error", { message: "Room has expired" });
      }

      if (room.status === "finished") {
        return socket.emit("error", { message: "This battle has already finished" });
      }

      if (room.status === "active") {
        const isCompetitor = room.players.some((p) => p.toString() === socket.userId.toString());
        if (!isCompetitor) {
          return socket.emit("error", { message: "You are not a registered participant in this active match." });
        }
      }

      const maxPlayers = room.battleFormat === "2v2" ? 4 : 2;
      const isAlreadyJoined = room.players.some(
        (p) => p.toString() === socket.userId.toString()
      );

      if (!isAlreadyJoined && room.players.length >= maxPlayers) {
        return socket.emit("error", { message: "This room lobby is full" });
      }

      let updateQuery = { $addToSet: { players: socket.userId } };

      if (!isAlreadyJoined) {
        if (room.battleFormat === "2v2") {
          const teamASpace = 2 - room.teamA.length;
          if (teamASpace > 0) {
            updateQuery.$addToSet.teamA = socket.userId;
          } else {
            updateQuery.$addToSet.teamB = socket.userId;
          }
        } else {
          if (socket.userId.toString() === room.creatorId.toString()) {
            updateQuery.$addToSet.teamA = socket.userId;
          } else {
            updateQuery.$addToSet.teamB = socket.userId;
          }
        }
      }

      const updatedRoom = await Room.findOneAndUpdate(
        { roomId },
        updateQuery,
        { new: true }
      )
        .populate("players", "username eloRating college avatar")
        .populate("teamA", "username eloRating college avatar")
        .populate("teamB", "username eloRating college avatar");

      const isLobbyFull = updatedRoom.players.length >= maxPlayers;

      let timerStarted = false;
      if (isLobbyFull && !updatedRoom.setupExpiresAt && updatedRoom.status === "waiting_for_players") {
        const setupDuration = updatedRoom.isBlitz === true ? 5 * 60 * 1000 : 30 * 60 * 1000;
        const setupExpiresAt = new Date(Date.now() + setupDuration);
        
        await Room.updateOne({ roomId }, { setupExpiresAt });
        updatedRoom.setupExpiresAt = setupExpiresAt;
        timerStarted = true;
        
        logger.info(`Lobby full. Custom framing countdown initialized for Room ${roomId}`);
      }

      socket.roomId = roomId;
      socket.join(roomId);

      if (timerStarted) {
        io.to(roomId).emit("room:timerStarted", { setupExpiresAt: updatedRoom.setupExpiresAt });
      }

      await addSocket(roomId, socket.userId, socket.id);

      if (updatedRoom.status === "active") {
        const savedCode = await getCode(roomId, socket.userId);
        if (savedCode) {
          socket.emit("battle:restoreCode", { savedCode });
        }
      }

      const joinedPlayer = updatedRoom.players.find(
        (p) => p._id.toString() === socket.userId.toString()
      );

      io.to(roomId).emit("room:playerJoined", {
        player: joinedPlayer,
        currentPlayers: updatedRoom.players,
        teamA: updatedRoom.teamA,
        teamB: updatedRoom.teamB,
      });

      io.emit("global:activity", {
        type: "join",
        message: `${joinedPlayer?.username || "A challenger"} entered Battle Lobby ${roomId}`,
        timestamp: new Date(),
      });

      logger.info(`User ${socket.userId} joined Room ${roomId} via socket ${socket.id}`);
    } catch (error) {
      logger.error(`Error in socket room:join: ${error.message}`);
      socket.emit("error", { message: "Internal server socket error occurred" });
    }
  });

  socket.on("room:switchTeam", async ({ roomId, targetTeam }) => {
    try {
      if (!roomId || !["A", "B"].includes(targetTeam)) {
        return socket.emit("error", { message: "Invalid parameters" });
      }
      const room = await Room.findOne({ roomId });
      if (!room) {
        return socket.emit("error", { message: "Room not found" });
      }
      if (room.status !== "setting_up" && room.status !== "waiting_for_players") {
        return socket.emit("error", { message: "Cannot switch teams now" });
      }
      const userIdStr = socket.userId.toString();
      const inTeamA = room.teamA.some((id) => id.toString() === userIdStr);
      const inTeamB = room.teamB.some((id) => id.toString() === userIdStr);
      if (targetTeam === "A" && inTeamA) return;
      if (targetTeam === "B" && inTeamB) return;

      if (targetTeam === "A") {
        if (room.teamA.length >= 2) {
          return socket.emit("error", { message: "Team Alpha is already full" });
        }
        room.teamB = room.teamB.filter((id) => id.toString() !== userIdStr);
        room.teamA.push(socket.userId);
      } else {
        if (room.teamB.length >= 2) {
          return socket.emit("error", { message: "Team Beta is already full" });
        }
        room.teamA = room.teamA.filter((id) => id.toString() !== userIdStr);
        room.teamB.push(socket.userId);
      }
      await room.save();
      const updatedRoom = await Room.findOne({ roomId })
        .populate("players", "username eloRating college avatar")
        .populate("teamA", "username eloRating college avatar")
        .populate("teamB", "username eloRating college avatar");

      io.to(roomId).emit("room:teamUpdated", {
        teamA: updatedRoom.teamA,
        teamB: updatedRoom.teamB,
        players: updatedRoom.players,
      });
    } catch (error) {
      logger.error(`Error in socket room:switchTeam: ${error.message}`);
      socket.emit("error", { message: "Failed to switch teams" });
    }
  });

  socket.on("room:start", async ({ roomId, force }) => {
    try {
      if (!roomId) {
        return socket.emit("error", { message: "Room ID is required" });
      }

      const room = await Room.findOne({ roomId });
      if (!room) {
        return socket.emit("error", { message: "Room not found" });
      }

      if (room.creatorId.toString() !== socket.userId.toString()) {
        return socket.emit("error", { message: "Only the room host can launch the battle" });
      }

      if (room.status !== "waiting_for_players") {
        return socket.emit("error", { message: "Lobby is not ready to start" });
      }

      const maxPlayers = room.battleFormat === "2v2" ? 4 : 2;
      if (room.players.length < maxPlayers) {
        return socket.emit("error", { message: "Minimum competitors required to start the battle have not joined" });
      }

      const isExpired = room.setupExpiresAt <= new Date();
      const forceStart = force === true || isExpired;

      if (!room.problemA || !room.problemB) {
        if (forceStart) {
          const defaultProb = FALLBACK_CHALLENGES[room.difficulty || "easy"] || FALLBACK_CHALLENGES.easy;
          if (!room.problemA) room.problemA = defaultProb;
          if (!room.problemB) room.problemB = defaultProb;
          await room.save();
        } else {
          return socket.emit("error", { message: "Both participants must frame their challenges before starting the battle." });
        }
      }

      let count = 3;
      io.to(roomId).emit("room:countdown", { count });

      const countdownInterval = setInterval(async () => {
        count--;
        if (count > 0) {
          io.to(roomId).emit("room:countdown", { count });
        } else {
          clearInterval(countdownInterval);

          room.status = "active";
          room.startedAt = new Date();
          room.eventTimeline.push({
            eventType: "match_started",
            timestamp: new Date()
          });
          await room.save();

          // Emit customized room:ready to each player socket based on their team swap
          const socketsInRoom = await io.in(roomId).fetchSockets();
          for (const s of socketsInRoom) {
            const isTeamA = room.teamA.some(p => p.toString() === s.userId?.toString());
            const targetProblem = isTeamA ? room.problemB : room.problemA;

            s.emit("room:ready", {
              problem: {
                title: targetProblem.title,
                statement: targetProblem.statement,
                visibleExamples: targetProblem.visibleExamples,
                timeLimit: targetProblem.timeLimit,
                difficulty: targetProblem.difficulty,
                allowedLanguages: targetProblem.allowedLanguages,
              }
            });
          }

          io.emit("global:activity", {
            type: "battle_start",
            message: `Battle Room ${roomId} has launched! The race to pass custom-framed test cases is ON!`,
            timestamp: new Date(),
          });

          logger.info(`Synchronized countdown finished. Swapped Battle active for Room ${roomId}`);
        }
      }, 1000);
    } catch (error) {
      logger.error(`Error in socket room:start: ${error.message}`);
      socket.emit("error", { message: "Failed to start the battle arena" });
    }
  });

  socket.on("battle:progress", async ({ roomId, passedCount, totalCount }) => {
    try {
      if (!roomId) return;
      socket.to(roomId).emit("battle:progress", {
        userId: socket.userId.toString(),
        passedCount,
        totalCount,
      });

      await Room.findOneAndUpdate(
        { roomId },
        {
          $push: {
            eventTimeline: {
              eventType: "progress_updated",
              userId: socket.userId,
              payload: { passedCount, totalCount },
              timestamp: new Date()
            }
          }
        }
      );
    } catch (error) {
      logger.error(`Error in socket battle:progress: ${error.message}`);
    }
  });

  socket.on("battle:keystroke", async ({ roomId, lineCount }) => {
    try {
      if (!roomId) return;
      socket.to(roomId).emit("battle:typing", {
        userId: socket.userId.toString(),
      });

      if (typeof lineCount === "number") {
        await Room.findOneAndUpdate(
          { roomId },
          {
            $push: {
              eventTimeline: {
                eventType: "line_count_updated",
                userId: socket.userId,
                payload: { lineCount },
                timestamp: new Date(),
              },
            },
          }
        );
      }
    } catch (error) {
      logger.error(`Error in socket battle:keystroke: ${error.message}`);
    }
  });

  socket.on("battle:codeUpdate", async ({ roomId, sourceCode }) => {
    try {
      if (!roomId || typeof sourceCode !== "string") return;
      if (
        Buffer.byteLength(sourceCode, "utf8") >
        (Number(process.env.MAX_SUBMISSION_CODE_BYTES) || 100000)
      ) {
        return socket.emit("battle:submissionError", {
          message: "Code is too large to synchronize",
        });
      }

      const room = await Room.findOne({ roomId });
      if (!room || room.status !== "active") return;
      const userIdStr = socket.userId.toString();
      const isCompetitor = room.players.some(
        (id) => id.toString() === userIdStr
      );
      if (!isCompetitor) return;
      await saveCode(roomId, socket.userId, sourceCode);
      const inTeamA = room.teamA.some((id) => id.toString() === userIdStr);
      const inTeamB = room.teamB.some((id) => id.toString() === userIdStr);
      let teammateId = null;

      if (inTeamA) {
        teammateId = room.teamA.find((id) => id.toString() !== userIdStr);
      } else if (inTeamB) {
        teammateId = room.teamB.find((id) => id.toString() !== userIdStr);
      }

      if (teammateId) {
        io.to(teammateId.toString()).emit("battle:codeSync", {
          sourceCode,
          senderId: userIdStr,
        });
      }
    } catch (error) {
      logger.error(`Error in socket battle:codeUpdate: ${error.message}`);
    }
  });

  socket.on("battle:submit", async ({ roomId, sourceCode, language, requestId }) => {
    try {
      if (
        !roomId ||
        typeof sourceCode !== "string" ||
        !sourceCode ||
        typeof language !== "string" ||
        !language
      ) {
        return socket.emit("error", { message: "Missing submission parameters" });
      }

      let room = await Room.findOne({ roomId })
        .populate("players", "username eloRating wins losses matchesPlayed")
        .populate("teamA", "username eloRating wins losses matchesPlayed eloHistory")
        .populate("teamB", "username eloRating wins losses matchesPlayed eloHistory");
      if (!room) {
        return socket.emit("error", { message: "Room not found" });
      }

      if (room.status !== "active") {
        return socket.emit("error", { message: "This battle arena is not active" });
      }

      const isCompetitor = room.players.some((p) => p._id.toString() === socket.userId.toString());
      if (!isCompetitor) {
        return socket.emit("error", { message: "You are not registered as a competitor in this match" });
      }

      if (Buffer.byteLength(sourceCode, "utf8") > (Number(process.env.MAX_SUBMISSION_CODE_BYTES) || 100000)) {
        return socket.emit("battle:submissionError", {
          message: "Submission code is too large",
        });
      }

      const isTeamA = room.teamA.some(
        (player) => player._id.toString() === socket.userId.toString()
      );
      const targetProblem = isTeamA ? room.problemB : room.problemA;
      if (!targetProblem?.hiddenTestCases?.length) {
        return socket.emit("battle:submissionError", {
          message: "The opposing problem is not ready for evaluation",
        });
      }
      if (
        targetProblem.allowedLanguages?.length > 0 &&
        !targetProblem.allowedLanguages.includes(language)
      ) {
        return socket.emit("battle:submissionError", {
          message: "This language is not allowed for the current problem",
        });
      }

      if (isSubmissionQueueEnabled()) {
        const submissionLimit = await consumeSubmissionLimit(socket.userId);
        if (!submissionLimit.allowed) {
          return socket.emit("battle:submissionError", {
            message: "Too many submissions. Please wait before trying again.",
          });
        }

        const normalizedRequestId =
          typeof requestId === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(requestId)
            ? requestId
            : randomUUID();
        const submission = await Submission.findOneAndUpdate(
          {
            roomId,
            userId: socket.userId,
            requestId: normalizedRequestId,
          },
          {
            $setOnInsert: {
              roomId,
              userId: socket.userId,
              requestId: normalizedRequestId,
              sourceCode,
              language,
              status: "queued",
            },
          },
          { upsert: true, new: true, setDefaultsOnInsert: true }
        ).select("+sourceCode");

        if (submission.status === "completed") {
          if (submission.winnerClaimed) {
            const completedRoom = await Room.findOne({ roomId })
              .select("winnerId eloChanges")
              .lean();
            return socket.emit("battle:finished", {
              submissionId: submission._id.toString(),
              winnerId: completedRoom?.winnerId?.toString(),
              eloChanges: completedRoom?.eloChanges || {},
            });
          }

          if (submission.allPassed) {
            return socket.emit("battle:submissionError", {
              submissionId: submission._id.toString(),
              message: "This battle has already been won by someone else",
            });
          }

          return socket.emit("battle:submitResult", {
            submissionId: submission._id.toString(),
            success: false,
            results: submission.results,
          });
        }

        if (submission.status === "failed" || submission.status === "cancelled") {
          return socket.emit("battle:submissionError", {
            submissionId: submission._id.toString(),
            message: submission.error || "Submission could not be processed",
          });
        }

        try {
          await enqueueSubmission(submission);
        } catch (error) {
          await Submission.findByIdAndUpdate(submission._id, {
            $set: { status: "failed", error: error.message },
          });
          return socket.emit("battle:submissionError", {
            submissionId: submission._id.toString(),
            message: error.message,
          });
        }
        socket.emit("battle:submissionQueued", {
          submissionId: submission._id.toString(),
          requestId: normalizedRequestId,
          status: submission.status,
        });
        return;
      }

      const testCases = targetProblem.hiddenTestCases;
      const results = [];
      let allPassed = true;

      for (let i = 0; i < testCases.length; i++) {
        const tc = testCases[i];
        const input = tc.input;
        const expectedOutput = tc.expectedOutput.trim();

        try {
          const judgeResult = await executeWithJudge0(sourceCode, language, input);
          const actualOutput = (judgeResult.output || "").trim();
          const passed = judgeResult.success && actualOutput === expectedOutput;
          if (!passed) allPassed = false;
          results.push({ passed });
        } catch (apiError) {
          if (apiError.code === "UNSUPPORTED_LANGUAGE") {
            return socket.emit("error", { message: "Unsupported programming language" });
          }

          // Judge0 failed (rate-limited, timeout, API down). Try local fallback
          // only for runtimes installed and sandboxed on the backend host.
          logger.error(`Judge0 API error during battle submit: ${apiError.message}`);

          const localResult = await runLocally(language, sourceCode, input);

          if (!localResult) {
            return socket.emit("error", {
              message: `Judge0 is currently unavailable and ${language} has no local fallback. Please try again in a moment or switch to JavaScript, Python, C++, or C.`,
            });
          }

          if (
            language === "javascript" &&
            localResult.error &&
            localResult.error.includes("permission sandbox")
          ) {
            return socket.emit("error", {
              message: localResult.error,
            });
          }

          logger.info(`Judge0 unavailable — fell back to local executor for language: ${language}`);
          const actualOutput = (localResult.output || "").trim();
          const passed = localResult.success && actualOutput === expectedOutput;
          if (!passed) allPassed = false;
          results.push({ passed });
        }
      }

      if (!allPassed) {
        await Room.findOneAndUpdate(
          { roomId },
          {
            $push: {
              eventTimeline: {
                eventType: "submission_attempt",
                userId: socket.userId,
                payload: { language, passed: false },
                timestamp: new Date()
              }
            }
          }
        );
        socket.emit("battle:submitResult", { success: false, results });
        return;
      }

      const winnerId = socket.userId;

      // Attempt to atomically transition status to 'finished' to claim victory and prevent race conditions
      const updatedRoom = await Room.findOneAndUpdate(
        { roomId, status: "active" },
        {
          $set: {
            status: "finished",
            finishedAt: new Date(),
            winnerId: winnerId,
          }
        },
        { new: true }
      )
        .populate("players", "username eloRating wins losses matchesPlayed")
        .populate("teamA", "username eloRating wins losses matchesPlayed eloHistory")
        .populate("teamB", "username eloRating wins losses matchesPlayed eloHistory");

      if (!updatedRoom) {
        return socket.emit("error", { message: "This battle has already been won by someone else!" });
      }

      room = updatedRoom;
      let eloChanges = {};

      if (room.battleFormat === "2v2") {
        const winningTeam = room.teamA.some((p) => p._id.toString() === winnerId.toString()) ? "A" : "B";
        room.winningTeam = winningTeam;

        const avgA = room.teamA.reduce((sum, p) => sum + p.eloRating, 0) / room.teamA.length;
        const avgB = room.teamB.reduce((sum, p) => sum + p.eloRating, 0) / room.teamB.length;

        const avgWinners = winningTeam === "A" ? avgA : avgB;
        const avgLosers = winningTeam === "A" ? avgB : avgA;

        const expectedWinners = 1 / (1 + Math.pow(10, (avgLosers - avgWinners) / 400));
        const K = 32;
        let winnerDelta = Math.round(K * (1 - expectedWinners));
        let loserDelta = Math.round(K * (0 - (1 - expectedWinners)));

        const winners = winningTeam === "A" ? room.teamA : room.teamB;
        const losers = winningTeam === "A" ? room.teamB : room.teamA;

        for (const p of winners) {
          let delta = winnerDelta;
          if (p._id.toString() === room.creatorId.toString() && room.creatorCompeting) {
            delta = Math.max(0, delta - 5);
          }
          p.eloRating += delta;
          p.wins += 1;
          p.matchesPlayed += 1;
          p.eloHistory = p.eloHistory || [];
          p.eloHistory.push({ eloRating: p.eloRating, roomId, createdAt: new Date() });
          if (p.eloHistory.length > 50) p.eloHistory = p.eloHistory.slice(-50);
          await p.save();
          eloChanges[p._id.toString()] = delta;
        }

        for (const p of losers) {
          const newElo = Math.max(100, p.eloRating + loserDelta);
          const delta = newElo - p.eloRating;
          p.eloRating = newElo;
          p.losses += 1;
          p.matchesPlayed += 1;
          p.eloHistory = p.eloHistory || [];
          p.eloHistory.push({ eloRating: newElo, roomId, createdAt: new Date() });
          if (p.eloHistory.length > 50) p.eloHistory = p.eloHistory.slice(-50);
          await p.save();
          eloChanges[p._id.toString()] = delta;
        }
      } else {
        const opponentUser = room.players.find((p) => p._id.toString() !== winnerId.toString());
        if (opponentUser) {
          const winnerUser = room.players.find((p) => p._id.toString() === winnerId.toString());
          const expectedA = 1 / (1 + Math.pow(10, (opponentUser.eloRating - winnerUser.eloRating) / 400));
          const K = 32;

          let winnerDelta = Math.round(K * (1 - expectedA));
          let loserDelta = Math.round(K * (0 - (1 - expectedA)));

          if (winnerId.toString() === room.creatorId.toString() && room.creatorCompeting) {
            winnerDelta = Math.max(0, winnerDelta - 5);
          }

          const newWinnerElo = winnerUser.eloRating + winnerDelta;
          const newLoserElo = Math.max(100, opponentUser.eloRating + loserDelta);

          winnerUser.eloRating = newWinnerElo;
          winnerUser.wins += 1;
          winnerUser.matchesPlayed += 1;
          winnerUser.eloHistory = winnerUser.eloHistory || [];
          winnerUser.eloHistory.push({ eloRating: newWinnerElo, roomId, createdAt: new Date() });
          if (winnerUser.eloHistory.length > 50) winnerUser.eloHistory = winnerUser.eloHistory.slice(-50);
          await winnerUser.save();

          opponentUser.eloRating = newLoserElo;
          opponentUser.losses += 1;
          opponentUser.matchesPlayed += 1;
          opponentUser.eloHistory = opponentUser.eloHistory || [];
          opponentUser.eloHistory.push({ eloRating: newLoserElo, roomId, createdAt: new Date() });
          if (opponentUser.eloHistory.length > 50) opponentUser.eloHistory = opponentUser.eloHistory.slice(-50);
          await opponentUser.save();

          eloChanges[winnerId.toString()] = winnerDelta;
          eloChanges[opponentUser._id.toString()] = loserDelta;
        } else {
          const winnerUser = room.players.find((p) => p._id.toString() === winnerId.toString());
          winnerUser.wins += 1;
          winnerUser.matchesPlayed += 1;
          await winnerUser.save();
          eloChanges[winnerId.toString()] = 0;
        }
      }

      room.eloChanges = eloChanges;
      room.eventTimeline.push({
        eventType: "submission_attempt",
        userId: socket.userId,
        payload: { language, passed: true },
        timestamp: new Date()
      });
      room.eventTimeline.push({
        eventType: "match_finished",
        userId: winnerId,
        payload: { eloChanges },
        timestamp: new Date()
      });
      await room.save();
      await invalidateLeaderboardCaches();



      io.to(roomId).emit("battle:finished", {
        winnerId: winnerId.toString(),
        eloChanges,
      });

      const winnerUser = room.players.find((p) => p._id.toString() === winnerId.toString());
      const winDelta = eloChanges[winnerId.toString()] || 0;
      io.emit("global:activity", {
        type: "battle_finish",
        message: `${winnerUser?.username || "A challenger"} won the battle in Room ${roomId} (${winDelta >= 0 ? "+" : ""}${winDelta} ELO)`,
        timestamp: new Date(),
      });

      try {
        if (room.battleFormat === "2v2") {
          const winningTeam = room.winningTeam;
          const winners = winningTeam === "A" ? room.teamA : room.teamB;
          const losers = winningTeam === "A" ? room.teamB : room.teamA;

          for (const w of winners) {
            const wDelta = eloChanges[w._id.toString()] || 0;
            const winNotif = new Notification({
              recipientId: w._id,
              senderId: winnerId,
              type: "match_result",
              title: "Victory!",
              message: `Your team won the 2v2 battle! Gained ${wDelta >= 0 ? "+" : ""}${wDelta} ELO`,
              payload: { roomId, result: "win", eloChange: wDelta },
            });
            await winNotif.save();

            io.to(w._id.toString()).emit("notification:new", { notification: winNotif });
          }

          for (const l of losers) {
            const lDelta = eloChanges[l._id.toString()] || 0;
            const loseNotif = new Notification({
              recipientId: l._id,
              senderId: winnerId,
              type: "match_result",
              title: "Defeat",
              message: `Your team lost the 2v2 battle. ${lDelta} ELO`,
              payload: { roomId, result: "loss", eloChange: lDelta },
            });
            await loseNotif.save();

            io.to(l._id.toString()).emit("notification:new", { notification: loseNotif });
          }
        } else {
          const winnerUser = room.players.find((p) => p._id.toString() === winnerId.toString());
          const loserUser = room.players.find((p) => p._id.toString() !== winnerId.toString());
          const winDelta = eloChanges[winnerId.toString()] || 0;
          const loseDelta = loserUser ? eloChanges[loserUser._id.toString()] || 0 : 0;

          const winNotif = new Notification({
            recipientId: winnerId,
            senderId: loserUser?._id || null,
            type: "match_result",
            title: "Victory!",
            message: `You defeated ${loserUser?.username || "your opponent"} and gained ${winDelta >= 0 ? "+" : ""}${winDelta} ELO`,
            payload: { roomId, result: "win", eloChange: winDelta },
          });
          await winNotif.save();

          io.to(winnerId.toString()).emit("notification:new", { notification: winNotif });

          if (loserUser) {
            const loseNotif = new Notification({
              recipientId: loserUser._id,
              senderId: winnerId,
              type: "match_result",
              title: "Defeat",
              message: `${winnerUser?.username || "Your opponent"} solved it first. ${loseDelta} ELO`,
              payload: { roomId, result: "loss", eloChange: loseDelta },
            });
            await loseNotif.save();

            io.to(loserUser._id.toString()).emit("notification:new", { notification: loseNotif });
          }
        }
      } catch (notifError) {
        logger.error(`Failed to create match result notifications: ${notifError.message}`);
      }

      logger.info(`Battle Arena roomId ${roomId} finished. Winner: ${winnerId}`);
    } catch (error) {
      logger.error(`Error in socket battle:submit: ${error.message}`);
      socket.emit("error", { message: "Internal submission compiler error occurred" });
    }
  });

  socket.on("battle:getSubmissionStatus", async ({ submissionId, requestId, roomId }) => {
    try {
      if (!submissionId && (!requestId || !roomId)) return;
      const submissionQuery = submissionId
        ? { _id: submissionId, userId: socket.userId }
        : { requestId, roomId, userId: socket.userId };
      const submission = await Submission.findOne(submissionQuery);
      if (!submission) {
        return socket.emit("battle:submissionError", {
          submissionId,
          message: "Submission not found",
        });
      }
      const resolvedSubmissionId = submission._id.toString();

      if (["queued", "processing"].includes(submission.status)) {
        return socket.emit("battle:submissionQueued", {
          submissionId: resolvedSubmissionId,
          requestId: submission.requestId,
          status: submission.status,
        });
      }

      if (["failed", "cancelled"].includes(submission.status)) {
        return socket.emit("battle:submissionError", {
          submissionId: resolvedSubmissionId,
          message: submission.error || "Submission could not be processed",
        });
      }

      if (submission.winnerClaimed) {
        const completedRoom = await Room.findOne({ roomId: submission.roomId })
          .select("winnerId eloChanges")
          .lean();
        return socket.emit("battle:finished", {
          submissionId: resolvedSubmissionId,
          winnerId: completedRoom?.winnerId?.toString(),
          eloChanges: completedRoom?.eloChanges || {},
        });
      }

      return socket.emit("battle:submitResult", {
        submissionId: resolvedSubmissionId,
        success: false,
        results: submission.results,
      });
    } catch (error) {
      logger.error(`Error retrieving submission status: ${error.message}`);
      socket.emit("battle:submissionError", {
        submissionId,
        message: "Unable to retrieve submission status",
      });
    }
  });

  socket.on("room:selectLanguage", async ({ roomId, language }) => {
    try {
      if (!roomId || !language) return;
      const room = await Room.findOne({ roomId });
      if (!room) return;

      if (!room.playerLanguages) {
        room.playerLanguages = new Map();
      }
      room.playerLanguages.set(socket.userId.toString(), language);
      await room.save();

      io.to(roomId).emit("room:languageUpdated", {
        userId: socket.userId.toString(),
        language,
        playerLanguages: Object.fromEntries(room.playerLanguages),
      });

      logger.info(`User ${socket.userId} selected language ${language} in room ${roomId}`);
    } catch (err) {
      logger.error(`Error in socket room:selectLanguage: ${err.message}`);
    }
  });

  socket.on("disconnect", async () => {
    try {
      const { roomId, userId } = socket;
      if (roomId) {
        await removeSocket(roomId, userId, socket.id);
        logger.info(`User ${userId} left Room ${roomId} on socket disconnect`);
      }
    } catch (error) {
      logger.error(`Error in socket disconnect handler: ${error.message}`);
    }
  });
};

module.exports = registerMatchHandlers;

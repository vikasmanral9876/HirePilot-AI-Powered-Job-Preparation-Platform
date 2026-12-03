const interviewReportModel = require("../models/interviewReport.model");
const { generateResumePdf, assertValidPdfBuffer } = require("./ai.service");

/**
 * Service to manage background ATS resume generation with bounded admission control.
 * Ensures:
 * 1. Single asynchronous execution per interview report (no duplicate jobs).
 * 2. Bounded global concurrency and bounded waiting queue across reports (protects Gemini & Chromium).
 * 3. Atomic status transition: not_started / failed -> generating -> ready / failed.
 * 4. Safe stale-job recovery that never marks queued in-process jobs as stale.
 * 5. Conditional DB updates so late/rejected jobs never overwrite newer successful generations.
 */

// Stale timeout threshold: 5 minutes
const STALE_JOB_THRESHOLD_MS = 5 * 60 * 1000;

const DEFAULT_PDF_MAX_CONCURRENCY = 1;
const DEFAULT_PDF_MAX_QUEUE = 10;
const MAX_ALLOWED_PDF_CONCURRENCY = 10;
const MAX_ALLOWED_PDF_QUEUE = 100;
const QUEUE_FULL_ERROR_MESSAGE =
  "ATS resume service is temporarily busy. Please try again in a moment.";
const SHUTDOWN_ERROR_MESSAGE =
  "ATS resume generation was interrupted by a server restart. Please try again.";

class AtsQueueFullError extends Error {
  constructor(message = QUEUE_FULL_ERROR_MESSAGE) {
    super(message);
    this.name = "AtsQueueFullError";
    this.code = "ATS_QUEUE_FULL";
    this.status = 503;
  }
}

class AtsServiceShuttingDownError extends Error {
  constructor(message = SHUTDOWN_ERROR_MESSAGE) {
    super(message);
    this.name = "AtsServiceShuttingDownError";
    this.code = "ATS_SHUTTING_DOWN";
    this.status = 503;
  }
}

function parseBoundedIntEnv(name, rawValue, defaultValue, { min, max }) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return defaultValue;
  }
  const trimmed = String(rawValue).trim();
  if (!/^-?\d+$/.test(trimmed)) {
    console.warn(`[ATS Queue] Invalid ${name}="${trimmed}". Using default ${defaultValue}.`);
    return defaultValue;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    console.warn(
      `[ATS Queue] Out-of-range ${name}=${parsed} (allowed ${min}..${max}). Using default ${defaultValue}.`,
    );
    return defaultValue;
  }
  return parsed;
}

function getEnvQueueConfig() {
  return {
    maxConcurrency: parseBoundedIntEnv(
      "PDF_MAX_CONCURRENCY",
      process.env.PDF_MAX_CONCURRENCY,
      DEFAULT_PDF_MAX_CONCURRENCY,
      { min: 1, max: MAX_ALLOWED_PDF_CONCURRENCY },
    ),
    maxQueue: parseBoundedIntEnv(
      "PDF_MAX_QUEUE",
      process.env.PDF_MAX_QUEUE,
      DEFAULT_PDF_MAX_QUEUE,
      { min: 0, max: MAX_ALLOWED_PDF_QUEUE },
    ),
  };
}

let queueConfig = getEnvQueueConfig();
let activeCount = 0;
const waitingQueue = [];
// Tracks reportId -> { state: "reserved" | "queued" | "running", token: string }
const trackedJobs = new Map();
// Tracks active task promises & abort controllers for graceful shutdown
const activeTasks = new Map();
// Tracks in-flight triggerAtsResumeGeneration() calls (pre-check / DB claim)
const inFlightAdmissions = new Set();
let isShuttingDown = false;
let shutdownPromise = null;
let testResumeGenerator = null;

function setResumeGeneratorForTesting(fn) {
  testResumeGenerator = typeof fn === "function" ? fn : null;
}

function configureAtsQueueForTesting({ maxConcurrency, maxQueue } = {}) {
  const next = { ...getEnvQueueConfig() };
  if (maxConcurrency !== undefined) {
    next.maxConcurrency = parseBoundedIntEnv(
      "PDF_MAX_CONCURRENCY",
      maxConcurrency,
      DEFAULT_PDF_MAX_CONCURRENCY,
      { min: 1, max: MAX_ALLOWED_PDF_CONCURRENCY },
    );
  }
  if (maxQueue !== undefined) {
    next.maxQueue = parseBoundedIntEnv(
      "PDF_MAX_QUEUE",
      maxQueue,
      DEFAULT_PDF_MAX_QUEUE,
      { min: 0, max: MAX_ALLOWED_PDF_QUEUE },
    );
  }
  queueConfig = next;
}

function resetAtsQueueForTesting() {
  queueConfig = getEnvQueueConfig();
  activeCount = 0;
  waitingQueue.length = 0;
  trackedJobs.clear();
  for (const task of activeTasks.values()) {
    try {
      task.abortController?.abort();
    } catch {
      // ignore
    }
  }
  activeTasks.clear();
  inFlightAdmissions.clear();
  isShuttingDown = false;
  shutdownPromise = null;
  testResumeGenerator = null;
}

function isAtsShuttingDown() {
  return isShuttingDown;
}

function beginAtsShutdown() {
  isShuttingDown = true;
}

function getAtsQueueStats() {
  return {
    activeCount,
    queuedCount: waitingQueue.length,
    trackedCount: trackedJobs.size,
    inFlightAdmissionCount: inFlightAdmissions.size,
    isShuttingDown,
    maxConcurrency: queueConfig.maxConcurrency,
    maxQueue: queueConfig.maxQueue,
  };
}

function buildEligibleConditions(staleCutoff, forceRetry) {
  const eligibleConditions = [
    { "atsResume.status": "not_started" },
    { "atsResume.status": { $exists: false } },
    // Stale recovery: if generating for longer than 5 mins, allow recovery
    { "atsResume.status": "generating", updatedAt: { $lt: staleCutoff } },
  ];

  if (forceRetry) {
    eligibleConditions.push({ "atsResume.status": "failed" });
  }

  return eligibleConditions;
}

function isReportEligible(report, staleCutoff, forceRetry) {
  if (!report) return false;
  const status = report.atsResume?.status;
  if (!status || status === "not_started") return true;
  if (forceRetry && status === "failed") return true;
  if (status === "generating") {
    const updatedAtMs = report.updatedAt ? new Date(report.updatedAt).getTime() : 0;
    return updatedAtMs < staleCutoff.getTime();
  }
  return false;
}

function reserveJobSlot(reportIdStr) {
  if (trackedJobs.has(reportIdStr)) {
    return { ok: false, reason: "duplicate" };
  }
  const totalCapacity = queueConfig.maxConcurrency + queueConfig.maxQueue;
  if (trackedJobs.size >= totalCapacity) {
    return { ok: false, reason: "queue_full" };
  }
  const token = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  trackedJobs.set(reportIdStr, { state: "reserved", token });
  return { ok: true, token };
}

function releaseReservation(reportIdStr, token) {
  const current = trackedJobs.get(reportIdStr);
  if (current && current.token === token && current.state === "reserved") {
    trackedJobs.delete(reportIdStr);
  }
}

function drainQueue() {
  if (isShuttingDown) {
    return;
  }

  while (!isShuttingDown && activeCount < queueConfig.maxConcurrency && waitingQueue.length > 0) {
    const job = waitingQueue.shift();
    const entry = trackedJobs.get(job.reportIdStr);
    if (!entry || entry.token !== job.token) {
      continue;
    }
    entry.state = "running";
    activeCount++;

    const abortController = new AbortController();
    const taskRecord = {
      reportIdStr: job.reportIdStr,
      interviewReportId: job.interviewReportId,
      token: job.token,
      abortController,
      promise: null,
    };
    activeTasks.set(job.reportIdStr, taskRecord);

    const taskPromise = Promise.resolve()
      .then(() => job.taskFn(abortController.signal))
      .catch((err) => {
        console.error(
          `Unexpected ATS queue task failure for ${job.reportIdStr}:`,
          err?.message || err,
        );
      })
      .finally(() => {
        activeCount = Math.max(0, activeCount - 1);
        const currentTask = activeTasks.get(job.reportIdStr);
        if (currentTask && currentTask.token === job.token) {
          activeTasks.delete(job.reportIdStr);
        }
        const current = trackedJobs.get(job.reportIdStr);
        if (current && current.token === job.token) {
          trackedJobs.delete(job.reportIdStr);
        }
        if (!isShuttingDown) {
          drainQueue();
        }
      });

    taskRecord.promise = taskPromise;
  }
}

async function persistGeneratingFailure(interviewReportId, message) {
  try {
    await interviewReportModel.findOneAndUpdate(
      { _id: interviewReportId, "atsResume.status": "generating" },
      {
        $set: {
          "atsResume.status": "failed",
          "atsResume.errorMessage": message,
        },
      },
    );
  } catch (dbErr) {
    console.error(
      `Failed to persist ATS failure status for ${interviewReportId}:`,
      dbErr?.message || dbErr,
    );
  }
}

async function executeAtsGenerationJob(
  interviewReportId,
  reportIdStr,
  token,
  claimedReport,
  signal,
) {
  const currentEntry = trackedJobs.get(reportIdStr);
  if (!currentEntry || currentEntry.token !== token) {
    return;
  }

  try {
    if (signal?.aborted) {
      const abortErr = new Error(SHUTDOWN_ERROR_MESSAGE);
      abortErr.code = "PDF_ABORTED";
      throw abortErr;
    }

    // Refresh updatedAt when job actually starts running after waiting in queue
    await interviewReportModel
      .findOneAndUpdate(
        { _id: interviewReportId, "atsResume.status": "generating" },
        { $set: { "atsResume.status": "generating" } },
      )
      .catch(() => {});

    const { resume, jobDescription, selfDescription, title } = claimedReport;
    const generator = testResumeGenerator || generateResumePdf;

    const pdfBuffer = await generator({
      resume: resume || "",
      jobDescription: jobDescription || "",
      selfDescription: selfDescription || "",
      title: title || "Target Role Strategy",
      signal,
    });

    if (signal?.aborted) {
      const abortErr = new Error(SHUTDOWN_ERROR_MESSAGE);
      abortErr.code = "PDF_ABORTED";
      throw abortErr;
    }

    assertValidPdfBuffer(pdfBuffer);

    const latestEntry = trackedJobs.get(reportIdStr);
    if (!latestEntry || latestEntry.token !== token) {
      return;
    }

    await interviewReportModel.findOneAndUpdate(
      { _id: interviewReportId, "atsResume.status": "generating" },
      {
        $set: {
          "atsResume.status": "ready",
          "atsResume.pdfData": pdfBuffer,
          "atsResume.generatedAt": new Date(),
          "atsResume.errorMessage": null,
        },
      },
    );
  } catch (err) {
    console.error(
      `Background ATS resume generation failed for ${interviewReportId}:`,
      err?.message || err,
    );
    const isCancelled = Boolean(signal?.aborted || err?.code === "PDF_ABORTED");
    const errMsg = isCancelled
      ? SHUTDOWN_ERROR_MESSAGE
      : "We're temporarily unable to generate your ATS resume. Please try again later.";

    const latestEntry = trackedJobs.get(reportIdStr);
    if (!latestEntry || latestEntry.token !== token) {
      return;
    }

    await persistGeneratingFailure(interviewReportId, errMsg);
  }
}

/**
 * Triggers ATS resume generation in the background with bounded admission control.
 * Returns true if admitted, false if skipped/rejected (or throws AtsQueueFullError / AtsServiceShuttingDownError when throwOnQueueFull is true).
 *
 * @param {string|mongoose.Types.ObjectId} interviewReportId
 * @param {object} options
 * @param {boolean} options.forceRetry - If true, allows retry from failed state
 * @param {boolean} options.throwOnQueueFull - If true, throws 503 error on queue overflow or shutdown
 */
async function triggerAtsResumeGeneration(
  interviewReportId,
  { forceRetry = false, throwOnQueueFull = false } = {},
) {
  if (isShuttingDown) {
    if (throwOnQueueFull) {
      throw new AtsServiceShuttingDownError();
    }
    return false;
  }

  const reportIdStr = String(interviewReportId);
  let reservationToken = null;

  const admissionPromise = (async () => {
    try {
      if (isShuttingDown) {
        if (throwOnQueueFull) {
          throw new AtsServiceShuttingDownError();
        }
        return false;
      }

      if (trackedJobs.has(reportIdStr)) {
        return false;
      }

      const staleCutoff = new Date(Date.now() - STALE_JOB_THRESHOLD_MS);
      const eligibleConditions = buildEligibleConditions(staleCutoff, forceRetry);

      const existingReport = await interviewReportModel
        .findById(interviewReportId)
        .select("atsResume.status updatedAt")
        .lean();

      if (isShuttingDown) {
        if (throwOnQueueFull) {
          throw new AtsServiceShuttingDownError();
        }
        return false;
      }

      if (!isReportEligible(existingReport, staleCutoff, forceRetry)) {
        return false;
      }

      const reservation = reserveJobSlot(reportIdStr);
      if (!reservation.ok) {
        if (reservation.reason === "queue_full") {
          console.warn(
            `[ATS Queue] Capacity exhausted (active=${activeCount}, queued=${waitingQueue.length}) for report ${reportIdStr}`,
          );
          try {
            await interviewReportModel.findOneAndUpdate(
              { _id: interviewReportId, $or: eligibleConditions },
              {
                $set: {
                  "atsResume.status": "failed",
                  "atsResume.errorMessage": QUEUE_FULL_ERROR_MESSAGE,
                },
              },
            );
          } catch (dbErr) {
            console.error(
              `Failed to persist queue-full status for ${reportIdStr}:`,
              dbErr?.message || dbErr,
            );
          }
          if (throwOnQueueFull) {
            throw new AtsQueueFullError();
          }
        }
        return false;
      }

      reservationToken = reservation.token;

      const claimedReport = await interviewReportModel
        .findOneAndUpdate(
          {
            _id: interviewReportId,
            $or: eligibleConditions,
          },
          {
            $set: {
              "atsResume.status": "generating",
              "atsResume.errorMessage": null,
            },
          },
          { returnDocument: "after" },
        )
        .select("resume jobDescription selfDescription title");

      // If no document was claimed, another caller won the DB race
      if (!claimedReport) {
        releaseReservation(reportIdStr, reservationToken);
        return false;
      }

      // Race check: shutdown began while DB claim was in flight -> roll back to failed & release
      if (isShuttingDown) {
        releaseReservation(reportIdStr, reservationToken);
        await persistGeneratingFailure(interviewReportId, SHUTDOWN_ERROR_MESSAGE);
        if (throwOnQueueFull) {
          throw new AtsServiceShuttingDownError();
        }
        return false;
      }

      const entry = trackedJobs.get(reportIdStr);
      if (!entry || entry.token !== reservationToken) {
        await persistGeneratingFailure(interviewReportId, SHUTDOWN_ERROR_MESSAGE);
        return false;
      }

      entry.state = "queued";
      waitingQueue.push({
        interviewReportId,
        reportIdStr,
        token: reservationToken,
        taskFn: (signal) =>
          executeAtsGenerationJob(
            interviewReportId,
            reportIdStr,
            reservationToken,
            claimedReport,
            signal,
          ),
      });

      setImmediate(() => drainQueue());
      return true;
    } catch (err) {
      if (reservationToken) {
        releaseReservation(reportIdStr, reservationToken);
      }
      if (
        err instanceof AtsQueueFullError ||
        err?.code === "ATS_QUEUE_FULL" ||
        err instanceof AtsServiceShuttingDownError ||
        err?.code === "ATS_SHUTTING_DOWN"
      ) {
        throw err;
      }
      console.error(`Error in triggerAtsResumeGeneration for ${interviewReportId}:`, err);
      return false;
    }
  })();

  inFlightAdmissions.add(admissionPromise);
  try {
    return await admissionPromise;
  } finally {
    inFlightAdmissions.delete(admissionPromise);
  }
}

/**
 * Checks and returns the current ATS resume status for an interview report.
 * Automatically recovers stale "generating" jobs unless actively tracked in this process queue.
 */
async function getAtsResumeStatus(interviewReportId, userId) {
  const report = await interviewReportModel
    .findOne({
      _id: interviewReportId,
      user: userId,
    })
    .select("atsResume updatedAt");

  if (!report) {
    return null;
  }

  let status = report.atsResume?.status || "not_started";
  const generatedAt = report.atsResume?.generatedAt || null;
  let errorMessage = report.atsResume?.errorMessage || null;

  // Stale recovery check: never mark a job stale while this process still owns it in queue/running
  if (status === "generating") {
    const isTrackedLocally = trackedJobs.has(String(interviewReportId));
    const isStale =
      !isTrackedLocally &&
      Date.now() - new Date(report.updatedAt).getTime() > STALE_JOB_THRESHOLD_MS;
    if (isStale) {
      status = "failed";
      errorMessage = "Resume generation timed out. Please try again.";
      await interviewReportModel.findOneAndUpdate(
        { _id: interviewReportId, "atsResume.status": "generating" },
        {
          $set: {
            "atsResume.status": "failed",
            "atsResume.errorMessage": errorMessage,
          },
        },
      );
    }
  }

  return {
    status,
    generatedAt,
    errorMessage,
  };
}

function waitForPromisesWithTimeout(promises, timeoutMs) {
  if (!promises || promises.length === 0) {
    return Promise.resolve(true);
  }
  const allSettled = Promise.allSettled(promises).then(() => true);
  if (!timeoutMs || timeoutMs <= 0) {
    return Promise.resolve(false);
  }
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  return Promise.race([allSettled, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function cancelWaitingQueueJobs() {
  if (waitingQueue.length === 0) {
    return 0;
  }
  const queuedJobs = waitingQueue.splice(0, waitingQueue.length);
  const dbUpdates = [];
  for (const job of queuedJobs) {
    const current = trackedJobs.get(job.reportIdStr);
    if (current && current.token === job.token) {
      trackedJobs.delete(job.reportIdStr);
    }
    dbUpdates.push(persistGeneratingFailure(job.interviewReportId, SHUTDOWN_ERROR_MESSAGE));
  }
  await Promise.allSettled(dbUpdates);
  return queuedJobs.length;
}

/**
 * Gracefully shuts down the ATS queue:
 * 1. Marks queue shutting down synchronously so no new admissions or drains start.
 * 2. Cancels waiting queued jobs and persists them as "failed".
 * 3. Waits for in-progress admissions to settle (rolling back any late claims).
 * 4. Waits for active jobs up to graceTimeoutMs, aborts any remaining active jobs,
 *    waits up to abortTimeoutMs for Chromium cleanup + failure DB writes, and
 *    invalidates any still-hanging job tokens before failing them in DB.
 */
async function shutdownAtsQueue({ graceTimeoutMs = 8000, abortTimeoutMs = 6000 } = {}) {
  beginAtsShutdown();

  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    let queuedCancelled = 0;
    let activeAborted = 0;
    let activeForcedFailed = 0;

    // 1. Cancel any currently queued jobs and mark failed
    queuedCancelled += await cancelWaitingQueueJobs();

    // 2. Wait for any in-flight admissions (pre-check / findOneAndUpdate) to settle cleanly
    if (inFlightAdmissions.size > 0) {
      await Promise.allSettled([...inFlightAdmissions]);
      queuedCancelled += await cancelWaitingQueueJobs();
    }

    const initialActiveCount = activeTasks.size;

    // 3. Wait for active jobs to finish naturally within grace window
    if (activeTasks.size > 0) {
      const pendingPromises = [...activeTasks.values()].map((t) => t.promise).filter(Boolean);
      await waitForPromisesWithTimeout(pendingPromises, graceTimeoutMs);
    }

    // 4. Abort remaining active jobs after grace window
    if (activeTasks.size > 0) {
      const remainingTasks = [...activeTasks.values()];
      activeAborted = remainingTasks.length;
      for (const task of remainingTasks) {
        try {
          task.abortController.abort(new Error(SHUTDOWN_ERROR_MESSAGE));
        } catch {
          // ignore
        }
      }

      const abortPendingPromises = remainingTasks.map((t) => t.promise).filter(Boolean);
      await waitForPromisesWithTimeout(abortPendingPromises, abortTimeoutMs);
    }

    // 5. Invalidate tokens & force-fail any active tasks still hanging after abort timeout
    if (activeTasks.size > 0) {
      const stuckTasks = [...activeTasks.values()];
      activeForcedFailed = stuckTasks.length;
      const forceDbUpdates = [];
      for (const task of stuckTasks) {
        const current = trackedJobs.get(task.reportIdStr);
        if (current && current.token === task.token) {
          trackedJobs.delete(task.reportIdStr);
        }
        const currentTask = activeTasks.get(task.reportIdStr);
        if (currentTask && currentTask.token === task.token) {
          activeTasks.delete(task.reportIdStr);
        }
        forceDbUpdates.push(
          persistGeneratingFailure(task.interviewReportId, SHUTDOWN_ERROR_MESSAGE),
        );
      }
      await Promise.allSettled(forceDbUpdates);
    }

    return {
      queuedCancelled,
      activeCompletedGracefully: Math.max(0, initialActiveCount - activeAborted),
      activeAborted,
      activeForcedFailed,
    };
  })();

  return shutdownPromise;
}

module.exports = {
  triggerAtsResumeGeneration,
  getAtsResumeStatus,
  beginAtsShutdown,
  isAtsShuttingDown,
  shutdownAtsQueue,
  STALE_JOB_THRESHOLD_MS,
  DEFAULT_PDF_MAX_CONCURRENCY,
  DEFAULT_PDF_MAX_QUEUE,
  QUEUE_FULL_ERROR_MESSAGE,
  SHUTDOWN_ERROR_MESSAGE,
  AtsQueueFullError,
  AtsServiceShuttingDownError,
  parseBoundedIntEnv,
  getAtsQueueStats,
  setResumeGeneratorForTesting,
  configureAtsQueueForTesting,
  resetAtsQueueForTesting,
};

const interviewReportModel = require("../models/interviewReport.model");
const { generateResumePdf } = require("./ai.service");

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

class AtsQueueFullError extends Error {
  constructor(message = QUEUE_FULL_ERROR_MESSAGE) {
    super(message);
    this.name = "AtsQueueFullError";
    this.code = "ATS_QUEUE_FULL";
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
  testResumeGenerator = null;
}

function getAtsQueueStats() {
  return {
    activeCount,
    queuedCount: waitingQueue.length,
    trackedCount: trackedJobs.size,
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
  while (activeCount < queueConfig.maxConcurrency && waitingQueue.length > 0) {
    const job = waitingQueue.shift();
    const entry = trackedJobs.get(job.reportIdStr);
    if (!entry || entry.token !== job.token) {
      continue;
    }
    entry.state = "running";
    activeCount++;

    Promise.resolve()
      .then(() => job.taskFn())
      .catch((err) => {
        console.error(
          `Unexpected ATS queue task failure for ${job.reportIdStr}:`,
          err?.message || err,
        );
      })
      .finally(() => {
        activeCount = Math.max(0, activeCount - 1);
        const current = trackedJobs.get(job.reportIdStr);
        if (current && current.token === job.token) {
          trackedJobs.delete(job.reportIdStr);
        }
        drainQueue();
      });
  }
}

async function executeAtsGenerationJob(interviewReportId, reportIdStr, token, claimedReport) {
  const currentEntry = trackedJobs.get(reportIdStr);
  if (!currentEntry || currentEntry.token !== token) {
    return;
  }

  try {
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
    });

    if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length < 1000) {
      throw new Error("Generated PDF buffer is invalid or empty");
    }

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
    const errMsg =
      "We're temporarily unable to generate your ATS resume. Please try again later.";

    const latestEntry = trackedJobs.get(reportIdStr);
    if (!latestEntry || latestEntry.token !== token) {
      return;
    }

    try {
      await interviewReportModel.findOneAndUpdate(
        { _id: interviewReportId, "atsResume.status": "generating" },
        {
          $set: {
            "atsResume.status": "failed",
            "atsResume.errorMessage": errMsg,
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
}

/**
 * Triggers ATS resume generation in the background with bounded admission control.
 * Returns true if admitted, false if skipped/rejected (or throws AtsQueueFullError when throwOnQueueFull is true).
 *
 * @param {string|mongoose.Types.ObjectId} interviewReportId
 * @param {object} options
 * @param {boolean} options.forceRetry - If true, allows retry from failed state
 * @param {boolean} options.throwOnQueueFull - If true, throws AtsQueueFullError on queue overflow
 */
async function triggerAtsResumeGeneration(
  interviewReportId,
  { forceRetry = false, throwOnQueueFull = false } = {},
) {
  const reportIdStr = String(interviewReportId);
  let reservationToken = null;

  try {
    if (trackedJobs.has(reportIdStr)) {
      return false;
    }

    const staleCutoff = new Date(Date.now() - STALE_JOB_THRESHOLD_MS);
    const eligibleConditions = buildEligibleConditions(staleCutoff, forceRetry);

    const existingReport = await interviewReportModel
      .findById(interviewReportId)
      .select("atsResume.status updatedAt")
      .lean();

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

    const entry = trackedJobs.get(reportIdStr);
    if (!entry || entry.token !== reservationToken) {
      return false;
    }

    entry.state = "queued";
    waitingQueue.push({
      reportIdStr,
      token: reservationToken,
      taskFn: () =>
        executeAtsGenerationJob(interviewReportId, reportIdStr, reservationToken, claimedReport),
    });

    setImmediate(() => drainQueue());
    return true;
  } catch (err) {
    if (reservationToken) {
      releaseReservation(reportIdStr, reservationToken);
    }
    if (err instanceof AtsQueueFullError || err?.code === "ATS_QUEUE_FULL") {
      throw err;
    }
    console.error(`Error in triggerAtsResumeGeneration for ${interviewReportId}:`, err);
    return false;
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

module.exports = {
  triggerAtsResumeGeneration,
  getAtsResumeStatus,
  STALE_JOB_THRESHOLD_MS,
  DEFAULT_PDF_MAX_CONCURRENCY,
  DEFAULT_PDF_MAX_QUEUE,
  QUEUE_FULL_ERROR_MESSAGE,
  AtsQueueFullError,
  parseBoundedIntEnv,
  getAtsQueueStats,
  setResumeGeneratorForTesting,
  configureAtsQueueForTesting,
  resetAtsQueueForTesting,
};

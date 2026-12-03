// Ensure offline test execution never requires .env or external API keys
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "test-dummy-key-unused";

const path = require("path");

// ── In-memory Mongoose-compatible InterviewReport model stub ──────────────────
const modelPath = require.resolve("../src/models/interviewReport.model");
const dbStore = new Map();
let simulateNextUpdateError = null;
let simulateNextUpdateHook = null;

function matchesCondition(doc, cond) {
  if (!cond) return true;
  for (const [key, expected] of Object.entries(cond)) {
    if (key === "$or") {
      if (!expected.some((sub) => matchesCondition(doc, sub))) return false;
      continue;
    }
    if (key === "_id") {
      if (String(doc._id) !== String(expected)) return false;
      continue;
    }
    if (key === "user") {
      if (String(doc.user) !== String(expected)) return false;
      continue;
    }
    if (key === "atsResume.status") {
      const actual = doc.atsResume?.status;
      if (expected && typeof expected === "object" && "$exists" in expected) {
        const exists = actual !== undefined;
        if (exists !== expected.$exists) return false;
      } else if (actual !== expected) {
        return false;
      }
      continue;
    }
    if (key === "updatedAt" && expected && typeof expected === "object" && "$lt" in expected) {
      const actualMs = new Date(doc.updatedAt).getTime();
      if (!(actualMs < new Date(expected.$lt).getTime())) return false;
      continue;
    }
    if (doc[key] !== expected) return false;
  }
  return true;
}

function makeQuery(executor) {
  const queryObj = {
    select() {
      return queryObj;
    },
    lean() {
      return executor();
    },
    then(resolve, reject) {
      return Promise.resolve().then(executor).then(resolve, reject);
    },
    catch(reject) {
      return Promise.resolve().then(executor).catch(reject);
    },
  };
  return queryObj;
}

const mockInterviewReportModel = {
  findById(id) {
    return makeQuery(() => {
      const doc = dbStore.get(String(id));
      return doc ? structuredClone(doc) : null;
    });
  },
  findOne(filter) {
    return makeQuery(() => {
      for (const doc of dbStore.values()) {
        if (matchesCondition(doc, filter)) {
          return structuredClone(doc);
        }
      }
      return null;
    });
  },
  findOneAndUpdate(filter, update) {
    return makeQuery(async () => {
      if (simulateNextUpdateHook) {
        const hook = simulateNextUpdateHook;
        simulateNextUpdateHook = null;
        await hook(filter, update);
      }
      if (simulateNextUpdateError) {
        const err = simulateNextUpdateError;
        simulateNextUpdateError = null;
        throw err;
      }
      for (const [id, doc] of dbStore.entries()) {
        if (matchesCondition(doc, filter)) {
          const next = structuredClone(doc);
          const sets = update?.$set || {};
          for (const [pathKey, val] of Object.entries(sets)) {
            if (pathKey.startsWith("atsResume.")) {
              const field = pathKey.slice("atsResume.".length);
              next.atsResume = next.atsResume || {};
              next.atsResume[field] = val;
            } else {
              next[pathKey] = val;
            }
          }
          next.updatedAt = new Date();
          dbStore.set(id, next);
          return structuredClone(next);
        }
      }
      return null;
    });
  },
};

require.cache[modelPath] = {
  id: modelPath,
  filename: modelPath,
  loaded: true,
  exports: mockInterviewReportModel,
};

const atsResumeService = require("../src/services/atsResume.service");
const interviewController = require("../src/controllers/interview.controller");

const {
  triggerAtsResumeGeneration,
  getAtsResumeStatus,
  beginAtsShutdown,
  isAtsShuttingDown,
  shutdownAtsQueue,
  SHUTDOWN_ERROR_MESSAGE,
  STALE_JOB_THRESHOLD_MS,
  DEFAULT_PDF_MAX_CONCURRENCY,
  DEFAULT_PDF_MAX_QUEUE,
  parseBoundedIntEnv,
  getAtsQueueStats,
  setResumeGeneratorForTesting,
  configureAtsQueueForTesting,
  resetAtsQueueForTesting,
} = atsResumeService;

const results = [];
const unhandledRejections = [];

process.on("unhandledRejection", (reason) => {
  unhandledRejections.push(reason);
});

function record(condition, name, details = "") {
  if (condition) {
    console.log(`[PASS] ${name}${details ? " - " + details : ""}`);
    results.push({ name, status: "PASS" });
  } else {
    console.error(`[FAIL] ${name}${details ? " - " + details : ""}`);
    results.push({ name, status: "FAIL", details });
  }
}

function seedReport(id, overrides = {}) {
  const doc = {
    _id: id,
    user: "user_1",
    title: `Role ${id}`,
    resume: "Candidate resume text",
    jobDescription: "Target job description",
    selfDescription: "Summary",
    updatedAt: new Date(),
    atsResume: {
      status: "not_started",
      pdfData: null,
      generatedAt: null,
      errorMessage: null,
    },
    ...overrides,
  };
  dbStore.set(id, doc);
  return doc;
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: null,
    set(hdrs) {
      Object.assign(this.headers, hdrs);
      return this;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    send(payload) {
      this.body = payload;
      return this;
    },
  };
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

async function runTests() {
  console.log("=================================================================");
  console.log("   HIREPILOT PHASE 1 TASK 2 STEP A: ATS ADMISSION & QUEUE TESTS  ");
  console.log("=================================================================\n");

  const validPdfBuffer = Buffer.concat([
    Buffer.from("%PDF-1.4\n"),
    Buffer.alloc(1500, 65),
  ]);

  try {
    // ── 1. Env parsing & safe defaults ─────────────────────────────────────────
    console.log("--- 1. Configuration & Env Parsing ---");
    record(
      DEFAULT_PDF_MAX_CONCURRENCY === 1 && DEFAULT_PDF_MAX_QUEUE === 10,
      "1. Conservative defaults verified (concurrency=1, queue=10)",
    );
    record(
      parseBoundedIntEnv("PDF_MAX_CONCURRENCY", undefined, 1, { min: 1, max: 10 }) === 1 &&
        parseBoundedIntEnv("PDF_MAX_CONCURRENCY", "0", 1, { min: 1, max: 10 }) === 1 &&
        parseBoundedIntEnv("PDF_MAX_CONCURRENCY", "-2", 1, { min: 1, max: 10 }) === 1 &&
        parseBoundedIntEnv("PDF_MAX_CONCURRENCY", "abc", 1, { min: 1, max: 10 }) === 1 &&
        parseBoundedIntEnv("PDF_MAX_CONCURRENCY", "999", 1, { min: 1, max: 10 }) === 1 &&
        parseBoundedIntEnv("PDF_MAX_CONCURRENCY", "3", 1, { min: 1, max: 10 }) === 3 &&
        parseBoundedIntEnv("PDF_MAX_QUEUE", "0", 10, { min: 0, max: 100 }) === 0,
      "2. Env validation rejects invalid/out-of-range values and allows valid bounds",
    );

    // ── 2. Max active concurrency & queuing ────────────────────────────────────
    console.log("\n--- 2. Bounded Concurrency & FIFO Queuing ---");
    dbStore.clear();
    resetAtsQueueForTesting();
    configureAtsQueueForTesting({ maxConcurrency: 2, maxQueue: 2 });

    const deferreds = new Map();
    let currentRunning = 0;
    let peakRunning = 0;
    const executionOrder = [];

    const installDeferredGenerator = () =>
      setResumeGeneratorForTesting(async ({ title }) => {
        currentRunning++;
        peakRunning = Math.max(peakRunning, currentRunning);
        executionOrder.push(title);
        const d = createDeferred();
        deferreds.set(title, d);
        try {
          return await d.promise;
        } finally {
          currentRunning--;
        }
      });

    installDeferredGenerator();

    seedReport("r1");
    seedReport("r2");
    seedReport("r3");
    seedReport("r4");
    seedReport("r5"); // Should overflow (2 active + 2 queued = 4 capacity)

    const adm1 = await triggerAtsResumeGeneration("r1");
    const adm2 = await triggerAtsResumeGeneration("r2");
    const adm3 = await triggerAtsResumeGeneration("r3");
    const adm4 = await triggerAtsResumeGeneration("r4");
    const adm5 = await triggerAtsResumeGeneration("r5");

    await flushAsync();
    const statsWhileBusy = getAtsQueueStats();

    record(
      adm1 === true &&
        adm2 === true &&
        adm3 === true &&
        adm4 === true &&
        adm5 === false,
      "3. Admits up to maxConcurrency + maxQueue (4) and rejects 5th overflow job",
    );
    record(
      peakRunning === 2 &&
        statsWhileBusy.activeCount === 2 &&
        statsWhileBusy.queuedCount === 2,
      "4. Active jobs never exceed maxConcurrency (peak=2) while 2 jobs wait in queue",
    );
    record(
      dbStore.get("r5").atsResume.status === "failed" &&
        Boolean(dbStore.get("r5").atsResume.errorMessage),
      "5. Queue overflow transitions rejected report to 'failed' (never stuck in 'generating')",
    );

    // Complete r1 -> r3 should start automatically
    deferreds.get("Role r1").resolve(validPdfBuffer);
    await flushAsync();
    record(
      dbStore.get("r1").atsResume.status === "ready" &&
        executionOrder.includes("Role r3") &&
        getAtsQueueStats().activeCount === 2 &&
        getAtsQueueStats().queuedCount === 1,
      "6. Completing active job releases slot and starts next queued job (r3)",
    );

    // ── 3. Failed job releases slot & next queued job succeeds ─────────────────
    console.log("\n--- 3. Failure Slot Release & Retry Recovery ---");
    deferreds.get("Role r2").reject(new Error("Simulated Gemini/Puppeteer failure"));
    await flushAsync();
    record(
      dbStore.get("r2").atsResume.status === "failed" &&
        executionOrder.includes("Role r4") &&
        getAtsQueueStats().activeCount === 2 &&
        getAtsQueueStats().queuedCount === 0,
      "7. Failed job transitions to 'failed', releases slot, and starts queued job (r4)",
    );

    // Drain r3 and r4
    deferreds.get("Role r3").resolve(validPdfBuffer);
    deferreds.get("Role r4").resolve(validPdfBuffer);
    await flushAsync();

    // Retry previously rejected r5 now that queue has capacity
    const retryR5 = await triggerAtsResumeGeneration("r5", { forceRetry: true });
    await flushAsync();
    deferreds.get("Role r5").resolve(validPdfBuffer);
    await flushAsync();

    record(
      retryR5 === true &&
        dbStore.get("r5").atsResume.status === "ready" &&
        getAtsQueueStats().trackedCount === 0,
      "8. Previously rejected report (r5) succeeds on retry once capacity frees up",
    );

    // ── 4. Duplicate requests & ready-overwrite protection ─────────────────────
    console.log("\n--- 4. Duplicate Prevention & Ready Protection ---");
    dbStore.clear();
    resetAtsQueueForTesting();
    installDeferredGenerator();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 0 });
    deferreds.clear();

    seedReport("dup1");
    seedReport("ready1", {
      atsResume: {
        status: "ready",
        pdfData: validPdfBuffer,
        generatedAt: new Date(),
        errorMessage: null,
      },
    });
    seedReport("overflow1");
    seedReport("overflow2");

    const firstDup = await triggerAtsResumeGeneration("dup1");
    const secondDup = await triggerAtsResumeGeneration("dup1");
    await flushAsync();
    const readyWhileFull = await triggerAtsResumeGeneration("ready1", {
      forceRetry: true,
      throwOnQueueFull: true,
    });

    // Controller 503 test when queue is full (maxConcurrency=1, maxQueue=0)
    const retryReq = { params: { interviewId: "overflow1" }, user: { id: "user_1" } };
    const retryRes = createMockRes();
    await interviewController.retryAtsResumeController(retryReq, retryRes);

    const downloadReq = { params: { interviewReportId: "overflow2" }, user: { id: "user_1" } };
    const downloadRes = createMockRes();
    await interviewController.generateResumePdfController(downloadReq, downloadRes);

    record(
      firstDup === true && secondDup === false,
      "9. Duplicate trigger for same report is rejected while already active",
    );
    record(
      readyWhileFull === false && dbStore.get("ready1").atsResume.status === "ready",
      "10. Queue-full trigger never overwrites an existing 'ready' report",
    );
    record(
      retryRes.statusCode === 503 &&
        retryRes.body?.status === "failed" &&
        downloadRes.statusCode === 503 &&
        downloadRes.body?.status === "failed",
      "11. retryAtsResumeController & generateResumePdfController return controlled 503 on queue full",
    );

    deferreds.get("Role dup1").resolve(validPdfBuffer);
    await flushAsync();

    // ── 5. Stale recovery compatibility ────────────────────────────────────────
    console.log("\n--- 5. Stale-Recovery Compatibility ---");
    dbStore.clear();
    resetAtsQueueForTesting();
    installDeferredGenerator();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 2 });
    deferreds.clear();

    seedReport("active_holder");
    seedReport("queued_old");
    seedReport("crashed_stale", {
      updatedAt: new Date(Date.now() - STALE_JOB_THRESHOLD_MS - 60_000),
      atsResume: { status: "generating", pdfData: null, generatedAt: null, errorMessage: null },
    });

    await triggerAtsResumeGeneration("active_holder");
    await triggerAtsResumeGeneration("queued_old");
    await flushAsync();

    // Simulate >5m elapsed on the queued job's DB timestamp while it is still legitimately queued
    dbStore.get("queued_old").updatedAt = new Date(
      Date.now() - STALE_JOB_THRESHOLD_MS - 60_000,
    );

    const queuedStatus = await getAtsResumeStatus("queued_old", "user_1");
    const duplicateClaimWhileQueued = await triggerAtsResumeGeneration("queued_old");
    const staleRecoveredStatus = await getAtsResumeStatus("crashed_stale", "user_1");

    record(
      queuedStatus?.status === "generating" &&
        duplicateClaimWhileQueued === false,
      "12. Queued in-process job is NOT falsely marked stale or double-claimed after 5m",
    );
    record(
      staleRecoveredStatus?.status === "failed" &&
        dbStore.get("crashed_stale").atsResume.status === "failed",
      "13. Untracked crashed job older than 5m still auto-recovers to 'failed'",
    );

    deferreds.get("Role active_holder").resolve(validPdfBuffer);
    await flushAsync();
    deferreds.get("Role queued_old").resolve(validPdfBuffer);
    await flushAsync();

    // ── 6. DB failure in background catch causes no unhandled rejection ─────────
    console.log("\n--- 6. Unhandled Rejection Safety ---");
    dbStore.clear();
    resetAtsQueueForTesting();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 1 });
    setResumeGeneratorForTesting(async () => {
      simulateNextUpdateError = new Error("Simulated MongoDB outage during failure persist");
      throw new Error("Simulated PDF error");
    });

    seedReport("db_err_report");
    await triggerAtsResumeGeneration("db_err_report");
    await flushAsync();

    record(
      unhandledRejections.length === 0 && getAtsQueueStats().activeCount === 0,
      "14. DB failure inside background error handler releases slot with 0 unhandled rejections",
    );

    // ── 7. PDF signature & size validation before ATS persistence ────────────
    console.log("\n--- 7. ATS Persistence PDF Signature Validation ---");
    dbStore.clear();
    resetAtsQueueForTesting();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 2 });

    setResumeGeneratorForTesting(async () => Buffer.alloc(1500, 65)); // Missing %PDF- header
    seedReport("bad_sig_report");
    await triggerAtsResumeGeneration("bad_sig_report");
    await flushAsync();

    setResumeGeneratorForTesting(async () => Buffer.from("%PDF-1.4 short")); // Too small
    seedReport("small_pdf_report");
    await triggerAtsResumeGeneration("small_pdf_report");
    await flushAsync();

    setResumeGeneratorForTesting(async () => validPdfBuffer);
    seedReport("good_pdf_report");
    await triggerAtsResumeGeneration("good_pdf_report");
    await flushAsync();

    record(
      dbStore.get("bad_sig_report").atsResume.status === "failed" &&
        dbStore.get("bad_sig_report").atsResume.pdfData === null &&
        dbStore.get("small_pdf_report").atsResume.status === "failed" &&
        dbStore.get("good_pdf_report").atsResume.status === "ready" &&
        getAtsQueueStats().trackedCount === 0,
      "15. ATS persistence rejects invalid/undersized PDFs to 'failed' and accepts valid %PDF-",
    );

    // ── 8. ATS Graceful Shutdown & Race Protection ─────────────────────────────
    console.log("\n--- 8. ATS Queue Shutdown & Race Protection ---");
    dbStore.clear();
    resetAtsQueueForTesting();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 5 });

    // 8.1 New admissions rejected during shutdown (throwOnQueueFull vs fire-and-forget)
    beginAtsShutdown();
    seedReport("sd_reject_1");
    seedReport("sd_reject_2");
    const bgReject = await triggerAtsResumeGeneration("sd_reject_1");
    let syncRejectErr = null;
    try {
      await triggerAtsResumeGeneration("sd_reject_2", { throwOnQueueFull: true });
    } catch (err) {
      syncRejectErr = err;
    }
    record(
      isAtsShuttingDown() === true &&
        bgReject === false &&
        syncRejectErr?.code === "ATS_SHUTTING_DOWN" &&
        syncRejectErr?.status === 503 &&
        unhandledRejections.length === 0,
      "16. New ATS admissions are rejected during shutdown without unhandled rejections",
    );

    // 8.2 In-progress DB claim finishes after shutdown starts -> rolls back to 'failed', never queues
    resetAtsQueueForTesting();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 5 });
    let claimStartedDeferred = createDeferred();
    let releaseClaimDeferred = createDeferred();
    let generatorRanForInflight = false;
    setResumeGeneratorForTesting(async () => {
      generatorRanForInflight = true;
      return validPdfBuffer;
    });
    seedReport("inflight_claim");
    simulateNextUpdateHook = async () => {
      claimStartedDeferred.resolve();
      await releaseClaimDeferred.promise;
    };
    const inflightPromise = triggerAtsResumeGeneration("inflight_claim");
    await claimStartedDeferred.promise;
    const inflightShutdownPromise = shutdownAtsQueue({
      graceTimeoutMs: 200,
      abortTimeoutMs: 200,
    });
    releaseClaimDeferred.resolve();
    const inflightAdmitted = await inflightPromise;
    await inflightShutdownPromise;
    record(
      inflightAdmitted === false &&
        generatorRanForInflight === false &&
        dbStore.get("inflight_claim").atsResume.status === "failed" &&
        dbStore.get("inflight_claim").atsResume.errorMessage === SHUTDOWN_ERROR_MESSAGE &&
        getAtsQueueStats().queuedCount === 0 &&
        getAtsQueueStats().trackedCount === 0,
      "17. In-progress DB claim finishing during shutdown rolls back to 'failed' and never queues",
    );

    // 8.3 Active finishes within grace -> 'ready', while queued job becomes 'failed' without running
    resetAtsQueueForTesting();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 5 });
    installDeferredGenerator();
    deferreds.clear();
    executionOrder.length = 0;
    seedReport("grace_active");
    seedReport("queued_cancelled");
    await triggerAtsResumeGeneration("grace_active");
    await triggerAtsResumeGeneration("queued_cancelled");
    await flushAsync();

    const graceShutdownPromise = shutdownAtsQueue({
      graceTimeoutMs: 500,
      abortTimeoutMs: 200,
    });
    deferreds.get("Role grace_active").resolve(validPdfBuffer);
    const graceStats = await graceShutdownPromise;
    record(
      graceStats.activeCompletedGracefully === 1 &&
        graceStats.queuedCancelled === 1 &&
        !executionOrder.includes("Role queued_cancelled") &&
        dbStore.get("grace_active").atsResume.status === "ready" &&
        dbStore.get("queued_cancelled").atsResume.status === "failed",
      "18. Active job within grace finishes 'ready' while queued job becomes 'failed' without starting",
    );

    // 8.4 Hung active job aborted after grace, late resolution cannot overwrite shutdown 'failed'
    resetAtsQueueForTesting();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 2 });
    const hungDeferred = createDeferred();
    let observedAbortSignal = null;
    setResumeGeneratorForTesting(async ({ signal }) => {
      observedAbortSignal = signal;
      return await hungDeferred.promise;
    });
    seedReport("hung_active");
    await triggerAtsResumeGeneration("hung_active");
    await flushAsync();

    const abortShutdownStats = await shutdownAtsQueue({
      graceTimeoutMs: 40,
      abortTimeoutMs: 40,
    });
    // Now resolve the hung generator late with a valid PDF -> must NOT overwrite 'failed'
    hungDeferred.resolve(validPdfBuffer);
    await flushAsync();

    record(
      observedAbortSignal?.aborted === true &&
        abortShutdownStats.activeAborted === 1 &&
        abortShutdownStats.activeForcedFailed === 1 &&
        dbStore.get("hung_active").atsResume.status === "failed" &&
        dbStore.get("hung_active").atsResume.pdfData === null &&
        getAtsQueueStats().trackedCount === 0,
      "19. Hung active job is aborted after grace, marked 'failed', and late completion cannot overwrite",
    );
  } catch (err) {
    console.error("Unexpected test failure:", err);
    record(false, "Global Test Execution", err.message);
  } finally {
    resetAtsQueueForTesting();
    const passed = results.filter((r) => r.status === "PASS").length;
    const failed = results.filter((r) => r.status === "FAIL").length;
    console.log("\n=================================================================");
    console.log(`SUMMARY: TOTAL=${results.length} | PASSED=${passed} | FAILED=${failed}`);
    console.log("=================================================================");
    process.exitCode = failed > 0 ? 1 : 0;
  }
}

runTests();

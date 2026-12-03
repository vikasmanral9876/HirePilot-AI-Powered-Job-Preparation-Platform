// Ensure offline CI runs never fail during ai.service initialization
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || "test-dummy-key-unused";

const http = require("http");
const { EventEmitter } = require("events");
const mongoose = require("mongoose");

// ── Stub InterviewReport model in require.cache for deterministic offline tests ─
const modelPath = require.resolve("../src/models/interviewReport.model");
const dbStore = new Map();
const shutdownTimeline = [];
let blockDbUpdateDeferred = null;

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
        if ((actual !== undefined) !== expected.$exists) return false;
      } else if (actual !== expected) {
        return false;
      }
      continue;
    }
    if (key === "updatedAt" && expected && typeof expected === "object" && "$lt" in expected) {
      if (!(new Date(doc.updatedAt).getTime() < new Date(expected.$lt).getTime())) return false;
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
      return Promise.resolve().then(executor);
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

require.cache[modelPath] = {
  id: modelPath,
  filename: modelPath,
  loaded: true,
  exports: {
    findById(id) {
      return makeQuery(() => {
        const doc = dbStore.get(String(id));
        return doc ? structuredClone(doc) : null;
      });
    },
    findOne(filter) {
      return makeQuery(() => {
        for (const doc of dbStore.values()) {
          if (matchesCondition(doc, filter)) return structuredClone(doc);
        }
        return null;
      });
    },
    findOneAndUpdate(filter, update) {
      return makeQuery(async () => {
        if (blockDbUpdateDeferred && update?.$set?.["atsResume.status"] === "failed") {
          await blockDbUpdateDeferred.promise;
        }
        for (const [id, doc] of dbStore.entries()) {
          if (matchesCondition(doc, filter)) {
            const next = structuredClone(doc);
            for (const [pathKey, val] of Object.entries(update?.$set || {})) {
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
            shutdownTimeline.push(`db:update:${id}:${next.atsResume?.status}`);
            return structuredClone(next);
          }
        }
        return null;
      });
    },
  },
};

const app = require("../src/app");
const atsResumeService = require("../src/services/atsResume.service");
const interviewController = require("../src/controllers/interview.controller");
const {
  DEFAULT_SHUTDOWN_TIMEOUTS,
  getShutdownTimeouts,
  createShutdownHandler,
  startServer,
} = require("../src/config/shutdown");

const {
  triggerAtsResumeGeneration,
  shutdownAtsQueue,
  beginAtsShutdown,
  configureAtsQueueForTesting,
  resetAtsQueueForTesting,
  setResumeGeneratorForTesting,
} = atsResumeService;

const results = [];
const unhandledRejections = [];
process.on("unhandledRejection", (reason) => unhandledRejections.push(reason));

function record(condition, name, details = "") {
  if (condition) {
    console.log(`[PASS] ${name}${details ? " - " + details : ""}`);
    results.push({ name, status: "PASS" });
  } else {
    console.error(`[FAIL] ${name}${details ? " - " + details : ""}`);
    results.push({ name, status: "FAIL", details });
  }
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

function seedReport(id, status = "not_started") {
  dbStore.set(id, {
    _id: id,
    user: "user_1",
    title: `Role ${id}`,
    resume: "Candidate resume",
    jobDescription: "Target JD",
    selfDescription: "Summary",
    updatedAt: new Date(),
    atsResume: {
      status,
      pdfData: null,
      generatedAt: null,
      errorMessage: null,
    },
  });
}

async function flushAsync() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setImmediate(r));
  }
}

async function runTests() {
  console.log("=================================================================");
  console.log("   HIREPILOT PHASE 1 TASK 2 STEP C: GRACEFUL SHUTDOWN TESTS     ");
  console.log("=================================================================\n");

  const validPdfBuffer = Buffer.concat([
    Buffer.from("%PDF-1.4\n"),
    Buffer.alloc(1500, 65),
  ]);
  let started = null;
  let healthServer = null;
  let idleAgent = null;
  let origReadyStateDescriptor = null;
  let patchedReadyState = false;

  try {
    // ── 1. Env defaults & validation ──────────────────────────────────────────
    console.log("--- 1. Shutdown Timeout Defaults & Env Validation ---");
    const prevEnv = {
      http: process.env.SHUTDOWN_HTTP_TIMEOUT_MS,
      grace: process.env.SHUTDOWN_ATS_GRACE_TIMEOUT_MS,
      abort: process.env.SHUTDOWN_ATS_ABORT_TIMEOUT_MS,
      db: process.env.SHUTDOWN_DB_TIMEOUT_MS,
    };
    delete process.env.SHUTDOWN_HTTP_TIMEOUT_MS;
    delete process.env.SHUTDOWN_ATS_GRACE_TIMEOUT_MS;
    delete process.env.SHUTDOWN_ATS_ABORT_TIMEOUT_MS;
    delete process.env.SHUTDOWN_DB_TIMEOUT_MS;

    const defaults = getShutdownTimeouts();
    process.env.SHUTDOWN_HTTP_TIMEOUT_MS = "invalid";
    process.env.SHUTDOWN_ATS_GRACE_TIMEOUT_MS = "100";
    process.env.SHUTDOWN_ATS_ABORT_TIMEOUT_MS = "999999";
    process.env.SHUTDOWN_DB_TIMEOUT_MS = "7000";
    const validated = getShutdownTimeouts();

    // Restore env
    for (const [envKey, val] of [
      ["SHUTDOWN_HTTP_TIMEOUT_MS", prevEnv.http],
      ["SHUTDOWN_ATS_GRACE_TIMEOUT_MS", prevEnv.grace],
      ["SHUTDOWN_ATS_ABORT_TIMEOUT_MS", prevEnv.abort],
      ["SHUTDOWN_DB_TIMEOUT_MS", prevEnv.db],
    ]) {
      if (val === undefined) delete process.env[envKey];
      else process.env[envKey] = val;
    }

    record(
      DEFAULT_SHUTDOWN_TIMEOUTS.httpTimeoutMs === 4000 &&
        DEFAULT_SHUTDOWN_TIMEOUTS.atsGraceTimeoutMs === 8000 &&
        DEFAULT_SHUTDOWN_TIMEOUTS.atsAbortTimeoutMs === 6000 &&
        DEFAULT_SHUTDOWN_TIMEOUTS.dbTimeoutMs === 5000 &&
        defaults.httpTimeoutMs === 4000 &&
        validated.httpTimeoutMs === 4000 &&
        validated.atsGraceTimeoutMs === 8000 &&
        validated.atsAbortTimeoutMs === 6000 &&
        validated.dbTimeoutMs === 7000,
      "1. Shutdown env defaults and validation bounds verified",
    );

    // ── 2. Database connection failure prevents HTTP server startup ───────────
    console.log("\n--- 2. Startup DB Gating ---");
    let listenCalledOnDbFail = false;
    const fakeApp = {
      locals: {},
      listen() {
        listenCalledOnDbFail = true;
      },
    };
    let startupErr = null;
    try {
      await startServer({
        app: fakeApp,
        port: 0,
        connectToDB: async () => {
          throw new Error("Simulated MongoDB connection failure");
        },
        registerSignals: false,
      });
    } catch (err) {
      startupErr = err;
    }
    record(
      startupErr?.message?.includes("MongoDB connection failure") &&
        listenCalledOnDbFail === false,
      "2. Database connection failure aborts startup before app.listen()",
    );

    // ── 3. Controller 503 during shutdown & background report safety ──────────
    console.log("\n--- 3. Controller Shutdown Responses ---");
    dbStore.clear();
    resetAtsQueueForTesting();
    beginAtsShutdown();
    seedReport("ctrl_dl_1", "not_started");
    seedReport("ctrl_retry_1", "failed");

    const dlRes = createMockRes();
    await interviewController.generateResumePdfController(
      { params: { interviewReportId: "ctrl_dl_1" }, user: { id: "user_1" } },
      dlRes,
    );
    const retryRes = createMockRes();
    await interviewController.retryAtsResumeController(
      { params: { interviewId: "ctrl_retry_1" }, user: { id: "user_1" } },
      retryRes,
    );

    record(
      dlRes.statusCode === 503 &&
        dlRes.body?.status === "failed" &&
        retryRes.statusCode === 503 &&
        retryRes.body?.status === "failed",
      "3. Download and retry controllers return HTTP 503 during shutdown",
    );

    // ── 4. Health endpoint 503 during shutdown + live HTTP server drain ───────
    console.log("\n--- 4. Health Endpoint & Live HTTP / ATS / DB Ordering ---");
    dbStore.clear();
    resetAtsQueueForTesting();
    configureAtsQueueForTesting({ maxConcurrency: 1, maxQueue: 5 });
    shutdownTimeline.length = 0;

    // Seed active + queued ATS jobs and block DB failure update briefly to prove DB closes AFTER it
    const activeDeferred = createDeferred();
    const activeAbortedDeferred = createDeferred();
    setResumeGeneratorForTesting(async ({ title, signal }) => {
      if (title === "Role live_active") {
        signal?.addEventListener("abort", () => {
          shutdownTimeline.push("ats:active:aborted");
          activeAbortedDeferred.resolve();
        });
        return await activeDeferred.promise;
      }
      return validPdfBuffer;
    });

    seedReport("live_active");
    seedReport("live_queued");
    await triggerAtsResumeGeneration("live_active");
    await triggerAtsResumeGeneration("live_queued");
    await flushAsync();

    // Start real HTTP server using test app + fake signal emitter
    const mockProc = new EventEmitter();
    let dbCloseCount = 0;
    let shutdownResultFromSignal = null;
    const signalDoneDeferred = createDeferred();

    // Stub mongoose.connection.readyState safely for health check verification
    origReadyStateDescriptor = Object.getOwnPropertyDescriptor(
      mongoose.connection,
      "readyState",
    );
    Object.defineProperty(mongoose.connection, "readyState", {
      configurable: true,
      get: () => 1,
    });
    patchedReadyState = true;

    started = await startServer({
      app,
      port: 0,
      connectToDB: async () => {},
      closeDb: async () => {
        dbCloseCount++;
        shutdownTimeline.push("db:closed");
      },
      timeouts: {
        httpTimeoutMs: 400,
        atsGraceTimeoutMs: 50,
        atsAbortTimeoutMs: 300,
        dbTimeoutMs: 400,
      },
      registerSignals: true,
      processObj: mockProc,
      onShutdownComplete: (res) => {
        shutdownResultFromSignal = res;
        signalDoneDeferred.resolve();
      },
    });

    const port = started.server.address().port;
    const preHealth = await fetch(`http://127.0.0.1:${port}/api/health`);
    const preJson = await preHealth.json();

    // Open an idle keep-alive socket so we also verify closeIdleConnections prevents stalling
    idleAgent = new http.Agent({ keepAlive: true });
    await new Promise((resolve, reject) => {
      const req = http.get(
        { hostname: "127.0.0.1", port, path: "/api/health", agent: idleAgent },
        (res) => {
          res.resume();
          res.on("end", resolve);
        },
      );
      req.on("error", reject);
    });

    // Delay queued/abort DB update briefly to prove DB closes strictly AFTER final ATS update
    blockDbUpdateDeferred = createDeferred();
    setTimeout(() => blockDbUpdateDeferred.resolve(), 30);

    // Emit duplicate signals: SIGTERM then SIGINT
    mockProc.emit("SIGTERM");
    mockProc.emit("SIGINT");

    // Immediately verify app/ATS marked shutting down
    const healthDuringShutdown = app.locals.isShuttingDown === true;

    // Wait deterministically until grace timeout expires and active job receives AbortSignal,
    // then resolve late with valid PDF (must NOT overwrite shutdown 'failed')
    await activeAbortedDeferred.promise;
    activeDeferred.resolve(validPdfBuffer);

    await signalDoneDeferred.promise;
    idleAgent.destroy();
    started.detachSignals();

    // Verify new connections are refused after HTTP server closed
    let postCloseRefused = false;
    try {
      await fetch(`http://127.0.0.1:${port}/api/health`);
    } catch {
      postCloseRefused = true;
    }

    const dbCloseIndex = shutdownTimeline.indexOf("db:closed");
    const lastDbUpdateIndex = Math.max(
      shutdownTimeline.lastIndexOf("db:update:live_queued:failed"),
      shutdownTimeline.lastIndexOf("db:update:live_active:failed"),
    );

    record(
      preHealth.status === 200 &&
        preJson.status === "ok" &&
        healthDuringShutdown === true &&
        postCloseRefused === true,
      "4. Health flips to shutting_down on shutdown and HTTP server stops accepting connections",
    );
    record(
      dbCloseCount === 1 &&
        shutdownResultFromSignal?.hadErrors === false &&
        lastDbUpdateIndex !== -1 &&
        dbCloseIndex > lastDbUpdateIndex &&
        dbStore.get("live_queued").atsResume.status === "failed" &&
        dbStore.get("live_active").atsResume.status === "failed",
      "5. Repeated signals run teardown once and close DB strictly after ATS status updates",
    );

    // Explicitly verify /api/health returns HTTP 503 JSON when shuttingDown flag is true
    app.locals.isShuttingDown = true;
    healthServer = http.createServer(app);
    await new Promise((resolve) => healthServer.listen(0, "127.0.0.1", resolve));
    const hPort = healthServer.address().port;
    const sdHealthRes = await fetch(`http://127.0.0.1:${hPort}/api/health`);
    const sdHealthJson = await sdHealthRes.json();
    healthServer.closeAllConnections?.();
    await new Promise((resolve) => healthServer.close(resolve));
    healthServer = null;
    app.locals.isShuttingDown = false;

    record(
      sdHealthRes.status === 503 && sdHealthJson.status === "shutting_down",
      "6. GET /api/health returns HTTP 503 shutting_down when shutdown starts",
    );

    // ── 5. Failure isolation across shutdown stages & hung HTTP force-close ──
    console.log("\n--- 5. Stage Failure Isolation & Hung HTTP Force-Close ---");
    resetAtsQueueForTesting();
    let dbClosedDespiteFailures = false;
    let forcedAllClosed = false;
    const hungServer = {
      listening: true,
      close() {
        throw new Error("Simulated HTTP server close failure");
      },
      closeIdleConnections() {},
      closeAllConnections() {
        forcedAllClosed = true;
      },
    };
    const isolatedShutdown = createShutdownHandler({
      server: hungServer,
      app: { locals: {} },
      beginAtsShutdown: () => {},
      shutdownAtsQueue: async () => {
        throw new Error("Simulated ATS shutdown failure");
      },
      closeDb: async () => {
        dbClosedDespiteFailures = true;
      },
      timeouts: {
        httpTimeoutMs: 50,
        atsGraceTimeoutMs: 50,
        atsAbortTimeoutMs: 50,
        dbTimeoutMs: 50,
      },
    });
    const isolatedRes = await isolatedShutdown("SIGTERM");

    // Also test hung HTTP server timeout triggering closeAllConnections
    const silentHungServer = {
      listening: true,
      close() {},
      closeIdleConnections() {},
      closeAllConnections() {
        forcedAllClosed = true;
      },
    };
    const forceCloseShutdown = createShutdownHandler({
      server: silentHungServer,
      app: { locals: {} },
      beginAtsShutdown: () => {},
      shutdownAtsQueue: async () => ({ skipped: true }),
      closeDb: async () => {},
      timeouts: {
        httpTimeoutMs: 40,
        atsGraceTimeoutMs: 40,
        atsAbortTimeoutMs: 40,
        dbTimeoutMs: 40,
      },
    });
    const forceCloseRes = await forceCloseShutdown("SIGTERM");

    record(
      isolatedRes.hadErrors === true &&
        isolatedRes.errors.length === 2 &&
        dbClosedDespiteFailures === true &&
        forceCloseRes.httpResult?.forcedClose === true &&
        forcedAllClosed === true &&
        unhandledRejections.length === 0,
      "7. Stage errors never skip DB teardown, and hung HTTP connections force-close after timeout",
    );
  } catch (err) {
    console.error("Unexpected test error:", err);
    record(false, "Global Test Execution", err.message);
  } finally {
    app.locals.isShuttingDown = false;
    if (patchedReadyState) {
      if (origReadyStateDescriptor) {
        Object.defineProperty(mongoose.connection, "readyState", origReadyStateDescriptor);
      } else {
        delete mongoose.connection.readyState;
      }
    }
    idleAgent?.destroy();
    started?.detachSignals?.();
    if (started?.server?.listening) {
      started.server.closeAllConnections?.();
      await new Promise((resolve) => started.server.close(resolve));
    }
    if (healthServer?.listening) {
      healthServer.closeAllConnections?.();
      await new Promise((resolve) => healthServer.close(resolve));
    }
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

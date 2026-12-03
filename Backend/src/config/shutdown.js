const {
  parseBoundedIntEnv,
  beginAtsShutdown: defaultBeginAtsShutdown,
  shutdownAtsQueue: defaultShutdownAtsQueue,
} = require("../services/atsResume.service");

const DEFAULT_SHUTDOWN_TIMEOUTS = Object.freeze({
  httpTimeoutMs: 4000,
  atsGraceTimeoutMs: 8000,
  atsAbortTimeoutMs: 6000,
  dbTimeoutMs: 5000,
});

const SHUTDOWN_TIMEOUT_BOUNDS = Object.freeze({
  httpTimeoutMs: { env: "SHUTDOWN_HTTP_TIMEOUT_MS", min: 500, max: 30000 },
  atsGraceTimeoutMs: { env: "SHUTDOWN_ATS_GRACE_TIMEOUT_MS", min: 500, max: 60000 },
  atsAbortTimeoutMs: { env: "SHUTDOWN_ATS_ABORT_TIMEOUT_MS", min: 500, max: 20000 },
  dbTimeoutMs: { env: "SHUTDOWN_DB_TIMEOUT_MS", min: 500, max: 15000 },
});

function getShutdownTimeouts(overrides = {}) {
  const envDefaults = {
    httpTimeoutMs: parseBoundedIntEnv(
      SHUTDOWN_TIMEOUT_BOUNDS.httpTimeoutMs.env,
      process.env.SHUTDOWN_HTTP_TIMEOUT_MS,
      DEFAULT_SHUTDOWN_TIMEOUTS.httpTimeoutMs,
      SHUTDOWN_TIMEOUT_BOUNDS.httpTimeoutMs,
    ),
    atsGraceTimeoutMs: parseBoundedIntEnv(
      SHUTDOWN_TIMEOUT_BOUNDS.atsGraceTimeoutMs.env,
      process.env.SHUTDOWN_ATS_GRACE_TIMEOUT_MS,
      DEFAULT_SHUTDOWN_TIMEOUTS.atsGraceTimeoutMs,
      SHUTDOWN_TIMEOUT_BOUNDS.atsGraceTimeoutMs,
    ),
    atsAbortTimeoutMs: parseBoundedIntEnv(
      SHUTDOWN_TIMEOUT_BOUNDS.atsAbortTimeoutMs.env,
      process.env.SHUTDOWN_ATS_ABORT_TIMEOUT_MS,
      DEFAULT_SHUTDOWN_TIMEOUTS.atsAbortTimeoutMs,
      SHUTDOWN_TIMEOUT_BOUNDS.atsAbortTimeoutMs,
    ),
    dbTimeoutMs: parseBoundedIntEnv(
      SHUTDOWN_TIMEOUT_BOUNDS.dbTimeoutMs.env,
      process.env.SHUTDOWN_DB_TIMEOUT_MS,
      DEFAULT_SHUTDOWN_TIMEOUTS.dbTimeoutMs,
      SHUTDOWN_TIMEOUT_BOUNDS.dbTimeoutMs,
    ),
  };

  if (!overrides || typeof overrides !== "object") {
    return envDefaults;
  }

  return {
    httpTimeoutMs:
      typeof overrides.httpTimeoutMs === "number" && overrides.httpTimeoutMs > 0
        ? Math.round(overrides.httpTimeoutMs)
        : envDefaults.httpTimeoutMs,
    atsGraceTimeoutMs:
      typeof overrides.atsGraceTimeoutMs === "number" && overrides.atsGraceTimeoutMs > 0
        ? Math.round(overrides.atsGraceTimeoutMs)
        : envDefaults.atsGraceTimeoutMs,
    atsAbortTimeoutMs:
      typeof overrides.atsAbortTimeoutMs === "number" && overrides.atsAbortTimeoutMs > 0
        ? Math.round(overrides.atsAbortTimeoutMs)
        : envDefaults.atsAbortTimeoutMs,
    dbTimeoutMs:
      typeof overrides.dbTimeoutMs === "number" && overrides.dbTimeoutMs > 0
        ? Math.round(overrides.dbTimeoutMs)
        : envDefaults.dbTimeoutMs,
  };
}

async function closeHttpServerBounded(server, timeoutMs) {
  if (!server) {
    return { closed: true, forcedClose: false, skipped: true };
  }

  if (server.listening === false) {
    return { closed: true, forcedClose: false, skipped: true };
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      resolve(result);
    };

    timer = setTimeout(() => {
      console.warn(
        `[Shutdown] HTTP server did not drain within ${timeoutMs}ms; forcing remaining connections closed.`,
      );
      try {
        server.closeAllConnections?.();
      } catch {
        // ignore closeAllConnections errors
      }
      finish({ closed: false, forcedClose: true, skipped: false });
    }, timeoutMs);

    try {
      server.close((err) => {
        if (err) {
          console.error("[Shutdown] Error closing HTTP server:", err?.message || err);
          finish({
            closed: false,
            forcedClose: false,
            skipped: false,
            error: err,
          });
          return;
        }
        finish({ closed: true, forcedClose: false, skipped: false });
      });

      // Immediately close idle keep-alive sockets so server.close() does not stall on idle clients
      server.closeIdleConnections?.();
    } catch (syncErr) {
      console.error("[Shutdown] Synchronous error calling server.close():", syncErr?.message || syncErr);
      finish({
        closed: false,
        forcedClose: false,
        skipped: false,
        error: syncErr,
      });
    }
  });
}

async function closeDatabaseBounded(closeDbFn, timeoutMs) {
  if (typeof closeDbFn !== "function") {
    return { closed: true, skipped: true };
  }

  let timer = null;
  let timedOut = false;

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Database close timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    await Promise.race([Promise.resolve().then(() => closeDbFn()), timeoutPromise]);
    return { closed: true, timedOut: false };
  } catch (err) {
    console.error("[Shutdown] Error closing database connection:", err?.message || err);
    return { closed: false, timedOut, error: err };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Creates an idempotent graceful shutdown coordinator.
 * Ordering guarantees:
 * 1. Synchronously mark app & ATS queue as shutting down (health -> 503, new ATS jobs rejected).
 * 2. Begin bounded HTTP server close (draining active requests & closing idle sockets) AND
 *    run ATS queue shutdown (cancel queued jobs -> wait grace -> abort active + Chromium cleanup -> fail remaining)
 *    concurrently so both share the container shutdown window without skipping work.
 * 3. Wait until BOTH HTTP draining and ATS shutdown/DB failure writes finish before closing MongoDB.
 * 4. Close MongoDB within bounded dbTimeoutMs regardless of earlier stage errors.
 */
function createShutdownHandler({
  server,
  app,
  beginAtsShutdown = defaultBeginAtsShutdown,
  shutdownAtsQueue = defaultShutdownAtsQueue,
  closeDb,
  timeouts,
} = {}) {
  const effectiveTimeouts = getShutdownTimeouts(timeouts);
  let shutdownPromise = null;

  return function shutdown(signal = "SIGTERM") {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    // 1. Synchronous shutdown flags before awaiting any I/O
    if (app && app.locals) {
      app.locals.isShuttingDown = true;
    }
    if (typeof beginAtsShutdown === "function") {
      try {
        beginAtsShutdown();
      } catch (err) {
        console.error("[Shutdown] Error in beginAtsShutdown:", err?.message || err);
      }
    }

    console.info(`[Shutdown] Initiating graceful shutdown (${signal})...`);

    shutdownPromise = (async () => {
      const errors = [];
      let httpResult = null;
      let atsResult = null;
      let dbResult = null;

      // 2. Start bounded HTTP draining and ATS shutdown concurrently; await both before DB close
      const httpDrainPromise = closeHttpServerBounded(
        server,
        effectiveTimeouts.httpTimeoutMs,
      ).then((res) => {
        if (res?.error) {
          errors.push({ stage: "http", error: res.error });
        }
        return res;
      });

      const atsDrainPromise =
        typeof shutdownAtsQueue === "function"
          ? Promise.resolve()
              .then(() =>
                shutdownAtsQueue({
                  graceTimeoutMs: effectiveTimeouts.atsGraceTimeoutMs,
                  abortTimeoutMs: effectiveTimeouts.atsAbortTimeoutMs,
                }),
              )
              .catch((err) => {
                console.error("[Shutdown] Error during ATS queue shutdown:", err?.message || err);
                errors.push({ stage: "ats", error: err });
                return { error: err };
              })
          : Promise.resolve({ skipped: true });

      const [httpSettled, atsSettled] = await Promise.allSettled([
        httpDrainPromise,
        atsDrainPromise,
      ]);

      httpResult =
        httpSettled.status === "fulfilled"
          ? httpSettled.value
          : { closed: false, error: httpSettled.reason };
      atsResult =
        atsSettled.status === "fulfilled"
          ? atsSettled.value
          : { error: atsSettled.reason };

      // 3. Close MongoDB only after HTTP handlers and ATS status updates have settled/timed out
      dbResult = await closeDatabaseBounded(closeDb, effectiveTimeouts.dbTimeoutMs);
      if (dbResult?.error) {
        errors.push({ stage: "database", error: dbResult.error });
      }

      const hadErrors = errors.length > 0;
      console.info(
        `[Shutdown] Complete (signal=${signal}, hadErrors=${hadErrors}).`,
      );

      return {
        signal,
        hadErrors,
        errors,
        httpResult,
        atsResult,
        dbResult,
      };
    })();

    return shutdownPromise;
  };
}

function listenHttpServer(app, port) {
  return new Promise((resolve, reject) => {
    let server;
    const onError = (err) => {
      reject(err);
    };
    try {
      server = app.listen(port, () => {
        server.removeListener("error", onError);
        console.log(`Server is running on port ${port}`);
        resolve(server);
      });
      server.once("error", onError);
    } catch (err) {
      reject(err);
    }
  });
}

async function startServer({
  app,
  port = process.env.PORT || 3000,
  connectToDB,
  closeDb,
  beginAtsShutdown = defaultBeginAtsShutdown,
  shutdownAtsQueue = defaultShutdownAtsQueue,
  timeouts,
  registerSignals = true,
  processObj = process,
  onShutdownComplete,
} = {}) {
  if (typeof connectToDB === "function") {
    await connectToDB();
  }

  if (app && app.locals) {
    app.locals.isShuttingDown = false;
  }

  const server = await listenHttpServer(app, port);
  const shutdown = createShutdownHandler({
    server,
    app,
    beginAtsShutdown,
    shutdownAtsQueue,
    closeDb,
    timeouts,
  });

  let detachSignals = () => {};
  if (registerSignals && processObj && typeof processObj.on === "function") {
    const onSigterm = async () => {
      const result = await shutdown("SIGTERM");
      if (typeof onShutdownComplete === "function") {
        onShutdownComplete(result);
      }
    };
    const onSigint = async () => {
      const result = await shutdown("SIGINT");
      if (typeof onShutdownComplete === "function") {
        onShutdownComplete(result);
      }
    };
    processObj.on("SIGTERM", onSigterm);
    processObj.on("SIGINT", onSigint);
    detachSignals = () => {
      if (typeof processObj.off === "function") {
        processObj.off("SIGTERM", onSigterm);
        processObj.off("SIGINT", onSigint);
      } else if (typeof processObj.removeListener === "function") {
        processObj.removeListener("SIGTERM", onSigterm);
        processObj.removeListener("SIGINT", onSigint);
      }
    };
  }

  return {
    server,
    shutdown,
    detachSignals,
  };
}

module.exports = {
  DEFAULT_SHUTDOWN_TIMEOUTS,
  SHUTDOWN_TIMEOUT_BOUNDS,
  getShutdownTimeouts,
  closeHttpServerBounded,
  closeDatabaseBounded,
  createShutdownHandler,
  startServer,
};

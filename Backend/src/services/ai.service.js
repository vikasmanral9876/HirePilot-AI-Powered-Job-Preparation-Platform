const { GoogleGenAI } = require("@google/genai");
const puppeteer = require("puppeteer");
const { prepareAtsResumeHtml } = require("./resumeTemplate.service");

const dns = require("dns");
if (typeof dns.setDefaultResultOrder === "function") {
  dns.setDefaultResultOrder("ipv4first");
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY || process.env.GOOGLE_GENAI_API_KEY,
});

const GEMINI_PRIMARY_MODEL = "gemini-3.8-flash";
const GEMINI_MODEL =
  process.env.GEMINI_MODEL && process.env.GEMINI_MODEL !== "gemini-2.5-flash"
    ? process.env.GEMINI_MODEL
    : GEMINI_PRIMARY_MODEL;

const FALLBACK_MODELS = ["gemini-3.7-flash", "gemini-3.5-flash"];

const MIN_PDF_BYTE_LENGTH = 1000;
const PDF_SIGNATURE = Buffer.from("%PDF-", "ascii");

/**
 * Puppeteer timeout configuration (all in milliseconds).
 * - launchTimeoutMs: waiting for Chromium startup and initial page target
 * - pageCreateTimeoutMs: browser.newPage() execution
 * - htmlLoadTimeoutMs: page.setContent() DOM loading
 * - pdfRenderTimeoutMs: page.pdf() printing and font wait
 * - overallTimeoutMs: single end-to-end deadline spanning launch -> PDF validation
 * - protocolTimeoutMs: CDP protocol call timeout (distinct from overallTimeoutMs)
 * - cleanupTimeoutMs: single combined deadline covering page.close, browser.close, and child kill
 */
const DEFAULT_PUPPETEER_TIMEOUTS = Object.freeze({
  launchTimeoutMs: 15000,
  pageCreateTimeoutMs: 10000,
  htmlLoadTimeoutMs: 15000,
  pdfRenderTimeoutMs: 20000,
  overallTimeoutMs: 45000,
  protocolTimeoutMs: 30000,
  cleanupTimeoutMs: 5000,
});

const PUPPETEER_TIMEOUT_BOUNDS = Object.freeze({
  launchTimeoutMs: { env: "PDF_BROWSER_LAUNCH_TIMEOUT_MS", min: 1000, max: 60000 },
  pageCreateTimeoutMs: { env: "PDF_PAGE_CREATE_TIMEOUT_MS", min: 1000, max: 30000 },
  htmlLoadTimeoutMs: { env: "PDF_HTML_LOAD_TIMEOUT_MS", min: 1000, max: 60000 },
  pdfRenderTimeoutMs: { env: "PDF_RENDER_TIMEOUT_MS", min: 1000, max: 60000 },
  overallTimeoutMs: { env: "PDF_TOTAL_TIMEOUT_MS", min: 2000, max: 120000 },
  protocolTimeoutMs: { env: "PDF_PROTOCOL_TIMEOUT_MS", min: 5000, max: 180000 },
  cleanupTimeoutMs: { env: "PDF_CLEANUP_TIMEOUT_MS", min: 500, max: 15000 },
});

function parseBoundedTimeoutEnv(name, rawValue, defaultValue, { min, max }) {
  if (rawValue === undefined || rawValue === null || String(rawValue).trim() === "") {
    return defaultValue;
  }
  const trimmed = String(rawValue).trim();
  if (!/^-?\d+$/.test(trimmed)) {
    console.warn(`[Puppeteer] Invalid ${name}="${trimmed}". Using default ${defaultValue}ms.`);
    return defaultValue;
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    console.warn(
      `[Puppeteer] Out-of-range ${name}=${parsed} (allowed ${min}..${max}ms). Using default ${defaultValue}ms.`,
    );
    return defaultValue;
  }
  return parsed;
}

function getEnvPuppeteerTimeouts() {
  return {
    launchTimeoutMs: parseBoundedTimeoutEnv(
      PUPPETEER_TIMEOUT_BOUNDS.launchTimeoutMs.env,
      process.env.PDF_BROWSER_LAUNCH_TIMEOUT_MS,
      DEFAULT_PUPPETEER_TIMEOUTS.launchTimeoutMs,
      PUPPETEER_TIMEOUT_BOUNDS.launchTimeoutMs,
    ),
    pageCreateTimeoutMs: parseBoundedTimeoutEnv(
      PUPPETEER_TIMEOUT_BOUNDS.pageCreateTimeoutMs.env,
      process.env.PDF_PAGE_CREATE_TIMEOUT_MS,
      DEFAULT_PUPPETEER_TIMEOUTS.pageCreateTimeoutMs,
      PUPPETEER_TIMEOUT_BOUNDS.pageCreateTimeoutMs,
    ),
    htmlLoadTimeoutMs: parseBoundedTimeoutEnv(
      PUPPETEER_TIMEOUT_BOUNDS.htmlLoadTimeoutMs.env,
      process.env.PDF_HTML_LOAD_TIMEOUT_MS,
      DEFAULT_PUPPETEER_TIMEOUTS.htmlLoadTimeoutMs,
      PUPPETEER_TIMEOUT_BOUNDS.htmlLoadTimeoutMs,
    ),
    pdfRenderTimeoutMs: parseBoundedTimeoutEnv(
      PUPPETEER_TIMEOUT_BOUNDS.pdfRenderTimeoutMs.env,
      process.env.PDF_RENDER_TIMEOUT_MS,
      DEFAULT_PUPPETEER_TIMEOUTS.pdfRenderTimeoutMs,
      PUPPETEER_TIMEOUT_BOUNDS.pdfRenderTimeoutMs,
    ),
    overallTimeoutMs: parseBoundedTimeoutEnv(
      PUPPETEER_TIMEOUT_BOUNDS.overallTimeoutMs.env,
      process.env.PDF_TOTAL_TIMEOUT_MS,
      DEFAULT_PUPPETEER_TIMEOUTS.overallTimeoutMs,
      PUPPETEER_TIMEOUT_BOUNDS.overallTimeoutMs,
    ),
    protocolTimeoutMs: parseBoundedTimeoutEnv(
      PUPPETEER_TIMEOUT_BOUNDS.protocolTimeoutMs.env,
      process.env.PDF_PROTOCOL_TIMEOUT_MS,
      DEFAULT_PUPPETEER_TIMEOUTS.protocolTimeoutMs,
      PUPPETEER_TIMEOUT_BOUNDS.protocolTimeoutMs,
    ),
    cleanupTimeoutMs: parseBoundedTimeoutEnv(
      PUPPETEER_TIMEOUT_BOUNDS.cleanupTimeoutMs.env,
      process.env.PDF_CLEANUP_TIMEOUT_MS,
      DEFAULT_PUPPETEER_TIMEOUTS.cleanupTimeoutMs,
      PUPPETEER_TIMEOUT_BOUNDS.cleanupTimeoutMs,
    ),
  };
}

let testAiClient = null;
let testPuppeteerLauncher = null;
let testPuppeteerTimeouts = null;

/**
 * Allows automated tests to inject a mock AI client without making real external API calls.
 */
function setAiClientForTesting(client) {
  testAiClient = client;
}

/**
 * Allows automated tests to inject a mock puppeteer.launch function.
 */
function setPuppeteerLauncherForTesting(launcherFn) {
  testPuppeteerLauncher = typeof launcherFn === "function" ? launcherFn : null;
}

/**
 * Allows automated tests to configure compact timeout values without weakening production env bounds.
 */
function configurePuppeteerTimeoutsForTesting(overrides) {
  if (!overrides || typeof overrides !== "object") {
    testPuppeteerTimeouts = null;
    return;
  }
  const base = getEnvPuppeteerTimeouts();
  const next = { ...base };
  for (const key of Object.keys(DEFAULT_PUPPETEER_TIMEOUTS)) {
    if (typeof overrides[key] === "number" && Number.isFinite(overrides[key]) && overrides[key] > 0) {
      next[key] = Math.round(overrides[key]);
    }
  }
  testPuppeteerTimeouts = next;
}

function resetPuppeteerTestingHooks() {
  testPuppeteerLauncher = null;
  testPuppeteerTimeouts = null;
}

function getEffectivePuppeteerTimeouts() {
  return testPuppeteerTimeouts ? { ...testPuppeteerTimeouts } : getEnvPuppeteerTimeouts();
}

/**
 * Extracts retry delay in milliseconds from Gemini API error responses or headers.
 * Looks for:
 * 1. google.rpc.RetryInfo in errorDetails/details (e.g. retryDelay: "27s" or { seconds: 27 })
 * 2. Retry-After HTTP header
 * 3. Text patterns in error messages (e.g. 'retryDelay: 27s', 'retry in 27s')
 */
function extractRetryDelayMs(err) {
  try {
    const details = err?.errorDetails || err?.details || [];
    if (Array.isArray(details)) {
      for (const d of details) {
        if (d && (d["@type"]?.includes("RetryInfo") || d.retryDelay)) {
          if (typeof d.retryDelay === "string") {
            const match = d.retryDelay.match(/(\d+(?:\.\d+)?)/);
            if (match) {
              return Math.round(parseFloat(match[1]) * 1000);
            }
          } else if (typeof d.retryDelay === "object" && d.retryDelay !== null) {
            const sec = Number(d.retryDelay.seconds || 0);
            const nanos = Number(d.retryDelay.nanos || 0);
            return Math.round(sec * 1000 + nanos / 1e6);
          }
        }
      }
    }

    const retryAfter =
      err?.headers?.["retry-after"] ||
      (typeof err?.response?.headers?.get === "function" &&
        err.response.headers.get("retry-after"));
    if (retryAfter) {
      const parsedSec = parseFloat(retryAfter);
      if (!isNaN(parsedSec) && parsedSec > 0) {
        return Math.round(parsedSec * 1000);
      }
    }

    const errStr = typeof err?.message === "string" ? err.message : String(err || "");
    const match =
      errStr.match(/retrydelay["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)\s*s?/i) ||
      errStr.match(/retry\s+in\s+["']?(\d+(?:\.\d+)?)\s*s/i) ||
      errStr.match(/retry\s+after\s+["']?(\d+(?:\.\d+)?)\s*s/i);

    if (match && match[1]) {
      const sec = parseFloat(match[1]);
      if (!isNaN(sec) && sec > 0) {
        return Math.round(sec * 1000);
      }
    }
  } catch (e) {
    // ignore parse error
  }
  return null;
}

/**
 * Determines whether a Gemini 429 error represents daily/free-tier project quota exhaustion
 * where switching models or repeated retries would be futile and wasteful.
 */
function isDailyOrProjectQuotaExhausted(err) {
  const errStr = (
    (err?.message || "") +
    " " +
    JSON.stringify(err?.errorDetails || err?.details || "")
  ).toLowerCase();

  const is429OrExhausted =
    err?.status === 429 ||
    err?.statusCode === 429 ||
    errStr.includes("resource_exhausted") ||
    errStr.includes("quota exceeded") ||
    errStr.includes("429");

  if (!is429OrExhausted) return false;

  return (
    errStr.includes("generaterequestsperday") ||
    errStr.includes("generaterequestsperdaypermodel-freetier") ||
    errStr.includes("free_tier") ||
    errStr.includes("freetier") ||
    errStr.includes("perday") ||
    errStr.includes("per_day") ||
    errStr.includes("daily") ||
    errStr.includes("requests per day")
  );
}

/**
 * Checks if the error is an authentication / API key failure.
 */
function isAuthError(err) {
  const status = err?.status || err?.statusCode || (err?.response && err?.response?.status);
  if (status === 401 || status === 403) return true;

  const errStr = (
    (err?.message || "") +
    " " +
    JSON.stringify(err?.errorDetails || err?.details || "")
  ).toLowerCase();

  return (
    errStr.includes("api_key_invalid") ||
    errStr.includes("api key not valid") ||
    errStr.includes("permission_denied") ||
    errStr.includes("unauthenticated") ||
    errStr.includes("invalid api key")
  );
}

/**
 * Checks if the model is unavailable or not found (404), where fallback to the next
 * candidate model is appropriate.
 */
function isModelUnavailable(err) {
  const status = err?.status || err?.statusCode || (err?.response && err?.response?.status);
  if (status === 404) return true;

  const errStr = (err?.message || "").toLowerCase();
  return (
    errStr.includes("is not found for api version") ||
    errStr.includes("is not supported for this api version") ||
    errStr.includes("model not found") ||
    (errStr.includes("models/") && errStr.includes("not found")) ||
    errStr.includes("is not supported") ||
    errStr.includes("no longer available")
  );
}

/**
 * Checks if the error is a client-side 4xx error (other than 404 and 429).
 */
function isClientError(err) {
  const status = err?.status || err?.statusCode || (err?.response && err?.response?.status);
  if (status && status >= 400 && status < 500 && status !== 404 && status !== 429) {
    return true;
  }
  const errStr = (err?.message || "").toLowerCase();
  return errStr.includes("invalid_argument") || errStr.includes("bad request");
}

/**
 * Checks if the error is a temporary rate limit (e.g. RPM / capacity) rather than daily exhaustion.
 */
function isTemporaryRateLimit(err) {
  const status = err?.status || err?.statusCode || (err?.response && err?.response?.status);
  const errStr = (
    (err?.message || "") +
    " " +
    JSON.stringify(err?.errorDetails || err?.details || "")
  ).toLowerCase();

  return (
    status === 429 ||
    errStr.includes("resource_exhausted") ||
    errStr.includes("rate limit") ||
    errStr.includes("rate_limit") ||
    errStr.includes("too many requests")
  );
}

/**
 * Checks if the error is a transient server error or network timeout.
 */
function isTransientServerError(err) {
  const status = err?.status || err?.statusCode || (err?.response && err?.response?.status);
  if (status === 503 || status === 500 || status === 502 || status === 504) return true;

  const isTimeoutOrNetwork =
    err?.code === "ETIMEDOUT" ||
    err?.name === "ConnectTimeoutError" ||
    err?.code === "UND_ERR_CONNECT_TIMEOUT" ||
    err?.message?.includes("timed out") ||
    err?.message?.includes("fetch failed") ||
    err?.message?.includes("Connect Timeout Error");

  const errStr = (err?.message || "").toLowerCase();
  return (
    isTimeoutOrNetwork ||
    errStr.includes("high demand") ||
    errStr.includes("overloaded") ||
    errStr.includes("service unavailable") ||
    errStr.includes("temporarily unavailable")
  );
}

/**
 * Classifies a Gemini API error into clean categorization for structured handling.
 */
function classifyGeminiError(err) {
  if (isDailyOrProjectQuotaExhausted(err)) {
    return {
      type: "DAILY_QUOTA_EXHAUSTED",
      retryable: false,
      allowModelFallback: false,
      userMessage: "AI service quota temporarily exhausted. Please try again later.",
    };
  }
  if (isAuthError(err)) {
    return {
      type: "AUTH_ERROR",
      retryable: false,
      allowModelFallback: false,
      userMessage: "AI service authentication error. Please contact support.",
    };
  }
  if (isClientError(err)) {
    return {
      type: "CLIENT_ERROR",
      retryable: false,
      allowModelFallback: false,
      userMessage: "Invalid request sent to AI service.",
    };
  }
  if (isModelUnavailable(err)) {
    return {
      type: "MODEL_UNAVAILABLE",
      retryable: false,
      allowModelFallback: true,
      userMessage: "AI service model temporarily unavailable.",
    };
  }
  if (isTemporaryRateLimit(err)) {
    return {
      type: "TEMPORARY_RATE_LIMIT",
      retryable: true,
      allowModelFallback: false,
      retryDelayMs: extractRetryDelayMs(err),
      userMessage: "AI service rate limit reached. Please try again in a few moments.",
    };
  }
  if (isTransientServerError(err)) {
    return {
      type: "TRANSIENT_SERVER_ERROR",
      retryable: true,
      allowModelFallback: true,
      userMessage: "AI service temporarily overloaded. Please try again shortly.",
    };
  }
  return {
    type: "UNKNOWN_ERROR",
    retryable: false,
    allowModelFallback: false,
    userMessage: "We're temporarily unable to generate your interview plan. Please try again later.",
  };
}

/**
 * Executes a Gemini API generateContent call with intelligent error classification:
 * - gemini-3.8-flash is primary model.
 * - gemini-2.5-flash is removed from normal fallback.
 * - 404 model unavailable -> tries next configured candidate model.
 * - Daily free-tier quota exhausted -> stops immediately without model cycling or retrying.
 * - Temporary 429 -> respects API retryDelay or bounded exponential backoff on current model.
 * - Authentication error -> stops immediately.
 */
function delayWithSignal(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(
      createPdfError("AI request aborted", {
        code: "PDF_ABORTED",
        stage: "abort",
        cause: signal.reason instanceof Error ? signal.reason : undefined,
      }),
    );
  }
  return new Promise((resolve, reject) => {
    let timer = null;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      reject(
        createPdfError("AI request aborted", {
          code: "PDF_ABORTED",
          stage: "abort",
          cause: signal?.reason instanceof Error ? signal.reason : undefined,
        }),
      );
    };
    timer = setTimeout(() => {
      if (signal) signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

async function generateGeminiContent(params) {
  const { signal, aiClient: paramAiClient, ...genParams } = params;
  const client = paramAiClient || testAiClient || ai;

  if (signal?.aborted) {
    throw createPdfError("AI request aborted", {
      code: "PDF_ABORTED",
      stage: "abort",
      cause: signal.reason instanceof Error ? signal.reason : undefined,
    });
  }

  const primaryModel = genParams.model || GEMINI_MODEL;
  const modelCandidates = [
    primaryModel,
    ...FALLBACK_MODELS,
  ].filter((m) => m && m !== "gemini-2.5-flash");

  const uniqueModels = [...new Set(modelCandidates)];

  let lastError;
  for (let i = 0; i < uniqueModels.length; i++) {
    const currentModel = uniqueModels[i];
    const maxRetries = 2; // Maximum 2 attempts per model for transient errors

    for (let retry = 0; retry < maxRetries; retry++) {
      if (signal?.aborted) {
        throw createPdfError("AI request aborted", {
          code: "PDF_ABORTED",
          stage: "abort",
          cause: signal.reason instanceof Error ? signal.reason : undefined,
        });
      }
      try {
        const attempt = client.models.generateContent({
          ...genParams,
          model: currentModel,
        });
        return await withTimeout(attempt, 25000, `Gemini Attempt (${currentModel})`, signal);
      } catch (err) {
        lastError = err;

        if (err?.code === "PDF_ABORTED" || signal?.aborted) {
          throw createPdfError("AI request aborted", {
            code: "PDF_ABORTED",
            stage: "abort",
            cause: err,
          });
        }

        // Log detailed backend error for debugging (never leak raw stack traces to user)
        console.error(
          `[Gemini] Error on model "${currentModel}" (attempt ${retry + 1}/${maxRetries}):`,
          err?.message || err
        );

        const classification = classifyGeminiError(err);

        // 1. Daily / Free-Tier Project Quota Exhaustion
        if (classification.type === "DAILY_QUOTA_EXHAUSTED") {
          console.error(
            `[Gemini] Daily/free-tier quota exhausted on model "${currentModel}". Stopping immediately without switching models.`
          );
          const quotaErr = new Error(classification.userMessage);
          quotaErr.status = 429;
          quotaErr.isQuotaExhausted = true;
          throw quotaErr;
        }

        // 2. Authentication / API-Key Error
        if (classification.type === "AUTH_ERROR") {
          console.error(
            `[Gemini] Authentication error on model "${currentModel}". Stopping immediately.`
          );
          const authErr = new Error(classification.userMessage);
          authErr.status = 401;
          authErr.isAuthError = true;
          throw authErr;
        }

        // 3. Other 4xx Client Errors (Bad Request, Invalid Argument, etc.)
        if (classification.type === "CLIENT_ERROR") {
          console.error(
            `[Gemini] Client error (${err?.status || 400}) on model "${currentModel}". Not switching models.`
          );
          throw err;
        }

        // 4. Model Unavailable (404 / not found / not supported)
        if (classification.type === "MODEL_UNAVAILABLE") {
          console.warn(
            `[Gemini] Model "${currentModel}" is unavailable (${err?.status || "404"}). Trying next configured model...`
          );
          break; // Stop retrying this model, proceed to the next candidate model
        }

        // 5. Temporary Rate Limit / RPM / Temporary capacity (NOT daily quota)
        if (classification.type === "TEMPORARY_RATE_LIMIT") {
          if (retry < maxRetries - 1) {
            const extractedDelay = classification.retryDelayMs || extractRetryDelayMs(err);
            // Use API-provided retryDelay or bounded exponential backoff (1s - 30s)
            const delayMs = extractedDelay
              ? Math.min(Math.max(extractedDelay, 1000), 30000)
              : Math.min(2000 * Math.pow(2, retry), 10000);

            console.warn(
              `[Gemini] Model "${currentModel}" temporary rate limit. Waiting ${Math.round(delayMs / 1000)}s before retry...`
            );
            await delayWithSignal(delayMs, signal);
            continue;
          } else {
            console.warn(
              `[Gemini] Model "${currentModel}" rate limit retries exhausted. Stopping without model switching.`
            );
            const rateLimitErr = new Error(classification.userMessage);
            rateLimitErr.status = 429;
            throw rateLimitErr;
          }
        }

        // 6. Transient Server Errors (503 / 500 / ETIMEDOUT / network)
        if (classification.type === "TRANSIENT_SERVER_ERROR") {
          if (retry < maxRetries - 1) {
            console.warn(
              `[Gemini] Model "${currentModel}" transient server error (${err?.status || err?.code || "timeout"}). Retrying in 2s...`
            );
            await delayWithSignal(2000, signal);
            continue;
          } else {
            console.warn(
              `[Gemini] Model "${currentModel}" persistent server error. Trying next candidate model...`
            );
            break; // Try next candidate model
          }
        }

        // 7. Unknown error: stop without blindly cycling models
        throw err;
      }
    }
  }

  // If all models in candidate list were attempted and unavailable
  console.error("[Gemini] All configured candidate models are unavailable.");
  const allModelsErr = new Error("All configured Gemini models are currently unavailable. Please try again later.");
  allModelsErr.status = 503;
  throw allModelsErr;
}

const interviewReportJsonSchema = {
  type: "object",
  properties: {
    title: {
      type: "string",
      description: "The job title / role for which the interview report is generated (e.g. Senior Software Engineer)",
    },
    matchScore: {
      type: "number",
      description: "A score between 0 and 100 indicating how well the candidate's profile matches the job description",
    },
    technicalQuestions: {
      type: "array",
      description: "Technical questions that can be asked in the interview along with their intention and model answers",
      items: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The technical question can be asked in the interview",
          },
          intention: {
            type: "string",
            description: "The intention of interviewer behind asking this question",
          },
          answer: {
            type: "string",
            description: "How to answer this question, what points to cover, what approach to take etc.",
          },
        },
        required: ["question", "intention", "answer"],
      },
    },
    behavioralQuestions: {
      type: "array",
      description: "Behavioral questions that can be asked in the interview along with their intention and model answers",
      items: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The behavioral question can be asked in the interview",
          },
          intention: {
            type: "string",
            description: "The intention of interviewer behind asking this question",
          },
          answer: {
            type: "string",
            description: "How to answer this question, what points to cover, what approach to take etc.",
          },
        },
        required: ["question", "intention", "answer"],
      },
    },
    skillGaps: {
      type: "array",
      description: "List of skill gaps in the candidate's profile along with their severity",
      items: {
        type: "object",
        properties: {
          skill: {
            type: "string",
            description: "The skill which the candidate is lacking",
          },
          severity: {
            type: "string",
            enum: ["low", "medium", "high"],
            description: "The severity of this skill gap",
          },
        },
        required: ["skill", "severity"],
      },
    },
    preparationPlan: {
      type: "array",
      description: "A day-wise preparation plan for the candidate to follow in order to prepare for the interview effectively",
      items: {
        type: "object",
        properties: {
          day: {
            type: "number",
            description: "The day number in the preparation plan, starting from 1",
          },
          focus: {
            type: "string",
            description: "The main focus of this day in the preparation plan",
          },
          tasks: {
            type: "array",
            items: { type: "string" },
            description: "List of tasks to be done on this day",
          },
        },
        required: ["day", "focus", "tasks"],
      },
    },
  },
  required: [
    "title",
    "matchScore",
    "technicalQuestions",
    "behavioralQuestions",
    "skillGaps",
    "preparationPlan",
  ],
};

/**
 * Executes a promise with an enforced timeout to prevent indefinitely hanging requests.
 */
function withTimeout(promise, timeoutMs = 60000, operationName = "AI Request", signal = null) {
  if (signal?.aborted) {
    Promise.resolve(promise).catch(() => {});
    return Promise.reject(
      createPdfError(`${operationName} aborted.`, {
        code: "PDF_ABORTED",
        stage: "abort",
        cause: signal.reason instanceof Error ? signal.reason : undefined,
      }),
    );
  }

  let timer;
  let onAbort;
  const abortablePromises = [promise];

  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(
        `${operationName} timed out after ${timeoutMs / 1000} seconds.`,
      );
      error.code = "ETIMEDOUT";
      reject(error);
    }, timeoutMs);
  });
  abortablePromises.push(timeoutPromise);

  if (signal) {
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => {
        reject(
          createPdfError(`${operationName} aborted.`, {
            code: "PDF_ABORTED",
            stage: "abort",
            cause: signal.reason instanceof Error ? signal.reason : undefined,
          }),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    abortablePromises.push(abortPromise);
    // Avoid unhandled rejection if underlying promise rejects after abort
    Promise.resolve(promise).catch(() => {});
  }

  return Promise.race(abortablePromises).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

/**
 * Safely parses JSON responses from Gemini, stripping markdown code fences if present.
 */
function safeJsonParse(rawText) {
  if (!rawText || typeof rawText !== "string") {
    throw new Error("Empty response received from AI model");
  }

  let text = rawText.trim();

  // Strip markdown code fences if returned (e.g. ```json ... ``` or ``` ...)
  if (text.startsWith("```")) {
    text = text
      .replace(/^```(?:json)?\s*\n?/i, "")
      .replace(/\n?```\s*$/i, "")
      .trim();
  }

  try {
    return JSON.parse(text);
  } catch (initialErr) {
    // Fallback: extract substring between outermost JSON braces { ... }
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace !== -1 && lastBrace > firstBrace) {
      const candidate = text.substring(firstBrace, lastBrace + 1);
      return JSON.parse(candidate);
    }
    throw initialErr;
  }
}

async function generateInterviewReport({
  resume,
  selfDescription,
  jobDescription,
}) {
  const prompt = `Generate an interview report for a candidate with the following details:
                        Resume: ${resume}
                        Self Description: ${selfDescription}
                        Job Description: ${jobDescription}

  Ensure the output strictly includes a concise, realistic "title" for the target job role (e.g. "Senior Full-Stack Engineer" or extracted from the Job Description).
    `;
  try {
    const aiCall = generateGeminiContent({
      model: GEMINI_MODEL,
      contents: prompt,
      config: {
        responseMimeType: "application/json",
        responseSchema: interviewReportJsonSchema,
      },
    });

    const response = await withTimeout(
      aiCall,
      60000,
      "Interview Plan Generation",
    );

    return safeJsonParse(response.text);
  } catch (err) {
    console.error("Gemini API Error in generateInterviewReport:", err?.message || err);
    throw new Error(
      "We're temporarily unable to generate your interview plan. Please try again later."
    );
  }
}

function isAllowedPuppeteerRequest(interceptedRequest) {
  const url = interceptedRequest.url();
  return (
    interceptedRequest.isNavigationRequest() &&
    (url === "about:blank" || url.startsWith("about:blank#"))
  );
}

function isValidPdfBuffer(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= MIN_PDF_BYTE_LENGTH &&
    buffer.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)
  );
}

function assertValidPdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < MIN_PDF_BYTE_LENGTH) {
    const err = new Error("Generated PDF buffer is invalid or empty");
    err.code = "PDF_INVALID_OUTPUT";
    err.stage = "validation";
    throw err;
  }
  if (!buffer.subarray(0, PDF_SIGNATURE.length).equals(PDF_SIGNATURE)) {
    const err = new Error("Generated PDF buffer is missing valid %PDF- signature");
    err.code = "PDF_INVALID_SIGNATURE";
    err.stage = "validation";
    throw err;
  }
  return buffer;
}

function createPdfError(message, { code, stage, cause } = {}) {
  const err = new Error(message);
  if (code) err.code = code;
  if (stage) err.stage = stage;
  if (cause) err.cause = cause;
  return err;
}

function hasProcessExited(proc) {
  if (!proc) return true;
  return (
    (proc.exitCode !== null && proc.exitCode !== undefined) ||
    (proc.signalCode !== null && proc.signalCode !== undefined)
  );
}

function waitForProcessExit(proc, timeoutMs) {
  if (!proc || hasProcessExited(proc) || timeoutMs <= 0) {
    return Promise.resolve(hasProcessExited(proc));
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;

    const cleanupListeners = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (typeof proc.off === "function") {
        proc.off("exit", onExit);
        proc.off("close", onExit);
      } else if (typeof proc.removeListener === "function") {
        proc.removeListener("exit", onExit);
        proc.removeListener("close", onExit);
      }
    };

    const onExit = () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(true);
    };

    if (typeof proc.once === "function") {
      proc.once("exit", onExit);
      proc.once("close", onExit);
    }

    // Re-check after listener registration in case exit happened synchronously before listener attach
    if (hasProcessExited(proc)) {
      onExit();
      return;
    }

    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolve(hasProcessExited(proc));
    }, timeoutMs);
  });
}

async function runWithDeadline(promise, timeoutMs, label) {
  if (timeoutMs <= 0) {
    throw createPdfError(`${label} timed out`, { code: "CLEANUP_TIMEOUT" });
  }
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(createPdfError(`${label} timed out after ${timeoutMs}ms`, { code: "CLEANUP_TIMEOUT" }));
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function terminateChildProcess(proc, budgetMs) {
  if (!proc || hasProcessExited(proc) || typeof proc.kill !== "function") {
    return;
  }

  const deadlineAt = Date.now() + Math.max(20, budgetMs);
  const sigtermWaitMs = Math.max(10, Math.floor(Math.max(20, budgetMs) * 0.65));

  try {
    proc.kill("SIGTERM");
  } catch (err) {
    if (err?.code !== "ESRCH") {
      console.error("Failed to send SIGTERM to Chromium process:", err?.message || err);
    }
  }

  if (hasProcessExited(proc)) {
    return;
  }

  await waitForProcessExit(proc, sigtermWaitMs);

  if (!hasProcessExited(proc)) {
    try {
      proc.kill("SIGKILL");
    } catch (err) {
      if (err?.code !== "ESRCH") {
        console.error("Failed to send SIGKILL to Chromium process:", err?.message || err);
      }
    }

    const remainingWait = Math.max(10, deadlineAt - Date.now());
    await waitForProcessExit(proc, remainingWait);
  }
}

/**
 * Cleans up page, browser, and (if still alive or close hangs/fails) the underlying
 * Chromium ChildProcess within ONE shared bounded cleanup deadline.
 * Never throws so original generation errors are always preserved.
 */
async function cleanupPuppeteerResources({ page, browser, cleanupTimeoutMs }) {
  const budgetMs = Math.max(50, cleanupTimeoutMs || DEFAULT_PUPPETEER_TIMEOUTS.cleanupTimeoutMs);
  const cleanupDeadlineAt = Date.now() + budgetMs;
  const remainingMs = () => Math.max(0, cleanupDeadlineAt - Date.now());
  // Reserve part of the single cleanup budget for SIGTERM -> SIGKILL escalation if needed
  const killReserveMs = Math.min(1000, Math.max(40, Math.floor(budgetMs * 0.3)));

  const proc = typeof browser?.process === "function" ? browser.process() : null;
  let browserCloseClean = false;

  if (page && typeof page.close === "function" && !page.isClosed?.()) {
    const pageBudgetMs = Math.max(
      0,
      Math.min(Math.floor(budgetMs * 0.3), remainingMs() - killReserveMs),
    );
    try {
      if (pageBudgetMs > 0) {
        await runWithDeadline(
          Promise.resolve().then(() => page.close({ runBeforeUnload: false })),
          pageBudgetMs,
          "Puppeteer page close",
        );
      }
    } catch (pageCloseErr) {
      console.error("Error closing Puppeteer page instance:", pageCloseErr?.message || pageCloseErr);
    }
  }

  if (browser && typeof browser.close === "function") {
    const browserBudgetMs = Math.max(0, remainingMs() - killReserveMs);
    try {
      if (browserBudgetMs > 0) {
        await runWithDeadline(
          Promise.resolve().then(() => browser.close()),
          browserBudgetMs,
          "Puppeteer browser close",
        );
        browserCloseClean = true;
      }
    } catch (closeErr) {
      console.error("Error closing Puppeteer browser instance:", closeErr?.message || closeErr);
    }
  }

  // Never trust proc.killed alone; verify actual process exit via exitCode/signalCode
  if (proc && !hasProcessExited(proc)) {
    const killBudgetMs = Math.max(20, remainingMs());
    if (!browserCloseClean || !hasProcessExited(proc)) {
      await terminateChildProcess(proc, killBudgetMs);
    }
  }
}

function createLinkedAbortController(parentSignal, mapReasonFn) {
  const controller = new AbortController();
  if (!parentSignal) {
    return { controller, unlink: () => {} };
  }
  const toAbortReason = (rawReason) =>
    typeof mapReasonFn === "function" ? mapReasonFn(rawReason) : rawReason;

  if (parentSignal.aborted) {
    controller.abort(toAbortReason(parentSignal.reason));
    return { controller, unlink: () => {} };
  }
  const onParentAbort = () => {
    controller.abort(toAbortReason(parentSignal.reason));
  };
  parentSignal.addEventListener("abort", onParentAbort, { once: true });
  return {
    controller,
    unlink: () => parentSignal.removeEventListener("abort", onParentAbort),
  };
}

/**
 * Executes a Puppeteer lifecycle stage bounded by both its stage timeout and the
 * remaining overall deadline, firing cancellation and cleanup immediately on timeout.
 */
async function executePuppeteerStage({
  stageName,
  stageLabel,
  stageTimeoutMs,
  overallTimeoutMs,
  overallDeadlineAt,
  overallController,
  onTimeoutTrigger,
  operationFn,
  onLateResolve,
}) {
  const getOverallOrAbortError = (cause) => {
    const reason = overallController.signal.reason;
    if (reason?.code === "PDF_ABORTED") {
      return reason;
    }
    return createPdfError(
      `PDF generation overall timeout exceeded (${overallTimeoutMs}ms)`,
      { code: "PDF_OVERALL_TIMEOUT", stage: "overall", cause },
    );
  };

  const remainingOverallMs = overallDeadlineAt - Date.now();
  if (overallController.signal.aborted || remainingOverallMs <= 0) {
    throw getOverallOrAbortError();
  }

  const effectiveMs = Math.min(stageTimeoutMs, remainingOverallMs);
  const cappedByOverall = remainingOverallMs <= stageTimeoutMs;
  const { controller: stageController, unlink } = createLinkedAbortController(
    overallController.signal,
  );

  let settled = false;
  let stageTimer = null;
  let abortListener = null;

  const racePromise = new Promise((resolve, reject) => {
    const failWithTimeout = (err) => {
      if (settled) return;
      settled = true;
      if (!stageController.signal.aborted) {
        stageController.abort(err);
      }
      if (typeof onTimeoutTrigger === "function") {
        onTimeoutTrigger();
      }
      reject(err);
    };

    stageTimer = setTimeout(() => {
      const err =
        cappedByOverall || overallController.signal.aborted
          ? getOverallOrAbortError()
          : createPdfError(`${stageLabel} timed out after ${effectiveMs}ms`, {
              code: "PDF_STAGE_TIMEOUT",
              stage: stageName,
            });
      failWithTimeout(err);
    }, effectiveMs);

    abortListener = () => {
      const reason = stageController.signal.reason;
      const err =
        reason instanceof Error
          ? reason
          : getOverallOrAbortError();
      failWithTimeout(err);
    };
    stageController.signal.addEventListener("abort", abortListener, { once: true });

    let opPromise;
    try {
      opPromise = Promise.resolve(
        operationFn({
          timeoutMs: effectiveMs,
          signal: stageController.signal,
        }),
      );
    } catch (syncErr) {
      settled = true;
      reject(syncErr);
      return;
    }

    opPromise.then(
      (result) => {
        if (settled) {
          if (typeof onLateResolve === "function") {
            Promise.resolve(onLateResolve(result)).catch(() => {});
          }
          return;
        }
        settled = true;
        resolve(result);
      },
      (err) => {
        if (settled) {
          // Swallow late rejection after timeout so no unhandledRejection fires
          return;
        }
        settled = true;
        if (overallController.signal.aborted) {
          reject(getOverallOrAbortError(err));
          return;
        }
        if (err?.name === "TimeoutError" || stageController.signal.aborted) {
          reject(
            createPdfError(`${stageLabel} timed out after ${effectiveMs}ms`, {
              code: "PDF_STAGE_TIMEOUT",
              stage: stageName,
              cause: err,
            }),
          );
          return;
        }
        reject(err);
      },
    );
  });

  try {
    return await racePromise;
  } finally {
    if (stageTimer) clearTimeout(stageTimer);
    if (abortListener) stageController.signal.removeEventListener("abort", abortListener);
    unlink();
  }
}

async function generatePdfFromHtml(htmlContent, { signal: externalSignal } = {}) {
  const timeouts = getEffectivePuppeteerTimeouts();
  let browser;
  let page;
  let cleanupPromise = null;

  const ensureCleanupStarted = () => {
    if (!cleanupPromise) {
      cleanupPromise = cleanupPuppeteerResources({
        page,
        browser,
        cleanupTimeoutMs: timeouts.cleanupTimeoutMs,
      });
    }
    return cleanupPromise;
  };

  const { controller: overallController, unlink: unlinkExternalSignal } =
    createLinkedAbortController(externalSignal, (reason) =>
      reason instanceof Error && reason.code === "PDF_ABORTED"
        ? reason
        : createPdfError("PDF generation aborted", {
            code: "PDF_ABORTED",
            stage: "abort",
            cause: reason instanceof Error ? reason : undefined,
          }),
    );

  const onOverallAbort = () => {
    ensureCleanupStarted();
  };
  if (overallController.signal.aborted) {
    onOverallAbort();
  } else {
    overallController.signal.addEventListener("abort", onOverallAbort, { once: true });
  }

  const overallDeadlineAt = Date.now() + timeouts.overallTimeoutMs;
  const overallTimer = setTimeout(() => {
    const overallErr = createPdfError(
      `PDF generation overall timeout exceeded (${timeouts.overallTimeoutMs}ms)`,
      { code: "PDF_OVERALL_TIMEOUT", stage: "overall" },
    );
    overallController.abort(overallErr);
    ensureCleanupStarted();
  }, timeouts.overallTimeoutMs);

  try {
    if (overallController.signal.aborted) {
      throw (
        overallController.signal.reason ||
        createPdfError("PDF generation aborted", { code: "PDF_ABORTED", stage: "abort" })
      );
    }

    const formattedHtml = prepareAtsResumeHtml(htmlContent);

    if (!formattedHtml) {
      throw createPdfError("Sanitized resume HTML is empty", {
        code: "PDF_EMPTY_HTML",
        stage: "sanitize",
      });
    }

    const launchFn = testPuppeteerLauncher || ((opts) => puppeteer.launch(opts));

    browser = await executePuppeteerStage({
      stageName: "launch",
      stageLabel: "Puppeteer browser launch",
      stageTimeoutMs: timeouts.launchTimeoutMs,
      overallTimeoutMs: timeouts.overallTimeoutMs,
      overallDeadlineAt,
      overallController,
      onTimeoutTrigger: ensureCleanupStarted,
      operationFn: ({ timeoutMs, signal }) =>
        launchFn({
          headless: true,
          timeout: timeoutMs,
          protocolTimeout: timeouts.protocolTimeoutMs,
          signal,
          args: [
            "--no-sandbox",
            "--disable-setuid-sandbox",
            "--disable-dev-shm-usage",
          ],
        }),
      onLateResolve: async (lateBrowser) => {
        if (lateBrowser && lateBrowser !== browser) {
          await cleanupPuppeteerResources({
            page: null,
            browser: lateBrowser,
            cleanupTimeoutMs: timeouts.cleanupTimeoutMs,
          });
        }
      },
    });

    page = await executePuppeteerStage({
      stageName: "newPage",
      stageLabel: "Puppeteer page creation",
      stageTimeoutMs: timeouts.pageCreateTimeoutMs,
      overallTimeoutMs: timeouts.overallTimeoutMs,
      overallDeadlineAt,
      overallController,
      onTimeoutTrigger: ensureCleanupStarted,
      operationFn: () => browser.newPage(),
      onLateResolve: async (latePage) => {
        if (latePage && latePage !== page) {
          try {
            if (typeof latePage.close === "function" && !latePage.isClosed?.()) {
              await runWithDeadline(
                Promise.resolve().then(() => latePage.close({ runBeforeUnload: false })),
                Math.min(1000, timeouts.cleanupTimeoutMs),
                "Late Puppeteer page close",
              );
            }
          } catch {
            // Browser termination via ensureCleanupStarted covers stuck targets
          }
        }
      },
    });

    await executePuppeteerStage({
      stageName: "pageConfig",
      stageLabel: "Puppeteer page security configuration",
      stageTimeoutMs: timeouts.pageCreateTimeoutMs,
      overallTimeoutMs: timeouts.overallTimeoutMs,
      overallDeadlineAt,
      overallController,
      onTimeoutTrigger: ensureCleanupStarted,
      operationFn: async () => {
        // Disable JavaScript execution: ATS resumes are static printable HTML/CSS documents
        await page.setJavaScriptEnabled(false);

        // Block all external and local network/file requests (SSRF & egress defense)
        await page.setRequestInterception(true);
        page.on("request", (interceptedRequest) => {
          try {
            if (interceptedRequest.isInterceptResolutionHandled?.()) {
              return;
            }
            if (isAllowedPuppeteerRequest(interceptedRequest)) {
              Promise.resolve(interceptedRequest.continue()).catch(() => {});
            } else {
              Promise.resolve(interceptedRequest.abort("blockedbyclient")).catch(() => {});
            }
          } catch {
            try {
              if (!interceptedRequest.isInterceptResolutionHandled?.()) {
                Promise.resolve(interceptedRequest.abort("failed")).catch(() => {});
              }
            } catch {
              // Ignore errors if page/request already disposed
            }
          }
        });
      },
    });

    await executePuppeteerStage({
      stageName: "setContent",
      stageLabel: "Puppeteer HTML loading",
      stageTimeoutMs: timeouts.htmlLoadTimeoutMs,
      overallTimeoutMs: timeouts.overallTimeoutMs,
      overallDeadlineAt,
      overallController,
      onTimeoutTrigger: ensureCleanupStarted,
      operationFn: ({ timeoutMs, signal }) =>
        page.setContent(formattedHtml, {
          waitUntil: "domcontentloaded",
          timeout: timeoutMs,
          signal,
        }),
    });

    const pdfBytes = await executePuppeteerStage({
      stageName: "pdf",
      stageLabel: "Puppeteer PDF rendering",
      stageTimeoutMs: timeouts.pdfRenderTimeoutMs,
      overallTimeoutMs: timeouts.overallTimeoutMs,
      overallDeadlineAt,
      overallController,
      onTimeoutTrigger: ensureCleanupStarted,
      operationFn: ({ timeoutMs }) =>
        page.pdf({
          format: "A4",
          printBackground: true,
          timeout: timeoutMs,
          margin: {
            top: "0.45in",
            bottom: "0.45in",
            left: "0.48in",
            right: "0.48in",
          },
        }),
    });

    const pdfBuffer = Buffer.from(pdfBytes);
    assertValidPdfBuffer(pdfBuffer);
    return pdfBuffer;
  } catch (error) {
    console.error("Puppeteer PDF generation failed:", error);
    throw createPdfError("Failed to generate PDF document", {
      code: error?.code,
      stage: error?.stage,
      cause: error,
    });
  } finally {
    clearTimeout(overallTimer);
    overallController.signal.removeEventListener("abort", onOverallAbort);
    unlinkExternalSignal();
    try {
      await ensureCleanupStarted();
    } catch (unexpectedCleanupErr) {
      console.error("Unexpected Puppeteer cleanup failure:", unexpectedCleanupErr);
    }
  }
}

async function generateResumePdf({ resume, selfDescription, jobDescription, title, signal }) {
  const resumePdfJsonSchema = {
    type: "object",
    properties: {
      html: {
        type: "string",
        description:
          "The HTML content of the resume which can be converted to PDF using any library like puppeteer",
      },
    },
    required: ["html"],
  };

  const prompt = `Generate a high-impact, ATS-optimized resume for a candidate tailored to the target job:
${title ? `Target Job Title: ${title}\n` : ""}
Resume: ${resume || "Not provided"}
Self Description: ${selfDescription || "Not provided"}
Job Description: ${jobDescription || "Not provided"}

CRITICAL LAYOUT & ATS REQUIREMENTS:
1. TARGET 1 PAGE: For standard/junior profiles (2-3 projects, education, skills), the resume MUST be structured to fit cleanly onto exactly ONE A4 page. Keep content concise, high-impact, and avoid verbose filler.
2. ATS COMPATIBILITY: Use standard semantic HTML (<header>, <section>, <h1>, <h2>, <p>, <ul>, <li>). Do NOT use icons, emojis, progress bars, or complex decorative shapes. Use clean text separators like " | " or " • ".
3. STRUCTURE:
   - Header:
     - <h1 class="name">Candidate Full Name (in uppercase)</h1>
     - <div class="role">Target Job Title</div>
     - <div class="contact-bar">Location | Email | Phone | LinkedIn | GitHub</div> (on a single compact line, without emojis)
   - Professional Summary:
     - <section class="section"><h2 class="section-title">Professional Summary</h2><p class="summary-text">...</p></section>
     - 2-3 focused sentences summarizing technical proficiency and impact.
   - Technical Skills:
     - <section class="section"><h2 class="section-title">Technical Skills</h2>
     - Group skills logically by category on single lines (e.g. Frontend, Backend, Databases, Tools) inside a 2-column or inline grid (<div class="skills-grid"><div class="skill-item"><span class="skill-label">Category:</span> Skills list</div>...</div>). Avoid long single-column bullet lists of individual skills.
   - Projects:
     - <section class="section"><h2 class="section-title">Key Projects</h2>
     - Feature 2-3 most relevant projects. For each (<div class="project-item">):
       - <div class="project-header"><span class="project-title">Project Name</span> <span class="project-tech">Tech Stack</span></div>
       - <ul class="bullets">: 2-3 concise bullet points starting with strong action verbs.
   - Education:
     - <section class="section"><h2 class="section-title">Education</h2>
     - Degree, Institution, Dates, GPA/details on compact lines.
   - Certifications / Achievements (if present in profile):
     - Keep concise, organized in a 2-column layout alongside Education or compact bullet lists.

The response MUST be a JSON object with a single field "html" containing the HTML structure.`;
  try {
    if (signal?.aborted) {
      throw createPdfError("ATS resume generation aborted", {
        code: "PDF_ABORTED",
        stage: "abort",
        cause: signal.reason instanceof Error ? signal.reason : undefined,
      });
    }

    const aiCall = generateGeminiContent({
      model: GEMINI_MODEL,
      contents: prompt,
      signal,
      config: {
        responseMimeType: "application/json",
        responseSchema: resumePdfJsonSchema,
      },
    });

    const response = await withTimeout(
      aiCall,
      90000,
      "Resume Tailoring",
      signal,
    );

    if (signal?.aborted) {
      throw createPdfError("ATS resume generation aborted before PDF rendering", {
        code: "PDF_ABORTED",
        stage: "abort",
        cause: signal.reason instanceof Error ? signal.reason : undefined,
      });
    }

    const jsonContent = safeJsonParse(response.text);

    if (!jsonContent || !jsonContent.html) {
      throw new Error("Invalid resume format returned by AI");
    }

    if (signal?.aborted) {
      throw createPdfError("ATS resume generation aborted before PDF rendering", {
        code: "PDF_ABORTED",
        stage: "abort",
        cause: signal.reason instanceof Error ? signal.reason : undefined,
      });
    }

    const pdfBuffer = await generatePdfFromHtml(jsonContent.html, { signal });

    return pdfBuffer;
  } catch (err) {
    console.error("Error in generateResumePdf:", err?.message || err);
    throw createPdfError(
      "We're temporarily unable to generate your ATS resume. Please try again later.",
      {
        code: err?.code,
        stage: err?.stage,
        cause: err,
      },
    );
  }
}

module.exports = {
  generateInterviewReport,
  generateResumePdf,
  generatePdfFromHtml,
  isAllowedPuppeteerRequest,
  isValidPdfBuffer,
  assertValidPdfBuffer,
  MIN_PDF_BYTE_LENGTH,
  DEFAULT_PUPPETEER_TIMEOUTS,
  PUPPETEER_TIMEOUT_BOUNDS,
  parseBoundedTimeoutEnv,
  getEnvPuppeteerTimeouts,
  setPuppeteerLauncherForTesting,
  configurePuppeteerTimeoutsForTesting,
  resetPuppeteerTestingHooks,
  generateGeminiContent,
  classifyGeminiError,
  extractRetryDelayMs,
  isDailyOrProjectQuotaExhausted,
  isAuthError,
  isModelUnavailable,
  isTemporaryRateLimit,
  isTransientServerError,
  setAiClientForTesting,
  GEMINI_MODEL,
  FALLBACK_MODELS,
};

const crypto = require("crypto");

const MIN_USERNAME_LENGTH = 2;
const MAX_USERNAME_LENGTH = 50;
const MAX_EMAIL_LENGTH = 254;
const MIN_REGISTER_PASSWORD_LENGTH = 6;
const MIN_LOGIN_PASSWORD_LENGTH = 1;
const MAX_PASSWORD_LENGTH = 128;
const MAX_BCRYPT_PASSWORD_BYTES = 72;
const MAX_GOOGLE_ID_TOKEN_LENGTH = 8192;

// Disallows ASCII control characters (including CR, LF, NUL)
const CONTROL_CHAR_REGEX = /[\u0000-\u001F\u007F]/;
// Allows typical names/usernames ("Alex Morgan", "alex_99", "alex.dev-1") while blocking operator/script chars
const ALLOWED_USERNAME_REGEX = /^[a-zA-Z0-9 ._-]+$/;
const EMAIL_FORMAT_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const PLACEHOLDER_CLIENT_IDS = new Set([
  "your_google_client_id_here",
  "your_google_client_id_here.apps.googleusercontent.com",
  "changeme",
]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildExactCaseInsensitiveRegex(value) {
  return new RegExp(`^${escapeRegex(value)}$`, "i");
}

function validateAndNormalizeEmail(rawEmail) {
  if (typeof rawEmail !== "string") {
    return { valid: false, message: "Please provide a valid email address" };
  }

  if (CONTROL_CHAR_REGEX.test(rawEmail)) {
    return { valid: false, message: "Please provide a valid email address" };
  }

  const email = rawEmail.trim().toLowerCase();
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_FORMAT_REGEX.test(email)) {
    return { valid: false, message: "Please provide a valid email address" };
  }

  return { valid: true, email };
}

function validateAndNormalizeUsername(rawUsername) {
  if (typeof rawUsername !== "string") {
    return { valid: false, message: "Please provide a valid username" };
  }

  if (CONTROL_CHAR_REGEX.test(rawUsername)) {
    return { valid: false, message: "Username contains invalid characters" };
  }

  const username = rawUsername.trim();
  if (username.length < MIN_USERNAME_LENGTH || username.length > MAX_USERNAME_LENGTH) {
    return {
      valid: false,
      message: `Username must be between ${MIN_USERNAME_LENGTH} and ${MAX_USERNAME_LENGTH} characters`,
    };
  }

  if (!ALLOWED_USERNAME_REGEX.test(username)) {
    return {
      valid: false,
      message: "Username may only contain letters, numbers, spaces, dots, underscores, and hyphens",
    };
  }

  return { valid: true, username };
}

function validateRegistrationPassword(rawPassword) {
  if (typeof rawPassword !== "string" || rawPassword.length === 0) {
    return { valid: false, message: "Please provide username, email and password" };
  }

  if (rawPassword.length < MIN_REGISTER_PASSWORD_LENGTH) {
    return {
      valid: false,
      message: `Password must be at least ${MIN_REGISTER_PASSWORD_LENGTH} characters long`,
    };
  }

  if (rawPassword.length > MAX_PASSWORD_LENGTH) {
    return {
      valid: false,
      message: `Password must not exceed ${MAX_PASSWORD_LENGTH} characters`,
    };
  }

  // bcryptjs silently truncates passwords exceeding 72 UTF-8 bytes
  if (Buffer.byteLength(rawPassword, "utf8") > MAX_BCRYPT_PASSWORD_BYTES) {
    return {
      valid: false,
      message: `Password must not exceed ${MAX_BCRYPT_PASSWORD_BYTES} bytes`,
    };
  }

  return { valid: true, password: rawPassword };
}

function validateLoginPassword(rawPassword) {
  if (typeof rawPassword !== "string" || rawPassword.length < MIN_LOGIN_PASSWORD_LENGTH) {
    return { valid: false, message: "Please provide email and password" };
  }

  if (rawPassword.length > MAX_PASSWORD_LENGTH) {
    return { valid: false, message: "Invalid email or password" };
  }

  return { valid: true, password: rawPassword };
}

function validateGoogleIdTokenInput(rawIdToken) {
  if (typeof rawIdToken !== "string") {
    return { valid: false, message: "Google ID token must be a valid string." };
  }

  if (CONTROL_CHAR_REGEX.test(rawIdToken)) {
    return { valid: false, message: "Google ID token is invalid." };
  }

  const idToken = rawIdToken.trim();
  if (!idToken) {
    return { valid: false, message: "Google ID token is required." };
  }

  if (idToken.length > MAX_GOOGLE_ID_TOKEN_LENGTH) {
    return { valid: false, message: "Google ID token exceeds maximum allowed length." };
  }

  return { valid: true, idToken };
}

function sanitizeGoogleUsername(rawName, normalizedEmail) {
  const cleanSegment = (input) => {
    if (typeof input !== "string") return "";
    return input
      .replace(CONTROL_CHAR_REGEX, "")
      .replace(/[^a-zA-Z0-9 ._-]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  };

  let base = cleanSegment(rawName);
  if (base.length < MIN_USERNAME_LENGTH) {
    const localPart =
      typeof normalizedEmail === "string" && normalizedEmail.includes("@")
        ? normalizedEmail.split("@")[0]
        : "";
    base = cleanSegment(localPart);
  }

  if (base.length < MIN_USERNAME_LENGTH) {
    base = "user";
  }

  const maxBaseLength = MAX_USERNAME_LENGTH - 12; // Leaves room for deterministic collision suffix
  if (base.length > maxBaseLength) {
    base = base.slice(0, maxBaseLength).trim() || "user";
  }

  return base;
}

function generateDeterministicUsernameCandidate(baseUsername, googleId, attempt = 0) {
  if (attempt === 0) {
    return baseUsername;
  }

  const hash = crypto
    .createHash("sha256")
    .update(`${String(googleId || "")}:${attempt}`)
    .digest("hex")
    .slice(0, 6);

  const suffix = attempt === 1 ? `_${hash}` : `_${hash}_${attempt}`;
  const maxBase = MAX_USERNAME_LENGTH - suffix.length;
  const trimmedBase = baseUsername.slice(0, Math.max(1, maxBase)).trim() || "user";
  return `${trimmedBase}${suffix}`;
}

function isValidGoogleClientId(clientId) {
  if (typeof clientId !== "string") return false;
  const trimmed = clientId.trim();
  if (trimmed.length < 5 || trimmed.length > 256) return false;
  if (/\s/.test(trimmed) || CONTROL_CHAR_REGEX.test(trimmed)) return false;
  if (PLACEHOLDER_CLIENT_IDS.has(trimmed.toLowerCase())) return false;
  return true;
}

/**
 * Resolves Google OAuth startup and runtime configuration policy:
 * - Production + GOOGLE_AUTH_ENABLED unset: enabled, GOOGLE_CLIENT_ID required
 * - Production + GOOGLE_AUTH_ENABLED=false: disabled, GOOGLE_CLIENT_ID not required
 * - Production + GOOGLE_AUTH_ENABLED=true: enabled, GOOGLE_CLIENT_ID required
 * - Non-production + GOOGLE_AUTH_ENABLED unset: optional (warn if missing, allow startup)
 * - Non-production + GOOGLE_AUTH_ENABLED=false: disabled
 * - Non-production + GOOGLE_AUTH_ENABLED=true: enabled, GOOGLE_CLIENT_ID required
 */
function resolveGoogleAuthConfig(env = process.env) {
  const isProd = env.NODE_ENV === "production";
  const rawToggle = env.GOOGLE_AUTH_ENABLED;
  const hasToggle = rawToggle !== undefined && rawToggle !== null && String(rawToggle).trim() !== "";
  const normalizedToggle = hasToggle ? String(rawToggle).trim().toLowerCase() : null;

  if (hasToggle && normalizedToggle !== "true" && normalizedToggle !== "false") {
    return {
      enabled: true,
      required: true,
      clientId: null,
      configured: false,
      invalidToggle: true,
    };
  }

  const rawClientId = env.GOOGLE_CLIENT_ID;
  const clientId = typeof rawClientId === "string" ? rawClientId.trim() : "";
  const configured = isValidGoogleClientId(clientId);

  if (normalizedToggle === "false") {
    return {
      enabled: false,
      required: false,
      clientId: null,
      configured: false,
      invalidToggle: false,
    };
  }

  if (normalizedToggle === "true") {
    return {
      enabled: true,
      required: true,
      clientId: configured ? clientId : null,
      configured,
      invalidToggle: false,
    };
  }

  // Toggle unset
  return {
    enabled: true,
    required: isProd,
    clientId: configured ? clientId : null,
    configured,
    invalidToggle: false,
  };
}

/**
 * Validates critical startup environment variables without logging secret values.
 */
function validateStartupConfig(env = process.env) {
  const isProd = env.NODE_ENV === "production";
  const missingRequired = [];
  const warnings = [];
  const errors = [];

  for (const key of ["MONGO_URI", "JWT_SECRET"]) {
    if (!env[key] || !String(env[key]).trim()) {
      missingRequired.push(key);
    }
  }

  const hasAiKey = Boolean(
    (env.GEMINI_API_KEY && String(env.GEMINI_API_KEY).trim()) ||
      (env.GOOGLE_GENAI_API_KEY && String(env.GOOGLE_GENAI_API_KEY).trim()),
  );
  if (!hasAiKey) {
    missingRequired.push("GEMINI_API_KEY");
  }

  const googleConfig = resolveGoogleAuthConfig(env);
  if (googleConfig.invalidToggle) {
    errors.push("GOOGLE_AUTH_ENABLED must be either 'true' or 'false' when set.");
  } else if (googleConfig.enabled && !googleConfig.configured) {
    if (googleConfig.required) {
      missingRequired.push("GOOGLE_CLIENT_ID");
    } else {
      warnings.push("GOOGLE_CLIENT_ID is missing or invalid; Google OAuth login is disabled.");
    }
  }

  // Never block dev/test startup for optional missing env unless Google OAuth is explicitly required
  const nonGoogleMissing = missingRequired.filter((key) => key !== "GOOGLE_CLIENT_ID");
  const googleMissingAndRequired =
    missingRequired.includes("GOOGLE_CLIENT_ID") && googleConfig.required;

  const shouldAbort =
    errors.length > 0 ||
    googleMissingAndRequired ||
    (isProd && nonGoogleMissing.length > 0);

  return {
    ok: !shouldAbort,
    isProd,
    missingRequired,
    warnings,
    errors,
    googleConfig,
  };
}

module.exports = {
  MIN_USERNAME_LENGTH,
  MAX_USERNAME_LENGTH,
  MAX_EMAIL_LENGTH,
  MIN_REGISTER_PASSWORD_LENGTH,
  MIN_LOGIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
  MAX_BCRYPT_PASSWORD_BYTES,
  MAX_GOOGLE_ID_TOKEN_LENGTH,
  isPlainObject,
  escapeRegex,
  buildExactCaseInsensitiveRegex,
  validateAndNormalizeEmail,
  validateAndNormalizeUsername,
  validateRegistrationPassword,
  validateLoginPassword,
  validateGoogleIdTokenInput,
  sanitizeGoogleUsername,
  generateDeterministicUsernameCandidate,
  isValidGoogleClientId,
  resolveGoogleAuthConfig,
  validateStartupConfig,
};

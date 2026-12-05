const dns = require("dns");
dns.setServers(["8.8.8.8", "8.8.4.4"]);

require("dotenv").config({ path: require("path").resolve(__dirname, "../.env") });

const http = require("http");
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const app = require("../src/app");
const userModel = require("../src/models/user.model");
const { setGoogleVerifierForTesting } = require("../src/controllers/auth.controller");
const {
  resolveGoogleAuthConfig,
  validateStartupConfig,
  sanitizeGoogleUsername,
  generateDeterministicUsernameCandidate,
} = require("../src/utils/authValidation");

const results = [];

function assert(condition, testName, details = "") {
  if (condition) {
    console.log(`[PASS] ${testName}${details ? " - " + details : ""}`);
    results.push({ name: testName, status: "PASS", details });
  } else {
    console.error(`[FAIL] ${testName}${details ? " - " + details : ""}`);
    results.push({ name: testName, status: "FAIL", details });
  }
}

async function postJson(baseUrl, path, body, { rawBody = null, headers = {} } = {}) {
  const payload = rawBody !== null ? rawBody : JSON.stringify(body);
  const res = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
    body: payload,
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  const setCookie =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie().join("; ")
      : res.headers.get("set-cookie") || "";

  const tokenMatch = setCookie.match(/token=([^;]+)/);
  return {
    status: res.status,
    data,
    setCookie,
    token: tokenMatch ? tokenMatch[1] : null,
  };
}

async function runAuthHardeningTests() {
  console.log("=================================================================");
  console.log("   HIREPILOT PHASE 2A.1: AUTHENTICATION HARDENING TEST SUITE     ");
  console.log("=================================================================");

  const originalNodeEnv = process.env.NODE_ENV;
  const originalGoogleClientId = process.env.GOOGLE_CLIENT_ID;
  const originalGoogleEnabled = process.env.GOOGLE_AUTH_ENABLED;

  const testRunId = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
  const createdEmails = [];
  const createdUsernames = [];
  let server = null;
  let baseUrl = "";

  try {
    // ── 1. Startup & Google OAuth Config Validation Matrix ────────────────────
    console.log("\n--- 1. Startup & Google OAuth Configuration Matrix ---");

    const prodUnsetMissing = validateStartupConfig({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
    });
    assert(
      !prodUnsetMissing.ok && prodUnsetMissing.missingRequired.includes("GOOGLE_CLIENT_ID"),
      "1. Prod + GOOGLE_AUTH_ENABLED unset requires GOOGLE_CLIENT_ID",
    );

    const prodFalseMissing = validateStartupConfig({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
      GOOGLE_AUTH_ENABLED: "false",
    });
    assert(
      prodFalseMissing.ok && prodFalseMissing.googleConfig.enabled === false,
      "2. Prod + GOOGLE_AUTH_ENABLED=false disables Google OAuth cleanly",
    );

    const prodTrueValid = validateStartupConfig({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
      GOOGLE_AUTH_ENABLED: "true",
      GOOGLE_CLIENT_ID: "valid-client-id.apps.googleusercontent.com",
    });
    assert(
      prodTrueValid.ok && prodTrueValid.googleConfig.configured === true,
      "3. Prod + GOOGLE_AUTH_ENABLED=true + valid GOOGLE_CLIENT_ID passes",
    );

    const prodPlaceholder = validateStartupConfig({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
      GOOGLE_CLIENT_ID: "your_google_client_id_here.apps.googleusercontent.com",
    });
    assert(
      !prodPlaceholder.ok && prodPlaceholder.missingRequired.includes("GOOGLE_CLIENT_ID"),
      "4. Placeholder GOOGLE_CLIENT_ID is rejected in production",
    );

    const prodUnsetValid = validateStartupConfig({
      NODE_ENV: "production",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
      GOOGLE_CLIENT_ID: "valid-prod-client-id.apps.googleusercontent.com",
    });
    assert(
      prodUnsetValid.ok && prodUnsetValid.googleConfig.enabled && prodUnsetValid.googleConfig.configured,
      "4b. Prod + GOOGLE_AUTH_ENABLED unset + valid GOOGLE_CLIENT_ID passes",
    );

    const invalidToggleConfig = validateStartupConfig({
      NODE_ENV: "development",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
      GOOGLE_AUTH_ENABLED: "invalid",
      GOOGLE_CLIENT_ID: "valid-dev-client-id.apps.googleusercontent.com",
    });
    assert(
      !invalidToggleConfig.ok && invalidToggleConfig.errors.length > 0,
      "4c. GOOGLE_AUTH_ENABLED='invalid' fails startup validation",
    );

    const devUnsetMissing = validateStartupConfig({
      NODE_ENV: "development",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
    });
    assert(
      devUnsetMissing.ok && devUnsetMissing.warnings.length === 1,
      "5. Dev + GOOGLE_AUTH_ENABLED unset allows startup with warning",
    );

    const devFalseMissing = validateStartupConfig({
      NODE_ENV: "development",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
      GOOGLE_AUTH_ENABLED: "false",
    });
    assert(
      devFalseMissing.ok &&
        devFalseMissing.warnings.length === 0 &&
        devFalseMissing.googleConfig.enabled === false,
      "6. Dev + GOOGLE_AUTH_ENABLED=false disables Google OAuth without warnings",
    );

    const devTrueMissing = validateStartupConfig({
      NODE_ENV: "development",
      MONGO_URI: "mongodb://localhost/test",
      JWT_SECRET: "secret",
      GEMINI_API_KEY: "ai-key",
      GOOGLE_AUTH_ENABLED: "true",
    });
    assert(
      !devTrueMissing.ok && devTrueMissing.missingRequired.includes("GOOGLE_CLIENT_ID"),
      "7. Dev + GOOGLE_AUTH_ENABLED=true requires valid GOOGLE_CLIENT_ID",
    );

    const secretSentinel = "super_secret_do_not_log_value_12345";
    const logSafetyCheck = validateStartupConfig({
      NODE_ENV: "production",
      MONGO_URI: secretSentinel,
      JWT_SECRET: secretSentinel,
      GEMINI_API_KEY: secretSentinel,
    });
    const combinedOutput = JSON.stringify(logSafetyCheck);
    assert(
      !combinedOutput.includes(secretSentinel),
      "8. Validation output never leaks secret env values",
    );

    let prodHookBlocked = false;
    process.env.NODE_ENV = "production";
    try {
      setGoogleVerifierForTesting(() => ({}));
    } catch {
      prodHookBlocked = true;
    } finally {
      process.env.NODE_ENV = originalNodeEnv === "production" ? "test" : originalNodeEnv || "test";
    }
    assert(prodHookBlocked, "9. Test verifier hook cannot be enabled in production");

    // ── 2. Connect DB & Start Ephemeral HTTP Server ───────────────────────────
    console.log("\n--- 2. Connecting MongoDB & Starting HTTP Server ---");
    if (!process.env.MONGO_URI) {
      throw new Error("MONGO_URI is required to run auth regression tests");
    }
    await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    await new Promise((resolve) => {
      server = app.listen(0, () => {
        baseUrl = `http://localhost:${server.address().port}`;
        resolve();
      });
    });
    assert(Boolean(baseUrl), "10. Database connected and test HTTP server started");

    // Ensure non-production test env and valid configured Google client ID for tests
    process.env.NODE_ENV = "test";
    process.env.GOOGLE_AUTH_ENABLED = "true";
    const testClientId = `test-client-${testRunId}.apps.googleusercontent.com`;
    process.env.GOOGLE_CLIENT_ID = testClientId;

    // ── 3. Registration Validation & Security ─────────────────────────────────
    console.log("\n--- 3. Registration Input Validation & Security ---");

    const regArrayBody = await postJson(baseUrl, "/api/auth/register", ["bad"]);
    assert(regArrayBody.status === 400, "11. Rejects non-object array request body on register");

    const regEmptyBody = await postJson(baseUrl, "/api/auth/register", {});
    assert(regEmptyBody.status === 400, "12. Rejects missing required fields on register");

    const regObjEmail = await postJson(baseUrl, "/api/auth/register", {
      username: `user_${testRunId}`,
      email: { $ne: "" },
      password: "Password123",
    });
    assert(regObjEmail.status === 400, "13. Rejects Mongo operator object in register email");

    const regArrayUsername = await postJson(baseUrl, "/api/auth/register", {
      username: [`user_${testRunId}`],
      email: `arr_${testRunId}@example.com`,
      password: "Password123",
    });
    assert(regArrayUsername.status === 400, "14. Rejects array payload in register username");

    const regObjPassword = await postJson(baseUrl, "/api/auth/register", {
      username: `user_${testRunId}`,
      email: `objpw_${testRunId}@example.com`,
      password: { $gt: "" },
    });
    assert(regObjPassword.status === 400, "15. Rejects object payload in register password");

    const regInvalidEmail = await postJson(baseUrl, "/api/auth/register", {
      username: `user_${testRunId}`,
      email: "not-an-email",
      password: "Password123",
    });
    assert(regInvalidEmail.status === 400, "16. Rejects invalid email format");

    const regInvalidUserChars = await postJson(baseUrl, "/api/auth/register", {
      username: `bad$user{${testRunId}}`,
      email: `baduser_${testRunId}@example.com`,
      password: "Password123",
    });
    assert(regInvalidUserChars.status === 400, "17. Rejects disallowed operator characters in username");

    const regShortPass = await postJson(baseUrl, "/api/auth/register", {
      username: `short_${testRunId}`,
      email: `short_${testRunId}@example.com`,
      password: "12345",
    });
    assert(regShortPass.status === 400, "18. Rejects too-short password (<6 chars)");

    const regBcryptOver72 = await postJson(baseUrl, "/api/auth/register", {
      username: `long73_${testRunId}`,
      email: `long73_${testRunId}@example.com`,
      password: "a".repeat(73),
    });
    assert(regBcryptOver72.status === 400, "19. Rejects >72-byte password instead of silent bcrypt truncation");

    const regMultibyteOver72 = await postJson(baseUrl, "/api/auth/register", {
      username: `utf75_${testRunId}`,
      email: `utf75_${testRunId}@example.com`,
      password: "€".repeat(25),
    });
    assert(
      regMultibyteOver72.status === 400,
      "19b. Rejects multi-byte UTF-8 password exceeding 72 bytes even when char length <= 72",
    );

    const regOver128 = await postJson(baseUrl, "/api/auth/register", {
      username: `long129_${testRunId}`,
      email: `long129_${testRunId}@example.com`,
      password: "a".repeat(129),
    });
    assert(regOver128.status === 400, "20. Rejects excessively long password (>128 chars)");

    const regEmailRaw = `  Alice.User.${testRunId}@Example.COM  `;
    const regEmailNorm = `alice.user.${testRunId}@example.com`;
    const regUsernameRaw = `  Alex Morgan ${testRunId}  `;
    const regUsernameTrim = `Alex Morgan ${testRunId}`;
    createdEmails.push(regEmailNorm);
    createdUsernames.push(regUsernameTrim);

    const regValid = await postJson(baseUrl, "/api/auth/register", {
      username: regUsernameRaw,
      email: regEmailRaw,
      password: "ValidPassword!23",
    });
    assert(
      regValid.status === 201 &&
        regValid.data?.user?.email === regEmailNorm &&
        regValid.data?.user?.username === regUsernameTrim &&
        Boolean(regValid.token),
      "21. Valid registration normalizes email, trims username, returns 201 + JWT cookie",
    );

    // Verify JWT token works against protected /api/auth/get-me
    const meRes = await fetch(`${baseUrl}/api/auth/get-me`, {
      headers: { Cookie: `token=${regValid.token}` },
    });
    const meJson = await meRes.json();
    assert(
      meRes.status === 200 && meJson?.user?.email === regEmailNorm,
      "22. Registered JWT cookie authenticates /api/auth/get-me",
    );

    const regDup = await postJson(baseUrl, "/api/auth/register", {
      username: `Other Name ${testRunId}`,
      email: `ALICE.USER.${testRunId}@example.com`,
      password: "ValidPassword!23",
    });
    assert(regDup.status === 409, "23. Rejects case-variant duplicate email with 409");

    // Concurrent duplicate-key race handling
    const raceEmail = `race_${testRunId}@example.com`;
    createdEmails.push(raceEmail);
    const [raceA, raceB] = await Promise.all([
      postJson(baseUrl, "/api/auth/register", {
        username: `RaceUserA_${testRunId}`,
        email: raceEmail,
        password: "RacePassword123",
      }),
      postJson(baseUrl, "/api/auth/register", {
        username: `RaceUserB_${testRunId}`,
        email: raceEmail,
        password: "RacePassword123",
      }),
    ]);
    const raceStatuses = [raceA.status, raceB.status].sort();
    const raceBodies = JSON.stringify([raceA.data, raceB.data]);
    assert(
      raceStatuses[0] === 201 && raceStatuses[1] === 409 && !raceBodies.includes("E11000"),
      "24. Concurrent duplicate registration race returns 201/409 without Mongo error leakage",
    );

    // ── 4. Login Validation & Legacy Compatibility ────────────────────────────
    console.log("\n--- 4. Login Validation & Legacy Compatibility ---");

    const loginObjInjection = await postJson(baseUrl, "/api/auth/login", {
      email: { $ne: null },
      password: { $ne: "" },
    });
    assert(loginObjInjection.status === 400, "25. Rejects MongoDB operator objects on login");

    const loginArrayBody = await postJson(baseUrl, "/api/auth/login", ["bad"]);
    assert(loginArrayBody.status === 400, "26. Rejects non-object body on login");

    const loginOver128 = await postJson(baseUrl, "/api/auth/login", {
      email: regEmailNorm,
      password: "x".repeat(129),
    });
    assert(loginOver128.status === 400, "27. Rejects >128-char password on login");

    const loginWrongPass = await postJson(baseUrl, "/api/auth/login", {
      email: regEmailNorm,
      password: "WrongPassword99",
    });
    assert(loginWrongPass.status === 401, "28. Rejects invalid password with 401");

    const loginMissingUser = await postJson(baseUrl, "/api/auth/login", {
      email: `nonexistent_${testRunId}@example.com`,
      password: "SomePassword123",
    });
    assert(loginMissingUser.status === 401, "29. Rejects nonexistent account with 401");

    const loginNormalized = await postJson(baseUrl, "/api/auth/login", {
      email: `  ALICE.USER.${testRunId}@EXAMPLE.COM `,
      password: "ValidPassword!23",
    });
    assert(
      loginNormalized.status === 200 &&
        loginNormalized.data?.user?.loginCount === 2 &&
        loginNormalized.data?.user?.isFirstLogin === false &&
        Boolean(loginNormalized.token),
      "30. Case-insensitive/trimmed email login succeeds and increments loginCount",
    );

    // Legacy mixed-case email user with <6 char password
    const legacyEmail = `Legacy.Mixed.${testRunId}@Example.COM`;
    const legacyUsername = `LegacyUser_${testRunId}`;
    createdEmails.push(legacyEmail);
    createdUsernames.push(legacyUsername);
    const legacyHash = await bcrypt.hash("abc", 4);
    await userModel.create({
      username: legacyUsername,
      email: legacyEmail,
      password: legacyHash,
      isFirstLogin: true,
      loginCount: 1,
    });

    const loginLegacy = await postJson(baseUrl, "/api/auth/login", {
      email: `  legacy.mixed.${testRunId}@example.com  `,
      password: "abc",
    });
    assert(
      loginLegacy.status === 200 && loginLegacy.data?.user?.username === legacyUsername,
      "31. Legacy mixed-case email + short-password account logs in seamlessly",
    );

    // ── 5. Google OAuth Security & Account Linking ────────────────────────────
    console.log("\n--- 5. Google OAuth Verification & Safe Linking ---");

    // Config disabled -> 503
    process.env.GOOGLE_AUTH_ENABLED = "false";
    const googleDisabledRes = await postJson(baseUrl, "/api/auth/google", {
      idToken: "dummy.token.value",
    });
    assert(googleDisabledRes.status === 503, "32. Returns 503 when GOOGLE_AUTH_ENABLED=false");

    // Missing GOOGLE_CLIENT_ID -> 503
    delete process.env.GOOGLE_AUTH_ENABLED;
    delete process.env.GOOGLE_CLIENT_ID;
    const googleMissingCfgRes = await postJson(baseUrl, "/api/auth/google", {
      idToken: "dummy.token.value",
    });
    assert(googleMissingCfgRes.status === 503, "33. Returns 503 when GOOGLE_CLIENT_ID is missing");

    // Restore valid test Google config
    process.env.GOOGLE_AUTH_ENABLED = "true";
    process.env.GOOGLE_CLIENT_ID = testClientId;

    const googleMissingToken = await postJson(baseUrl, "/api/auth/google", {});
    assert(googleMissingToken.status === 400, "34. Rejects missing Google idToken");

    const googleObjToken = await postJson(baseUrl, "/api/auth/google", {
      idToken: { $ne: "" },
    });
    assert(googleObjToken.status === 400, "35. Rejects object/operator Google idToken");

    const googleOversizedToken = await postJson(baseUrl, "/api/auth/google", {
      idToken: "t".repeat(9000),
    });
    assert(googleOversizedToken.status === 400, "36. Rejects oversized Google idToken");

    // Invalid/expired credential (verifier throws)
    setGoogleVerifierForTesting(async () => {
      throw new Error("Token used too late (expired)");
    });
    const googleExpiredRes = await postJson(baseUrl, "/api/auth/google", {
      idToken: "expired.google.token",
    });
    assert(googleExpiredRes.status === 401, "37. Rejects expired/invalid Google token with 401");

    // Wrong audience
    setGoogleVerifierForTesting(async () => ({
      sub: `g_sub_wrong_aud_${testRunId}`,
      aud: "completely-wrong-client-id.apps.googleusercontent.com",
      email: regEmailNorm,
      email_verified: true,
      name: "Wrong Aud User",
    }));
    const googleWrongAud = await postJson(baseUrl, "/api/auth/google", {
      idToken: "wrong.aud.token",
    });
    assert(googleWrongAud.status === 401, "38. Rejects Google token with wrong audience");

    // Unverified email (email_verified missing or false) must NOT link local account
    setGoogleVerifierForTesting(async () => ({
      sub: `g_sub_unverified_${testRunId}`,
      aud: testClientId,
      email: regEmailNorm,
      name: "Unverified Missing",
    }));
    const googleMissingVerified = await postJson(baseUrl, "/api/auth/google", {
      idToken: "missing.verified.token",
    });
    assert(googleMissingVerified.status === 401, "39. Rejects Google payload missing email_verified");

    setGoogleVerifierForTesting(async () => ({
      sub: `g_sub_false_${testRunId}`,
      aud: testClientId,
      email: regEmailNorm,
      email_verified: false,
      name: "Unverified False",
    }));
    const googleFalseVerified = await postJson(baseUrl, "/api/auth/google", {
      idToken: "false.verified.token",
    });
    const localUserAfterUnverified = await userModel.findOne({ email: regEmailNorm }).lean();
    assert(
      googleFalseVerified.status === 401 && !localUserAfterUnverified.googleId,
      "40. Rejects email_verified=false and never links existing local account",
    );

    setGoogleVerifierForTesting(async () => ({
      sub: `g_sub_str_true_${testRunId}`,
      aud: testClientId,
      email: regEmailNorm,
      email_verified: "true",
      name: "Coerced String Verified",
    }));
    const googleStringVerified = await postJson(baseUrl, "/api/auth/google", {
      idToken: "string.verified.token",
    });
    assert(
      googleStringVerified.status === 401,
      "40b. Rejects non-boolean email_verified='true'",
    );

    setGoogleVerifierForTesting(async () => ({
      sub: "",
      aud: testClientId,
      email: regEmailNorm,
      email_verified: true,
      name: "Missing Sub User",
    }));
    const googleEmptySub = await postJson(baseUrl, "/api/auth/google", {
      idToken: "empty.sub.token",
    });
    assert(
      googleEmptySub.status === 401,
      "40c. Rejects empty Google sub claim",
    );

    // New verified Google user creation with special-char display name + collision handling
    const sanitizedBase = sanitizeGoogleUsername("<b>Evil$Name</b>", `gnew_${testRunId}@example.com`);
    assert(
      sanitizedBase === "bEvilNameb",
      "41. sanitizeGoogleUsername strips unsafe symbols deterministically",
    );

    // Pre-create colliding username to force deterministic collision resolution
    const collisionBase = `Google User ${testRunId}`;
    createdUsernames.push(collisionBase);
    createdEmails.push(`collider_${testRunId}@example.com`);
    await userModel.create({
      username: collisionBase,
      email: `collider_${testRunId}@example.com`,
      isFirstLogin: true,
      loginCount: 1,
    });

    const newGoogleSub = `g_new_sub_${testRunId}`;
    const newGoogleEmail = `G.New.${testRunId}@Example.COM`;
    const newGoogleEmailNorm = newGoogleEmail.toLowerCase();
    createdEmails.push(newGoogleEmailNorm);
    const expectedCollisionUsername = generateDeterministicUsernameCandidate(
      collisionBase,
      newGoogleSub,
      1,
    );
    createdUsernames.push(expectedCollisionUsername);

    setGoogleVerifierForTesting(async () => ({
      sub: newGoogleSub,
      aud: testClientId,
      email: newGoogleEmail,
      email_verified: true,
      name: collisionBase,
      picture: "https://example.com/avatar.png",
    }));

    const googleNewUserRes = await postJson(baseUrl, "/api/auth/google", {
      idToken: "valid.new.user.token",
    });
    assert(
      googleNewUserRes.status === 200 &&
        googleNewUserRes.data?.user?.isFirstLogin === true &&
        googleNewUserRes.data?.user?.email === newGoogleEmailNorm &&
        googleNewUserRes.data?.user?.username === expectedCollisionUsername &&
        Boolean(googleNewUserRes.token),
      "42. Creates verified Google user with normalized email, deterministic collision username & JWT",
    );

    // Returning Google-linked user
    const googleReturningRes = await postJson(baseUrl, "/api/auth/google", {
      idToken: "valid.returning.user.token",
    });
    assert(
      googleReturningRes.status === 200 &&
        googleReturningRes.data?.user?.isFirstLogin === false &&
        googleReturningRes.data?.user?.loginCount === 2,
      "43. Returning Google user logs in with updated loginCount and isFirstLogin=false",
    );

    // Link verified Google identity onto existing local account
    const linkedSub = `g_link_local_${testRunId}`;
    setGoogleVerifierForTesting(async () => ({
      sub: linkedSub,
      aud: testClientId,
      email: `ALICE.USER.${testRunId}@example.com`,
      email_verified: true,
      name: "Alice Linked",
      picture: "https://example.com/alice.png",
    }));
    const googleLinkRes = await postJson(baseUrl, "/api/auth/google", {
      idToken: "valid.link.local.token",
    });
    const linkedLocalDb = await userModel.findOne({ email: regEmailNorm }).lean();
    assert(
      googleLinkRes.status === 200 &&
        linkedLocalDb.googleId === linkedSub &&
        googleLinkRes.data?.user?.isFirstLogin === false,
      "44. Verified Google identity links safely onto existing local account",
    );

    // Local password login still works after Google linking
    const postLinkPasswordLogin = await postJson(baseUrl, "/api/auth/login", {
      email: regEmailNorm,
      password: "ValidPassword!23",
    });
    assert(
      postLinkPasswordLogin.status === 200,
      "45. Local password login remains compatible after Google linking",
    );

    // Conflicting googleId for already-linked email must return 409
    setGoogleVerifierForTesting(async () => ({
      sub: `g_conflicting_sub_${testRunId}`,
      aud: testClientId,
      email: regEmailNorm,
      email_verified: true,
      name: "Imposter Google Sub",
    }));
    const googleConflictRes = await postJson(baseUrl, "/api/auth/google", {
      idToken: "valid.conflicting.sub.token",
    });
    const userAfterConflict = await userModel.findOne({ email: regEmailNorm }).lean();
    assert(
      googleConflictRes.status === 409 && userAfterConflict.googleId === linkedSub,
      "46. Conflicting Google sub for already-linked email returns 409 and preserves original googleId",
    );

    // Concurrent Google account-linking race on an unlinked local account
    const raceLinkEmail = `race.link.${testRunId}@example.com`;
    const raceLinkUsername = `RaceLinkLocal_${testRunId}`;
    createdEmails.push(raceLinkEmail);
    createdUsernames.push(raceLinkUsername);

    const localRegForLinkRace = await postJson(baseUrl, "/api/auth/register", {
      username: raceLinkUsername,
      email: raceLinkEmail,
      password: "RaceLinkPassword123",
    });
    assert(
      localRegForLinkRace.status === 201,
      "47a. Created unlinked local account for concurrent Google linking test",
    );

    const raceSubA = `g_race_link_A_${testRunId}`;
    const raceSubB = `g_race_link_B_${testRunId}`;
    setGoogleVerifierForTesting(async ({ idToken }) => ({
      sub: idToken === "race-link-token-A" ? raceSubA : raceSubB,
      aud: testClientId,
      email: raceLinkEmail,
      email_verified: true,
      name: "Concurrent Link User",
    }));

    const [linkRaceResA, linkRaceResB] = await Promise.all([
      postJson(baseUrl, "/api/auth/google", { idToken: "race-link-token-A" }),
      postJson(baseUrl, "/api/auth/google", { idToken: "race-link-token-B" }),
    ]);

    const linkRacePair = [
      { sub: raceSubA, token: "race-link-token-A", res: linkRaceResA },
      { sub: raceSubB, token: "race-link-token-B", res: linkRaceResB },
    ];
    const winners = linkRacePair.filter((item) => item.res.status === 200);
    const losers = linkRacePair.filter((item) => item.res.status === 409);
    const dbAfterLinkRace = await userModel.findOne({ email: raceLinkEmail }).lean();

    assert(
      winners.length === 1 &&
        losers.length === 1 &&
        Boolean(winners[0].res.token) &&
        !losers[0].res.token &&
        !losers[0].res.setCookie.includes("token=") &&
        dbAfterLinkRace?.googleId === winners[0].sub &&
        dbAfterLinkRace?.loginCount === 2,
      "47b. Concurrent Google linking admits one (200 + JWT), rejects one (409, no JWT), and retains winning googleId",
    );

    // Losing identity cannot subsequently log in
    const postRaceLoserRetry = await postJson(baseUrl, "/api/auth/google", {
      idToken: losers[0].token,
    });
    const dbAfterLoserRetry = await userModel.findOne({ email: raceLinkEmail }).lean();
    assert(
      postRaceLoserRetry.status === 409 &&
        !postRaceLoserRetry.token &&
        dbAfterLoserRetry?.googleId === winners[0].sub,
      "47c. Losing Google identity is subsequently rejected with 409 and no JWT",
    );

    // Concurrent new Google user creation with identical display name & distinct Google IDs
    const sharedDisplayName = `Shared Name ${testRunId}`;
    const concurrentEmail1 = `shared1_${testRunId}@example.com`;
    const concurrentEmail2 = `shared2_${testRunId}@example.com`;
    const concurrentSub1 = `g_concurrent_1_${testRunId}`;
    const concurrentSub2 = `g_concurrent_2_${testRunId}`;
    createdEmails.push(concurrentEmail1, concurrentEmail2);

    setGoogleVerifierForTesting(async ({ idToken }) => {
      if (idToken === "concurrent-new-1") {
        return {
          sub: concurrentSub1,
          aud: testClientId,
          email: concurrentEmail1,
          email_verified: true,
          name: sharedDisplayName,
        };
      }
      return {
        sub: concurrentSub2,
        aud: testClientId,
        email: concurrentEmail2,
        email_verified: true,
        name: sharedDisplayName,
      };
    });

    const [newGoogleA, newGoogleB] = await Promise.all([
      postJson(baseUrl, "/api/auth/google", { idToken: "concurrent-new-1" }),
      postJson(baseUrl, "/api/auth/google", { idToken: "concurrent-new-2" }),
    ]);

    const uA = newGoogleA.data?.user?.username;
    const uB = newGoogleB.data?.user?.username;
    if (uA) createdUsernames.push(uA);
    if (uB) createdUsernames.push(uB);

    assert(
      newGoogleA.status === 200 &&
        newGoogleB.status === 200 &&
        Boolean(uA) &&
        Boolean(uB) &&
        uA !== uB,
      "48. Concurrent new Google users with same display name receive distinct non-duplicate usernames",
    );

    // Verify resolveGoogleAuthConfig sanity when env is valid
    const resolved = resolveGoogleAuthConfig({
      NODE_ENV: "production",
      GOOGLE_CLIENT_ID: testClientId,
    });
    assert(
      resolved.enabled && resolved.configured && resolved.clientId === testClientId,
      "49. resolveGoogleAuthConfig returns configured client ID cleanly",
    );
  } catch (err) {
    console.error("Auth hardening test suite error:", err);
    assert(false, "Auth Suite Execution", err?.message || String(err));
  } finally {
    setGoogleVerifierForTesting(null);

    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;

    if (originalGoogleClientId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = originalGoogleClientId;

    if (originalGoogleEnabled === undefined) delete process.env.GOOGLE_AUTH_ENABLED;
    else process.env.GOOGLE_AUTH_ENABLED = originalGoogleEnabled;

    if (mongoose.connection.readyState === 1) {
      try {
        await userModel.deleteMany({
          $or: [
            { email: { $in: createdEmails } },
            { username: { $in: createdUsernames } },
          ],
        });
      } catch (cleanupErr) {
        console.error("Test cleanup warning:", cleanupErr?.message || cleanupErr);
      }
    }

    if (server) {
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      await new Promise((resolve) => server.close(resolve));
    }

    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }

    const total = results.length;
    const passed = results.filter((r) => r.status === "PASS").length;
    const failed = results.filter((r) => r.status === "FAIL").length;
    console.log("\n=================================================================");
    console.log(`SUMMARY: TOTAL=${total} | PASSED=${passed} | FAILED=${failed}`);
    console.log("=================================================================");
    process.exitCode = failed > 0 ? 1 : 0;
  }
}

runAuthHardeningTests();

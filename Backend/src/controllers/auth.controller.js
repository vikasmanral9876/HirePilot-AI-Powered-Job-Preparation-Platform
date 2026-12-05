const userModel = require("../models/user.model");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const tokenBlacklistModel = require("../models/blacklist.model");
const { OAuth2Client } = require("google-auth-library");
const {
  isPlainObject,
  buildExactCaseInsensitiveRegex,
  validateAndNormalizeEmail,
  validateAndNormalizeUsername,
  validateRegistrationPassword,
  validateLoginPassword,
  validateGoogleIdTokenInput,
  sanitizeGoogleUsername,
  generateDeterministicUsernameCandidate,
  resolveGoogleAuthConfig,
} = require("../utils/authValidation");

let cachedGoogleClient = null;
let cachedGoogleClientId = null;
let testGoogleVerifier = null;

function getGoogleOAuthClient(clientId) {
  if (!cachedGoogleClient || cachedGoogleClientId !== clientId) {
    cachedGoogleClient = new OAuth2Client(clientId);
    cachedGoogleClientId = clientId;
  }
  return cachedGoogleClient;
}

/**
 * Allows automated non-production tests to mock Google ID token verification.
 */
function setGoogleVerifierForTesting(verifierFn) {
  if (process.env.NODE_ENV === "production") {
    throw new Error("setGoogleVerifierForTesting cannot be used in production.");
  }
  testGoogleVerifier = typeof verifierFn === "function" ? verifierFn : null;
}

async function verifyGoogleIdToken(idToken, clientId) {
  if (process.env.NODE_ENV !== "production" && testGoogleVerifier) {
    return testGoogleVerifier({ idToken, audience: clientId });
  }
  const client = getGoogleOAuthClient(clientId);
  const ticket = await client.verifyIdToken({
    idToken,
    audience: clientId,
  });
  return ticket.getPayload();
}

async function findUserByEmailWithFallback(normalizedEmail, { selectPassword = false } = {}) {
  const applySelect = (query) => (selectPassword ? query.select("+password") : query);
  let user = await applySelect(userModel.findOne({ email: normalizedEmail }));
  if (!user) {
    user = await applySelect(
      userModel.findOne({ email: buildExactCaseInsensitiveRegex(normalizedEmail) }),
    );
  }
  return user;
}

function isDuplicateKeyError(err) {
  if (!err) return false;
  return err.code === 11000 || err.cause?.code === 11000;
}

function getDuplicateKeyFields(err) {
  if (!isDuplicateKeyError(err)) return [];
  const source = err.code === 11000 ? err : err.cause;
  if (source?.keyPattern && typeof source.keyPattern === "object") {
    return Object.keys(source.keyPattern);
  }
  if (source?.keyValue && typeof source.keyValue === "object") {
    return Object.keys(source.keyValue);
  }
  return [];
}

const isProduction = process.env.NODE_ENV === "production";

const getAuthCookieOptions = () => ({
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? "none" : "lax",
  maxAge: 24 * 60 * 60 * 1000, // 1 day, matching JWT expiration
});

const getClearCookieOptions = () => ({
  httpOnly: true,
  secure: isProduction,
  sameSite: isProduction ? "none" : "lax",
});

/**
 * @name registerUserController
 * @description Register a new user, expects username, email and password in the request body
 * @access Public
 */

async function registerUserController(req, res) {
  try {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        message: "Please provide username, email and password",
      });
    }

    const { username: rawUsername, email: rawEmail, password: rawPassword } = req.body;
    if (rawUsername === undefined || rawUsername === null || rawEmail === undefined || rawEmail === null || rawPassword === undefined || rawPassword === null) {
      return res.status(400).json({
        message: "Please provide username, email and password",
      });
    }

    const usernameCheck = validateAndNormalizeUsername(rawUsername);
    if (!usernameCheck.valid) {
      return res.status(400).json({
        message: usernameCheck.message,
      });
    }

    const emailCheck = validateAndNormalizeEmail(rawEmail);
    if (!emailCheck.valid) {
      return res.status(400).json({
        message: emailCheck.message,
      });
    }

    const passwordCheck = validateRegistrationPassword(rawPassword);
    if (!passwordCheck.valid) {
      return res.status(400).json({
        message: passwordCheck.message,
      });
    }

    const { username } = usernameCheck;
    const { email } = emailCheck;
    const { password } = passwordCheck;

    const isUserAlreadyExists = await userModel
      .findOne({
        $or: [
          { username },
          { email },
          { email: buildExactCaseInsensitiveRegex(email) },
        ],
      })
      .select("_id")
      .lean();

    if (isUserAlreadyExists) {
      return res.status(409).json({
        message: "Account already exists with this email address or username",
      });
    }
    const hash = await bcrypt.hash(password, 10);

    const user = await userModel.create({
      username,
      email,
      password: hash,
      isFirstLogin: true,
      loginCount: 1,
    });

    const token = jwt.sign(
      { id: user._id, username: user.username },
      process.env.JWT_SECRET,
      { expiresIn: "1d" },
    );

    res.cookie("token", token, getAuthCookieOptions());

    res.status(201).json({
      message: "User registered successfully",
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        avatar: user.avatar || null,
        isFirstLogin: true,
        loginCount: 1,
      },
    });
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      return res.status(409).json({
        message: "Account already exists with this email address or username",
      });
    }
    console.error("Error in registerUserController:", error);
    res.status(500).json({
      message: "Failed to register user",
    });
  }
}

/**
 * @name loginUserController
 * @description login a new user, expects email and password in the request body
 * @access Public
 */

async function loginUserController(req, res) {
  try {
    if (!isPlainObject(req.body)) {
      return res.status(400).json({
        message: "Please provide email and password",
      });
    }

    const { email: rawEmail, password: rawPassword } = req.body;

    if (rawEmail === undefined || rawEmail === null || rawEmail === "" || rawPassword === undefined || rawPassword === null || rawPassword === "") {
      return res.status(400).json({
        message: "Please provide email and password",
      });
    }

    const emailCheck = validateAndNormalizeEmail(rawEmail);
    if (!emailCheck.valid) {
      return res.status(400).json({
        message: emailCheck.message,
      });
    }

    const passwordCheck = validateLoginPassword(rawPassword);
    if (!passwordCheck.valid) {
      return res.status(400).json({
        message: passwordCheck.message,
      });
    }

    const user = await findUserByEmailWithFallback(emailCheck.email, {
      selectPassword: true,
    });

    if (!user || !user.password) {
      return res.status(401).json({
        message: "Invalid email or password",
      });
    }

    const isPasswordValid = await bcrypt.compare(passwordCheck.password, user.password);

    if (!isPasswordValid) {
      return res.status(401).json({
        message: "Invalid email or password",
      });
    }

    // Returning user logging in: increment login count and mark isFirstLogin as false
    const count = typeof user.loginCount === "number" ? user.loginCount : 1;
    user.loginCount = count + 1;
    user.isFirstLogin = false;
    await user.save();

    const token = jwt.sign(
      { id: user._id, username: user.username },
      process.env.JWT_SECRET,
      { expiresIn: "1d" },
    );

    res.cookie("token", token, getAuthCookieOptions());
    res.status(200).json({
      message: "User loggedIn successfully.",
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        avatar: user.avatar || null,
        isFirstLogin: false,
        loginCount: user.loginCount,
      },
    });
  } catch (error) {
    console.error("Error in loginUserController:", error);
    res.status(500).json({
      message: "Failed to login user",
    });
  }
}

/**
 * @name logoutUserController
 * @description clear token from user cookie and add the token in blacklist 
 * @access Public
 */
async function logoutUserController(req, res) {
  try {
    const token = req.cookies?.token;

    if (token) {
      await tokenBlacklistModel.create({ token });
    }
    res.clearCookie("token", getClearCookieOptions());

    res.status(200).json({
      message: "User logged out successfully",
    });
  } catch (error) {
    console.error("Error in logoutUserController:", error);
    res.status(500).json({
      message: error.message || "Failed to logout user",
    });
  }
}

/**
 * @name getMeController
 * @description get the current logged in user details.
 * @access Public
 */
async function getMeController(req, res) {
  try {
    const user = await userModel.findById(req.user.id).select("-password -__v").lean();
    if (!user) {
      return res.status(404).json({
        message: "User not found",
      });
    }

    const isFirst =
      typeof user.isFirstLogin === "boolean"
        ? user.isFirstLogin
        : typeof user.loginCount === "number"
        ? user.loginCount <= 1
        : true;

    res.status(200).json({
      message: "User detail fetched successfully.",
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        avatar: user.avatar || null,
        isFirstLogin: isFirst,
        loginCount: user.loginCount || 1,
      },
    });
  } catch (error) {
    console.error("Error in getMeController:", error);
    res.status(500).json({
      message: "Failed to fetch user details",
    });
  }
}

/**
 * @name googleAuthController
 * @description Verify Google ID token and login or create user
 * @access Public
 */
async function googleAuthController(req, res) {
  const googleConfig = resolveGoogleAuthConfig(process.env);
  if (!googleConfig.enabled || !googleConfig.configured) {
    return res.status(503).json({
      message: "Google authentication is not available.",
    });
  }

  if (!isPlainObject(req.body)) {
    return res.status(400).json({
      message: "Google ID token is required.",
    });
  }

  const tokenCheck = validateGoogleIdTokenInput(req.body.idToken);
  if (!tokenCheck.valid) {
    return res.status(400).json({
      message: tokenCheck.message,
    });
  }

  let payload;
  try {
    payload = await verifyGoogleIdToken(tokenCheck.idToken, googleConfig.clientId);
  } catch (error) {
    console.error("Google auth verification failed:", error?.message || error);
    return res.status(401).json({
      message: "Google authentication failed. Invalid or expired token.",
    });
  }

  try {
    if (!isPlainObject(payload) || typeof payload.sub !== "string" || !payload.sub.trim() || payload.sub.length > 255) {
      return res.status(401).json({
        message: "Invalid Google token payload.",
      });
    }

    const audMatches = Array.isArray(payload.aud)
      ? payload.aud.includes(googleConfig.clientId)
      : payload.aud === googleConfig.clientId;
    if (!audMatches) {
      return res.status(401).json({
        message: "Google token audience mismatch.",
      });
    }

    if (payload.email_verified !== true) {
      return res.status(401).json({
        message: "Google account email is not verified.",
      });
    }

    const emailCheck = validateAndNormalizeEmail(payload.email);
    if (!emailCheck.valid) {
      return res.status(401).json({
        message: "Invalid Google token payload.",
      });
    }

    const googleId = payload.sub.trim();
    const normalizedEmail = emailCheck.email;
    const rawPicture =
      typeof payload.picture === "string" &&
      /^https?:\/\//i.test(payload.picture.trim()) &&
      payload.picture.trim().length <= 2048
        ? payload.picture.trim()
        : null;

    // 1. Lookup by verified googleId first; fall back to verified normalized email
    let user = await userModel.findOne({ googleId });
    if (!user) {
      user = await findUserByEmailWithFallback(normalizedEmail);
    }

    let isFirstTime = false;

    if (user) {
      if (user.googleId && user.googleId !== googleId) {
        return res.status(409).json({
          message: "This email address is already linked to a different Google account.",
        });
      }

      const linkSetFields = {
        googleId,
        isFirstLogin: false,
      };
      if (!user.avatar && rawPicture) {
        linkSetFields.avatar = rawPicture;
      }

      const updatedUser = await userModel.findOneAndUpdate(
        {
          _id: user._id,
          $or: [
            { googleId: { $exists: false } },
            { googleId: null },
            { googleId: "" },
            { googleId },
          ],
        },
        {
          $set: linkSetFields,
          $inc: { loginCount: 1 },
        },
        { returnDocument: "after" },
      );

      if (!updatedUser) {
        const currentRecord = await userModel
          .findById(user._id)
          .select("googleId")
          .lean();
        if (!currentRecord) {
          return res.status(401).json({
            message: "Account not found.",
          });
        }
        return res.status(409).json({
          message: "This email address is already linked to a different Google account.",
        });
      }

      user = updatedUser;
      isFirstTime = false;
    } else {
      // 2. New user: sanitize display name and resolve username collisions deterministically
      const baseUsername = sanitizeGoogleUsername(payload.name, normalizedEmail);
      let createdUser = null;

      for (let attempt = 0; attempt <= 10; attempt += 1) {
        const candidateUsername = generateDeterministicUsernameCandidate(
          baseUsername,
          googleId,
          attempt,
        );
        const existingUsername = await userModel
          .findOne({ username: candidateUsername })
          .select("_id")
          .lean();
        if (existingUsername) {
          continue;
        }

        try {
          createdUser = await userModel.create({
            username: candidateUsername,
            email: normalizedEmail,
            googleId,
            avatar: rawPicture,
            isFirstLogin: true,
            loginCount: 1,
          });
          break;
        } catch (createErr) {
          const dupFields = getDuplicateKeyFields(createErr);
          if (dupFields.includes("username") && !dupFields.includes("email") && !dupFields.includes("googleId")) {
            continue;
          }
          if (isDuplicateKeyError(createErr)) {
            return res.status(409).json({
              message: "Account already exists with this email address",
            });
          }
          throw createErr;
        }
      }

      if (!createdUser) {
        return res.status(409).json({
          message: "Unable to allocate a unique username for Google account",
        });
      }

      user = createdUser;
      isFirstTime = true;
    }

    // 3. Generate standard HirePilot JWT
    const token = jwt.sign(
      { id: user._id, username: user.username },
      process.env.JWT_SECRET,
      { expiresIn: "1d" }
    );

    res.cookie("token", token, getAuthCookieOptions());

    return res.status(200).json({
      message: "Google login successful",
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        avatar: user.avatar || null,
        isFirstLogin: isFirstTime,
        loginCount: user.loginCount || 1,
      },
    });
  } catch (error) {
    console.error("Error in googleAuthController:", error);
    return res.status(500).json({
      message: "Google authentication failed. Please try again later.",
    });
  }
}

module.exports = {
  registerUserController,
  loginUserController,
  logoutUserController,
  getMeController,
  googleAuthController,
  setGoogleVerifierForTesting,
};

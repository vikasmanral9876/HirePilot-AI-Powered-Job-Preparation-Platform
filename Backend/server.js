require("dotenv").config();
const { validateStartupConfig } = require("./src/utils/authValidation");

// Validate critical environment variables at startup without leaking values
const configValidation = validateStartupConfig(process.env);

for (const warning of configValidation.warnings) {
  console.warn(`[CONFIG WARNING] ${warning}`);
}

if (configValidation.errors.length > 0) {
  console.error(
    `[CONFIG ERROR]\n` +
      configValidation.errors.map((e) => ` - ${e}`).join("\n"),
  );
}

if (configValidation.missingRequired.length > 0) {
  console.warn(
    `[CONFIG WARNING] Missing or invalid required environment variables:\n` +
      configValidation.missingRequired.map((k) => ` - ${k}`).join("\n") +
      `\nPlease verify your environment configuration.`,
  );
}

if (!configValidation.ok) {
  console.error("[FATAL] Startup aborted due to missing or invalid configuration.");
  process.exit(1);
}

const app = require("./src/app");
const { connectToDB, closeDB } = require("./src/config/database");
const { startServer } = require("./src/config/shutdown");

const PORT = process.env.PORT || 3000;

startServer({
  app,
  port: PORT,
  connectToDB,
  closeDb: closeDB,
  registerSignals: true,
  onShutdownComplete: (result) => {
    process.exit(result.hadErrors ? 1 : 0);
  },
}).catch((err) => {
  console.error("[FATAL] Server startup failed:", err?.message || err);
  process.exit(1);
});
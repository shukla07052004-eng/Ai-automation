import { config as dotenvConfig } from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { existsSync, mkdirSync } from "fs";

dotenvConfig();

const __dirname = dirname(fileURLToPath(import.meta.url));
const BASE_DIR = resolve(__dirname, "..");

function envBool(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  return ["1", "true", "yes", "y", "on"].includes(raw.trim().toLowerCase());
}

function envInt(name, defaultValue) {
  const raw = process.env[name];
  if (raw === undefined) return defaultValue;
  const parsed = parseInt(raw, 10);
  return Number.isNaN(parsed) ? defaultValue : parsed;
}

function envPath(name, defaultValue) {
  const raw = process.env[name];
  if (!raw) return defaultValue;
  return resolve(raw);
}

export class Settings {
  constructor() {
    this.websiteUrl = process.env.TRAINING_URL || "https://ai-for-all.in";
    this.allowedDomains = ["ai-for-all.in", "www.ai-for-all.in"];

    this.baseDir = BASE_DIR;
    this.browserProfileDir = envPath("TRAINING_BROWSER_PROFILE_DIR", resolve(BASE_DIR, "browser_profile"));
    this.screenshotsDir = envPath("TRAINING_SCREENSHOTS_DIR", resolve(BASE_DIR, "screenshots"));
    this.logsDir = envPath("TRAINING_LOGS_DIR", resolve(BASE_DIR, "logs"));
    this.learnedWorkflowFile = resolve(this.logsDir, "learned_workflow.json");
    this.batchProgressFile = resolve(this.logsDir, "batch_progress.json");
    this.subUserProgressFile = resolve(this.logsDir, "sub_user_progress.json");
    this.usersFile = envPath("TRAINING_USERS_FILE", resolve(BASE_DIR, "users.csv"));

    this.headless = envBool("TRAINING_HEADLESS", false);
    this.slowMoMs = envInt("TRAINING_SLOW_MO_MS", 50);
    this.browserChannel = process.env.TRAINING_BROWSER_CHANNEL || "chromium";
    this.browserDebuggingPort = envInt("TRAINING_BROWSER_DEBUGGING_PORT", 9222);
    this.browserCdpUrl = process.env.TRAINING_BROWSER_CDP_URL || null;
    this.maximizeBrowser = envBool("TRAINING_MAXIMIZE_BROWSER", true);

    this.viewportWidth = envInt("TRAINING_VIEWPORT_WIDTH", 1920);
    this.viewportHeight = envInt("TRAINING_VIEWPORT_HEIGHT", 1080);
    this.actionTimeoutMs = envInt("TRAINING_ACTION_TIMEOUT_MS", 15000);
    this.navigationTimeoutMs = envInt("TRAINING_NAVIGATION_TIMEOUT_MS", 45000);
    this.pageIdleTimeoutMs = envInt("TRAINING_PAGE_IDLE_TIMEOUT_MS", 10000);
    this.waitAfterClickMs = envInt("TRAINING_WAIT_AFTER_CLICK_MS", 900);
    this.videoWaitSeconds = envInt("TRAINING_VIDEO_WAIT_SECONDS", 12);

    this.maxClickRetries = envInt("TRAINING_CLICK_RETRIES", 3);
    this.maxRounds = envInt("TRAINING_MAX_ROUNDS", 1000);
    this.stalledRoundLimit = envInt("TRAINING_STALLED_ROUNDS", 4);
    this.expectedLessonsPerUser = envInt("TRAINING_EXPECTED_LESSONS", 14);
    this.maxUsersPerBatch = envInt("TRAINING_MAX_USERS", 150);
    this.sectionSettleMs = envInt("TRAINING_SECTION_SETTLE_MS", 1500);
    this.usersFilePollSeconds = envInt("TRAINING_USERS_FILE_POLL_SECONDS", 10);
    this.usersFileWaitSeconds = envInt("TRAINING_USERS_FILE_WAIT_SECONDS", 0);
    this.subUserRetries = envInt("TRAINING_SUB_USER_RETRIES", 3);

    this.manualStart = envBool("TRAINING_MANUAL_START", true);
    this.autoLogin = envBool("TRAINING_AUTO_LOGIN", false);
    this.perUserProfiles = envBool("TRAINING_PER_USER_PROFILES", true);
    this.testAnswers = envBool("TRAINING_TEST_ANSWERS", false);

    this.ensureDirectories();
  }

  ensureDirectories() {
    for (const path of [
      this.browserProfileDir,
      this.screenshotsDir,
      this.logsDir,
    ]) {
      if (!existsSync(path)) mkdirSync(path, { recursive: true });
    }
  }
}

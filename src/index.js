import { Settings } from "./config.js";
import { createLogger } from "./logger.js";
import { BrowserController } from "./browser-controller.js";
import { TrainingWorkflow } from "./workflow.js";

async function main() {
  const settings = new Settings();
  const logger = createLogger(settings.logsDir, process.argv.includes("--verbose"));
  logger.info("Starting AI For All training automation");
  logger.info(`Website: ${settings.websiteUrl}`);
  logger.info(`Headless: ${settings.headless}`);
  logger.info(`Expected lessons: ${settings.expectedLessonsPerUser}`);

  const browser = new BrowserController(settings, logger);
  try {
    await browser.start();
    await browser.goto(settings.websiteUrl);
    const workflow = new TrainingWorkflow(browser, settings, logger);
    const completed = await workflow.run();
    if (completed) {
      logger.info("Training automation finished successfully.");
      process.exit(0);
    }
    logger.warning("Training automation stopped before confirmed completion.");
    process.exit(2);
  } catch (exc) {
    logger.error(`Fatal automation error: ${exc.message}`);
    try { await browser.screenshot("fatal_error"); } catch {}
    process.exit(1);
  } finally {
    await browser.close();
  }
}

main();

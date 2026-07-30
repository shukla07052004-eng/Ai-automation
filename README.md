# AI For All Training Automation (Node.js + Playwright)

Complete browser automation for https://ai-for-all.in training progression.

## Project Status

This is a **partial port** of the Python automation to Node.js / Playwright.

### Files Included
- `src/browser-controller.js` — Browser automation engine (PARTIAL — see below)
- `src/config.js` — Settings & environment variables
- `src/learning.js` — Learned workflow cache
- `src/logger.js` — Simple file+console logger
- `src/quiz-answers.js` — Known quiz answer bank
- `src/selectors.js` — Label & keyword constants
- `src/index.js` — Main entry point
- `package.json` — Dependencies
- `.env.example` — Configuration template

### CRITICAL: Incomplete Files

**`src/browser-controller.js`** is missing the second half of the class methods.  
**`src/workflow.js`** is NOT yet created — it was too large to generate in one turn.

You must:
1. Append the remaining `browser-controller.js` code from the assistant's previous message.
2. Create `src/workflow.js` using the code provided in the assistant's previous message.

## Install

```bash
cd ai-for-all-automation
npm install
npx playwright install chromium
cp .env.example .env
# Edit .env if needed
```

## Run

```bash
npm start
# or
node src/index.js
# verbose logging
node src/index.js --verbose
```

## What It Does

1. Opens a visible Chromium browser at `https://ai-for-all.in`
2. Pauses for you to log in manually (OTP/CAPTCHA/human steps)
3. Press Enter in terminal to start automation
4. Automatically progresses through all 14 lessons by:
   - Clicking Start / Resume / Continue / Next / Finish
   - Scrolling and reading documents
   - Opening cards, flip cards, hotspots
   - Answering known quizzes from the local answer bank
   - Handling drag-and-drop and text-input activities
   - Detecting and dismissing popups
5. Pauses again if it hits an unknown quiz, CAPTCHA, or gets stuck
6. Saves screenshots to `screenshots/` and logs to `logs/`

## Environment Variables

See `.env.example` for all options.

Key ones:
- `TRAINING_URL=https://ai-for-all.in`
- `TRAINING_HEADLESS=false`
- `TRAINING_EXPECTED_LESSONS=14`
- `TRAINING_TEST_ANSWERS=false`
- `TRAINING_MANUAL_START=true`

## Notes

- The automation **never** calls backend APIs or bypasses authentication.
- Login, OTP, and CAPTCHA must be done manually in the visible browser.
- The browser profile is persisted in `browser_profile/` so login sessions survive between runs.

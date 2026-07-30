import { QUIZ_ANSWER_BANK } from "./quiz-answers.js";
import { LearningStore, normalizeUrlPattern } from "./learning.js";
import {
  AUTH_OR_HUMAN_CHALLENGE_WORDS,
  DOC_ACTION_LABELS,
  DOC_CLOSE_LABELS,
  LESSON_ADVANCE_LABELS,
  PAGE_TASK_ACTION_LABELS,
  POPUP_ACTION_LABELS,
  PRIMARY_ACTION_LABELS,
  QUIZ_SUBMIT_LABELS,
  QUIZ_WORDS,
} from "./selectors.js";

function normalizeQuizText(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function textSimilarity(left, right) {
  if (!left || !right) return 0;
  const leftTokens = new Set(left.split(" "));
  const rightTokens = new Set(right.split(" "));
  const tokenScore = (2 * [...leftTokens].filter((x) => rightTokens.has(x)).length) / Math.max(1, leftTokens.size + rightTokens.size);
  let common = 0;
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    if (left[i] === right[i]) common++;
  }
  const sequenceScore = common / Math.max(left.length, right.length);
  return Math.max(tokenScore, sequenceScore);
}

function meaningfulQuizTokens(text) {
  const stopwords = new Set([
    "a", "an", "and", "are", "as", "be", "by", "can", "choose", "correct", "for", "from", "in", "is", "it", "of", "on", "or", "question", "select", "the", "this", "to", "what", "which", "with",
  ]);
  return new Set(normalizeQuizText(text).split(" ").filter((token) => token.length > 2 && !stopwords.has(token)));
}

export class TrainingWorkflow {
  constructor(browser, settings, logger) {
    this.browser = browser;
    this.settings = settings;
    this.logger = logger;
    this.learning = new LearningStore(settings.learnedWorkflowFile);
    this.samePageActionCounts = new Map();
    this.failedQuizOptions = new Map();
    this.successfulQuizOptions = new Map();
    this.learnedQuizAnswers = new Map();
    this.loopRecoveryCounts = new Map();
    this.lastCheckpointUrl = null;
  }

  async run({ userLabel = null, allowManualStart = true } = {}) {
    const page = this.browser.requirePage();
    let lessonCount = 0;
    const labelPrefix = userLabel ? ` for ${userLabel}` : "";

    if (this.settings.manualStart && allowManualStart) {
      await this.browser.pauseForHuman(`Log in${labelPrefix}, complete OTP/CAPTCHA if needed, open the Training Dashboard, then continue.`);
    }

    let stalledRounds = 0;
    for (let roundNumber = 1; roundNumber <= this.settings.maxRounds; roundNumber++) {
      this.logger.info(`Workflow round ${roundNumber}/${this.settings.maxRounds}${labelPrefix}. Lesson progress: ${lessonCount}/${this.settings.expectedLessonsPerUser}`);
      await this.browser.closeExtraPages();
      await this.browser.waitReady();
      page = this.browser.requirePage();

      if (!this.isAllowedDomain(page.url())) {
        await this.browser.pauseForHuman(`The browser is outside ai-for-all.in (${page.url()}). Navigate back to the training dashboard.`);
        stalledRounds = 0;
        continue;
      }

      const text = (await this.browser.bodyText()).toLowerCase();
      if (this.hasCompletionText(text)) {
        this.logger.info(`Completion/certificate text detected${labelPrefix}. Automation finished.`);
        await this.browser.screenshot("completed");
        return true;
      }

      if (this.hasAny(text, AUTH_OR_HUMAN_CHALLENGE_WORDS)) {
        await this.browser.screenshot("human_auth_required");
        await this.browser.pauseForHuman("Authentication or a human verification challenge is visible. Complete it manually.");
        stalledRounds = 0;
        continue;
      }

      if (await this.handlePopups()) {
        stalledRounds = 0;
        continue;
      }

      let actionLabel = await this.tryGuidedLessonAction(text);
      if (actionLabel) {
        lessonCount = await this.afterProgressionAction(actionLabel, lessonCount);
        if (lessonCount >= this.settings.expectedLessonsPerUser) {
          if (await this.confirmTrainingComplete(labelPrefix)) return true;
        }
        stalledRounds = 0;
        continue;
      }

      if (await this.handleQuizIfPresent(text)) {
        stalledRounds = 0;
        continue;
      }

      actionLabel = await this.tryPageTaskAction();
      if (actionLabel) {
        lessonCount = await this.afterProgressionAction(actionLabel, lessonCount);
        if (lessonCount >= this.settings.expectedLessonsPerUser) {
          if (await this.confirmTrainingComplete(labelPrefix)) return true;
        }
        stalledRounds = 0;
        continue;
      }

      actionLabel = await this.tryLearnedAction(page.url());
      if (actionLabel) {
        lessonCount = await this.afterProgressionAction(actionLabel, lessonCount);
        if (lessonCount >= this.settings.expectedLessonsPerUser) {
          if (await this.confirmTrainingComplete(labelPrefix)) return true;
        }
        stalledRounds = 0;
        continue;
      }

      actionLabel = await this.tryPrimaryAction(page.url());
      if (actionLabel) {
        lessonCount = await this.afterProgressionAction(actionLabel, lessonCount);
        if (lessonCount >= this.settings.expectedLessonsPerUser) {
          if (await this.confirmTrainingComplete(labelPrefix)) return true;
        }
        stalledRounds = 0;
        continue;
      }

      if (await this.browser.pressPlayIfVideoIsWaiting()) {
        stalledRounds = 0;
        continue;
      }

      actionLabel = await this.scrollAndTryAgain(page.url());
      if (actionLabel) {
        lessonCount = await this.afterProgressionAction(actionLabel, lessonCount);
        if (lessonCount >= this.settings.expectedLessonsPerUser) {
          if (await this.confirmTrainingComplete(labelPrefix)) return true;
        }
        stalledRounds = 0;
        continue;
      }

      stalledRounds++;
      this.logger.warning(`No safe deterministic action found. Stalled round ${stalledRounds}.`);
      await this.browser.screenshot(`stalled_round_${stalledRounds}`);

      if (stalledRounds >= this.settings.stalledRoundLimit) {
        if (await this.recoverStalledLoop(stalledRounds)) {
          stalledRounds = 0;
          continue;
        }
        await this.browser.pauseForHuman(
          "No safe progression control was found. Click the next appropriate training control manually, " +
          "or adjust the page until a Continue/Next/Start/Resume/Finish control is visible."
        );
        stalledRounds = 0;
      }
    }

    this.logger.error("Maximum workflow rounds reached before completion.");
    await this.browser.screenshot("max_rounds_reached");
    return false;
  }

  async confirmTrainingComplete(labelPrefix) {
    const text = (await this.browser.bodyText()).toLowerCase();
    if (this.hasCompletionText(text)) {
      this.logger.info(`Expected lessons and completion text detected${labelPrefix}.`);
      await this.browser.screenshot("completed");
      return true;
    }
    this.logger.info(`Expected lesson count reached${labelPrefix}; no final completion text found yet, continuing current training page.`);
    return false;
  }

  async handlePopups() {
    const page = this.browser.requirePage();
    const popupRoots = [
      page.locator("[role='dialog']"),
      page.locator(".modal, .ant-modal, .MuiDialog-root, .chakra-modal__content"),
      page.locator("[aria-modal='true']"),
    ];
    for (const root of popupRoots) {
      let count;
      try { count = Math.min(await root.count(), 4); } catch { continue; }
      for (let index = 0; index < count; index++) {
        const popup = root.nth(index);
        try { if (!(await popup.isVisible({ timeout: 1000 }))) continue; } catch { continue; }
        let popupText;
        try { popupText = (await popup.innerText({ timeout: 1000 })).toLowerCase(); } catch { popupText = ""; }
        if (this.looksLikeReadingMaterial(popupText)) {
          this.logger.info("Reading-material dialog is visible; leaving it for the lesson reader.");
          continue;
        }
        for (const label of POPUP_ACTION_LABELS) {
          if (await this.browser.clickByLabel(label, popup)) {
            this.logger.info(`Handled popup with ${label}`);
            return true;
          }
        }
      }
    }
    return false;
  }

  async logActivity(activityType, action, retry, success, reason, { screenshot = false } = {}) {
    const status = success ? "success" : "failure";
    this.logger.info(`Activity log | type=${activityType} | action=${action} | retry=${retry} | status=${status} | reason=${reason}`);
    if (screenshot && !success) {
      await this.browser.screenshot(`${activityType}_${action}_${retry}_failed`);
    }
  }

  async quizStateKey() {
    const page = this.browser.requirePage();
    let questionText;
    try {
      questionText = await page.evaluate(() => {
        const normalize = (text) => (text || "").replace(/\s+/g, " ").trim();
        const checkedRoot = document.querySelector('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], [role="option"], [class*="option" i], [class*="answer" i], [class*="choice" i]')?.closest("section, article, form, [role='dialog'], main, div");
        return normalize(checkedRoot?.innerText || document.body?.innerText || "").slice(0, 1500);
      });
    } catch { questionText = ""; }
    return `${normalizeUrlPattern(page.url())}|${questionText.toLowerCase().slice(0, 500)}`;
  }

  async handleQuizIfPresent(lowerText) {
    if (!this.hasAny(lowerText, QUIZ_WORDS) && !(await this.hasAnswerInputs())) {
      return false;
    }

    const page = this.browser.requirePage();
    const question = await this.browser.detectQuestion();
    if (!question.detected) {
      await this.logActivity("quiz", "detectQuestion", 1, false, question.reason || "quiz not fully detected", { screenshot: true });
      await this.browser.pauseForHuman(
        "A quiz-like page is visible, but the automation could not reliably detect the full question and options. " +
        "Please answer it manually, then continue."
      );
      return true;
    }

    const options = await this.browser.extractOptions();
    const questionText = question.text || "";
    const quizKey = this.quizKeyFromPayload(questionText, options);
    const failed = this.failedQuizOptions.get(quizKey) || new Set();

    await this.logActivity("quiz", "detectQuestion/extractOptions", 1, true, `type=${question.type}; options=${options.length}; question=${questionText.slice(0, 220)}`);

    if (question.type === "drag-drop" || question.type === "match-pairs") {
      const handledDrag = await this.browser.completeOrderedDragDrop();
      await this.logActivity("quiz", "drag-drop/match-pairs handler", 1, handledDrag, handledDrag ? "combination search changed/progressed activity" : "could not solve drag/drop or match-pair quiz", { screenshot: !handledDrag });
      return handledDrag;
    }

    if (options.length < 2) {
      await this.logActivity("quiz", "extractOptions", 1, false, "fewer than two complete answer options found", { screenshot: true });
      await this.browser.pauseForHuman(
        "A quiz page was detected, but the automation could not read at least two complete answer options. " +
        "Please answer this quiz manually, then continue."
      );
      return true;
    }

    for (let retry = 1; retry <= 4; retry++) {
      const answer = this.determineAnswer(question, options, quizKey, failed);
      if (!answer.answer_ids || !answer.answer_ids.length) {
        await this.logActivity("quiz", "determineAnswer", retry, false, answer.reason || "low confidence; no random selection made", { screenshot: true });
        this.recordUnansweredQuiz(quizKey, questionText, options, answer.reason || "low confidence");
        await this.browser.pauseForHuman("Quiz confidence is low, so the automation did not guess. Please answer this quiz manually, then continue.");
        return true;
      }

      const selectResult = await this.browser.selectAnswer(answer.answer_ids.map(String));
      if (!selectResult.success) {
        for (const optionId of answer.answer_ids) failed.add(String(optionId));
        await this.logActivity("quiz", "selectAnswer", retry, false, `${answer.reason}; failed=${selectResult.failed}`, { screenshot: true });
        continue;
      }

      const beforeSubmit = await this.browser.activitySignature();
      let clickedSubmit = await this.browser.clickBottomBlueButton([...QUIZ_SUBMIT_LABELS, ...PRIMARY_ACTION_LABELS]);
      if (!clickedSubmit) {
        for (const label of QUIZ_SUBMIT_LABELS) {
          if (await this.browser.clickByLabel(label)) { clickedSubmit = label; break; }
        }
      }

      if (!clickedSubmit) {
        await this.logActivity("quiz", "verifySubmission", retry, true, `selection changed; submit unavailable; confidence=${answer.confidence}`);
        return true;
      }

      const verification = await this.browser.verifySubmission(beforeSubmit);
      const learned = this.learnFromFeedback(quizKey, questionText, options, answer.answer_ids.map(String), verification);
      const feedback = verification.feedback || "pending";
      if (feedback === "incorrect") {
        for (const optionId of answer.answer_ids) failed.add(String(optionId));
        await this.logActivity("quiz", "learnFromFeedback", retry, false, `incorrect; learned=${learned}; correct=${verification.correct_answer || "not revealed"}`, { screenshot: true });
        if (this.platformAllowsRetry(verification)) {
          options.splice(0, options.length, ...(await this.browser.extractOptions()));
          continue;
        }
        return true;
      }

      this.learning.recordSuccess(page.url(), String(clickedSubmit));
      await this.logActivity("quiz", "verifySubmission", retry, true, `submit=${clickedSubmit}; feedback=${feedback}; changed=${verification.changed}; confidence=${answer.confidence}`);
      return true;
    }

    await this.logActivity("quiz", "answer retries exhausted", 5, false, "all confident attempts failed or could not be selected", { screenshot: true });
    await this.browser.pauseForHuman("The quiz engine exhausted safe answer attempts. Please answer this quiz manually, then continue.");
    return true;
  }

  async hasAnswerInputs() {
    const page = this.browser.requirePage();
    try {
      return await page.locator('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"], [role="option"], [aria-selected], [class*="option" i], [class*="answer" i], [class*="choice" i]').count() > 0;
    } catch { return false; }
  }

  quizKeyFromPayload(questionText, options) {
    const normalizedQuestion = normalizeQuizText(questionText);
    const optionText = options.map((o) => normalizeQuizText(o.text || "")).join("|");
    return `${normalizeUrlPattern(this.browser.requirePage().url())}|${normalizedQuestion.slice(0, 500)}|${optionText.slice(0, 500)}`;
  }

  determineAnswer(question, options, quizKey, failedOptionIds) {
    const questionText = question.text || "";
    const questionNorm = normalizeQuizText(questionText);
    const usableOptions = options.filter((o) => !failedOptionIds.has(String(o.id || "")));
    if (!usableOptions.length) {
      return { answer_ids: [], confidence: 0.0, reason: "all answer options have already failed" };
    }

    const bankAnswer = this.answerFromBank(questionNorm, usableOptions);
    if (bankAnswer) return bankAnswer;

    const learnedAnswers = [...(this.learnedQuizAnswers.get(quizKey) || []), ...(this.successfulQuizOptions.get(quizKey) || [])];
    for (const learnedAnswer of learnedAnswers) {
      const learnedNorm = normalizeQuizText(learnedAnswer);
      for (const option of usableOptions) {
        const optionText = option.text || "";
        const optionNorm = normalizeQuizText(optionText);
        if (learnedNorm && (learnedNorm.includes(optionNorm) || optionNorm.includes(learnedNorm))) {
          return { answer_ids: [String(option.id)], confidence: 0.99, reason: `learned answer matched option: ${optionText}` };
        }
      }
    }

    const quizType = question.type || "";
    const optionScores = [];
    for (const option of usableOptions) {
      const optionText = option.text || "";
      const optionNorm = normalizeQuizText(optionText);
      const [score, reason] = this.scoreQuizOption(questionNorm, optionNorm);
      optionScores.push({ score, option, reason });
    }

    optionScores.sort((a, b) => b.score - a.score);
    const best = optionScores[0];

    if (quizType === "true-false") {
      const tfAnswer = this.determineTrueFalse(questionNorm, usableOptions);
      if (tfAnswer) return tfAnswer;
    }

    const wantsMultiple = quizType === "multiple-choice" || ["select all", "choose all", "all that apply", "which of the following are"].some((phrase) => questionNorm.includes(phrase));
    if (wantsMultiple) {
      const selected = optionScores.filter((item) => item.score >= Math.max(0.56, best.score - 0.08)).slice(0, 4);
      if (selected.length > 1 && best.score >= 0.58) {
        return { answer_ids: selected.map((s) => String(s.option.id)), confidence: Math.min(0.9, best.score), reason: `multiple-choice semantic match: ${best.reason}` };
      }
    }

    if (best.score >= 0.56) {
      return { answer_ids: [String(best.option.id)], confidence: Math.round(best.score * 1000) / 1000, reason: best.reason };
    }

    return { answer_ids: [], confidence: Math.round(best.score * 1000) / 1000, reason: `low confidence (${best.score.toFixed(2)}); best option was '${best.option.text}' because ${best.reason}` };
  }

  answerFromBank(questionNorm, options) {
    let bestQuestionScore = 0.0;
    let bestEntry = null;
    for (const entry of QUIZ_ANSWER_BANK) {
      const bankQuestion = normalizeQuizText(entry.question || "");
      if (!bankQuestion) continue;
      let score = textSimilarity(questionNorm, bankQuestion);
      if (bankQuestion.includes(questionNorm) || questionNorm.includes(bankQuestion)) score = Math.max(score, 0.96);
      if (score > bestQuestionScore) {
        bestQuestionScore = score;
        bestEntry = entry;
      }
    }

    if (!bestEntry || bestQuestionScore < 0.74) return null;

    const wantedAnswers = (bestEntry.answers || []).map(String).filter((a) => a.trim());
    if (!wantedAnswers.length) return null;

    const selected = [];
    const selectedReasons = [];
    const optionNorms = options.map((o) => ({ option: o, norm: normalizeQuizText(o.text || "") }));
    const tfOptions = {};
    for (const { option, norm } of optionNorms) {
      if (norm === "true" || norm === "false") tfOptions[norm] = option;
    }

    for (const answer of wantedAnswers) {
      const answerNorm = normalizeQuizText(answer);
      if (["yes", "true"].includes(answerNorm) && tfOptions.true) {
        selected.push(String(tfOptions.true.id));
        selectedReasons.push(`${answer} -> True`);
        continue;
      }
      if (["no", "false"].includes(answerNorm) && tfOptions.false) {
        selected.push(String(tfOptions.false.id));
        selectedReasons.push(`${answer} -> False`);
        continue;
      }

      let bestOption = null;
      let bestOptionScore = 0.0;
      for (const { option, norm } of optionNorms) {
        if (!norm) continue;
        const score = textSimilarity(answerNorm, norm);
        if (answerNorm.includes(norm) || norm.includes(answerNorm)) score = Math.max(score, 0.97);
        if (score > bestOptionScore) {
          bestOptionScore = score;
          bestOption = option;
        }
      }
      if (bestOption && bestOptionScore >= 0.64) {
        selected.push(String(bestOption.id));
        selectedReasons.push(`${answer} -> ${bestOption.text} (${bestOptionScore.toFixed(2)})`);
      }
    }

    const uniqueSelected = [...new Set(selected)];
    if (!uniqueSelected.length) return null;

    return {
      answer_ids: uniqueSelected,
      confidence: Math.round(Math.min(0.99, Math.max(0.78, bestQuestionScore)) * 1000) / 1000,
      reason: `local quiz answer bank matched question (${bestQuestionScore.toFixed(2)}): ${selectedReasons}`,
    };
  }

  scoreQuizOption(questionNorm, optionNorm) {
    if (!optionNorm) return [0.0, "empty option text"];

    const knowledgeRules = [
      [["ai stands for", "full form of ai", "ai full form"], ["artificial intelligence"], 0.95],
      [["artificial intelligence", "what is ai"], ["machine", "computer", "human intelligence", "simulate", "think", "learn"], 0.82],
      [["machine learning"], ["learn", "data", "experience", "patterns"], 0.82],
      [["deep learning"], ["neural", "layers", "network"], 0.8],
      [["natural language processing", "nlp"], ["language", "text", "speech", "human language"], 0.84],
      [["computer vision"], ["image", "visual", "picture", "video"], 0.84],
      [["chatbot"], ["conversation", "chat", "respond", "questions"], 0.78],
      [["algorithm"], ["step", "instruction", "procedure", "rules"], 0.78],
      [["data"], ["information", "facts", "values"], 0.7],
      [["bias"], ["unfair", "prejudice", "partial", "discrimination"], 0.82],
      [["privacy"], ["personal", "permission", "protect", "data"], 0.78],
      [["responsible ai", "ethical ai"], ["fair", "safe", "transparent", "accountable", "ethical"], 0.84],
    ];

    for (const [questionTerms, optionTerms, score] of knowledgeRules) {
      if (questionTerms.some((t) => questionNorm.includes(t)) && optionTerms.some((t) => optionNorm.includes(t))) {
        return [score, "domain knowledge rule matched"];
      }
    }

    const negativeQuestion = ["not", "incorrect", "except", "false"].some((t) => questionNorm.includes(t));
    if (optionNorm.includes("all of the above") && !negativeQuestion) return [0.72, "positive question with all-of-the-above option"];
    if (optionNorm.includes("none of the above") && negativeQuestion) return [0.66, "negative question with none-of-the-above option"];

    const questionTokens = meaningfulQuizTokens(questionNorm);
    const optionTokens = meaningfulQuizTokens(optionNorm);
    if (!questionTokens.size || !optionTokens.size) return [0.0, "not enough meaningful text"];

    const overlap = [...questionTokens].filter((t) => optionTokens.has(t));
    let score = overlap.length / Math.max(1, Math.min(questionTokens.size, optionTokens.size));
    if (["always", "never", "only"].some((t) => optionTokens.has(t)) && !negativeQuestion) score -= 0.12;
    if (["safe", "fair", "help", "learn", "data", "human", "machine"].some((t) => optionTokens.has(t))) score += 0.08;
    return [Math.max(0.0, Math.min(0.75, score)), `semantic token overlap=${JSON.stringify(overlap)}`];
  }

  determineTrueFalse(questionNorm, options) {
    const trueOption = options.find((o) => normalizeQuizText(o.text || "") === "true");
    const falseOption = options.find((o) => normalizeQuizText(o.text || "") === "false");
    if (!trueOption || !falseOption) return null;

    if (["always", "never", "only", "all ai", "no human"].some((t) => questionNorm.includes(t))) {
      return { answer_ids: [String(falseOption.id)], confidence: 0.62, reason: "absolute wording in true/false statement is usually false" };
    }
    if (["can", "may", "helps", "used to", "learn from data", "artificial intelligence"].some((t) => questionNorm.includes(t))) {
      return { answer_ids: [String(trueOption.id)], confidence: 0.6, reason: "capability wording in true/false statement is likely true" };
    }
    return null;
  }

  learnFromFeedback(quizKey, questionText, options, selectedIds, verification) {
    const selectedTexts = options.filter((o) => selectedIds.includes(String(o.id || ""))).map((o) => o.text || "");
    const feedback = verification.feedback || "";
    const revealedCorrect = (verification.correct_answer || "").trim();

    if (revealedCorrect) {
      this.learnedQuizAnswers.set(quizKey, [revealedCorrect]);
      this.logger.info(`Learned quiz answer from revealed feedback | question=${questionText.slice(0, 300)} | correct=${revealedCorrect} | options=${options.map((o) => o.text)}`);
      return true;
    }

    if (feedback === "correct" && selectedTexts.length) {
      this.learnedQuizAnswers.set(quizKey, selectedTexts);
      this.successfulQuizOptions.set(quizKey, selectedTexts);
      this.logger.info(`Learned quiz answer from correct feedback | question=${questionText.slice(0, 300)} | answer=${selectedTexts}`);
      return true;
    }

    if (feedback === "incorrect") {
      this.logger.info(`Quiz answer incorrect | question=${questionText.slice(0, 500)} | selected=${selectedTexts} | options=${options.map((o) => o.text)} | revealed_correct=${revealedCorrect || "not revealed"}`);
    }
    return false;
  }

  recordUnansweredQuiz(quizKey, questionText, options, reason) {
    this.logger.warning(`Quiz not answered | key=${quizKey.slice(0, 180)} | reason=${reason} | question=${questionText.slice(0, 800)} | options=${options.map((o) => o.text)}`);
  }

  platformAllowsRetry(verification) {
    const text = (verification.text || "").toLowerCase();
    return ["try again", "retry", "attempt again", "incorrect"].some((w) => text.includes(w)) && !["next", "continue", "completed", "correct answer"].some((w) => text.includes(w));
  }

  async hasTextInputs() {
    const page = this.browser.requirePage();
    try {
      return await page.evaluate(() => {
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return rect.width > 12 && rect.height > 12 && style.display !== "none" && style.visibility !== "hidden" && style.pointerEvents !== "none";
        };
        const editable = (el) => {
          if (el.matches?.("input, textarea")) {
            const type = (el.type || "").toLowerCase();
            return !["hidden", "button", "submit", "radio", "checkbox", "file", "range"].includes(type) && !el.disabled && !el.readOnly;
          }
          return el.isContentEditable || el.getAttribute?.("role") === "textbox" || String(el.className || "").toLowerCase().includes("ql-editor") || String(el.className || "").toLowerCase().includes("prosemirror") || String(el.className || "").toLowerCase().includes("codemirror");
        };
        const walk = (root) => {
          for (const el of root.querySelectorAll?.("*") || []) {
            if (editable(el) && visible(el)) return true;
            if (el.shadowRoot && walk(el.shadowRoot)) return true;
          }
          return false;
        };
        return walk(document);
      });
    } catch { return false; }
  }

  async answerQuizForTesting() {
    return this.handleQuizIfPresent("quiz question");
  }

  async tryLearnedAction(url) {
    const labels = this.learning.labelsForUrl(url);
    if (!labels.length) return null;
    this.logger.info(`Trying learned controls for this page: ${labels.join(", ")}`);
    const unsafeLearnedLabels = new Set(["accessibility menu", "logout", "log out", "sign out", "settings", "profile"]);
    for (const label of labels) {
      if (unsafeLearnedLabels.has(label.trim().toLowerCase())) {
        this.logger.info(`Skipping unsafe learned control on this page: ${label}`);
        continue;
      }
      if (this.isActionSuppressed(url, label)) {
        this.logger.info(`Skipping repeated learned control on this page: ${label}`);
        continue;
      }
      if (await this.browser.clickByLabel(label)) {
        this.learning.recordSuccess(url, label);
        return label;
      }
    }
    return null;
  }

  async tryPrimaryAction(url) {
    for (const label of PRIMARY_ACTION_LABELS) {
      if (this.isActionSuppressed(url, label)) continue;
      if (await this.browser.clickByLabel(label)) {
        this.learning.recordSuccess(url, label);
        return label;
      }
    }
    return null;
  }

  async tryPageTaskAction() {
    const clickedBottom = await this.browser.clickBottomBlueButton([...PAGE_TASK_ACTION_LABELS, ...PRIMARY_ACTION_LABELS]);
    if (clickedBottom) {
      this.logger.info(`Handled page task action from bottom blue button: ${clickedBottom}`);
      return clickedBottom;
    }
    for (const label of PAGE_TASK_ACTION_LABELS) {
      if (this.isActionSuppressed(this.browser.requirePage().url(), label)) {
        this.logger.info(`Skipping repeated page task control on this page: ${label}`);
        continue;
      }
      if (await this.browser.clickByLabel(label)) {
        this.logger.info(`Handled page task action: ${label}`);
        return label;
      }
    }
    return null;
  }

  async tryGuidedLessonAction(lowerText) {
    const page = this.browser.requirePage();
    const blockedWords = ["settings", "sub user", "sub-user", "users", "user management", "logout", "log out", "sign out", "profile", "home", "faq"];

    const closed = await this.browser.closeDocumentDialogIfFinished(DOC_CLOSE_LABELS);
    if (closed) return "Read Document";

    let mandatoryReadingComplete = false;
    if (this.looksLikeMandatoryReading(lowerText)) {
      const readDone = await this.browser.completeReadingActivity();
      await this.logActivity("reading", "complete mandatory reading", 1, readDone, readDone ? "reading progress/completion confirmed" : "reading area not complete or unavailable", { screenshot: !readDone });
      if (readDone) {
        mandatoryReadingComplete = true;
        const closedAfterReading = await this.browser.closeDocumentDialogIfFinished(DOC_CLOSE_LABELS);
        if (closedAfterReading) return closedAfterReading;
        const clickedAfterReading = await this.browser.clickBottomBlueButton(["Proceed Further", "Proceed", "Continue", "Next", "Submit", "Done", "Complete"]);
        if (clickedAfterReading) {
          this.learning.recordSuccess(page.url(), clickedAfterReading);
          return clickedAfterReading;
        }
        this.logger.info("Reading is complete but no progression control changed the page; skipping document reopen controls.");
      }
    }

    const clickedBottom = await this.browser.clickBottomBlueButton(["Proceed Further", "Proceed", "Continue", "Next", "Submit", "Done", "Complete"]);
    if (clickedBottom) {
      this.learning.recordSuccess(page.url(), clickedBottom);
      return clickedBottom;
    }

    if (!mandatoryReadingComplete) {
      const clickedDoc = await this.browser.clickLessonControl(DOC_ACTION_LABELS, "lesson document/open control", blockedWords);
      if (clickedDoc) return clickedDoc;
    }

    if (this.hasAny(lowerText, ["type", "enter", "write", "fill", "text box", "textarea"]) || await this.hasTextInputs()) {
      for (let retry = 1; retry <= 3; retry++) {
        const handledText = await this.browser.completeTextInputActivity();
        await this.logActivity("text-input", "fill detected input activity", retry, handledText, handledText ? "full value verified in DOM" : "no fillable text control or value verification failed", { screenshot: !handledText });
        if (handledText) {
          const clickedSubmit = await this.browser.clickBottomBlueButton(["Submit", "Check", "Done", "Continue", "Next"]);
          if (clickedSubmit) this.learning.recordSuccess(page.url(), clickedSubmit);
          return "Text Input";
        }
      }
    }

    if (!mandatoryReadingComplete && this.hasAny(lowerText, ["card", "document", "docs", "read", "learning material"])) {
      if (!this.isActionSuppressed(page.url(), "Read Document Card") && await this.browser.clickNextDocumentCard()) {
        await this.browser.completeReadingActivity();
        await this.logActivity("reading", "open and read document card", 1, true, "document/card opened and scrolled");
        return "Read Document Card";
      }
    }

    if (!this.isActionSuppressed(page.url(), "Numbered Hotspots")) {
      const hotspotCount = await this.browser.clickNumberedHotspots({ maxNumber: 13 });
      if (hotspotCount) {
        await this.logActivity("hotspots", "click numbered hotspots", hotspotCount, true, "hotspot clicks completed");
        return "Numbered Hotspots";
      }
    }

    if (!this.isActionSuppressed(page.url(), "Flip Card") && await this.browser.clickNextFlipCard()) {
      await this.browser.completeReadingActivity();
      await this.logActivity("flip-card", "click and read flip card", 1, true, "flip/card interaction completed");
      return "Flip Card";
    }

    const expandedCount = await this.browser.expandCollapsedPlusSections({ maxClicks: 3 });
    if (expandedCount) {
      await this.browser.completeReadingActivity();
      await this.logActivity("reading", "expand plus sections", expandedCount, true, "collapsed content opened and read");
      return "Open Plus Docs";
    }

    const inspectedSection = await this.browser.inspectInteractiveSections([...PAGE_TASK_ACTION_LABELS, ...DOC_ACTION_LABELS, ...PRIMARY_ACTION_LABELS]);
    if (inspectedSection) {
      await this.browser.completeReadingActivity();
      await this.logActivity("interactive-section", "open visible tab/accordion/card/nav item", 1, true, `opened and verified section: ${inspectedSection}`);
      return inspectedSection;
    }

    if (this.hasAny(lowerText, ["drag", "drop", "match the", "arrange"])) {
      const handledDrag = await this.browser.completeOrderedDragDrop();
      await this.logActivity("drag-drop", "try draggable-target combinations", 1, handledDrag, handledDrag ? "combination changed/progressed activity" : "no valid combination changed the activity", { screenshot: !handledDrag });
      if (handledDrag) return "Drag And Drop";
    }

    if (this.hasAny(lowerText, ["quick knowledge check", "knowledge check", "question", "choose", "select"])) {
      if (await this.answerQuizForTesting()) return "Test Answer";
    }

    if (this.hasAny(lowerText, ["submit", "done", "continue", "next"])) {
      const clickedSubmit = await this.browser.clickLessonControl(["Submit", "Done", "Continue", "Next"], "lesson submit/progress control", blockedWords);
      if (clickedSubmit) {
        this.learning.recordSuccess(page.url(), clickedSubmit);
        return clickedSubmit;
      }
    }

    if (!this.isActionSuppressed(page.url(), "Read Document") && await this.browser.completeReadingActivity()) {
      await this.logActivity("reading", "scroll mandatory reading activity", 1, true, "reading progress advanced");
      const clickedAfterReading = await this.browser.clickBottomBlueButton(["Proceed Further", "Proceed", "Continue", "Next", "Submit", "Done", "Complete"]);
      if (clickedAfterReading) {
        this.learning.recordSuccess(page.url(), clickedAfterReading);
        return clickedAfterReading;
      }
      if (!mandatoryReadingComplete) return "Read Document";
    }

    return null;
  }

  async scrollAndTryAgain(url) {
    for (let i = 0; i < 3; i++) {
      const inspectedSection = await this.browser.inspectInteractiveSections([...PAGE_TASK_ACTION_LABELS, ...DOC_ACTION_LABELS, ...PRIMARY_ACTION_LABELS]);
      if (inspectedSection) return inspectedSection;
      if (await this.browser.scrollDown()) {
        const actionLabel = await this.tryPrimaryAction(url);
        if (actionLabel) return actionLabel;
      }
    }
    const inspectedSection = await this.browser.inspectInteractiveSections([...PAGE_TASK_ACTION_LABELS, ...DOC_ACTION_LABELS, ...PRIMARY_ACTION_LABELS]);
    if (inspectedSection) return inspectedSection;
    return null;
  }

  async recoverStalledLoop(stalledRounds) {
    const page = this.browser.requirePage();
    const signature = await this.browser.activitySignature();
    const recoveryKey = `${normalizeUrlPattern(page.url())}|${signature.slice(0, 700)}`;
    const recoveryCount = this.loopRecoveryCounts.get(recoveryKey) || 0;
    this.loopRecoveryCounts.set(recoveryKey, recoveryCount + 1);

    if (recoveryCount === 0) {
      await this.logActivity("loop-recovery", "retry visible/downward activity strategy", stalledRounds, true, "keep current scroll position; inspect visible sections and move only downward");
      const text = (await this.browser.bodyText()).toLowerCase();
      const inspectedSection = await this.browser.inspectInteractiveSections([...PAGE_TASK_ACTION_LABELS, ...DOC_ACTION_LABELS, ...PRIMARY_ACTION_LABELS]);
      if (inspectedSection) return true;
      if (this.looksLikeMandatoryReading(text) && await this.browser.completeReadingActivity()) return true;
      if (await this.hasTextInputs() && await this.browser.completeTextInputActivity()) return true;
      if (this.hasAny(text, ["drag", "drop", "match", "arrange"]) && await this.browser.completeOrderedDragDrop()) return true;
      if (await this.browser.scrollDown()) return true;
      return false;
    }

    if (recoveryCount === 1) {
      await this.logActivity("loop-recovery", "downward-only stall recovery", stalledRounds, true, "refresh/reopen disabled to prevent jumping back to the top");
      if (await this.browser.scrollDown()) return true;
      return false;
    }

    await this.logActivity("loop-recovery", "exhaust recovery", stalledRounds, false, "downward-only recovery did not restore progress; not refreshing or scrolling upward", { screenshot: true });
    return false;
  }

  async afterProgressionAction(actionLabel, lessonCount) {
    const page = this.browser.requirePage();
    const beforeUrl = page.url();
    await this.browser.waitReady();
    await page.waitForTimeout(this.settings.sectionSettleMs);
    const afterUrl = page.url();

    const repeatedSamePage = this.recordActionOutcome(beforeUrl, afterUrl, actionLabel);
    if (repeatedSamePage) {
      this.logger.warning(`Action '${actionLabel}' repeated on the same page without URL movement; not counting it as lesson progress.`);
      return lessonCount;
    }

    this.lastCheckpointUrl = afterUrl;

    if (lessonCount >= this.settings.expectedLessonsPerUser) {
      this.logger.info(`Expected lesson count already reached; not incrementing progress for '${actionLabel}'.`);
      return lessonCount;
    }

    if (this.isLessonAdvance(actionLabel)) {
      lessonCount++;
      this.logger.info(`Completed/advanced lesson section ${lessonCount}/${this.settings.expectedLessonsPerUser} via '${actionLabel}'`);
      if (lessonCount >= this.settings.expectedLessonsPerUser) {
        this.logger.info("Expected lesson count reached; looking for final training completion controls");
      }
    }
    return lessonCount;
  }

  isLessonAdvance(actionLabel) {
    const lowered = actionLabel.toLowerCase();
    return LESSON_ADVANCE_LABELS.some((l) => l.toLowerCase() === lowered) || ["continue", "next", "proceed", "complete", "finish"].includes(lowered);
  }

  recordActionOutcome(beforeUrl, afterUrl, actionLabel) {
    const key = `${beforeUrl}|${actionLabel.toLowerCase()}`;
    if (beforeUrl !== afterUrl) {
      this.samePageActionCounts.delete(key);
      return false;
    }
    const count = (this.samePageActionCounts.get(key) || 0) + 1;
    this.samePageActionCounts.set(key, count);
    return count > 2;
  }

  isActionSuppressed(url, actionLabel) {
    return (this.samePageActionCounts.get(`${url}|${actionLabel.toLowerCase()}`) || 0) > 2;
  }

  isAllowedDomain(url) {
    try {
      const host = new URL(url).hostname.toLowerCase();
      if (!host) return true;
      return this.settings.allowedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
    } catch { return true; }
  }

  hasAny(text, words) {
    return words.some((word) => text.includes(word));
  }

  hasCompletionText(text) {
    if (/100\s*%\s*complete(?:d)?/.test(text)) return true;
    if (/progress\s*:?\s*100/.test(text)) return true;
    const certificateWords = ["download certificate", "view certificate", "certificate available"];
    if (certificateWords.some((w) => text.includes(w))) return true;
    const strongPhrases = [
      "training completed", "course completed", "training complete", "course complete",
      "all lessons completed", "you have completed the training", "you have completed this course",
    ];
    return strongPhrases.some((w) => text.includes(w));
  }

  looksLikeReadingMaterial(text) {
    if (text.length < 200) return false;
    const readingWords = ["artificial intelligence", "learning material", "document", "lesson", "read", "program", "module"];
    return readingWords.some((w) => text.includes(w));
  }

  looksLikeMandatoryReading(text) {
    if (text.length < 250) return false;
    return ["read the", "reading material", "learning material", "scroll", "document", "lesson", "module", "progress"].some((w) => text.includes(w));
  }
}

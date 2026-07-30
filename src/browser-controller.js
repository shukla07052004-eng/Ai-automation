import { chromium } from "playwright";
import { resolve } from "path";
import { writeFileSync, existsSync, readFileSync } from "fs";
import { createInterface } from "readline";

function normalizeBrowserChannel(channel) {
  if (!channel) return null;
  const normalized = channel.trim().toLowerCase();
  if (["chromium", "bundled", "playwright"].includes(normalized)) return null;
  if (["edge", "ms-edge", "microsoft-edge"].includes(normalized)) return "msedge";
  return normalized;
}

function browserProfileDirForChannel(settings, channel) {
  if (channel && channel !== "chrome" && settings.browserProfileDir.endsWith("browser_profile")) {
    return resolve(settings.baseDir, `browser_profile_${channel}`);
  }
  return settings.browserProfileDir;
}

export class BrowserController {
  constructor(settings, logger) {
    this.settings = settings;
    this.logger = logger;
    this.playwright = null;
    this.context = null;
    this.page = null;
    this.cdpBrowser = null;
    this.connectedOverCdp = false;
  }

  requirePage() {
    if (!this.page) throw new Error("Browser has not been started");
    return this.page;
  }

  async start() {
    this.settings.ensureDirectories();
    const channel = normalizeBrowserChannel(this.settings.browserChannel);
    const userDataDir = browserProfileDirForChannel(this.settings, channel);
    const launchOptions = {
      headless: this.settings.headless,
      slowMo: this.settings.slowMoMs,
      acceptDownloads: true,
    };
    if (channel) launchOptions.channel = channel;

    if (this.settings.headless) {
      launchOptions.viewport = { width: this.settings.viewportWidth, height: this.settings.viewportHeight };
    } else if (this.settings.maximizeBrowser) {
      launchOptions.viewport = null;
      launchOptions.args = [
        "--start-maximized",
        "--window-position=0,0",
        `--window-size=${this.settings.viewportWidth},${this.settings.viewportHeight}`,
      ];
    } else {
      launchOptions.viewport = { width: this.settings.viewportWidth, height: this.settings.viewportHeight };
    }

    this.context = await chromium.launchPersistentContext(userDataDir, launchOptions);
    this.context.setDefaultTimeout(this.settings.actionTimeoutMs);
    this.context.setDefaultNavigationTimeout(this.settings.navigationTimeoutMs);
    this.context.on("dialog", (dialog) => dialog.accept().catch(() => {}));

    this.page = await this._existingOrNewPage();
    this.page.setDefaultTimeout(this.settings.actionTimeoutMs);
    this.page.setDefaultNavigationTimeout(this.settings.navigationTimeoutMs);
    await this._maximizeWindow();
    return this.page;
  }

  async _existingOrNewPage() {
    const pages = this.context.pages();
    for (const existing of pages) {
      try {
        if (!(await this.isBlankPage(existing))) {
          await existing.bringToFront();
          this.logger.info(`Reusing existing browser tab: ${existing.url()}`);
          return existing;
        }
      } catch { continue; }
    }
    const page = pages[0] || (await this.context.newPage());
    await page.bringToFront();
    return page;
  }

  async openIfBlank(url) {
    if (await this.isBlankPage()) {
      await this.goto(url);
      return;
    }
    const page = this.requirePage();
    await page.bringToFront();
    this.logger.info(`Keeping current browser page: ${page.url()}`);
  }

  async close() {
    if (this.context && !this.connectedOverCdp) {
      try { await this.context.close(); } catch (e) { this.logger.debug(`Error closing context: ${e.message}`); }
    }
    this.context = null;
    this.page = null;
    this.cdpBrowser = null;
    this.connectedOverCdp = false;
    this.playwright = null;
  }

  async restart() {
    await this.close();
    return this.start();
  }

  async goto(url) {
    const page = this.requirePage();
    this.logger.info(`Opening ${url}`);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        await page.bringToFront();
        await page.goto(url, { waitUntil: "domcontentloaded", timeout: this.settings.navigationTimeoutMs });
        await this.waitReady();
        if (!(await this.isBlankPage())) return;
        this.logger.warning(`Page is blank after navigation attempt ${attempt}; retrying`);
        await page.reload({ waitUntil: "domcontentloaded", timeout: this.settings.navigationTimeoutMs });
        await this.waitReady();
        if (!(await this.isBlankPage())) return;
      } catch (e) {
        this.logger.warning(`Navigation attempt ${attempt} failed for ${url}: ${e.message}`);
        try {
          await page.evaluate((target) => { window.location.href = target; }, url);
          await page.waitForLoadState("domcontentloaded", { timeout: this.settings.navigationTimeoutMs });
          await this.waitReady();
          if (!(await this.isBlankPage())) return;
        } catch {}
      }
    }
    await this.screenshot("blank_or_failed_navigation");
    throw new Error(`Could not load a non-blank page for ${url}`);
  }

  async waitReady() {
    const page = this.requirePage();
    for (const state of ["domcontentloaded", "networkidle"]) {
      try {
        await page.waitForLoadState(state, { timeout: this.settings.pageIdleTimeoutMs });
      } catch {
        this.logger.debug(`Timed out waiting for load state: ${state}`);
      }
    }
  }

  async closeExtraPages() {
    if (!this.context) return;
    const pages = this.context.pages();
    if (!pages.length) {
      this.page = await this.context.newPage();
      return;
    }
    this.page = pages.includes(this.page) ? this.page : pages[0];
    for (const extra of pages) {
      if (extra !== this.page) {
        try {
          await extra.close();
          this.logger.info("Closed extra popup/tab");
        } catch (e) { this.logger.debug(`Could not close extra popup/tab: ${e.message}`); }
      }
    }
  }

  async screenshot(prefix) {
    const page = this.requirePage();
    const safePrefix = prefix.replace(/[^a-zA-Z0-9_.-]+/g, "_").replace(/^_+|_+$/g, "") || "screenshot";
    const timestamp = new Date().toISOString().replace(/[:T]/g, "_").split(".")[0];
    const path = resolve(this.settings.screenshotsDir, `${safePrefix}_${timestamp}.png`);
    await page.screenshot({ path, fullPage: true });
    this.logger.info(`Saved screenshot: ${path}`);
    return path;
  }

  async scrollDown() {
    const page = this.requirePage();
    let result;
    try {
      result = await page.evaluate(() => {
        window.__codexScrollState = window.__codexScrollState || { processed: {} };
        const scrollBy = Math.min(520, Math.max(220, Math.floor(window.innerHeight * 0.38)));
        const isNavigation = (el) => Boolean(el.closest('nav, aside, [class*="sidebar" i], [class*="sidenav" i], [class*="mat-drawer" i]'));
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
        };
        const viewportVisible = (el) => {
          const rect = el.getBoundingClientRect();
          return visible(el) && rect.bottom > 0 && rect.top < window.innerHeight;
        };
        const keyOf = (el) => {
          if (el === document.scrollingElement || el === document.documentElement) return "document";
          const rect = el.getBoundingClientRect();
          const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
          return [el.tagName, el.id || "", String(el.className || "").slice(0, 80), Math.round(rect.left), Math.round(rect.top + window.scrollY), text].join("|");
        };
        const candidates = Array.from(document.querySelectorAll('main, [role="main"], [class*="content" i], [class*="lesson" i], [class*="course" i], section, article, div')).filter(Boolean);
        const scrollables = candidates
          .filter((el) => {
            const style = window.getComputedStyle(el);
            const canScrollY = /(auto|scroll|overlay)/.test(style.overflowY);
            const rect = el.getBoundingClientRect();
            return visible(el) && !isNavigation(el) && viewportVisible(el) && rect.left > 80 && canScrollY && el.scrollHeight > el.clientHeight + 4;
          })
          .map((el) => ({ element: el, remaining: el.scrollHeight - el.clientHeight - el.scrollTop, top: el.getBoundingClientRect().top }))
          .filter((item) => item.remaining > 4)
          .sort((a, b) => Math.max(0, a.top) - Math.max(0, b.top) || b.remaining - a.remaining);
        const target = scrollables[0]?.element || document.scrollingElement || document.documentElement;
        const remaining = target.scrollHeight - target.clientHeight - target.scrollTop;
        if (remaining <= 4) {
          const doc = document.scrollingElement || document.documentElement;
          const docRemaining = doc.scrollHeight - window.innerHeight - window.scrollY;
          if (target !== doc && docRemaining > 4) {
            const beforeY = window.scrollY;
            window.scrollBy({ top: Math.min(scrollBy, docRemaining), behavior: "instant" });
            return { scrolled: window.scrollY > beforeY, target: "document", atBottom: false };
          }
          window.__codexScrollState.processed[keyOf(target)] = true;
          return { scrolled: false, target: keyOf(target), atBottom: true };
        }
        const before = target.scrollTop;
        target.scrollBy({ top: Math.min(scrollBy, remaining), behavior: "instant" });
        const scrolled = target.scrollTop > before;
        if (!scrolled) window.__codexScrollState.processed[keyOf(target)] = true;
        return { scrolled, target: keyOf(target), atBottom: !scrolled };
      });
    } catch (e) {
      this.logger.debug(`DOM scroll failed: ${e.message}`);
      result = { scrolled: false, target: "dom-error", atBottom: false };
    }
    if (result.scrolled) {
      this.logger.info("Scrolled down incrementally to reveal lower page controls");
      await page.waitForTimeout(Math.max(500, Math.floor(this.settings.sectionSettleMs / 3)));
      return true;
    }
    if (result.atBottom) {
      this.logger.info("Reached the bottom of the current readable area; not restarting from the top");
    }
    return false;
  }

  async inspectInteractiveSections(labels = []) {
    const page = this.requirePage();
    const before = await this.activitySignature();
    let result;
    try {
      result = await page.evaluate((labelsArg) => {
        window.__codexSectionInspector = window.__codexSectionInspector || {};
        const pageKey = location.pathname + location.search;
        const processed = window.__codexSectionInspector[pageKey] || new Set();
        window.__codexSectionInspector[pageKey] = processed;
        const normalize = (text) => (text || "").toLowerCase().replace(/\s+/g, " ").trim();
        const preferred = labelsArg.map(normalize).filter(Boolean);
        const blocked = ["logout", "log out", "sign out", "settings", "profile", "account", "privacy", "terms", "help", "faq", "home"];
        const forbiddenNavigationOrTab = (el) => {
          const classText = String(el.className || "").toLowerCase();
          const role = (el.getAttribute?.("role") || "").toLowerCase();
          return Boolean(
            el.closest('nav, aside, [role="navigation"], [role="tablist"], [role="menubar"], [class*="sidebar" i], [class*="sidenav" i], [class*="mat-drawer" i], [class*="drawer" i]')
            || role === "tab" || role === "menuitem" || classText.includes("nav-link") || classText.includes("mui-tab") || classText.includes("mat-tab")
          );
        };
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return rect.width > 16 && rect.height > 12 && rect.bottom > 0 && rect.top < window.innerHeight && style.display !== "none" && style.visibility !== "hidden" && style.pointerEvents !== "none";
        };
        const textOf = (el) => [el.innerText, el.textContent, el.getAttribute?.("aria-label"), el.getAttribute?.("title"), el.value].filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
        const active = (el) => {
          const klass = String(el.className || "").toLowerCase();
          return el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-expanded") === "true" || el.getAttribute("data-state") === "active" || klass.includes("active") || klass.includes("selected") || klass.includes("expanded") || klass.includes("open");
        };
        const sectionRootText = (el) => {
          const root = el.closest('[role="dialog"], section, article, main, .accordion-collapse') || document.body;
          return (root.innerText || root.textContent || "").replace(/\s+/g, " ").trim().slice(0, 1200);
        };
        const keyOf = (el, text) => {
          const rect = el.getBoundingClientRect();
          return [el.tagName, el.getAttribute("role") || "", el.id || "", el.getAttribute("aria-controls") || "", normalize(text).slice(0, 120), Math.round(rect.left), Math.round(rect.top + window.scrollY)].join("|");
        };
        const selector = ['[role="button"]', '[aria-expanded]', 'button', '.accordion-button', '.mat-expansion-panel-header', '[class*="accordion" i]', '[class*="card" i]'].join(",");
        const elements = Array.from(document.querySelectorAll(selector))
          .map((el) => el.closest('[role="button"], button, [aria-expanded], .accordion-button, .mat-expansion-panel-header, [class*="card" i]') || el)
          .filter((el, index, list) => list.indexOf(el) === index)
          .filter(visible)
          .filter((el) => !forbiddenNavigationOrTab(el))
          .map((el, index) => {
            const text = textOf(el);
            const lower = normalize(text);
            const rect = el.getBoundingClientRect();
            const key = keyOf(el, text);
            const kind = el.getAttribute("role") || (el.getAttribute("aria-expanded") !== null ? "accordion" : "") || (String(el.className || "").toLowerCase().includes("card") ? "card" : "control");
            const preferredScore = preferred.some((word) => lower.includes(word) || word.includes(lower)) ? 0 : 1;
            const learningScore = /lesson|module|document|read|card|continue|next|proceed|start|quiz|knowledge|activity|training/.test(lower) ? 0 : 1;
            return { element: el, index, text, lower, rect, key, kind, preferredScore, learningScore };
          })
          .filter((item) => item.text && item.text.length <= 260)
          .filter((item) => !blocked.some((word) => item.lower.includes(word)))
          .filter((item) => !processed.has(item.key))
          .filter((item) => !active(item.element))
          .sort((a, b) => a.preferredScore - b.preferredScore || a.learningScore - b.learningScore || a.rect.top - b.rect.top || a.rect.left - b.rect.left || a.index - b.index);
        if (elements.length < 1) {
          return { clicked: false, reason: "no unprocessed visible interactive sections", total: 0 };
        }
        const item = elements[0];
        processed.add(item.key);
        item.element.dataset.codexSectionProbe = item.key;
        const contentBefore = sectionRootText(item.element);
        item.element.click();
        return { clicked: true, text: item.text, kind: item.kind, key: item.key, contentBefore, candidates: elements.length };
      }, labels);
    } catch (e) {
      this.logger.debug(`Could not inspect interactive sections: ${e.message}`);
      return null;
    }
    if (!result || !result.clicked) return null;
    const changed = await this.waitForActivityChange(before, Math.max(1000, this.settings.sectionSettleMs));
    let verification;
    try {
      verification = await page.evaluate(({ key, contentBefore }) => {
        const normalize = (text) => (text || "").replace(/\s+/g, " ").trim();
        const active = (el) => {
          if (!el) return false;
          const klass = String(el.className || "").toLowerCase();
          return el.getAttribute("aria-selected") === "true" || el.getAttribute("aria-expanded") === "true" || el.getAttribute("data-state") === "active" || klass.includes("active") || klass.includes("selected") || klass.includes("expanded") || klass.includes("open");
        };
        const el = Array.from(document.querySelectorAll("[data-codex-section-probe]")).find((c) => c.dataset.codexSectionProbe === key);
        const panelText = normalize(document.querySelector('.accordion-collapse.show, [aria-expanded="true"]')?.innerText || document.body?.innerText || "").slice(0, 1200);
        return { active: active(el), contentChanged: panelText !== normalize(contentBefore), text: panelText.slice(0, 500) };
      }, { key: result.key, contentBefore: result.contentBefore || "" });
    } catch {
      verification = { active: false, contentChanged: changed, text: "" };
    }
    if (!(changed || verification.active || verification.contentChanged)) {
      this.logger.info(`Clicked section '${result.text}' but did not verify active/content change`);
      return null;
    }
    this.logger.info(`Opened interactive ${result.kind || "section"} '${result.text || "section"}' and verified new/active content`);
    return result.text || result.kind || "Interactive Section";
  }

  async bodyText(limit = 12000) {
    const page = this.requirePage();
    try {
      const text = await page.locator("body").innerText({ timeout: 5000 });
      return text.slice(0, limit);
    } catch { return ""; }
  }

  async activitySignature() {
    const page = this.requirePage();
    try {
      return String(await page.evaluate(() => {
        const normalize = (text) => (text || "").replace(/\s+/g, " ").trim();
        const valueOf = (el) => {
          if (el.matches?.("input, textarea, select")) return el.value || "";
          if (el.isContentEditable) return el.innerText || el.textContent || "";
          return el.getAttribute?.("aria-checked") || el.getAttribute?.("aria-selected") || el.getAttribute?.("aria-expanded") || el.className || "";
        };
        const parts = [location.href, normalize(document.body?.innerText || "").slice(0, 6000), window.scrollY];
        for (const el of document.querySelectorAll('input, textarea, select, [contenteditable="true"], [role="radio"], [role="checkbox"], [aria-checked], [aria-selected], [aria-expanded], [draggable="true"], .cdk-drag, [class*="drop" i], [class*="drag" i]')) {
          const rect = el.getBoundingClientRect();
          parts.push([el.tagName, el.type || "", normalize(el.innerText || el.textContent || el.getAttribute("aria-label") || "").slice(0, 120), valueOf(el), Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)].join("|"));
        }
        return parts.join("\n");
      }));
    } catch { return ""; }
  }

  async waitForActivityChange(beforeSignature, timeoutMs = null) {
    const page = this.requirePage();
    const timeout = timeoutMs || Math.max(this.settings.sectionSettleMs, this.settings.pageIdleTimeoutMs);
    try {
      await page.waitForFunction((before) => {
        const normalize = (text) => (text || "").replace(/\s+/g, " ").trim();
        const valueOf = (el) => {
          if (el.matches?.("input, textarea, select")) return el.value || "";
          if (el.isContentEditable) return el.innerText || el.textContent || "";
          return el.getAttribute?.("aria-checked") || el.getAttribute?.("aria-selected") || el.getAttribute?.("aria-expanded") || el.className || "";
        };
        const parts = [location.href, normalize(document.body?.innerText || "").slice(0, 6000), window.scrollY];
        for (const el of document.querySelectorAll('input, textarea, select, [contenteditable="true"], [role="radio"], [role="checkbox"], [aria-checked], [aria-selected], [aria-expanded], [draggable="true"], .cdk-drag, [class*="drop" i], [class*="drag" i]')) {
          const rect = el.getBoundingClientRect();
          parts.push([el.tagName, el.type || "", normalize(el.innerText || el.textContent || el.getAttribute("aria-label") || "").slice(0, 120), valueOf(el), Math.round(rect.left), Math.round(rect.top), Math.round(rect.width), Math.round(rect.height)].join("|"));
        }
        return parts.join("\n") !== before;
      }, beforeSignature, { timeout });
      await this.waitReady();
      return true;
    } catch { return false; }
  }

  async activityFeedback() {
    const text = (await this.bodyText()).toLowerCase();
    if (["incorrect", "wrong", "try again", "not correct", "please try", "answer is incorrect"].some((w) => text.includes(w))) return "incorrect";
    if (["correct", "well done", "good job", "success", "completed", "complete", "you got it"].some((w) => text.includes(w))) return "correct";
    return "pending";
  }

  async isBlankPage(pageArg) {
    const page = pageArg || this.requirePage();
    try {
      const state = await page.evaluate(() => ({
        url: window.location.href,
        text: document.body ? document.body.innerText.trim() : "",
        elements: document.body ? document.body.querySelectorAll("*").length : 0,
      }));
      const url = String(state.url || "");
      const text = String(state.text || "");
      const elements = Number(state.elements || 0);
      return ["about:blank", "edge://newtab/", "chrome://newtab/"].includes(url) || (!text && elements < 3);
    } catch { return true; }
  }

  async pauseForHuman(reason) {
    this.logger.warning(`Human input required: ${reason}`);
    console.log("\n" + "=".repeat(78));
    console.log("Human input required");
    console.log(reason);
    console.log("Use the visible browser window. When the page is ready, return here.");
    console.log("=".repeat(78));
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    await new Promise((resolve) => rl.question("Press Enter to continue automation...", () => { rl.close(); resolve(); }));
    await this.waitReady();
    await this.resetTransientActionMarks();
  }

  async clickLocator(locator, description) {
    const page = this.requirePage();
    let lastError;
    for (let attempt = 1; attempt <= this.settings.maxClickRetries; attempt++) {
      try {
        if (await this._locatorIsNavigationOrTab(locator)) {
          this.logger.info(`Skipped navigation/tab control for ${description}`);
          return false;
        }
        await locator.scrollIntoViewIfNeeded({ timeout: 5000 });
        await locator.click({ timeout: this.settings.actionTimeoutMs });
        this.logger.info(`Clicked ${description}`);
        await page.waitForTimeout(this.settings.waitAfterClickMs);
        await this.waitReady();
        return true;
      } catch (e) {
        lastError = e;
        this.logger.debug(`Click attempt ${attempt} failed for ${description}: ${e.message}`);
        await page.waitForTimeout(500 * attempt);
      }
    }
    this.logger.debug(`All click attempts failed for ${description}: ${lastError?.message}`);
    return false;
  }

  async _locatorIsNavigationOrTab(locator) {
    try {
      return await locator.evaluate((el) => {
        const classText = String(el.className || "").toLowerCase();
        const role = (el.getAttribute?.("role") || "").toLowerCase();
        return Boolean(
          el.closest('nav, aside, [role="navigation"], [role="tablist"], [role="menubar"], [class*="sidebar" i], [class*="sidenav" i], [class*="mat-drawer" i], [class*="drawer" i]')
          || role === "tab" || role === "menuitem" || classText.includes("nav-link") || classText.includes("mui-tab") || classText.includes("mat-tab")
        );
      });
    } catch { return false; }
  }

  async firstVisibleEnabled(locator, maxCandidates = 8) {
    let count;
    try { count = Math.min(await locator.count(), maxCandidates); } catch { return null; }
    for (let index = 0; index < count; index++) {
      const candidate = locator.nth(index);
      try {
        if (await candidate.isVisible({ timeout: 1000 }) && await candidate.isEnabled({ timeout: 1000 })) return candidate;
      } catch { continue; }
    }
    return null;
  }

  async clickByLabel(label, within = null) {
    const page = this.requirePage();
    const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\\s/g, "\\s+");
    const pattern = new RegExp(escaped, "i");
    const root = within || page;
    const candidates = [
      root.getByRole("button", { name: pattern }),
      root.getByRole("link", { name: pattern }),
      root.getByText(pattern),
      root.locator("button, a, [role='button'], input[type='button'], input[type='submit']").filter({ hasText: pattern }),
    ];
    for (const locator of candidates) {
      const candidate = await this.firstVisibleEnabled(locator);
      if (candidate) return this.clickLocator(candidate, `'${label}'`);
    }
    const inputCandidate = await this._inputWithValue(pattern, within);
    if (inputCandidate) return this.clickLocator(inputCandidate, `'${label}' input`);
    return false;
  }

  async clickByLabelWithScroll(label, scrollAttempts = 10) {
    await this.revealText(label);
    if (await this.clickByLabel(label)) return true;
    for (let i = 0; i < scrollAttempts; i++) {
      if (!(await this.scrollDown())) break;
      await this.revealText(label);
      if (await this.clickByLabel(label)) return true;
    }
    return false;
  }

  async clickLessonControl(labels, description, blockedWords = []) {
    const page = this.requirePage();
    let clickedText;
    try {
      clickedText = await page.evaluate(({ labels: lbls, blockedWords: bw }) => {
        const normalize = (text) => (text || "").toLowerCase().replace(/\s+/g, " ").trim();
        const wanted = lbls.map(normalize).filter(Boolean);
        const blocked = bw.map(normalize).filter(Boolean);
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden" && style.pointerEvents !== "none";
        };
        const textOf = (el) => el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || el.value || "";
        const inNavigation = (el) => Boolean(el.closest('nav, aside, [class*="sidebar" i], [class*="sidenav" i], [class*="mat-drawer" i]'));
        const elements = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], .btn, .button'));
        for (const el of elements) {
          if (!visible(el) || inNavigation(el)) continue;
          const text = normalize(textOf(el));
          if (!text || blocked.some((word) => text.includes(word))) continue;
          if (!wanted.some((word) => text.includes(word) || word.includes(text))) continue;
          el.scrollIntoView({ block: "center", inline: "center" });
          el.click();
          return (textOf(el) || "").trim();
        }
        return null;
      }, { labels, blockedWords });
    } catch (e) {
      this.logger.debug(`Could not click ${description} through lesson control helper: ${e.message}`);
      return null;
    }
    if (clickedText) {
      this.logger.info(`Clicked ${description}: ${clickedText}`);
      await page.waitForTimeout(this.settings.waitAfterClickMs);
      await this.waitReady();
      return String(clickedText);
    }
    return null;
  }

  async resetTransientActionMarks() {
    const page = this.requirePage();
    try {
      await page.evaluate(() => {
        for (const el of document.querySelectorAll("[data-codex-read-card], [data-codex-expanded]")) {
          delete el.dataset.codexReadCard;
          delete el.dataset.codexExpanded;
        }
      });
    } catch (e) { this.logger.debug(`Could not reset transient action markers: ${e.message}`); }
  }

  async clickBottomBlueButton(labels = []) {
    const page = this.requirePage();
    let clickedText;
    try {
      clickedText = await page.evaluate(({ labels: lbls }) => {
        const normalize = (text) => (text || "").toLowerCase().replace(/\s+/g, " ").trim();
        const wanted = lbls.map(normalize).filter(Boolean);
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return rect.width > 20 && rect.height > 12 && style.display !== "none" && style.visibility !== "hidden" && style.pointerEvents !== "none";
        };
        const textOf = (el) => el.innerText || el.textContent || el.getAttribute("aria-label") || el.getAttribute("title") || el.value || "";
        const rgb = (value) => {
          const match = (value || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
          return match ? match.slice(1, 4).map(Number) : [0, 0, 0];
        };
        const isBlue = (el) => {
          const style = window.getComputedStyle(el);
          const [r, g, b] = rgb(style.backgroundColor);
          const classes = String(el.className || "").toLowerCase();
          return classes.includes("primary") || classes.includes("blue") || (b >= 100 && b > r + 25 && b >= g);
        };
        const isBrownOrBlocked = (el) => {
          const style = window.getComputedStyle(el);
          const [r, g, b] = rgb(style.backgroundColor);
          const classes = String(el.className || "").toLowerCase();
          return el.disabled || el.getAttribute("aria-disabled") === "true" || classes.includes("disabled") || classes.includes("brown") || (r > 90 && g > 45 && g < 150 && b < 110 && r > b + 25);
        };
        const inNavigation = (el) => Boolean(el.closest('nav, aside, [class*="sidebar" i], [class*="sidenav" i], [class*="mat-drawer" i]'));
        const elements = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], .btn, .button'));
        const blueCandidates = elements
          .filter((el) => visible(el) && !inNavigation(el))
          .filter((el) => {
            const rect = el.getBoundingClientRect();
            return rect.top > window.innerHeight * 0.45 || rect.bottom > window.innerHeight * 0.75;
          })
          .filter((el) => isBlue(el) && !isBrownOrBlocked(el))
          .sort((a, b) => b.getBoundingClientRect().bottom - a.getBoundingClientRect().bottom);
        const candidates = wanted.length
          ? blueCandidates.filter((el) => {
              const text = normalize(textOf(el));
              return wanted.some((word) => text.includes(word) || word.includes(text));
            })
          : blueCandidates;
        if (!candidates.length && wanted.length && blueCandidates.length) {
          const fallback = blueCandidates[0];
          fallback.scrollIntoView({ block: "center", inline: "center" });
          fallback.click();
          return (textOf(fallback) || "blue bottom button").trim();
        }
        const el = candidates[0];
        if (!el) return null;
        el.scrollIntoView({ block: "center", inline: "center" });
        el.click();
        return (textOf(el) || "blue bottom button").trim();
      }, { labels });
    } catch (e) { this.logger.debug(`Could not click bottom blue button: ${e.message}`); return null; }
    if (clickedText) {
      this.logger.info(`Clicked bottom blue button: ${clickedText}`);
      await page.waitForTimeout(this.settings.waitAfterClickMs);
      await this.waitReady();
      return String(clickedText);
    }
    return null;
  }

  async hasBlockedBottomButton() {
    const page = this.requirePage();
    try {
      return await page.evaluate(() => {
        const visible = (el) => {
          const rect = el.getBoundingClientRect();
          const style = window.getComputedStyle(el);
          return rect.width > 20 && rect.height > 12 && style.display !== "none" && style.visibility !== "hidden";
        };
        const rgb = (value) => {
          const match = (value || "").match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
          return match ? match.slice(1, 4).map(Number) : [0, 0, 0];
        };
        const elements = Array.from(document.querySelectorAll('button, a, [role="button"], input[type="button"], input[type="submit"], .btn, .button'));
        return elements.some((el) => {
          if (!visible(el)) return false;
          const rect = el.getBoundingClientRect();
          if (!(rect.top > window.innerHeight * 0.45 || rect.bottom > window.innerHeight * 0.75)) return false;
          const style = window.getComputedStyle(el);
          const [r, g, b] = rgb(style.backgroundColor);
          const classes = String(el.className || "").toLowerCase();
          return el.disabled || el.getAttribute("aria-disabled") === "true" || classes.includes("disabled") || classes.includes("brown") || (r > 90 && g > 45 && g < 150 && b < 110 && r > b + 25);
        });
      });
    } catch (e) { this.logger.debug(`Could not inspect blocked bottom button: ${e.message}`); return false; }
  }

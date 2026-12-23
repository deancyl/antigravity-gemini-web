import {
  downloadMediaAssets,
  extractCanvasContent,
  extractMarkdownText,
  findResponseCopyButton,
} from "./engine/media-extract.js";
import {
  dismissOnboardingModal,
  dismissOverlays,
  findBestFileInput,
  hasAttachmentRendered,
  humanJitterSleep,
  humanMoveAndClick,
  inputAndSendPrompt,
  selectModeOnPage,
  selectModelOnPage,
  selectThinkingLevelOnPage,
  uploadFilesOnPage,
  waitForUploadSettled,
} from "./engine/page-interactions.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Locator, Page } from "playwright-core";
import {
  findStaleFallbackAccounts,
  inferAccountTier,
  isTierStale,
  recordAccountQuotaCooldown,
  resolveAccountCandidates,
} from "./account-router.js";
import { ChromeManager, ManagedChromeSession } from "./chrome-manager.js";
import { ExecutionGuard, isHeavyMediaMode } from "./execution-guard.js";
import {
  appendLog,
  BridgePaths,
  loadSelectors,
  resolveOutputDir,
  sleep,
  StateStore,
  writeBufferAtomic,
} from "./storage.js";
import { isShortModelRefusal } from "./tokensave.js";
import {
  AccountRefreshSummary,
  AccountTier,
  AccountTierProbeResult,
  AskOptions,
  AskResult,
  BridgeConfig,
  BridgeError,
  CapabilitySnapshot,
  InteractionMode,
  MediaAsset,
  SelectorsConfig,
  TaskProgress,
  ThinkingLevel,
} from "./types.js";
import {
  buildComposerModeActiveSelectors,
  buildConversationUrl,
  buildNaturalClickPoint,
  classifyMediaOutcome,
  computeDefaultIdleTimeoutMs,
  computePromptInputPlan,
  decideNewChatNavigationStrategy,
  doesPageTextMatchPromptFingerprint,
  evaluateLivenessTimeout,
  extractConversationIdFromUrl,
  findFirstVisible,
  findNewConversationIdFromSidebar,
  guessExtensionFromMime,
  hasRealConversationIdInUrl,
  isAnyVisible,
  isExplicitMediaErrorOrRefusalText,
  isRealQuotaWarningText,
  isSafeRedoButtonDescriptor,
  isTransientCodeSnippetDownloadName,
  isVideoWaitingForMediaText,
  pickRedoMenuItemIndex,
  resolveEffectiveModelForMode,
  sanitizeDomFallbackText,
  shouldAttemptInPageRedo,
  shouldFailoverOnGenerationError,
  shouldRunShadowProbe,
  shouldSkipClipboardExtractForMode,
  shouldSkipModelSelectionOnContinuedTask,
} from "./engine/pure-rules.js";
export * from "./engine/pure-rules.js";

export class GeminiEngine {
  private readonly paths: BridgePaths;
  private readonly config: BridgeConfig;
  private readonly store: StateStore;
  private readonly chromeManager: ChromeManager;
  private readonly guard: ExecutionGuard;
  private readonly sessionWarmState = new Map<string, { warmTurns: number; lastRunFailed: boolean }>();

  constructor(
    paths: BridgePaths,
    config: BridgeConfig,
    store: StateStore,
    chromeManager: ChromeManager,
    guard?: ExecutionGuard,
  ) {
    this.paths = paths;
    this.config = config;
    this.store = store;
    this.chromeManager = chromeManager;
    this.guard = guard ?? new ExecutionGuard(config);
  }

  private getSelectors(): SelectorsConfig {
    return loadSelectors(this.paths);
  }

  private getMediaHost() {
    return {
      paths: this.paths,
      humanMoveAndClick: (page: Page, locator: Locator, options?: { timeout?: number }) =>
        this.humanMoveAndClick(page, locator, options),
    };
  }

  private getInteractionHost() {
    return {
      paths: this.paths,
      captureDiagnostics: (page: Page, taskId: string, label: string) =>
        this.captureDiagnostics(page, taskId, label),
      detectQuotaWarning: (page: Page, selectors: SelectorsConfig) =>
        this.detectQuotaWarning(page, selectors),
      getLatestResponseLocator: (page: Page, selectors: SelectorsConfig) =>
        this.getLatestResponseLocator(page, selectors),
    };
  }


  private async captureDiagnostics(page: Page, taskId: string, label: string): Promise<{
    screenshotPath?: string;
    url: string;
    title: string;
  }> {
    const outDir = resolveOutputDir(this.paths, taskId || `diag-${Date.now()}`);
    const safeLabel = label.replace(/[^a-z0-9_-]/gi, "_").slice(0, 40);
    const screenshotPath = path.join(outDir, `diag-${safeLabel}-${Date.now()}.png`);
    let savedScreenshot: string | undefined;
    try {
      await page.screenshot({ path: screenshotPath, fullPage: false });
      savedScreenshot = screenshotPath;
    } catch {
      // ignore screenshot failure
    }
    const url = page.url();
    const title = await page.title().catch(() => "");
    return { screenshotPath: savedScreenshot, url, title };
  }

  private async checkAuthAndChallenges(
    page: Page,
    accountId: string,
    selectors: SelectorsConfig,
  ): Promise<void> {
    const url = page.url();
    if (
      url.includes("accounts.google.com") ||
      (await isAnyVisible(page, selectors.loginIndicators, 800))
    ) {
      await this.store.mutate((draft) => {
        if (draft.accounts[accountId]) {
          draft.accounts[accountId].lastAuthStatus = "need_auth";
          draft.accounts[accountId].lastAuthCheckedAt = new Date().toISOString();
        }
      });
      throw new BridgeError(
        "NEED_AUTH",
        `账号 '${accountId}' 当前未登录或登录态已过期。请调用 gemini_web_login_account(account="${accountId}") 打开独立 Chrome 窗口完成登录后，关闭该登录窗口再重试。`,
        { accountId, currentUrl: url },
      );
    }

    if (await isAnyVisible(page, selectors.captchaIndicators, 600)) {
      const untilIso = this.guard.tripCircuitBreaker(
        `账号 '${accountId}' 触发 Google 安全验证/异常流量检查`,
      );
      throw new BridgeError(
        "NEED_USER_ACTION",
        `账号 '${accountId}' 触发了 Google 安全验证/人机校验，已开启全局保护熔断（至 ${untilIso}）以防同 IP 连坐。请调用 gemini_web_login_account(account="${accountId}") 在可见 Chrome 窗口中手动完成验证后再继续。`,
        { accountId, currentUrl: url, circuitBreakerOpenUntil: untilIso },
      );
    }

    // Zero-cost passive pro <-> free tier & email check (< 5ms DOM scan)
    const passiveSignal = await page
      .evaluate(() => {
        let hasUpgradeBtn = false;
        const buttons = Array.from(document.querySelectorAll("button, a"));
        for (const el of buttons) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          const txt = (el.textContent || "").trim();
          if (/^(Upgrade|升级)$/i.test(txt)) {
            hasUpgradeBtn = true;
            break;
          }
        }
        let hasMembership = false;
        let email: string | null = null;
        const accEls = Array.from(
          document.querySelectorAll("a[href*='SignOutOptions'], a[aria-label*='@'], button[aria-label*='@']"),
        );
        for (const el of accEls) {
          const aria = el.getAttribute("aria-label") || "";
          const txt = (el.textContent || "").trim();
          if (/Google membership|\bPro\b|\bUltra\b/i.test(`${aria} ${txt}`)) {
            hasMembership = true;
          }
          if (!email) {
            const m = aria.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
            if (m) email = m[0].toLowerCase();
          }
        }
        return { hasUpgradeBtn, hasMembership, email };
      })
      .catch(() => null);

    await this.store.mutate((draft) => {
      const acc = draft.accounts[accountId];
      if (!acc) return;
      const nowIso = new Date().toISOString();
      acc.lastAuthStatus = "authenticated";
      acc.lastAuthCheckedAt = nowIso;
      acc.lastUsedAt = nowIso;
      if (passiveSignal) {
        if (passiveSignal.email && (!acc.label || !acc.label.includes("@"))) {
          acc.label = passiveSignal.email;
        }
        if (passiveSignal.hasUpgradeBtn && !passiveSignal.hasMembership) {
          if (acc.tier !== "free") {
            appendLog(this.paths, "WARN", `Dynamic tier downgrade detected: account=${accountId} pro -> free`);
          }
          acc.tier = "free";
          acc.tierCheckedAt = nowIso;
        } else if (passiveSignal.hasMembership && !passiveSignal.hasUpgradeBtn) {
          if (acc.tier !== "pro") {
            appendLog(this.paths, "INFO", `Dynamic tier upgrade detected: account=${accountId} free -> pro`);
          }
          acc.tier = "pro";
          acc.tierCheckedAt = nowIso;
        }
      }
    });
  }

  private async detectQuotaWarning(page: Page, selectors: SelectorsConfig): Promise<string | undefined> {
    for (const sel of selectors.quotaToastIndicators) {
      try {
        const matches = page.locator(sel);
        const count = Math.min(await matches.count().catch(() => 0), 8);
        for (let i = 0; i < count; i++) {
          const loc = matches.nth(i);
          if (!(await loc.isVisible({ timeout: 200 }).catch(() => false))) continue;
          const insideSidebar = await loc
            .evaluate((el) =>
              Boolean(
                el.closest(
                  "bard-sidenav, side-navigation-v2, nav, [role='navigation'], conversations-list, .conversations-container, a[href*='/app/']",
                ),
              ),
            )
            .catch(() => false);
          if (insideSidebar) continue;
          const text = (await loc.innerText().catch(() => "")).trim();
          if (isRealQuotaWarningText(text)) {
            return text;
          }
        }
      } catch {
        // ignore
      }
    }
    return undefined;
  }

  private async ensurePageLoaded(
    session: ManagedChromeSession,
    selectors: SelectorsConfig,
    targetUrl: string,
    forceFresh = false,
  ): Promise<void> {
    const page = session.page;
    const currentUrl = page.url();
    const targetIsNewChat = !targetUrl.includes("/app/") && !targetUrl.includes("/gem/");
    const warmState = this.sessionWarmState.get(session.accountId) ?? {
      warmTurns: 0,
      lastRunFailed: false,
    };
    const navStrategy = decideNewChatNavigationStrategy({
      currentUrl,
      targetUrl,
      targetIsNewChat,
      warmTurns: warmState.warmTurns,
      lastRunFailed: warmState.lastRunFailed,
      forceFresh,
    });

    let shouldColdGoto = navStrategy === "cold_goto";
    if (navStrategy === "warm_new_chat") {
      const newChatBtn = await findFirstVisible(
        page,
        [
          "button[data-test-id='new-chat-button']",
          "a[data-test-id='new-chat-button']",
          "button[aria-label*='New chat' i]",
          "a[aria-label*='New chat' i]",
          "button[aria-label*='新对话']",
          "a[aria-label*='新对话']",
          "bard-sidenav a[href='/app']",
          "side-navigation-v2 a[href='/app']",
        ],
        1200,
      );
      if (newChatBtn) {
        await this.dismissOnboardingModal(page);
        await this.dismissOverlays(page);
        await this.humanMoveAndClick(page, newChatBtn.locator, { timeout: 5000 }).catch(() => undefined);
        await this.humanJitterSleep(650, 950);
        await this.dismissOnboardingModal(page);
        await this.dismissOverlays(page);
        const promptLoc = await findFirstVisible(page, selectors.promptInput, 2500);
        const boxTextLen = promptLoc
          ? await promptLoc.locator
              .evaluate((el) => ((el as HTMLElement).innerText || el.textContent || "").trim().length)
              .catch(() => 1)
          : 1;
        if (!hasRealConversationIdInUrl(page.url()) && promptLoc && boxTextLen === 0) {
          appendLog(
            this.paths,
            "INFO",
            `Account '${session.accountId}': reused warm SPA tab via New chat (warmTurns=${warmState.warmTurns})`,
          );
          shouldColdGoto = false;
        } else {
          shouldColdGoto = true;
        }
      } else {
        shouldColdGoto = true;
      }
    }

    if (shouldColdGoto) {
      let lastGotoErr: unknown;
      for (let navAttempt = 0; navAttempt < 2; navAttempt++) {
        try {
          await page.goto(targetUrl, {
            waitUntil: "domcontentloaded",
            timeout: this.config.navigationTimeoutMs,
          });
          lastGotoErr = undefined;
          break;
        } catch (err) {
          lastGotoErr = err;
          const msg = err instanceof Error ? err.message : String(err);
          if (navAttempt === 0 && /ERR_TIMED_OUT|ERR_NETWORK_CHANGED|ERR_CONNECTION_RESET/i.test(msg)) {
            appendLog(this.paths, "WARN", `page.goto transient error (${msg.slice(0, 100)}), retrying once...`);
            await sleep(1200);
            continue;
          }
          throw err;
        }
      }
      if (lastGotoErr) throw lastGotoErr;
      this.sessionWarmState.set(session.accountId, { warmTurns: 0, lastRunFailed: false });
      await sleep(1200);
    }

    await this.checkAuthAndChallenges(page, session.accountId, selectors);

    const promptReady = await findFirstVisible(page, selectors.promptInput, 12000);
    if (!promptReady) {
      // Re-check auth in case SPA redirected late
      await this.checkAuthAndChallenges(page, session.accountId, selectors);
      const diag = await this.captureDiagnostics(page, `load-${Date.now()}`, "prompt_not_found");
      throw new BridgeError(
        "SELECTOR_FAILED",
        `已打开 Gemini 页面但未定位到输入框，可能页面加载缓慢或前端结构已变更。`,
        diag,
      );
    }
  }

  async inspectCapabilities(rawAccountId?: string): Promise<CapabilitySnapshot> {
    const accountId = rawAccountId || this.store.getSnapshot().defaultAccount || this.config.defaultAccount;
    const selectors = this.getSelectors();

    return this.chromeManager.withAccountLock(accountId, async (session) => {
      const targetUrl = buildConversationUrl(selectors.appUrl, this.config.language);
      await this.ensurePageLoaded(session, selectors, targetUrl);
      const page = session.page;

      let currentModel: string | undefined;
      const models: Array<{ name: string; description?: string; disabled?: boolean }> = [];

      const picker = await findFirstVisible(page, selectors.modelPickerButton, 4000);
      if (picker) {
        // Wait briefly for picker label hydration on cold start
        for (let w = 0; w < 10; w++) {
          currentModel = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
          if (currentModel) break;
          await sleep(250);
        }
        await picker.locator.click().catch(() => undefined);
        let menuReady = await isAnyVisible(page, selectors.modelMenuItems, 1800);
        if (!menuReady) {
          await picker.locator.click().catch(() => undefined);
          await isAnyVisible(page, selectors.modelMenuItems, 1200);
        }

        for (const itemSel of selectors.modelMenuItems) {
          const items = page.locator(itemSel);
          const count = await items.count().catch(() => 0);
          if (count > 0) {
            for (let i = 0; i < count; i++) {
              const item = items.nth(i);
              if (!(await item.isVisible().catch(() => false))) continue;
              const rawText = (await item.innerText().catch(() => "")).trim();
              if (!rawText) continue;
              const lines = rawText
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean);
              const name = lines[0] ?? rawText;
              const testId = (await item.getAttribute("data-test-id").catch(() => "")) ?? "";
              const isUpsell = /upsell/i.test(testId);
              const descParts = lines.length > 1 ? [lines.slice(1).join(" - ")] : [];
              if (isUpsell) descParts.push("(需升级订阅)");
              const description = descParts.length > 0 ? descParts.join(" ") : undefined;
              const disabled =
                (await item.getAttribute("aria-disabled").catch(() => null)) === "true" ||
                (await item.isDisabled().catch(() => false));
              if (!models.some((m) => m.name === name)) {
                models.push({ name, description, disabled });
              }
            }
            if (models.length > 0) break;
          }
        }
        await page.keyboard.press("Escape").catch(() => undefined);
        await sleep(250);
      }

      // Inspect available tools / mode chips
      const availableModes = new Set<string>(["chat"]);
      for (const [modeName, chipSelectors] of Object.entries(selectors.modeChips)) {
        if (await isAnyVisible(page, chipSelectors, 350)) {
          availableModes.add(modeName);
        }
      }
      const toolsBtn = await findFirstVisible(page, selectors.toolsMenuButton, 1500);
      if (toolsBtn) {
        await toolsBtn.locator.click().catch(() => undefined);
        await sleep(550);
        for (const [modeName, chipSelectors] of Object.entries(selectors.modeChips)) {
          if (await isAnyVisible(page, chipSelectors, 350)) {
            availableModes.add(modeName);
          }
        }
        // Also expand "More tools" submenu via hover (clicking after hover toggles it closed)
        if (selectors.moreToolsTrigger && selectors.moreToolsTrigger.length > 0) {
          const moreTools = await findFirstVisible(page, selectors.moreToolsTrigger, 800);
          if (moreTools) {
            await moreTools.locator.hover().catch(() => undefined);
            await sleep(700);
            for (const [modeName, chipSelectors] of Object.entries(selectors.modeChips)) {
              if (await isAnyVisible(page, chipSelectors, 350)) {
                availableModes.add(modeName);
              }
            }
          }
        }
        await page.keyboard.press("Escape").catch(() => undefined);
        await sleep(150);
        await page.keyboard.press("Escape").catch(() => undefined);
        await sleep(150);
      }

      // Inspect visible Gems links
      const gems: Array<{ name: string; url: string }> = [];
      for (const gemSel of selectors.gemLinks) {
        const loc = page.locator(gemSel);
        const count = await loc.count().catch(() => 0);
        for (let i = 0; i < Math.min(count, 30); i++) {
          const el = loc.nth(i);
          const href = await el.getAttribute("href").catch(() => null);
          const name = (await el.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
          if (href && name) {
            const absUrl = href.startsWith("http")
              ? href
              : `https://gemini.google.com${href.startsWith("/") ? "" : "/"}${href}`;
            if (!gems.some((g) => g.url === absUrl)) {
              gems.push({ name, url: absUrl });
            }
          }
        }
      }

      // Auto-detect logged-in Google email for account label
      const detectedEmail = await page
        .evaluate(() => {
          const els = Array.from(
            document.querySelectorAll("a[href*='SignOutOptions'], a[aria-label*='@'], button[aria-label*='@']"),
          );
          for (const el of els) {
            const aria = el.getAttribute("aria-label") || "";
            const m = aria.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
            if (m) return m[0].toLowerCase();
          }
          return null;
        })
        .catch(() => null);

      let modelsFromCache = false;
      if (models.length === 0) {
        const cachedModels = this.store.getSnapshot().accounts[session.accountId]?.lastModelList ?? [];
        if (cachedModels.length > 0) {
          for (const cachedName of cachedModels) {
            if (cachedName && !models.some((m) => m.name === cachedName)) {
              models.push({ name: cachedName, description: "(cached)" });
            }
          }
          modelsFromCache = models.length > 0;
        }
      }

      const checkedAt = new Date().toISOString();
      const modesArray = Array.from(availableModes);
      const inferredTier = inferAccountTier(modesArray, models);
      await this.store.mutate((draft) => {
        if (draft.accounts[session.accountId]) {
          if (detectedEmail && (!draft.accounts[session.accountId].label || !draft.accounts[session.accountId].label?.includes("@"))) {
            draft.accounts[session.accountId].label = detectedEmail;
          }
          if (models.length > 0) {
            draft.accounts[session.accountId].lastModelList = models.map((m) => m.name);
          }
          draft.accounts[session.accountId].lastAvailableModes = modesArray;
          draft.accounts[session.accountId].tier = inferredTier;
          draft.accounts[session.accountId].tierCheckedAt = checkedAt;
          draft.accounts[session.accountId].lastAuthStatus = "authenticated";
          draft.accounts[session.accountId].lastAuthCheckedAt = checkedAt;
        }
      });

      return {
        accountId: session.accountId,
        authenticated: true,
        currentModel,
        models,
        ...(modelsFromCache ? { modelsFromCache: true } : {}),
        availableModes: modesArray,
        gems,
        checkedAt,
      };
    });
  }

  private async humanJitterSleep(minMs: number, maxMs: number): Promise<void> {
    return humanJitterSleep(this.getInteractionHost(), minMs, maxMs);
  }

  private async humanMoveAndClick(page: Page, locator: Locator, options?: { timeout?: number; force?: boolean; steps?: number }): Promise<void> {
    return humanMoveAndClick(this.getInteractionHost(), page, locator, options);
  }

  private async selectModelOnPage(page: Page, selectors: SelectorsConfig, requestedModel: string, taskId: string, allowDefaultModelFallback = false): Promise<string> {
    return selectModelOnPage(this.getInteractionHost(), page, selectors, requestedModel, taskId, allowDefaultModelFallback);
  }

  private async selectThinkingLevelOnPage(page: Page, selectors: SelectorsConfig, level: ThinkingLevel, taskId: string): Promise<ThinkingLevel | undefined> {
    return selectThinkingLevelOnPage(this.getInteractionHost(), page, selectors, level, taskId);
  }

  private async dismissOnboardingModal(page: Page): Promise<boolean> {
    return dismissOnboardingModal(this.getInteractionHost(), page);
  }

  private async dismissOverlays(page: Page): Promise<void> {
    return dismissOverlays(this.getInteractionHost(), page);
  }

  private async selectModeOnPage(page: Page, selectors: SelectorsConfig, mode: InteractionMode, taskId: string, options: { isContinuedConversation?: boolean } = {}): Promise<void> {
    return selectModeOnPage(this.getInteractionHost(), page, selectors, mode, taskId, options);
  }

  private async hasAttachmentRendered(page: Page, expectedFileNames: string[], selectors: SelectorsConfig): Promise<boolean> {
    return hasAttachmentRendered(this.getInteractionHost(), page, expectedFileNames, selectors);
  }

  private async waitForUploadSettled(page: Page, expectedFileNames: string[], selectors: SelectorsConfig, timeoutMs = 20_000): Promise<boolean> {
    return waitForUploadSettled(this.getInteractionHost(), page, expectedFileNames, selectors, timeoutMs);
  }

  private async findBestFileInput(page: Page, selectors: SelectorsConfig, resolvedFiles: string[]): Promise<Locator | null> {
    return findBestFileInput(this.getInteractionHost(), page, selectors, resolvedFiles);
  }

  private async uploadFilesOnPage(page: Page, selectors: SelectorsConfig, files: string[], taskId: string): Promise<void> {
    return uploadFilesOnPage(this.getInteractionHost(), page, selectors, files, taskId);
  }

  private async inputAndSendPrompt(page: Page, selectors: SelectorsConfig, prompt: string, taskId: string, previousResponseCount = 0): Promise<void> {
    return inputAndSendPrompt(this.getInteractionHost(), page, selectors, prompt, taskId, previousResponseCount);
  }

  private async getLatestResponseLocator(
    page: Page,
    selectors: SelectorsConfig,
  ): Promise<{ locator: Locator; count: number } | null> {
    for (const sel of selectors.responseContainers) {
      const loc = page.locator(sel);
      const count = await loc.count().catch(() => 0);
      if (count > 0) {
        return { locator: loc.nth(count - 1), count };
      }
    }
    return null;
  }

  private async collectSidebarConversationIds(page: Page): Promise<string[]> {
    return page
      .evaluate(() => {
        const links = Array.from(document.querySelectorAll("a[href*='/app/']"));
        const seen = new Set<string>();
        const out: string[] = [];
        for (const el of links) {
          const href = el.getAttribute("href") || "";
          const m = href.match(/\/app\/([a-zA-Z0-9_-]+)/);
          if (m && m[1] && !seen.has(m[1])) {
            seen.add(m[1]);
            out.push(m[1]);
          }
        }
        return out;
      })
      .catch(() => []);
  }

  private async probeStalledMediaInShadowTab(params: {
    page: Page;
    selectors: SelectorsConfig;
    mode: InteractionMode;
    previousCount: number;
    isNewConversation: boolean;
    knownConversationUrl?: string;
    beforeSidebarIds?: ReadonlySet<string>;
    prompt?: string;
    taskId: string;
  }): Promise<
    | {
        recovered: true;
        probePage: Page;
        latestResponse: Locator;
        conversationId: string;
        conversationUrl: string;
      }
    | {
        recovered: false;
        discoveredConversationId?: string;
        discoveredConversationUrl?: string;
      }
  > {
    const {
      page,
      selectors,
      mode,
      previousCount,
      isNewConversation,
      knownConversationUrl,
      beforeSidebarIds,
      prompt,
      taskId,
    } = params;

    let candidateUrl = knownConversationUrl || "";
    if (!candidateUrl && isNewConversation && beforeSidebarIds) {
      const mainIds = await this.collectSidebarConversationIds(page);
      const newId = findNewConversationIdFromSidebar(mainIds, beforeSidebarIds);
      if (newId) {
        candidateUrl = buildConversationUrl(selectors.appUrl, this.config.language, newId);
      }
    }

    let probePage: Page | null = null;
    try {
      probePage = await page.context().newPage();
      const candidateUrls: string[] = [];
      if (candidateUrl) {
        candidateUrls.push(candidateUrl);
      } else if (isNewConversation) {
        const homeUrl = buildConversationUrl(selectors.appUrl, this.config.language);
        await probePage.goto(homeUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
        await sleep(2000);
        let freshIds = await this.collectSidebarConversationIds(probePage);
        if (freshIds.length === 0) {
          const menuBtn = await findFirstVisible(
            probePage,
            [
              "button[aria-label*='Main menu' i]",
              "button[aria-label*='Expand menu' i]",
              "button[data-test-id='side-nav-menu-button']",
            ],
            1500,
          );
          if (menuBtn) {
            await menuBtn.locator.click({ timeout: 2000 }).catch(() => undefined);
            await sleep(1500);
            freshIds = await this.collectSidebarConversationIds(probePage);
          }
        }
        const beforeSet = beforeSidebarIds ?? new Set<string>();
        for (const id of freshIds) {
          if (id && !beforeSet.has(id)) {
            candidateUrls.push(buildConversationUrl(selectors.appUrl, this.config.language, id));
            if (candidateUrls.length >= 2) break;
          }
        }
      }

      if (candidateUrls.length === 0) {
        await probePage.close().catch(() => undefined);
        return { recovered: false };
      }

      for (const url of candidateUrls) {
        await probePage.goto(url, { waitUntil: "domcontentloaded", timeout: 25_000 });
        await sleep(2500);

        if (isNewConversation && !knownConversationUrl && prompt) {
          const bodyText = await probePage
            .evaluate(() => (document.body ? document.body.innerText || "" : ""))
            .catch(() => "");
          if (!doesPageTextMatchPromptFingerprint(bodyText, prompt)) {
            continue;
          }
        }

        const resolvedUrl = hasRealConversationIdInUrl(probePage.url()) ? probePage.url() : url;
        const resolvedId = extractConversationIdFromUrl(resolvedUrl);

        const probeStop = await isAnyVisible(probePage, selectors.stopButton, 400);
        const probeLatest = await this.getLatestResponseLocator(probePage, selectors);
        const minCount = isNewConversation ? 0 : previousCount;
        if (probeLatest && probeLatest.count > minCount) {
          const ready = await this.checkMediaReadiness(probePage, probeLatest.locator, selectors, mode);
          const probeText = (await probeLatest.locator.innerText().catch(() => "")).trim();
          const explicitErr = isExplicitMediaErrorOrRefusalText(probeText);
          if (ready && (!probeStop || explicitErr)) {
            appendLog(
              this.paths,
              "INFO",
              `Task ${taskId}: recovered stalled ${mode} response via shadow tab probe (conv=${resolvedId})`,
            );
            return {
              recovered: true,
              probePage,
              latestResponse: probeLatest.locator,
              conversationId: resolvedId,
              conversationUrl: resolvedUrl,
            };
          }
        }

        await probePage.close().catch(() => undefined);
        return {
          recovered: false,
          discoveredConversationId: resolvedId || undefined,
          discoveredConversationUrl: resolvedUrl || undefined,
        };
      }

      await probePage.close().catch(() => undefined);
      return { recovered: false };
    } catch {
      if (probePage && !probePage.isClosed()) {
        await probePage.close().catch(() => undefined);
      }
      return { recovered: false };
    }
  }

  private async waitForResponseComplete(
    page: Page,
    selectors: SelectorsConfig,
    previousCount: number,
    mode: InteractionMode,
    timeoutMs: number,
    accountId: string,
    taskId = `wait-${Date.now()}`,
    isNewConversation = false,
    idleTimeoutMs?: number,
    onProgress?: (progress: TaskProgress) => void,
    probeContext?: { beforeSidebarIds?: ReadonlySet<string>; prompt?: string },
  ): Promise<{
    latestResponse: Locator | null;
    quotaWarning?: string;
    activePage?: Page;
    closeActivePageOnDone?: boolean;
    recoveredConversationId?: string;
    recoveredConversationUrl?: string;
  }> {
    const startTs = Date.now();
    const effectiveIdleTimeoutMs = computeDefaultIdleTimeoutMs(mode, timeoutMs, idleTimeoutMs);
    let sawGenerating = false;
    let stableTicks = 0;
    let lastTextLen = -1;
    let lastObservedLen = -1;
    let lastActivitySig = "";
    let lastProgressAt = startTs;
    let lastProgressEmitAt = 0;
    let lastShadowProbeAt = 0;
    let lastReportedPhase: TaskProgress["phase"] | "" = "";
    let reportedConversationId = hasRealConversationIdInUrl(page.url())
      ? extractConversationIdFromUrl(page.url())
      : "";
    let reportedConversationUrl = reportedConversationId ? page.url() : "";
    let quotaWarning: string | undefined;

    const emitProgress = (
      phase: TaskProgress["phase"],
      chars: number,
      thinkingSteps: number | undefined,
      force = false,
    ): void => {
      if (!onProgress) return;
      const now = Date.now();
      if (!force && phase === lastReportedPhase && now - lastProgressEmitAt < 4000) return;
      lastReportedPhase = phase;
      lastProgressEmitAt = now;
      try {
        onProgress({
          phase,
          chars: Math.max(0, chars),
          ...(thinkingSteps && thinkingSteps > 0 ? { thinkingSteps } : {}),
          ...(reportedConversationId ? { conversationId: reportedConversationId } : {}),
          ...(reportedConversationUrl ? { conversationUrl: reportedConversationUrl } : {}),
          updatedAt: new Date(now).toISOString(),
        });
      } catch {
        // never abort response wait on progress observer error
      }
    };

    emitProgress("submitting", 0, undefined, true);
    await sleep(1200);

    while (true) {
      const now = Date.now();
      // Check mid-flight auth / quota warning
      const currentUrl = page.url();
      if (currentUrl.includes("accounts.google.com")) {
        await this.checkAuthAndChallenges(page, accountId, selectors);
      }

      const toast = await this.detectQuotaWarning(page, selectors);
      if (toast) {
        quotaWarning = toast;
      }

      const stopVisible = await isAnyVisible(page, selectors.stopButton, 300);
      const latest = await this.getLatestResponseLocator(page, selectors);
      const hasNewResponse = latest !== null && latest.count > previousCount;

      if (hasRealConversationIdInUrl(currentUrl)) {
        const cid = extractConversationIdFromUrl(currentUrl);
        if (cid && cid !== reportedConversationId) {
          reportedConversationId = cid;
          reportedConversationUrl = currentUrl;
          lastProgressAt = now;
          emitProgress(sawGenerating ? "thinking" : "submitting", Math.max(0, lastObservedLen), undefined, true);
        } else if (reportedConversationId && currentUrl !== reportedConversationUrl) {
          reportedConversationUrl = currentUrl;
        }
      } else if (!reportedConversationId && isNewConversation && (hasNewResponse || stopVisible)) {
        const sidebarHref = await page
          .evaluate(() => {
            const active = document.querySelector(
              "a[aria-current='page'][href*='/app/'], a.selected[href*='/app/'], .selected a[href*='/app/'], a[href*='/app/'][aria-selected='true']",
            );
            return active ? active.getAttribute("href") || "" : "";
          })
          .catch(() => "");
        if (sidebarHref && /\/app\/([a-zA-Z0-9_-]+)/.test(sidebarHref)) {
          const absUrl = sidebarHref.startsWith("http")
            ? sidebarHref
            : `https://gemini.google.com${sidebarHref.startsWith("/") ? "" : "/"}${sidebarHref}`;
          reportedConversationId = extractConversationIdFromUrl(absUrl);
          reportedConversationUrl = absUrl;
          emitProgress(sawGenerating ? "thinking" : "submitting", Math.max(0, lastObservedLen), undefined, true);
        }
      }

      // Guard for Gemini Web 4 Neon Chat+Attachment backend hang:
      // If Chat mode with a brand-new conversation stays in <pending-response> with 0 response containers
      // and no /app/<id> navigation for 90s, abort early so caller can cleanly fallback without wasting 300s.
      if (
        mode === "chat" &&
        isNewConversation &&
        !hasNewResponse &&
        now - startTs >= 90_000 &&
        !hasRealConversationIdInUrl(currentUrl)
      ) {
        if (stopVisible) {
          const stopLoc = await findFirstVisible(page, selectors.stopButton, 1000);
          if (stopLoc) {
            await stopLoc.locator.click().catch(() => undefined);
            await sleep(500);
          }
        }
        const diag = await this.captureDiagnostics(page, taskId, "chat_pending_stall");
        throw new BridgeError(
          "TIMEOUT",
          `Chat 模式等待首字超过 90s 仍停留在 ${currentUrl}（疑似 4 Neon Chat+附件服务端挂起），已提前中止以触发自动回退。`,
          { currentUrl, mode, quotaWarning, pendingStall: true, ...diag },
        );
      }

      let liveTextLen = 0;
      let rawText = "";
      if (hasNewResponse && latest) {
        rawText = (await latest.locator.innerText().catch(() => "")).trim();
        liveTextLen = rawText.length;
      }

      let thinkingSteps = 0;
      let activitySig = `${liveTextLen}`;
      if (mode === "task" || mode === "deep_research") {
        const taskPulse = await page
          .evaluate(() => {
            const nodes = Array.from(
              document.querySelectorAll("spark-thinking-steps, remy-plan-pill, [data-test-id*='thinking']"),
            );
            let totalLen = 0;
            let stepCount = 0;
            for (const n of nodes) {
              const txt = (n.textContent || "").trim();
              totalLen += txt.length;
              stepCount += Math.max(1, n.querySelectorAll("li, [role='listitem'], .step, p").length);
            }
            return { totalLen, stepCount };
          })
          .catch(() => ({ totalLen: 0, stepCount: 0 }));
        thinkingSteps = taskPulse.stepCount;
        activitySig = `${liveTextLen}:${taskPulse.totalLen}:${taskPulse.stepCount}`;
      }

      if (liveTextLen !== lastObservedLen || activitySig !== lastActivitySig) {
        lastObservedLen = liveTextLen;
        lastActivitySig = activitySig;
        lastProgressAt = now;
      }

      if (stopVisible) {
        sawGenerating = true;
        const looksTransitional =
          liveTextLen < 160 &&
          /^(thinking it through|working on it|planning|creating plan|正在思考|正在规划)/i.test(rawText);
        if ((mode === "video" || mode === "image") && hasNewResponse && latest && liveTextLen > 20) {
          const hasCopyBtn =
            (await this.findResponseCopyButton(latest.locator, selectors, 250)) !== null;
          if (hasCopyBtn && isExplicitMediaErrorOrRefusalText(rawText)) {
            if (liveTextLen === lastTextLen) {
              stableTicks += 1;
            } else {
              stableTicks = 0;
              lastTextLen = liveTextLen;
            }
            if (stableTicks >= 3) {
              emitProgress("downloading", liveTextLen, thinkingSteps || undefined, true);
              return { latestResponse: latest.locator, quotaWarning };
            }
          } else {
            stableTicks = 0;
          }
        } else {
          stableTicks = 0;
        }
        emitProgress(
          liveTextLen > 0 && !looksTransitional ? "streaming" : "thinking",
          liveTextLen,
          thinkingSteps || undefined,
        );

        if (
          shouldRunShadowProbe({
            mode,
            elapsedMs: now - startTs,
            lastProbeAt: lastShadowProbeAt,
            nowMs: now,
            liveTextLen,
            isWaitingPlaceholder: isVideoWaitingForMediaText(rawText),
          })
        ) {
          lastShadowProbeAt = now;
          const probe = await this.probeStalledMediaInShadowTab({
            page,
            selectors,
            mode,
            previousCount,
            isNewConversation,
            knownConversationUrl: reportedConversationUrl || undefined,
            beforeSidebarIds: probeContext?.beforeSidebarIds,
            prompt: probeContext?.prompt,
            taskId,
          });
          if (probe.recovered) {
            reportedConversationId = probe.conversationId || reportedConversationId;
            reportedConversationUrl = probe.conversationUrl || reportedConversationUrl;
            emitProgress("downloading", liveTextLen, thinkingSteps || undefined, true);
            return {
              latestResponse: probe.latestResponse,
              quotaWarning,
              activePage: probe.probePage,
              closeActivePageOnDone: true,
              recoveredConversationId: probe.conversationId,
              recoveredConversationUrl: probe.conversationUrl,
            };
          }
          if (probe.discoveredConversationId && !reportedConversationId) {
            reportedConversationId = probe.discoveredConversationId;
            reportedConversationUrl = probe.discoveredConversationUrl || reportedConversationUrl;
            emitProgress("thinking", Math.max(0, lastObservedLen), thinkingSteps || undefined, true);
          }
        }

        const liveness = evaluateLivenessTimeout({
          elapsedMs: now - startTs,
          idleMs: now - lastProgressAt,
          timeoutMs,
          idleTimeoutMs: effectiveIdleTimeoutMs,
          hasObservedStart: true,
        });
        if (liveness === "idle_stalled" || liveness === "hard_timeout") {
          break;
        }
        await sleep(1000);
        continue;
      }

      // Fail-fast guard: if a brand-new conversation has not entered generation, produced any response,
      // or navigated to /app/<id> within 30s, capture diagnostics instead of burning timeout waiting.
      if (
        isNewConversation &&
        !sawGenerating &&
        !hasNewResponse &&
        now - startTs >= 30_000 &&
        !hasRealConversationIdInUrl(currentUrl)
      ) {
        const diag = await this.captureDiagnostics(page, taskId, "submission_stalled");
        throw new BridgeError(
          "TIMEOUT",
          `新对话提交后 30s 内未进入生成状态且页面仍停留在 ${currentUrl}（可能上传附件未完成或发送被拦截），已快速中止并保存诊断截图。`,
          { currentUrl, mode, quotaWarning, ...diag },
        );
      }

      if (hasNewResponse && latest) {
        const hasCopyBtn =
          (await this.findResponseCopyButton(latest.locator, selectors, 300)) !== null;
        const hasMediaAction =
          (mode === "image" || mode === "video") &&
          (await findFirstVisible(
            latest.locator,
            [
              "button[aria-label*='Download full size' i]",
              "button[aria-label*='Download' i]",
              "button[aria-label*='下载']",
            ],
            300,
          )) !== null;
        const textLen = liveTextLen;
        const isTaskTransitional =
          mode === "task" &&
          !hasCopyBtn &&
          textLen < 160 &&
          /^(thinking it through|working on it|planning|creating plan|正在思考|正在规划)/i.test(
            rawText,
          );

        emitProgress(
          isTaskTransitional ? "thinking" : "streaming",
          textLen,
          thinkingSteps || undefined,
        );

        const mediaReady = await this.checkMediaReadiness(page, latest.locator, selectors, mode);

        if (
          !isTaskTransitional &&
          (hasCopyBtn || hasMediaAction) &&
          mediaReady &&
          (textLen > 0 || mode === "image" || mode === "video")
        ) {
          if (textLen === lastTextLen) {
            stableTicks += 1;
          } else {
            stableTicks = 0;
            lastTextLen = textLen;
          }
          if (stableTicks >= 2 || (sawGenerating && stableTicks >= 1)) {
            emitProgress("downloading", textLen, thinkingSteps || undefined, true);
            return { latestResponse: latest.locator, quotaWarning };
          }
        } else if (!isTaskTransitional && sawGenerating && textLen > 0 && mediaReady) {
          if (textLen === lastTextLen) {
            stableTicks += 1;
          } else {
            stableTicks = 0;
            lastTextLen = textLen;
          }
          if (stableTicks >= 4) {
            emitProgress("downloading", textLen, thinkingSteps || undefined, true);
            return { latestResponse: latest.locator, quotaWarning };
          }
        }
      }

      const liveness = evaluateLivenessTimeout({
        elapsedMs: now - startTs,
        idleMs: now - lastProgressAt,
        timeoutMs,
        idleTimeoutMs: effectiveIdleTimeoutMs,
        hasObservedStart: sawGenerating || hasNewResponse || Boolean(reportedConversationId),
      });
      if (liveness === "idle_stalled" || liveness === "hard_timeout") {
        break;
      }

      if (
        shouldRunShadowProbe({
          mode,
          elapsedMs: now - startTs,
          lastProbeAt: lastShadowProbeAt,
          nowMs: now,
          liveTextLen,
          isWaitingPlaceholder: isVideoWaitingForMediaText(rawText),
        })
      ) {
        lastShadowProbeAt = now;
        const probe = await this.probeStalledMediaInShadowTab({
          page,
          selectors,
          mode,
          previousCount,
          isNewConversation,
          knownConversationUrl: reportedConversationUrl || undefined,
          beforeSidebarIds: probeContext?.beforeSidebarIds,
          prompt: probeContext?.prompt,
          taskId,
        });
        if (probe.recovered) {
          reportedConversationId = probe.conversationId || reportedConversationId;
          reportedConversationUrl = probe.conversationUrl || reportedConversationUrl;
          emitProgress("downloading", liveTextLen, thinkingSteps || undefined, true);
          return {
            latestResponse: probe.latestResponse,
            quotaWarning,
            activePage: probe.probePage,
            closeActivePageOnDone: true,
            recoveredConversationId: probe.conversationId,
            recoveredConversationUrl: probe.conversationUrl,
          };
        }
        if (probe.discoveredConversationId && !reportedConversationId) {
          reportedConversationId = probe.discoveredConversationId;
          reportedConversationUrl = probe.discoveredConversationUrl || reportedConversationUrl;
          emitProgress("thinking", Math.max(0, lastObservedLen), thinkingSteps || undefined, true);
        }
      }

      await sleep(1000);
    }

    if ((mode === "video" || mode === "image") && Date.now() - lastShadowProbeAt > 5000) {
      const finalProbe = await this.probeStalledMediaInShadowTab({
        page,
        selectors,
        mode,
        previousCount,
        isNewConversation,
        knownConversationUrl: reportedConversationUrl || undefined,
        beforeSidebarIds: probeContext?.beforeSidebarIds,
        prompt: probeContext?.prompt,
        taskId,
      });
      if (finalProbe.recovered) {
        reportedConversationId = finalProbe.conversationId || reportedConversationId;
        reportedConversationUrl = finalProbe.conversationUrl || reportedConversationUrl;
        emitProgress("downloading", Math.max(0, lastObservedLen), undefined, true);
        return {
          latestResponse: finalProbe.latestResponse,
          quotaWarning,
          activePage: finalProbe.probePage,
          closeActivePageOnDone: true,
          recoveredConversationId: finalProbe.conversationId,
          recoveredConversationUrl: finalProbe.conversationUrl,
        };
      }
      if (finalProbe.discoveredConversationId && !reportedConversationId) {
        reportedConversationId = finalProbe.discoveredConversationId;
        reportedConversationUrl = finalProbe.discoveredConversationUrl || reportedConversationUrl;
      }
    }

    const latest = await this.getLatestResponseLocator(page, selectors);
    if (latest && latest.count > previousCount) {
      const stopStillVisible = await isAnyVisible(page, selectors.stopButton, 300);
      const hasCopyBtn =
        (await this.findResponseCopyButton(latest.locator, selectors, 300)) !== null;
      const tailText = (await latest.locator.innerText().catch(() => "")).trim();
      if (!stopStillVisible && (hasCopyBtn || tailText.length >= 120)) {
        emitProgress("downloading", tailText.length, undefined, true);
        return { latestResponse: latest.locator, quotaWarning };
      }
    }

    const finalUrl = page.url();
    if (!reportedConversationId && hasRealConversationIdInUrl(finalUrl)) {
      reportedConversationId = extractConversationIdFromUrl(finalUrl);
      reportedConversationUrl = finalUrl;
    }
    const elapsedSec = Math.round((Date.now() - startTs) / 1000);
    const idleSec = Math.round((Date.now() - lastProgressAt) / 1000);
    const stalledByIdle = Date.now() - startTs < timeoutMs && idleSec >= Math.round(effectiveIdleTimeoutMs / 1000);
    const diag = await this.captureDiagnostics(
      page,
      taskId,
      stalledByIdle ? "response_stalled" : "response_timeout",
    );
    const harvestHint = reportedConversationId
      ? ` 网页端对话 ${reportedConversationUrl} 可能仍在收尾，可执行 tokensave-harvest --task-id ${taskId}（或 --conversation-id ${reportedConversationId}）零额度拾取结果。`
      : "";
    throw new BridgeError(
      "TIMEOUT",
      stalledByIdle
        ? `等待 Gemini 回复无进展超时（已运行 ${elapsedSec}s，连续 ${idleSec}s 无文本/步骤变化）。${harvestHint}`
        : `等待 Gemini 回复超过硬上限（${Math.round(timeoutMs / 1000)}s）。${harvestHint}`,
      {
        currentUrl: finalUrl,
        ...(reportedConversationId
          ? {
              conversationId: reportedConversationId,
              recoverableConversationUrl: reportedConversationUrl || finalUrl,
            }
          : {}),
        mode,
        quotaWarning,
        elapsedSec,
        idleSec,
        stalledByIdle,
        ...diag,
      },
    );
  }

  private async checkMediaReadiness(
    page: Page,
    latestResponse: Locator,
    selectors: SelectorsConfig,
    mode: InteractionMode,
  ): Promise<boolean> {
    if (mode !== "image" && mode !== "video") return true;

    if (mode === "image") {
      const imgs = latestResponse.locator("img");
      const count = await imgs.count().catch(() => 0);
      for (let i = 0; i < count; i++) {
        const loaded = await imgs
          .nth(i)
          .evaluate((el) => {
            const img = el as HTMLImageElement;
            return img.complete && img.naturalWidth >= 128 && img.naturalHeight >= 128;
          })
          .catch(() => false);
        if (loaded) return true;
      }
      // If Gemini replied with a text explanation/refusal instead of an image, allow copy-btn completion
      const hasCopy = (await findFirstVisible(latestResponse, selectors.copyResponseButton, 250)) !== null;
      const textLen = (await latestResponse.innerText().catch(() => "")).trim().length;
      return hasCopy && textLen > 30;
    }

    if (mode === "video") {
      const vids = latestResponse.locator("video");
      const vCount = await vids.count().catch(() => 0);
      for (let i = 0; i < vCount; i++) {
        const ready = await vids
          .nth(i)
          .evaluate((el) => {
            const v = el as HTMLVideoElement;
            const src = v.currentSrc || v.src || v.querySelector("source")?.getAttribute("src") || "";
            return src.length > 0 || v.readyState >= 1;
          })
          .catch(() => false);
        if (ready) return true;
      }
      const dlBtn = await findFirstVisible(
        latestResponse,
        ["button[aria-label*='Download' i]", "button[aria-label*='下载']", "a[download]"],
        250,
      );
      if (dlBtn) return true;

      const text = (await latestResponse.innerText().catch(() => "")).trim();
      const hasCopy = (await findFirstVisible(latestResponse, selectors.copyResponseButton, 250)) !== null;
      if (isExplicitMediaErrorOrRefusalText(text) && (hasCopy || text.length > 20)) return true;

      const inProgress =
        /generating your video|creating your video|rendering your video|processing your video|just a moment|may take a few|takes a few|working on your video|正在生成视频|视频生成中|请稍候/i.test(
          text,
        );
      if (inProgress) return false;
      return hasCopy && text.length > 80 && !isVideoWaitingForMediaText(text);
    }

    return true;
  }

  /**
   * Click Gemini's built-in Redo / refresh button on the latest model-response.
   * If clicking Redo opens a dropdown menu (e.g. "Try again" + "Personalize"),
   * strictly select "Try again" / "重试" and NEVER click "Personalize".
   */
  private async triggerInPageRedo(
    page: Page,
    selectors: SelectorsConfig,
    previousErrorText: string,
    taskId: string,
  ): Promise<{ triggered: boolean; previousCountForRedo: number; reason?: string }> {
    const modelResponses = page.locator("model-response");
    const modelCount = await modelResponses.count().catch(() => 0);
    const latestRes = await this.getLatestResponseLocator(page, selectors);
    const currentCount = modelCount > 0 ? modelCount : latestRes?.count ?? 1;
    const scope = modelCount > 0 ? modelResponses.nth(modelCount - 1) : latestRes?.locator ?? page.locator("body");

    const redoSelectors =
      selectors.redoResponseButton && selectors.redoResponseButton.length > 0
        ? selectors.redoResponseButton
        : [
            "button[aria-label='Redo']",
            "button[aria-label='Try again']",
            "button[aria-label='Regenerate']",
            "button[aria-label*='Redo' i]",
            "button[aria-label*='Try again' i]",
            "button[aria-label*='重新生成']",
            "button[aria-label*='重试']",
            "button:has(mat-icon[fonticon='refresh'])",
            "button:has([data-mat-icon-name='refresh'])",
          ];

    let targetBtn: Locator | null = null;
    for (const sel of redoSelectors) {
      const candidates = scope.locator(sel);
      const count = await candidates.count().catch(() => 0);
      for (let i = count - 1; i >= 0; i--) {
        const loc = candidates.nth(i);
        const visible = await loc.isVisible().catch(() => false);
        if (!visible) continue;
        const desc = await loc
          .evaluate((el) => {
            const icon = el.querySelector("mat-icon, .google-symbols, .material-icons");
            return {
              ariaLabel: el.getAttribute("aria-label") || el.getAttribute("mattooltip") || "",
              iconName:
                icon?.getAttribute("fonticon") ||
                icon?.getAttribute("data-mat-icon-name") ||
                (icon?.textContent || "").trim(),
            };
          })
          .catch(() => ({ ariaLabel: "", iconName: "" }));
        if (isSafeRedoButtonDescriptor(desc)) {
          targetBtn = loc;
          break;
        }
      }
      if (targetBtn) break;
    }

    if (!targetBtn) {
      return { triggered: false, previousCountForRedo: Math.max(0, currentCount - 1), reason: "redo_button_not_found" };
    }

    await targetBtn.scrollIntoViewIfNeeded().catch(() => undefined);
    await sleep(200);
    try {
      await this.humanMoveAndClick(page, targetBtn, { timeout: 5000 });
    } catch {
      await this.dismissOverlays(page);
      await this.humanMoveAndClick(page, targetBtn, { timeout: 5000 }).catch(() => undefined);
    }

    await this.humanJitterSleep(650, 900);

    // Check if clicking Redo opened a dropdown menu (e.g. Try again + Personalize)
    const menuItems = page.locator(
      ".cdk-overlay-pane [role='menuitem'], .cdk-overlay-pane button.mat-mdc-menu-item",
    );
    const menuCount = await menuItems.count().catch(() => 0);
    if (menuCount > 0) {
      const visibleItems: Array<{ locator: Locator; label: string }> = [];
      for (let i = 0; i < menuCount; i++) {
        const item = menuItems.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        const label = ((await item.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim();
        visibleItems.push({ locator: item, label });
      }
      if (visibleItems.length > 0) {
        const pickIdx = pickRedoMenuItemIndex(visibleItems.map((x) => x.label));
        if (pickIdx < 0) {
          appendLog(
            this.paths,
            "WARN",
            `Task ${taskId}: Redo menu opened without safe Try again item (items=${JSON.stringify(
              visibleItems.map((x) => x.label),
            )}); pressing Escape to avoid clicking Personalize`,
          );
          await page.keyboard.press("Escape").catch(() => undefined);
          return {
            triggered: false,
            previousCountForRedo: Math.max(0, currentCount - 1),
            reason: "no_safe_try_again_menuitem",
          };
        }
        await this.humanMoveAndClick(page, visibleItems[pickIdx].locator, { timeout: 5000 }).catch(() => undefined);
      }
    }

    // Wait up to 10s to confirm regeneration actually started (Stop visible or old error text cleared/changed)
    const normPrev = previousErrorText.replace(/\s+/g, " ").trim();
    const confirmDeadline = Date.now() + 10_000;
    while (Date.now() < confirmDeadline) {
      if (await isAnyVisible(page, selectors.stopButton, 300)) {
        return { triggered: true, previousCountForRedo: Math.max(0, currentCount - 1) };
      }
      const curLatest = await this.getLatestResponseLocator(page, selectors);
      const curText = curLatest
        ? ((await curLatest.locator.innerText().catch(() => "")) || "").replace(/\s+/g, " ").trim()
        : "";
      if (!curText || (normPrev && curText !== normPrev)) {
        return { triggered: true, previousCountForRedo: Math.max(0, currentCount - 1) };
      }
      await sleep(500);
    }

    return {
      triggered: false,
      previousCountForRedo: Math.max(0, currentCount - 1),
      reason: "redo_did_not_start_generation",
    };
  }

  /**
   * Locate the response-level Copy button at the bottom of latestResponse,
   * strictly excluding per-code-block "Copy code" buttons and thinking-step UI buttons.
   */
  private async findResponseCopyButton(latestResponse: Locator, selectors: SelectorsConfig, timeoutMs = 1500): Promise<{ locator: Locator; selector: string } | null> {
    return findResponseCopyButton(this.getMediaHost(), latestResponse, selectors, timeoutMs);
  }

  private async extractMarkdownText(page: Page, latestResponse: Locator | null, selectors: SelectorsConfig, options?: { skipClipboardHook?: boolean }): Promise<{ text: string; source: "clipboard_hook" | "dom_fallback" }> {
    return extractMarkdownText(this.getMediaHost(), page, latestResponse, selectors, options);
  }

  private async extractCanvasContent(page: Page, selectors: SelectorsConfig): Promise<string | undefined> {
    return extractCanvasContent(this.getMediaHost(), page, selectors);
  }

  private async downloadMediaAssets(page: Page, latestResponse: Locator | null, selectors: SelectorsConfig, taskId: string): Promise<MediaAsset[]> {
    return downloadMediaAssets(this.getMediaHost(), page, latestResponse, selectors, taskId);
  }

  /**
   * Layer 1/2/3 lightweight probe: loads Gemini home only (5ms passive Upgrade/Pro check)
   * without clicking any menus. Only runs full capability inspection if the account tier
   * actually changed (e.g. free -> pro or pro -> free), and optionally closes Chrome right after
   * so background checks consume zero persistent RAM.
   */
  async probeAccountTierLightweight(
    rawAccountId: string,
    options: { closeAfter?: boolean } = {},
  ): Promise<AccountTierProbeResult> {
    this.guard.assertCircuitClosed();
    const selectors = this.getSelectors();
    const beforeSnap = this.store.getSnapshot();
    const previousTier: AccountTier = beforeSnap.accounts[rawAccountId]?.tier ?? "unknown";
    let authenticated = false;
    let currentTier: AccountTier = previousTier;
    let fullCapabilityRefreshed = false;
    let errorMsg: string | undefined;

    try {
      await this.chromeManager.withAccountLock(rawAccountId, async (session) => {
        const targetUrl = buildConversationUrl(selectors.appUrl, this.config.language);
        await this.ensurePageLoaded(session, selectors, targetUrl);
        authenticated = true;
        // Ensure tierCheckedAt is always updated on a successful lightweight home check
        const nowIso = new Date().toISOString();
        await this.store.mutate((draft) => {
          const acc = draft.accounts[session.accountId];
          if (acc) {
            acc.tierCheckedAt = nowIso;
          }
        });
      });

      const afterSnap = this.store.getSnapshot();
      currentTier = afterSnap.accounts[rawAccountId]?.tier ?? previousTier;

      if (authenticated && currentTier !== previousTier) {
        await this.inspectCapabilities(rawAccountId);
        fullCapabilityRefreshed = true;
        currentTier = this.store.getSnapshot().accounts[rawAccountId]?.tier ?? currentTier;
      }
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
      if (err instanceof BridgeError && err.code === "NEED_USER_ACTION") {
        throw err;
      }
    } finally {
      if (options.closeAfter) {
        await this.chromeManager.closeSession(rawAccountId).catch(() => undefined);
      }
    }

    return {
      accountId: rawAccountId,
      previousTier,
      currentTier,
      changed: currentTier !== previousTier,
      authenticated,
      fullCapabilityRefreshed,
      checkedAt: new Date().toISOString(),
      ...(errorMsg ? { error: errorMsg } : {}),
    };
  }

  /**
   * Strictly single-threaded sequential refresh for stale or all accounts.
   */
  async refreshAccounts(options: {
    scope: "stale" | "all" | "single";
    account?: string;
    closeAfter?: boolean;
    maxAccounts?: number;
    spacingMs?: number;
  }): Promise<AccountRefreshSummary> {
    this.guard.assertCircuitClosed();
    const snap = this.store.getSnapshot();
    let targets: string[] = [];

    if (options.scope === "single" && options.account) {
      targets = [options.account];
    } else {
      const refreshHours = this.config.tierRefreshHours ?? 24;
      targets = Object.values(snap.accounts)
        .filter((acc) => {
          if (acc.lastAuthStatus === "need_auth") return false;
          if (options.scope === "stale") return isTierStale(acc, refreshHours);
          return true;
        })
        .sort((a, b) =>
          (a.tierCheckedAt || a.lastAuthCheckedAt || "").localeCompare(
            b.tierCheckedAt || b.lastAuthCheckedAt || "",
          ),
        )
        .map((acc) => acc.id);
    }

    if (typeof options.maxAccounts === "number" && options.maxAccounts > 0) {
      targets = targets.slice(0, options.maxAccounts);
    }

    const results: AccountTierProbeResult[] = [];
    const spacingMs = Math.max(0, options.spacingMs ?? this.config.minGlobalStaggerMs ?? 2500);

    for (let i = 0; i < targets.length; i++) {
      this.guard.assertCircuitClosed();
      if (i > 0 && spacingMs > 0) {
        await sleep(spacingMs);
      }
      const res = await this.probeAccountTierLightweight(targets[i], {
        closeAfter: options.closeAfter ?? true,
      });
      results.push(res);
    }

    return {
      scope: options.scope,
      checkedCount: results.length,
      changedCount: results.filter((r) => r.changed).length,
      results,
    };
  }

  /**
   * Layer 2 fallback: when all known Pro accounts are exhausted/cooled, probe stale non-Pro
   * accounts sequentially to see if any was recently upgraded to Pro.
   */
  private async probeStaleAccountsForPromotion(
    mode: InteractionMode,
    excludeAccounts: ReadonlySet<string>,
  ): Promise<string | null> {
    const staleFallbacks = findStaleFallbackAccounts(this.store.getSnapshot(), this.config, {
      mode,
      excludeAccounts,
    });
    for (const acc of staleFallbacks) {
      appendLog(
        this.paths,
        "INFO",
        `Pro pool exhausted for mode=${mode}; probing stale account=${acc.id} for possible Pro upgrade`,
      );
      const probe = await this.probeAccountTierLightweight(acc.id, { closeAfter: false });
      if (probe.authenticated && probe.currentTier === "pro") {
        appendLog(
          this.paths,
          "INFO",
          `Stale account=${acc.id} promoted to Pro during exhaustion fallback!`,
        );
        return acc.id;
      }
      await this.chromeManager.closeSession(acc.id).catch(() => undefined);
    }
    return null;
  }

  async ask(options: AskOptions): Promise<AskResult> {
    this.guard.assertCircuitClosed();
    const mode: InteractionMode = options.mode ?? "chat";
    const allowParallel = isHeavyMediaMode(mode)
      ? false
      : Boolean(options.allowParallel) && !options.conversationId;
    const triedAccounts = new Set<string>();
    const failoverHistory: Array<{ fromAccount: string; toAccount: string; reason: string }> = [];

    let route;
    try {
      route = resolveAccountCandidates(this.store.getSnapshot(), this.config, {
        explicitAccount: options.account,
        mode,
        model: options.model,
        conversationId: options.conversationId,
        allowParallel,
        busyAccounts: new Set([...this.guard.getBusyAccounts(), ...this.chromeManager.getLockedAccounts()]),
      });
    } catch (err) {
      // Layer 2: Before throwing ALL_ACCOUNTS_QUOTA_EXCEEDED, probe stale cold accounts for a newly upgraded Pro
      if (
        err instanceof BridgeError &&
        err.code === "ALL_ACCOUNTS_QUOTA_EXCEEDED" &&
        !options.account &&
        !options.conversationId
      ) {
        const promotedId = await this.probeStaleAccountsForPromotion(mode, triedAccounts);
        if (promotedId) {
          failoverHistory.push({
            fromAccount: "pro_pool_cooled",
            toAccount: promotedId,
            reason: "stale_account_promoted_to_pro",
          });
          route = resolveAccountCandidates(this.store.getSnapshot(), this.config, {
            mode,
            model: options.model,
            allowParallel,
            busyAccounts: new Set([...this.guard.getBusyAccounts(), ...this.chromeManager.getLockedAccounts()]),
          });
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    const candidates = [...route.candidates];

    let transientFailovers = 0;
    for (let idx = 0; idx < candidates.length; idx++) {
      const accountId = candidates[idx];
      triedAccounts.add(accountId);
      try {
        const res = await this.guard.acquireExecution({ allowParallel, accountId, mode }, () =>
          this.askOnSingleAccount(accountId, options),
        );
        this.guard.recordGenerationSuccess();
        if (failoverHistory.length > 0) {
          res.failoverHistory = failoverHistory;
        }
        return res;
      } catch (err) {
        if (err instanceof BridgeError && err.code === "QUOTA_EXCEEDED") {
          const cd = await recordAccountQuotaCooldown(
            this.store,
            this.config,
            accountId,
            mode,
            err.message,
          );
          let nextAccount = candidates[idx + 1];
          // Layer 2: if no more known candidates left, probe stale cold accounts before giving up
          if (!nextAccount && !route.lockedReason) {
            const promotedId = await this.probeStaleAccountsForPromotion(mode, triedAccounts);
            if (promotedId) {
              candidates.push(promotedId);
              nextAccount = promotedId;
            }
          }
          if (nextAccount && !route.lockedReason) {
            failoverHistory.push({
              fromAccount: accountId,
              toAccount: nextAccount,
              reason: err.message,
            });
            appendLog(
              this.paths,
              "WARN",
              `Quota exceeded on account=${accountId} mode=${mode} (cooldown until ${cd.until}); failing over to ${nextAccount}`,
            );
            continue;
          }
          if (failoverHistory.length > 0) {
            throw new BridgeError(
              "ALL_ACCOUNTS_QUOTA_EXCEEDED",
              `所有可用账号在 '${mode}' 模式下均已触发限额（最后尝试: ${accountId}，冷却至 ${cd.until}）。`,
              { mode, failoverHistory, lastCooldownUntil: cd.until },
            );
          }
          throw new BridgeError("QUOTA_EXCEEDED", err.message, {
            ...(err.details ?? {}),
            accountId,
            mode,
            cooldownUntil: cd.until,
          });
        }
        if (
          err instanceof BridgeError &&
          err.code === "GENERATION_FAILED" &&
          err.details?.retryable === true
        ) {
          const softFail = this.guard.recordGenerationFailure(err.message);
          if (softFail.tripped) {
            const convHint = err.details?.conversationUrl
              ? `；可在桌面浏览器窗口中打开 ${String(err.details.conversationUrl)} 人工确认或点击重试后再收割结果`
              : "";
            throw new BridgeError(
              "CIRCUIT_BREAKER_OPEN",
              `连续 ${softFail.count} 次出现可重试生成失败，已自动暂停调度至 ${softFail.untilIso ?? "稍后"} 以避免触发同 IP 软限流${convHint}。最后错误：${err.message}`,
              {
                ...(err.details ?? {}),
                accountId,
                mode,
                until: softFail.untilIso,
                consecutiveGenerationFailures: softFail.count,
                failoverHistory,
              },
            );
          }
          if (!route.lockedReason && shouldFailoverOnGenerationError(err, mode) && transientFailovers < 1 && candidates[idx + 1]) {
            const nextAccount = candidates[idx + 1];
            const backoffMs = Math.max(0, this.config.generationFailureBackoffMs ?? 15000);
            transientFailovers += 1;
            failoverHistory.push({
              fromAccount: accountId,
              toAccount: nextAccount,
              reason: err.message,
            });
            appendLog(
              this.paths,
              "WARN",
              `Generation failed on account=${accountId} mode=${mode} (${String(err.details?.failureKind ?? "transient")}); backing off ${backoffMs}ms before failing over once to ${nextAccount}`,
            );
            if (backoffMs > 0) {
              await sleep(backoffMs);
            }
            continue;
          }
        }
        throw err;
      }
    }

    throw new BridgeError("ALL_ACCOUNTS_QUOTA_EXCEEDED", `没有可用于 '${mode}' 模式的账号。`);
  }

  private async askOnSingleAccount(accountId: string, options: AskOptions): Promise<AskResult> {
    const startTs = Date.now();
    const mode: InteractionMode = options.mode ?? "chat";
    const taskId = options.taskId || `ask-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const selectors = this.getSelectors();

    return this.chromeManager.withAccountLock(accountId, async (session) => {
      let targetUrl = buildConversationUrl(
        selectors.appUrl,
        this.config.language,
        options.forceNewChat ? undefined : options.conversationId,
      );

      // Resolve Gem by URL or name if specified
      if (options.gem && !options.conversationId) {
        if (/^https?:\/\//i.test(options.gem)) {
          targetUrl = options.gem;
        } else {
          await this.ensurePageLoaded(session, selectors, targetUrl);
          const gemTargetLower = options.gem.trim().toLowerCase();
          let matchedGemUrl: string | null = null;
          for (const gemSel of selectors.gemLinks) {
            const loc = session.page.locator(gemSel);
            const count = await loc.count().catch(() => 0);
            for (let i = 0; i < count; i++) {
              const name = (await loc.nth(i).innerText().catch(() => "")).trim().toLowerCase();
              const href = await loc.nth(i).getAttribute("href").catch(() => null);
              if (href && name.includes(gemTargetLower)) {
                matchedGemUrl = href.startsWith("http")
                  ? href
                  : `https://gemini.google.com${href.startsWith("/") ? "" : "/"}${href}`;
                break;
              }
            }
            if (matchedGemUrl) break;
          }
          if (!matchedGemUrl) {
            throw new BridgeError(
              "GEM_NOT_FOUND",
              `未在侧边栏找到名为 "${options.gem}" 的 Gem，可先调用 gemini_web_list_capabilities 查看可见 Gems 或直接传入完整 /gem/... 链接。`,
              { gem: options.gem },
            );
          }
          targetUrl = matchedGemUrl;
        }
      }

      try {
        await this.ensurePageLoaded(session, selectors, targetUrl, Boolean(options.forceNewChat));
        const page = session.page;
        await this.humanJitterSleep(450, 900);

      let activeModel: string | undefined;
      let activeThinkingLevel: ThinkingLevel | undefined;
      let shouldSelectModel = Boolean(options.model && options.model.trim());
      if (shouldSelectModel && Boolean(options.conversationId) && mode === "task") {
        const hasVisibleModelPicker =
          (await findFirstVisible(page, selectors.modelPickerButton, 800)) !== null;
        if (
          shouldSkipModelSelectionOnContinuedTask({
            hasModelRequest: shouldSelectModel,
            isContinuedConversation: Boolean(options.conversationId),
            mode,
            hasVisibleModelPicker,
          })
        ) {
          shouldSelectModel = false;
          appendLog(
            this.paths,
            "INFO",
            `Task ${taskId}: continued Task conversation (${options.conversationId}) hides model picker; keeping session-locked model instead of switching to '${options.model}'.`,
          );
        }
      }
      if (shouldSelectModel && options.model && options.model.trim()) {
        try {
          activeModel = await this.selectModelOnPage(
            page,
            selectors,
            options.model,
            taskId,
            Boolean(options.allowDefaultModelFallback),
          );
        } catch (err) {
          // Graceful fallback for Free accounts that lack Deeper analysis / 4 Neon
          if (
            err instanceof BridgeError &&
            err.code === "MODEL_NOT_FOUND" &&
            /deeper analysis|neon|carbon|helium|hydrogen/i.test(options.model)
          ) {
            appendLog(
              this.paths,
              "WARN",
              `Account '${accountId}' does not expose '${options.model}'; keeping account default model`,
            );
            const picker = await findFirstVisible(page, selectors.modelPickerButton, 1000);
            if (picker) {
              activeModel = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
            }
          } else {
            throw err;
          }
        }
      } else {
        const picker = await findFirstVisible(page, selectors.modelPickerButton, 8000);
        if (picker) {
          activeModel = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
        }
        const autoSwitch = resolveEffectiveModelForMode({
          mode,
          requestedModel: options.model,
          currentVisibleModel: activeModel,
          isContinuedConversation: Boolean(options.conversationId),
        });
        if (autoSwitch.modelToSelect) {
          const candidatesToTry =
            autoSwitch.modelCandidates && autoSwitch.modelCandidates.length > 0
              ? autoSwitch.modelCandidates
              : [autoSwitch.modelToSelect, "Auto"];
          for (const candidateModel of candidatesToTry) {
            try {
              activeModel = await this.selectModelOnPage(page, selectors, candidateModel, taskId);
              appendLog(
                this.paths,
                "INFO",
                `Task ${taskId}: account='${accountId}' sticky model='${autoSwitch.autoSwitchedFrom}' auto-switched to '${activeModel}' for mode=${mode}`,
              );
              break;
            } catch {
              // Try next compatible fallback model candidate
            }
          }
        }
      }

      if (options.thinkingLevel && mode === "chat") {
        activeThinkingLevel = await this.selectThinkingLevelOnPage(page, selectors, options.thinkingLevel, taskId);
      }

      await this.selectModeOnPage(page, selectors, mode, taskId, {
        isContinuedConversation: Boolean(options.conversationId),
      });

      if (options.files && options.files.length > 0) {
        await this.uploadFilesOnPage(page, selectors, options.files, taskId);
      }

      const before = await this.getLatestResponseLocator(page, selectors);
      const previousCount = before?.count ?? 0;
      const beforeSidebarIds =
        !options.conversationId && (mode === "video" || mode === "image")
          ? new Set(await this.collectSidebarConversationIds(page))
          : undefined;

      await this.inputAndSendPrompt(page, selectors, options.prompt, taskId, previousCount);

      const effectiveTimeout =
        options.timeoutMs ??
        (mode === "video" || mode === "deep_research" || mode === "task"
          ? this.config.longTaskTimeoutMs
          : mode === "image"
            ? this.config.mediaWaitTimeoutMs
            : this.config.responseTimeoutMs);

      let text = "";
      let source: "clipboard_hook" | "dom_fallback" = "dom_fallback";
      let canvasText: string | undefined;
      let media: MediaAsset[] = [];
      let finalUrl = "";
      let conversationId = "";
      let quotaWarning: string | undefined;
      let mediaOutcome: ReturnType<typeof classifyMediaOutcome> = {
        kind: "ok",
        retryable: false,
        shouldCooldown: false,
      };

      let waitPreviousCount = previousCount;
      let waitIsNewConversation = !options.conversationId;
      let waitBeforeSidebarIds: ReadonlySet<string> | undefined = beforeSidebarIds;

      for (let inPageRedoAttempt = 0; ; inPageRedoAttempt++) {
        const waitResult = await this.waitForResponseComplete(
          page,
          selectors,
          waitPreviousCount,
          mode,
          effectiveTimeout,
          session.accountId,
          taskId,
          waitIsNewConversation,
          options.idleTimeoutMs,
          options.onProgress,
          { beforeSidebarIds: waitBeforeSidebarIds, prompt: options.prompt },
        );
        const { latestResponse } = waitResult;
        quotaWarning = waitResult.quotaWarning;
        const extractPage = waitResult.activePage ?? page;

        try {
          const extracted = await this.extractMarkdownText(extractPage, latestResponse, selectors, {
            skipClipboardHook: shouldSkipClipboardExtractForMode(mode),
          });
          text = extracted.text;
          source = extracted.source;
          canvasText =
            mode === "canvas" || mode === "task"
              ? await this.extractCanvasContent(extractPage, selectors)
              : undefined;
          media = await this.downloadMediaAssets(extractPage, latestResponse, selectors, taskId);
          if (mode === "video" && media.length === 0 && isVideoWaitingForMediaText(text)) {
            await sleep(2000);
            media = await this.downloadMediaAssets(extractPage, latestResponse, selectors, taskId);
          }
          finalUrl = waitResult.recoveredConversationUrl || extractPage.url();
        } finally {
          if (waitResult.closeActivePageOnDone && waitResult.activePage && !waitResult.activePage.isClosed()) {
            await waitResult.activePage.close().catch(() => undefined);
            if (finalUrl && hasRealConversationIdInUrl(finalUrl)) {
              await page.goto(finalUrl, { waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => undefined);
            }
          }
        }

        conversationId =
          waitResult.recoveredConversationId || extractConversationIdFromUrl(finalUrl);

        mediaOutcome = classifyMediaOutcome({
          mode,
          text,
          mediaCount: media.length,
          quotaWarning,
        });

        if (
          shouldAttemptInPageRedo({
            mode,
            failureKind: mediaOutcome.kind,
            text,
            attemptIndex: inPageRedoAttempt,
          })
        ) {
          const waitBeforeRedoMs = mode === "chat" ? 3000 : 5000;
          appendLog(
            this.paths,
            "WARN",
            `Task ${taskId}: ${mode} hit soft failure (${mediaOutcome.kind}) on account=${session.accountId} (${finalUrl}); waiting ${waitBeforeRedoMs}ms then clicking in-page Redo once`,
          );
          await sleep(waitBeforeRedoMs);
          if (finalUrl && hasRealConversationIdInUrl(finalUrl) && page.url() !== finalUrl) {
            await page.goto(finalUrl, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => undefined);
            await sleep(2000);
          }
          const redo = await this.triggerInPageRedo(page, selectors, text, taskId);
          if (redo.triggered) {
            appendLog(
              this.paths,
              "INFO",
              `Task ${taskId}: in-page Redo started regeneration on account=${session.accountId} (${finalUrl})`,
            );
            waitPreviousCount = redo.previousCountForRedo;
            waitIsNewConversation = false;
            waitBeforeSidebarIds = undefined;
            continue;
          }
          appendLog(
            this.paths,
            "WARN",
            `Task ${taskId}: in-page Redo did not trigger (${redo.reason || "unknown"}); proceeding to normal error handling`,
          );
        }
        break;
      }

      if (mediaOutcome.kind === "quota_exceeded") {
        throw new BridgeError(
          "QUOTA_EXCEEDED",
          `账号 '${session.accountId}' 的 '${mode}' 能力已触发限额或高峰满载: ${mediaOutcome.reason || text.slice(0, 200)}`,
          { accountId: session.accountId, mode, quotaWarning, responseSnippet: text.slice(0, 200), conversationUrl: finalUrl },
        );
      }
      if (mediaOutcome.kind !== "ok") {
        const generationCommitted = Boolean(
          hasRealConversationIdInUrl(finalUrl) || mediaOutcome.kind === "missing_media_after_ready",
        );
        const harvestHint =
          generationCommitted && conversationId
            ? `（会话已提交，已阻止跨号重发防重扣；可先执行 tokensave-harvest --conversation-id ${conversationId} 或在浏览器核查）`
            : "";
        throw new BridgeError(
          "GENERATION_FAILED",
          `账号 '${session.accountId}' 在 ${mode} 模式未产出有效媒体文件（${mediaOutcome.kind}）：${mediaOutcome.reason || text.slice(0, 200)}${harvestHint}`,
          {
            accountId: session.accountId,
            mode,
            modelActive: activeModel,
            failureKind: mediaOutcome.kind,
            retryable: generationCommitted ? false : mediaOutcome.retryable,
            generationCommitted,
            conversationId,
            conversationUrl: finalUrl,
            responseSnippet: text.slice(0, 240),
          },
        );
      }

      await this.store.mutate((draft) => {
        const now = new Date().toISOString();
        draft.conversations[conversationId] = {
          id: conversationId,
          accountId: session.accountId,
          url: finalUrl,
          title: options.prompt.slice(0, 80),
          model: activeModel,
          mode,
          createdAt: draft.conversations[conversationId]?.createdAt ?? now,
          updatedAt: now,
        };
        const acc = draft.accounts[session.accountId];
        if (acc && Array.isArray(acc.lastAvailableModes) && !acc.lastAvailableModes.includes(mode)) {
          acc.lastAvailableModes.push(mode);
        }
      });

      appendLog(
        this.paths,
        "INFO",
        `ask done account=${session.accountId} mode=${mode} conv=${conversationId} chars=${text.length} media=${media.length}`,
      );

      const prevWarm = this.sessionWarmState.get(session.accountId)?.warmTurns ?? 0;
      this.sessionWarmState.set(session.accountId, {
        warmTurns: prevWarm + 1,
        lastRunFailed: false,
      });

      return {
        accountId: session.accountId,
        conversationId,
        conversationUrl: finalUrl,
        modelRequested: options.model,
        modelActive: activeModel,
        ...(activeThinkingLevel ? { thinkingLevelActive: activeThinkingLevel } : {}),
        mode,
        text,
        markdownSource: source,
        ...(canvasText ? { canvasText } : {}),
        media,
        ...(quotaWarning ? { quotaWarning } : {}),
        durationMs: Date.now() - startTs,
      };
      } catch (err) {
        this.sessionWarmState.set(session.accountId, { warmTurns: 0, lastRunFailed: true });
        throw err;
      }
    });
  }

  /**
   * Zero-quota post-timeout recovery: open an existing Gemini Web conversation (/app/<id>),
   * wait if it is still finishing generation, and harvest the final response + real artifacts.
   */
  async harvestConversation(options: {
    account?: string;
    conversationId: string;
    mode?: InteractionMode;
    taskId?: string;
    timeoutMs?: number;
    idleTimeoutMs?: number;
    onProgress?: (progress: TaskProgress) => void;
  }): Promise<AskResult> {
    const startTs = Date.now();
    const rawConv = options.conversationId.trim();
    if (!rawConv) {
      throw new BridgeError("INVALID_INPUT", "harvestConversation 缺少 conversationId");
    }
    const normalizedConvId = rawConv.startsWith("http") ? extractConversationIdFromUrl(rawConv) : rawConv;
    const snap = this.store.getSnapshot();
    const savedConv =
      snap.conversations[normalizedConvId] ??
      Object.values(snap.conversations).find((c) => c.url === rawConv);
    const accountId =
      options.account?.trim() ||
      savedConv?.accountId ||
      snap.defaultAccount ||
      this.config.defaultAccount;
    const mode: InteractionMode = options.mode ?? savedConv?.mode ?? "task";
    const taskId = options.taskId || `harvest-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    const selectors = this.getSelectors();

    return this.chromeManager.withAccountLock(accountId, async (session) => {
      const targetUrl = rawConv.startsWith("http")
        ? rawConv
        : buildConversationUrl(selectors.appUrl, this.config.language, normalizedConvId);
      await this.ensurePageLoaded(session, selectors, targetUrl, false);
      const page = session.page;

      // Wait up to 20s for conversation DOM to hydrate (either an existing response or active stop button)
      const hydrateDeadline = Date.now() + 20_000;
      let latest = await this.getLatestResponseLocator(page, selectors);
      let stopVisible = await isAnyVisible(page, selectors.stopButton, 400);
      while (!latest && !stopVisible && Date.now() < hydrateDeadline) {
        await sleep(800);
        latest = await this.getLatestResponseLocator(page, selectors);
        stopVisible = await isAnyVisible(page, selectors.stopButton, 300);
      }

      if (!latest && !stopVisible) {
        const diag = await this.captureDiagnostics(page, taskId, "harvest_no_response");
        throw new BridgeError(
          "SELECTOR_FAILED",
          `打开对话 ${targetUrl} 后 20s 内未检测到任何模型回复或生成状态（可能对话不存在或账号不匹配）。`,
          { accountId, targetUrl, ...diag },
        );
      }

      let latestResponse: Locator | null = latest?.locator ?? null;
      let quotaWarning: string | undefined;

      const rawNow = latestResponse ? (await latestResponse.innerText().catch(() => "")).trim() : "";
      const hasCopyNow = latestResponse
        ? (await this.findResponseCopyButton(latestResponse, selectors, 300)) !== null
        : false;
      const looksStillWorking =
        stopVisible ||
        !latestResponse ||
        (mode === "task" && !hasCopyNow) ||
        (mode !== "task" &&
          !hasCopyNow &&
          rawNow.length < 160 &&
          /^(thinking it through|working on it|planning|creating plan|正在思考|正在规划)/i.test(rawNow));

      if (looksStillWorking) {
        const effectiveTimeout = options.timeoutMs ?? 480_000;
        const previousCount = latest && latest.count > 0 ? latest.count - 1 : 0;
        const waited = await this.waitForResponseComplete(
          page,
          selectors,
          previousCount,
          mode,
          effectiveTimeout,
          session.accountId,
          taskId,
          false,
          options.idleTimeoutMs ?? 180_000,
          options.onProgress,
        );
        latestResponse = waited.latestResponse;
        quotaWarning = waited.quotaWarning;
      }

      const { text, source } = await this.extractMarkdownText(page, latestResponse, selectors, {
        skipClipboardHook: shouldSkipClipboardExtractForMode(mode),
      });
      const canvasText =
        mode === "canvas" || mode === "task"
          ? await this.extractCanvasContent(page, selectors)
          : undefined;
      const media = await this.downloadMediaAssets(page, latestResponse, selectors, taskId);
      const finalUrl = page.url();
      const finalConvId = hasRealConversationIdInUrl(finalUrl)
        ? extractConversationIdFromUrl(finalUrl)
        : normalizedConvId;

      let activeModel: string | undefined = savedConv?.model;
      const picker = await findFirstVisible(page, selectors.modelPickerButton, 600);
      if (picker) {
        const detected = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
        if (detected) activeModel = detected;
      }

      await this.store.mutate((draft) => {
        const now = new Date().toISOString();
        draft.conversations[finalConvId] = {
          id: finalConvId,
          accountId: session.accountId,
          url: finalUrl,
          title: draft.conversations[finalConvId]?.title ?? `harvested:${finalConvId}`,
          model: activeModel,
          mode,
          createdAt: draft.conversations[finalConvId]?.createdAt ?? now,
          updatedAt: now,
        };
      });

      appendLog(
        this.paths,
        "INFO",
        `harvest done account=${session.accountId} mode=${mode} conv=${finalConvId} chars=${text.length} media=${media.length}`,
      );

      return {
        accountId: session.accountId,
        conversationId: finalConvId,
        conversationUrl: finalUrl,
        modelActive: activeModel,
        mode,
        text,
        markdownSource: source,
        ...(canvasText ? { canvasText } : {}),
        media,
        ...(quotaWarning ? { quotaWarning } : {}),
        durationMs: Date.now() - startTs,
      };
    });
  }

  /**
   * Deep Research step 1: submit topic -> wait for research plan -> optionally auto-click "Start research".
   */
  async startDeepResearchPlan(options: {
    account?: string;
    topic: string;
    model?: string;
    autoStart: boolean;
    allowParallel?: boolean;
    taskId: string;
  }): Promise<{
    accountId: string;
    conversationId: string;
    conversationUrl: string;
    planText: string;
    needsConfirmation: boolean;
    completedResult?: AskResult;
  }> {
    this.guard.assertCircuitClosed();
    const allowParallel = Boolean(options.allowParallel);
    const triedAccounts = new Set<string>();
    let route;
    try {
      route = resolveAccountCandidates(this.store.getSnapshot(), this.config, {
        explicitAccount: options.account,
        mode: "deep_research",
        model: options.model,
        allowParallel,
        busyAccounts: new Set([...this.guard.getBusyAccounts(), ...this.chromeManager.getLockedAccounts()]),
      });
    } catch (err) {
      if (
        err instanceof BridgeError &&
        err.code === "ALL_ACCOUNTS_QUOTA_EXCEEDED" &&
        !options.account
      ) {
        const promotedId = await this.probeStaleAccountsForPromotion("deep_research", triedAccounts);
        if (promotedId) {
          route = resolveAccountCandidates(this.store.getSnapshot(), this.config, {
            mode: "deep_research",
            model: options.model,
            allowParallel,
            busyAccounts: new Set([...this.guard.getBusyAccounts(), ...this.chromeManager.getLockedAccounts()]),
          });
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
    const selectors = this.getSelectors();
    const candidates = [...route.candidates];

    for (let idx = 0; idx < candidates.length; idx++) {
      const accountId = candidates[idx];
      triedAccounts.add(accountId);
      try {
        return await this.guard.acquireExecution({ allowParallel, accountId }, () =>
          this.chromeManager.withAccountLock(accountId, async (session) => {
          const targetUrl = buildConversationUrl(selectors.appUrl, this.config.language);
          await this.ensurePageLoaded(session, selectors, targetUrl);
          const page = session.page;

          if (options.model) {
            await this.selectModelOnPage(page, selectors, options.model, options.taskId);
          }
          await this.selectModeOnPage(page, selectors, "deep_research", options.taskId);

      const before = await this.getLatestResponseLocator(page, selectors);
      const previousCount = before?.count ?? 0;

      await this.inputAndSendPrompt(page, selectors, options.topic, options.taskId);

      // Wait for either the Confirm / Start research button OR normal response completion
      const planDeadline = Date.now() + 90000;
      let confirmBtn: { locator: Locator; selector: string } | null = null;
      while (Date.now() < planDeadline) {
        confirmBtn = await findFirstVisible(page, selectors.deepResearchConfirmButton, 800);
        if (confirmBtn) break;
        const stopVisible = await isAnyVisible(page, selectors.stopButton, 300);
        const latest = await this.getLatestResponseLocator(page, selectors);
        if (!stopVisible && latest && latest.count > previousCount) {
          const textLen = (await latest.locator.innerText().catch(() => "")).trim().length;
          if (textLen > 60) {
            confirmBtn = await findFirstVisible(page, selectors.deepResearchConfirmButton, 1000);
            break;
          }
        }
        await sleep(1000);
      }

      const latest = await this.getLatestResponseLocator(page, selectors);
      const planText = latest ? (await latest.locator.innerText().catch(() => "")).trim() : "";
      const conversationUrl = page.url();
      const conversationId = extractConversationIdFromUrl(conversationUrl);

      if (confirmBtn && !options.autoStart) {
        return {
          accountId: session.accountId,
          conversationId,
          conversationUrl,
          planText,
          needsConfirmation: true,
        };
      }

      if (confirmBtn && options.autoStart) {
        const startTs = Date.now();
        await confirmBtn.locator.click();
        const { latestResponse, quotaWarning } = await this.waitForResponseComplete(
          page,
          selectors,
          previousCount,
          "deep_research",
          this.config.longTaskTimeoutMs,
          session.accountId,
        );
        const { text, source } = await this.extractMarkdownText(page, latestResponse, selectors);
        const canvasText = await this.extractCanvasContent(page, selectors);
        return {
          accountId: session.accountId,
          conversationId,
          conversationUrl: page.url(),
          planText,
          needsConfirmation: false,
          completedResult: {
            accountId: session.accountId,
            conversationId,
            conversationUrl: page.url(),
            modelRequested: options.model,
            mode: "deep_research",
            text: canvasText && canvasText.length > text.length ? canvasText : text,
            markdownSource: source,
            ...(canvasText ? { canvasText } : {}),
            media: [],
            ...(quotaWarning ? { quotaWarning } : {}),
            durationMs: Date.now() - startTs,
          },
        };
      }

      // If no confirm button appeared, wait for full completion directly
      const startTs = Date.now();
      const { latestResponse, quotaWarning } = await this.waitForResponseComplete(
        page,
        selectors,
        previousCount,
        "deep_research",
        this.config.longTaskTimeoutMs,
        session.accountId,
      );
      const { text, source } = await this.extractMarkdownText(page, latestResponse, selectors);
      return {
        accountId: session.accountId,
        conversationId,
        conversationUrl: page.url(),
        planText,
        needsConfirmation: false,
        completedResult: {
          accountId: session.accountId,
          conversationId,
          conversationUrl: page.url(),
          modelRequested: options.model,
          mode: "deep_research",
          text,
          markdownSource: source,
          media: [],
          ...(quotaWarning ? { quotaWarning } : {}),
          durationMs: Date.now() - startTs,
        },
      };
          }),
        );
      } catch (err) {
        if (err instanceof BridgeError && err.code === "QUOTA_EXCEEDED") {
          const cd = await recordAccountQuotaCooldown(
            this.store,
            this.config,
            accountId,
            "deep_research",
            err.message,
          );
          let nextAccount = candidates[idx + 1];
          if (!nextAccount && !route.lockedReason) {
            const promotedId = await this.probeStaleAccountsForPromotion(
              "deep_research",
              triedAccounts,
            );
            if (promotedId) {
              candidates.push(promotedId);
              nextAccount = promotedId;
            }
          }
          if (nextAccount && !route.lockedReason) {
            appendLog(
              this.paths,
              "WARN",
              `Deep Research quota exceeded on account=${accountId} (cooldown until ${cd.until}); failing over to ${nextAccount}`,
            );
            continue;
          }
          throw new BridgeError("ALL_ACCOUNTS_QUOTA_EXCEEDED", err.message, {
            ...(err.details ?? {}),
            accountId,
            mode: "deep_research",
            cooldownUntil: cd.until,
          });
        }
        throw err;
      }
    }

    throw new BridgeError("ALL_ACCOUNTS_QUOTA_EXCEEDED", "没有可用于 Deep Research 的账号。");
  }

  async confirmDeepResearch(
    accountId: string,
    conversationUrl: string,
    taskId: string,
  ): Promise<AskResult> {
    const startTs = Date.now();
    const selectors = this.getSelectors();

    return this.chromeManager.withAccountLock(accountId, async (session) => {
      await this.ensurePageLoaded(session, selectors, conversationUrl);
      const page = session.page;

      const confirmBtn = await findFirstVisible(page, selectors.deepResearchConfirmButton, 5000);
      if (confirmBtn) {
        await confirmBtn.locator.click();
      }

      const { latestResponse, quotaWarning } = await this.waitForResponseComplete(
        page,
        selectors,
        0,
        "deep_research",
        this.config.longTaskTimeoutMs,
        session.accountId,
      );
      const { text, source } = await this.extractMarkdownText(page, latestResponse, selectors);
      const canvasText = await this.extractCanvasContent(page, selectors);
      const finalUrl = page.url();
      const conversationId = extractConversationIdFromUrl(finalUrl);

      return {
        accountId: session.accountId,
        conversationId,
        conversationUrl: finalUrl,
        mode: "deep_research",
        text: canvasText && canvasText.length > text.length ? canvasText : text,
        markdownSource: source,
        ...(canvasText ? { canvasText } : {}),
        media: [],
        ...(quotaWarning ? { quotaWarning } : {}),
        durationMs: Date.now() - startTs,
      };
    });
  }
}

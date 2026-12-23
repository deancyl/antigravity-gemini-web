import fs from "node:fs";
import path from "node:path";
import { Locator, Page } from "playwright-core";
import { appendLog, BridgePaths, sleep } from "../storage.js";
import { BridgeError, InteractionMode, SelectorsConfig, ThinkingLevel } from "../types.js";
import {
  buildComposerModeActiveSelectors,
  buildNaturalClickPoint,
  computePromptInputPlan,
  findFirstVisible,
  hasRealConversationIdInUrl,
  isAnyVisible,
} from "./pure-rules.js";

export interface EnginePageHost {
  paths: BridgePaths;
  captureDiagnostics: (
    page: Page,
    taskId: string,
    label: string,
  ) => Promise<{ screenshotPath?: string; url: string; title: string }>;
  detectQuotaWarning: (page: Page, selectors: SelectorsConfig) => Promise<string | undefined>;
  getLatestResponseLocator: (
    page: Page,
    selectors: SelectorsConfig,
  ) => Promise<{ locator: Locator; count: number } | null>;
}
type Host = EnginePageHost;

export async function humanJitterSleep(host: Host, minMs: number, maxMs: number): Promise<void> {
    const low = Math.max(0, minMs);
    const high = Math.max(low, maxMs);
    const ms = Math.round(low + Math.random() * (high - low));
    if (ms > 0) await sleep(ms);
  }

export async function humanMoveAndClick(host: Host, page: Page, locator: Locator, options?: { timeout?: number; force?: boolean; steps?: number }): Promise<void> {
    await locator.scrollIntoViewIfNeeded().catch(() => undefined);
    const box = await locator.boundingBox().catch(() => null);
    if (box && box.width > 4 && box.height > 4) {
      const target = buildNaturalClickPoint(box);
      const steps = options?.steps ?? 6 + Math.floor(Math.random() * 6);
      await page.mouse.move(target.x, target.y, { steps }).catch(() => undefined);
      await humanJitterSleep(host, 60, 140);
      await locator.click({
        timeout: options?.timeout,
        force: options?.force,
        position: {
          x: Math.max(2, Math.min(box.width - 2, target.x - box.x)),
          y: Math.max(2, Math.min(box.height - 2, target.y - box.y)),
        },
      });
      return;
    }
    await locator.click(options);
  }

export async function selectModelOnPage(host: Host, page: Page, selectors: SelectorsConfig, requestedModel: string, taskId: string, allowDefaultModelFallback = false): Promise<string> {
    const picker = await findFirstVisible(page, selectors.modelPickerButton, 8000);
    if (!picker) {
      if (allowDefaultModelFallback && /^auto$/i.test(requestedModel.trim())) {
        appendLog(
          host.paths,
          "WARN",
          `Task ${taskId}: model picker missing on fallback; keeping page default Auto model`,
        );
        return "Auto";
      }
      const diag = await host.captureDiagnostics(page, taskId, "model_picker_missing");
      throw new BridgeError("SELECTOR_FAILED", "未找到模型切换按钮（页面可能仍在水合加载或布局已更新）。", diag);
    }

    const currentText = (await picker.locator.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
    const targetLower = requestedModel.trim().toLowerCase();

    await humanMoveAndClick(host, page, picker.locator);
    await humanJitterSleep(host, 320, 480);
    await isAnyVisible(page, selectors.modelMenuItems, 1500);

    const seenNames: string[] = [];
    const seenSet = new Set<string>();
    let exactMatch: { locator: Locator; name: string } | null = null;
    let partialMatch: { locator: Locator; name: string } | null = null;

    for (const itemSel of selectors.modelMenuItems) {
      const items = page.locator(itemSel);
      const count = await items.count().catch(() => 0);
      if (count === 0) continue;

      for (let i = 0; i < count; i++) {
        const item = items.nth(i);
        if (!(await item.isVisible().catch(() => false))) continue;
        const fullText = (await item.innerText().catch(() => "")).replace(/\s+/g, " ").trim();
        if (!fullText) continue;
        const firstLine = fullText.split(/\s{2,}/)[0] || fullText;
        if (!seenSet.has(firstLine)) {
          seenSet.add(firstLine);
          seenNames.push(firstLine);
        }

        const disabled =
          (await item.getAttribute("aria-disabled").catch(() => null)) === "true" ||
          (await item.isDisabled().catch(() => false));
        if (disabled) continue;

        const lowerFull = fullText.toLowerCase();
        const lowerFirst = firstLine.toLowerCase();
        if (lowerFirst === targetLower || lowerFull === targetLower) {
          exactMatch = { locator: item, name: firstLine };
          break;
        }
        if (!partialMatch && (lowerFirst.includes(targetLower) || lowerFull.includes(targetLower))) {
          partialMatch = { locator: item, name: firstLine };
        }
      }
      if (exactMatch || partialMatch) break;
    }

    const chosen = exactMatch ?? partialMatch;
    if (!chosen) {
      await page.keyboard.press("Escape").catch(() => undefined);
      // If current picker already matches requested model, allow proceeding
      if (currentText.toLowerCase().includes(targetLower)) {
        return currentText;
      }
      throw new BridgeError(
        "MODEL_NOT_FOUND",
        `未在当前账号可用模型列表中找到 "${requestedModel}"。当前可见模型: ${seenNames.join(" | ") || "(空)"}`,
        { requestedModel, availableModels: seenNames, currentModel: currentText },
      );
    }

    await humanMoveAndClick(host, page, chosen.locator);
    await humanJitterSleep(host, 380, 580);
    return chosen.name;
  }

export async function selectThinkingLevelOnPage(host: Host, page: Page, selectors: SelectorsConfig, level: ThinkingLevel, taskId: string): Promise<ThinkingLevel | undefined> {
    const picker = await findFirstVisible(page, selectors.modelPickerButton, 2500);
    if (!picker) return undefined;

    await humanMoveAndClick(host, page, picker.locator).catch(() => undefined);
    await humanJitterSleep(host, 400, 580);

    const triggerSelectors = selectors.thinkingLevelTrigger ?? [
      "gem-menu-item[role='menuitem']:has-text('Thinking level')",
      "gem-menu-item:has-text('Thinking level')",
      "gem-menu-item:has-text('思考等级')",
    ];
    const matchPatterns: Record<ThinkingLevel, RegExp> = {
      low: /\b(low|fast and efficient)\b|低/i,
      medium: /\b(medium|balanced depth)\b|中/i,
      high: /\b(high|extra thorough)\b|高/i,
    };
    const pattern = matchPatterns[level];
    const itemSelectors = selectors.thinkingLevelItems ?? [
      "gem-menu-item[role='menuitemradio']",
      "[role='menuitemradio']",
    ];

    const tryPick = async (): Promise<boolean> => {
      for (const sel of itemSelectors) {
        const locs = page.locator(sel);
        const count = await locs.count().catch(() => 0);
        for (let i = 0; i < count; i += 1) {
          const item = locs.nth(i);
          const text = ((await item.innerText().catch(() => "")) || (await item.textContent().catch(() => "")) || "")
            .replace(/\s+/g, " ")
            .trim();
          if (!pattern.test(text)) continue;
          const alreadyChecked = (await item.getAttribute("aria-checked").catch(() => null)) === "true";
          if (!alreadyChecked) {
            await humanMoveAndClick(host, page, item, { force: true }).catch(() => undefined);
            await humanJitterSleep(host, 300, 450);
          }
          await page.keyboard.press("Escape").catch(() => undefined);
          return true;
        }
      }
      return false;
    };

    // First try direct radio items (already rendered inside overlay pane on 4 Neon)
    if (await tryPick()) {
      appendLog(host.paths, "INFO", `Task ${taskId}: selected thinking level '${level}'`);
      return level;
    }

    const trigger = await findFirstVisible(page, triggerSelectors, 1200);
    if (trigger) {
      await trigger.locator.hover().catch(() => undefined);
      await sleep(250);
      if (await tryPick()) {
        appendLog(host.paths, "INFO", `Task ${taskId}: selected thinking level '${level}'`);
        return level;
      }
      await humanMoveAndClick(host, page, trigger.locator).catch(() => undefined);
      await humanJitterSleep(host, 260, 420);
      if (await tryPick()) {
        appendLog(host.paths, "INFO", `Task ${taskId}: selected thinking level '${level}'`);
        return level;
      }
    }

    await page.keyboard.press("Escape").catch(() => undefined);
    return undefined;
  }

export async function dismissOnboardingModal(host: Host, page: Page): Promise<boolean> {
    const modalSelectors = [
      ".cdk-overlay-pane button:has-text('Try it')",
      ".cdk-overlay-pane button:has-text('Got it')",
      ".cdk-overlay-pane button:has-text('Continue')",
      ".cdk-overlay-pane button:has-text('Dismiss')",
      ".cdk-overlay-pane button:has-text('Skip')",
      ".cdk-overlay-pane button:has-text('No thanks')",
      ".cdk-overlay-pane button:has-text('Not now')",
      ".cdk-overlay-pane button:has-text('Close')",
      ".cdk-overlay-pane button:has-text('OK')",
      ".cdk-overlay-pane button:has-text('试试看')",
      ".cdk-overlay-pane button:has-text('立即体验')",
      ".cdk-overlay-pane button:has-text('知道了')",
      ".cdk-overlay-pane button:has-text('关闭')",
      ".cdk-overlay-pane button:has-text('跳过')",
      ".cdk-overlay-pane button[aria-label*='Close' i]",
      ".cdk-overlay-pane button[aria-label*='Dismiss' i]",
      ".cdk-overlay-pane button[aria-label*='关闭']",
      ".cdk-overlay-pane button[mat-dialog-close]",
      "mat-dialog-container button:has-text('Try it')",
      "mat-dialog-container button:has-text('Got it')",
      "mat-dialog-container button[aria-label*='Close' i]",
      "mat-dialog-container button[mat-dialog-close]",
    ];
    let dismissedAny = false;
    for (let round = 0; round < 3; round++) {
      const btn = await findFirstVisible(page, modalSelectors, round === 0 ? 1200 : 400);
      if (!btn) break;
      await humanMoveAndClick(host, page, btn.locator, { timeout: 3000 }).catch(() => undefined);
      dismissedAny = true;
      await humanJitterSleep(host, 420, 620);
    }
    return dismissedAny;
  }

export async function dismissOverlays(host: Host, page: Page): Promise<void> {
    for (let i = 0; i < 3; i++) {
      const overlayCount = await page.locator(".cdk-overlay-pane").count().catch(() => 0);
      if (overlayCount === 0) return;
      await page.keyboard.press("Escape").catch(() => undefined);
      await sleep(250);
    }
    if ((await page.locator(".cdk-overlay-pane").count().catch(() => 0)) > 0) {
      await dismissOnboardingModal(host, page);
    }
    const backdrop = page.locator(".cdk-overlay-backdrop.cdk-overlay-backdrop-showing").first();
    if (await backdrop.isVisible().catch(() => false)) {
      await backdrop.click({ position: { x: 8, y: 8 }, force: true, timeout: 2000 }).catch(() => undefined);
      await sleep(300);
    }
  }

export async function selectModeOnPage(host: Host, page: Page, selectors: SelectorsConfig, mode: InteractionMode, taskId: string, options: { isContinuedConversation?: boolean } = {}): Promise<void> {
    if (mode === "chat") {
      await dismissOnboardingModal(host, page);
      await dismissOverlays(host, page);
      if (!options.isContinuedConversation) {
        const taskActiveIndicators =
          selectors.taskActiveIndicators && selectors.taskActiveIndicators.length > 0
            ? selectors.taskActiveIndicators
            : [
                "button.gem-segmented-button-action[aria-pressed='true']:has-text('Task')",
                "button.gem-segmented-button-action[aria-pressed='true']:has-text('任务')",
              ];
        const taskActive = await findFirstVisible(page, taskActiveIndicators, 400);
        if (taskActive) {
          const chatChipSelectors = selectors.chatModeChips ?? [
            "button.gem-segmented-button-action:has-text('Chat')",
            "button[role='tab']:has-text('Chat')",
            "button.gem-segmented-button-action:has-text('对话')",
          ];
          const chatBtn = await findFirstVisible(page, chatChipSelectors, 1500);
          if (chatBtn) {
            await humanMoveAndClick(host, page, chatBtn.locator).catch(() => undefined);
            await humanJitterSleep(host, 420, 620);
            await dismissOnboardingModal(host, page);
            await dismissOverlays(host, page);
          }
        }
      }
      return;
    }
    if (mode === "task") {
      const activeIndicators =
        selectors.taskActiveIndicators && selectors.taskActiveIndicators.length > 0
          ? selectors.taskActiveIndicators
          : [
              "button.gem-segmented-button-action[aria-pressed='true']:has-text('Task')",
              "button.gem-segmented-button-action[aria-pressed='true']:has-text('任务')",
              "remy-plan-pill",
              "spark-thinking-steps",
            ];
      const alreadyTask = await findFirstVisible(page, activeIndicators, 500);
      if (alreadyTask) {
        await dismissOnboardingModal(host, page);
        await dismissOverlays(host, page);
        return;
      }
      const taskChipSelectors = selectors.modeChips.task ?? [
        "button.gem-segmented-button-action:has-text('Task')",
        "button[role='tab']:has-text('Task')",
        "button.gem-segmented-button-action:has-text('任务')",
      ];
      const taskBtn = await findFirstVisible(page, taskChipSelectors, 2500);
      if (!taskBtn) {
        // In continued Task conversations (/app/<id>), Gemini hides the Chat|Task segmented toggle once locked.
        if (options.isContinuedConversation) {
          return;
        }
        const diag = await host.captureDiagnostics(page, taskId, "mode_task_missing");
        throw new BridgeError(
          "MODE_NOT_FOUND",
          `当前账号页面未找到 "task" 模式切换入口（可能是账号权限不支持、当前页面结构变更或未处于新建对话页）。`,
          { mode, ...diag },
        );
      }
      const isDisabled =
        (await taskBtn.locator.getAttribute("aria-disabled").catch(() => null)) === "true" ||
        (await taskBtn.locator.isDisabled().catch(() => false));
      if (isDisabled) {
        throw new BridgeError(
          "QUOTA_EXCEEDED",
          `当前账号的 "task" 模式按钮处于禁用/灰显状态，可能已达额度上限。`,
          { mode },
        );
      }
      await humanMoveAndClick(host, page, taskBtn.locator);
      await humanJitterSleep(host, 600, 850);
      await dismissOnboardingModal(host, page);
      await dismissOverlays(host, page);
      return;
    }
    // In continued conversations, Gemini keeps the active mode chip mounted inside the composer
    if (mode === "image" || mode === "video") {
      const alreadyActive = await findFirstVisible(
        page,
        buildComposerModeActiveSelectors(mode),
        400,
      );
      if (alreadyActive) {
        await dismissOnboardingModal(host, page);
        return;
      }
    }
    const chipSelectors = selectors.modeChips[mode];
    if (!chipSelectors || chipSelectors.length === 0) {
      throw new BridgeError("MODE_NOT_FOUND", `未配置模式 "${mode}" 的选择器。`);
    }

    let chip = await findFirstVisible(page, chipSelectors, 1000);
    if (!chip) {
      const toolsBtn = await findFirstVisible(page, selectors.toolsMenuButton, 2000);
      if (toolsBtn) {
        try {
          await humanMoveAndClick(host, page, toolsBtn.locator, { timeout: 6000 });
        } catch {
          await dismissOnboardingModal(host, page);
          await dismissOverlays(host, page);
          await humanMoveAndClick(host, page, toolsBtn.locator, { timeout: 6000 }).catch(() => undefined);
        }
        await humanJitterSleep(host, 450, 720);
        chip = await findFirstVisible(page, chipSelectors, 1500);
        if (!chip && selectors.moreToolsTrigger && selectors.moreToolsTrigger.length > 0) {
          const moreTools = await findFirstVisible(page, selectors.moreToolsTrigger, 1000);
          if (moreTools) {
            const mBox = await moreTools.locator.boundingBox().catch(() => null);
            if (mBox) {
              const pt = buildNaturalClickPoint(mBox);
              await page.mouse.move(pt.x, pt.y, { steps: 7 }).catch(() => undefined);
            }
            await moreTools.locator.hover().catch(() => undefined);
            await humanJitterSleep(host, 550, 850);
            chip = await findFirstVisible(page, chipSelectors, 1500);
            if (!chip) {
              await humanMoveAndClick(host, page, moreTools.locator, { timeout: 5000 }).catch(() => undefined);
              await humanJitterSleep(host, 450, 720);
              chip = await findFirstVisible(page, chipSelectors, 1500);
            }
          }
        }
      }
    }

    if (!chip) {
      await page.keyboard.press("Escape").catch(() => undefined);
      const diag = await host.captureDiagnostics(page, taskId, `mode_${mode}_missing`);
      throw new BridgeError(
        "MODE_NOT_FOUND",
        `当前账号页面未找到 "${mode}" 模式入口（可能是账号权限不支持、当前对话已锁定模式或前端文案变更）。`,
        { mode, ...diag },
      );
    }

    const isDisabled =
      (await chip.locator.getAttribute("aria-disabled").catch(() => null)) === "true" ||
      (await chip.locator.isDisabled().catch(() => false));
    if (isDisabled) {
      await page.keyboard.press("Escape").catch(() => undefined);
      throw new BridgeError(
        "QUOTA_EXCEEDED",
        `当前账号的 "${mode}" 工具按钮处于禁用/灰显状态，可能已达额度上限。`,
        { mode },
      );
    }

    try {
      await humanMoveAndClick(host, page, chip.locator, { timeout: 6000 });
    } catch {
      await dismissOnboardingModal(host, page);
      await dismissOverlays(host, page);
      await humanMoveAndClick(host, page, chip.locator, { timeout: 6000 });
    }
    await humanJitterSleep(host, 550, 820);
    // Dismiss one-time feature onboarding dialog (e.g. "Create videos With Gemini Omni -> Try it")
    await dismissOnboardingModal(host, page);
    // Ensure any lingering Upload & tools / More tools cdk-overlay-pane is closed before uploading files
    await dismissOverlays(host, page);
  }

export async function hasAttachmentRendered(host: Host, page: Page, expectedFileNames: string[], selectors: SelectorsConfig): Promise<boolean> {
    const indicators =
      selectors.attachmentIndicators && selectors.attachmentIndicators.length > 0
        ? selectors.attachmentIndicators
        : [
            "uploader-file-preview",
            "file-preview",
            "xap-file-preview",
            "[data-test-id*='file-preview' i]",
            "[data-test-id*='attachment' i]",
            "button[aria-label*='Remove file' i]",
            "button[aria-label*='移除']",
          ];
    if (await isAnyVisible(page, indicators, 250)) {
      const hasImageUpload = expectedFileNames.some((n) => /\.(png|jpe?g|webp|gif)$/i.test(n));
      if (hasImageUpload) {
        const imageState = await page
          .evaluate(() => {
            const imgs = Array.from(
              document.querySelectorAll(
                "input-area-v2 img, uploader-file-preview img, file-preview img, xap-file-preview img",
              ),
            ) as HTMLImageElement[];
            if (imgs.length === 0) return { hasImg: false, ready: true };
            const ready = imgs.some((img) => img.complete && img.naturalWidth > 0);
            return { hasImg: true, ready };
          })
          .catch(() => ({ hasImg: false, ready: true }));
        if (imageState.hasImg && !imageState.ready) {
          return false;
        }
      }
      return true;
    }
    if (expectedFileNames.length > 0) {
      const matched = await page
        .evaluate((names: string[]) => {
          const text = (document.body?.innerText || "").toLowerCase();
          return names.some((n) => n && text.includes(n.toLowerCase()));
        }, expectedFileNames)
        .catch(() => false);
      if (matched) return true;
    }
    return false;
  }

export async function waitForUploadSettled(host: Host, page: Page, expectedFileNames: string[], selectors: SelectorsConfig, timeoutMs = 20_000): Promise<boolean> {
    await sleep(500);
    const deadline = Date.now() + timeoutMs;
    const attachDeadline = Date.now() + Math.min(10_000, timeoutMs);
    const progressSel =
      "[role='progressbar'], mat-progress-spinner, mat-progress-bar, .upload-progress, .loading-spinner";
    let sawAttachment = false;

    while (Date.now() < deadline) {
      if (!sawAttachment) {
        sawAttachment = await hasAttachmentRendered(host, page, expectedFileNames, selectors);
      }
      const uploading = await page
        .locator(progressSel)
        .first()
        .isVisible({ timeout: 250 })
        .catch(() => false);

      if (sawAttachment && !uploading) {
        await sleep(700);
        return true;
      }
      if (!sawAttachment && !uploading && Date.now() > attachDeadline) {
        return false;
      }
      await sleep(400);
    }
    return sawAttachment;
  }

export async function findBestFileInput(host: Host, page: Page, selectors: SelectorsConfig, resolvedFiles: string[]): Promise<Locator | null> {
    const exts = resolvedFiles.map((f) => path.extname(f).toLowerCase()).filter(Boolean);
    const needDocSupport = exts.some(
      (e) => ![".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".mp4", ".mov", ".webm"].includes(e),
    );
    let fallbackLoc: Locator | null = null;

    for (const inputSel of selectors.fileInput) {
      const all = page.locator(inputSel);
      const count = await all.count().catch(() => 0);
      for (let i = 0; i < count; i += 1) {
        const candidate = all.nth(i);
        const accept = ((await candidate.getAttribute("accept").catch(() => "")) || "").toLowerCase();
        if (!fallbackLoc) fallbackLoc = candidate;
        const isMediaOnly =
          accept.includes("image/*") && !accept.includes(".md") && !accept.includes(".txt") && !accept.includes(".pdf");
        if (needDocSupport && isMediaOnly) {
          continue;
        }
        if (exts.length === 0 || exts.every((e) => !accept || accept.includes(e) || accept.includes("*/*"))) {
          return candidate;
        }
      }
    }
    return fallbackLoc;
  }

export async function uploadFilesOnPage(host: Host, page: Page, selectors: SelectorsConfig, files: string[], taskId: string): Promise<void> {
    if (!files || files.length === 0) return;

    await dismissOnboardingModal(host, page);
    await dismissOverlays(host, page);

    const resolvedFiles = files.map((f) => {
      const resolved = path.resolve(f);
      if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) {
        throw new BridgeError("INVALID_INPUT", `待上传文件不存在: ${resolved}`);
      }
      return resolved;
    });
    if (resolvedFiles.length > 10) {
      throw new BridgeError(
        "INVALID_INPUT",
        `Gemini 网页端单次消息最多上传 10 个文件（当前传入 ${resolvedFiles.length} 个），请分批上传或将文本/代码打包为单个压缩包。`,
      );
    }
    const expectedNames = resolvedFiles.map((f) => path.basename(f));
    const settleTimeoutMs = Math.min(60_000, 18_000 + resolvedFiles.length * 3_000);

    // Path 1 (Preferred): Real UI Upload & tools -> Upload files fileChooser path (matches human click flow)
    const uploadBtn = await findFirstVisible(page, selectors.uploadMenuButton, 2500);
    if (uploadBtn) {
      let menuOpened = false;
      try {
        await humanMoveAndClick(host, page, uploadBtn.locator, { timeout: 6000 });
        menuOpened = true;
      } catch (clickErr) {
        appendLog(
          host.paths,
          "WARN",
          `Task ${taskId}: Upload & tools click intercepted (${clickErr instanceof Error ? clickErr.message.slice(0, 100) : String(clickErr)}); clearing overlays and retrying`,
        );
        await dismissOnboardingModal(host, page);
        await dismissOverlays(host, page);
        try {
          await humanMoveAndClick(host, page, uploadBtn.locator, { timeout: 6000 });
          menuOpened = true;
        } catch {
          menuOpened = false;
        }
      }

      if (menuOpened) {
        await sleep(400);
        const uploadOption = await findFirstVisible(page, selectors.uploadFileOption, 2000);
        if (uploadOption) {
          const optDisabled =
            (await uploadOption.locator.getAttribute("aria-disabled").catch(() => null)) === "true" ||
            (await uploadOption.locator.isDisabled().catch(() => false)) ||
            (await uploadOption.locator
              .evaluate((el) => el.classList.contains("mat-mdc-menu-item-disabled") || el.classList.contains("disabled") || el.hasAttribute("disabled"))
              .catch(() => false));
          if (optDisabled) {
            await page.keyboard.press("Escape").catch(() => undefined);
            const bannerText = (
              await page
                .locator("text=/until|Upgrade|Learn more|limit|上限|升级/i")
                .first()
                .innerText()
                .catch(() => "")
            ).trim();
            throw new BridgeError(
              "QUOTA_EXCEEDED",
              `当前账号的上传入口已灰显禁用，可能已触达视频/媒体滚动限额${bannerText ? `（页面提示: ${bannerText.slice(0, 120)}）` : ""}。`,
              { bannerText },
            );
          }
          try {
            const [fileChooser] = await Promise.all([
              page.waitForEvent("filechooser", { timeout: 8000 }),
              humanMoveAndClick(host, page, uploadOption.locator, { timeout: 6000 }),
            ]);
            await fileChooser.setFiles(resolvedFiles);
            const attached = await waitForUploadSettled(host, page, expectedNames, selectors, settleTimeoutMs);
            await dismissOverlays(host, page);
            if (attached) {
              return;
            }
          } catch {
            // Fall through to matched hidden file input only when fileChooser or preview verification failed
          }
        }
        await dismissOverlays(host, page);
      }
    }

    // Path 2 (Fallback): Select accept-compatible hidden input[type='file']
    const bestInput = await findBestFileInput(host, page, selectors, resolvedFiles);
    if (bestInput) {
      await bestInput.setInputFiles(resolvedFiles).catch(() => undefined);
      const attached = await waitForUploadSettled(host, page, expectedNames, selectors, settleTimeoutMs);
      if (attached) {
        return;
      }
    }

    const quotaHint = await host.detectQuotaWarning(page, selectors);
    const diag = await host.captureDiagnostics(page, taskId, "upload_not_attached");
    if (quotaHint) {
      throw new BridgeError(
        "QUOTA_EXCEEDED",
        `当前账号上传文件被拒（可能已触达媒体/视频配额上限）：${quotaHint.slice(0, 160)}`,
        { quotaHint, ...diag },
      );
    }
    throw new BridgeError(
      "SELECTOR_FAILED",
      `尝试上传文件（${expectedNames.join(", ")}）但页面输入区未出现附件预览，请检查上传入口或文件类型限制。`,
      diag,
    );
  }

export async function inputAndSendPrompt(host: Host, page: Page, selectors: SelectorsConfig, prompt: string, taskId: string, previousResponseCount = 0): Promise<void> {
    const inputFound = await findFirstVisible(page, selectors.promptInput, 5000);
    if (!inputFound) {
      const diag = await host.captureDiagnostics(page, taskId, "input_missing");
      throw new BridgeError("SELECTOR_FAILED", "未找到 Gemini 文本输入框。", diag);
    }

    const input = inputFound.locator;
    const hadRealConvId = hasRealConversationIdInUrl(page.url());
    await humanMoveAndClick(host, page, input);
    await humanJitterSleep(host, 180, 340);

    await page.keyboard.press("Control+A").catch(() => undefined);
    await page.keyboard.press("Backspace").catch(() => undefined);
    await humanJitterSleep(host, 70, 140);

    const plan = computePromptInputPlan(prompt);
    if (plan.strategy === "keystrokes") {
      for (let i = 0; i < plan.lines.length; i++) {
        if (i > 0) {
          await page.keyboard.press("Shift+Enter").catch(() => undefined);
          await humanJitterSleep(host, 35, 85);
        }
        const line = plan.lines[i];
        if (line.length > 0) {
          const delay = 14 + Math.floor(Math.random() * 14);
          await page.keyboard.type(line, { delay }).catch(() => undefined);
        }
      }
    } else {
      for (let i = 0; i < plan.chunks.length; i++) {
        if (i > 0) {
          await page.keyboard.press("Shift+Enter").catch(() => undefined);
          await humanJitterSleep(host, 45, 95);
        }
        const chunk = plan.chunks[i];
        if (chunk.length > 0) {
          await page.keyboard.insertText(chunk).catch(() => undefined);
          await humanJitterSleep(host, 45, 95);
        }
      }
    }

    // Verify text landed cleanly; fallback safely only if keyboard injection left box empty
    const landedTextLen = await input
      .evaluate((el) => {
        if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
          return el.value.trim().length;
        }
        return ((el as HTMLElement).innerText || el.textContent || "").trim().length;
      })
      .catch(() => 0);

    if (landedTextLen === 0 && prompt.trim().length > 0) {
      const tagName = await input.evaluate((el) => el.tagName.toLowerCase()).catch(() => "div");
      if (tagName === "textarea" || tagName === "input") {
        await input.fill(prompt);
      } else {
        await input.evaluate((el, text) => {
          el.focus();
          const ok = document.execCommand && document.execCommand("insertText", false, text);
          if (!ok) {
            el.textContent = text;
            el.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));
          }
        }, prompt);
      }
    }

    await humanJitterSleep(host, 360, 680);

    const isSubmitted = async (): Promise<boolean> => {
      const stillHasPrompt = await input
        .evaluate((el) => ((el as HTMLElement).innerText || el.textContent || "").trim().length > 0)
        .catch(() => false);
      if (!stillHasPrompt) return true;
      if (await isAnyVisible(page, selectors.stopButton, 400)) return true;
      const latest = await host.getLatestResponseLocator(page, selectors);
      if (latest && latest.count > previousResponseCount) return true;
      if (!hadRealConvId && hasRealConversationIdInUrl(page.url())) return true;
      return false;
    };

    const sendBtn = await findFirstVisible(page, selectors.sendButton, 3000);
    if (sendBtn) {
      // Wait for Send button to finish attachment upload / become enabled (up to 20s)
      const enableDeadline = Date.now() + 20_000;
      while (Date.now() < enableDeadline) {
        const isDisabled = await sendBtn.locator
          .evaluate((el) => el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true")
          .catch(() => false);
        if (!isDisabled) break;
        await sleep(300);
      }
    }

    let sent = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (sendBtn) {
        await humanMoveAndClick(host, page, sendBtn.locator).catch(() => undefined);
        await humanJitterSleep(host, 850, 1150);
        if (await isSubmitted()) {
          sent = true;
          break;
        }
      }
      await input.focus().catch(() => undefined);
      await page.keyboard.press("Enter").catch(() => undefined);
      await humanJitterSleep(host, 850, 1150);
      if (await isSubmitted()) {
        sent = true;
        break;
      }
    }

    if (!sent) {
      const diag = await host.captureDiagnostics(page, taskId, "send_not_submitted");
      throw new BridgeError(
        "SELECTOR_FAILED",
        "已填入提示词并尝试发送，但输入框未清空且未进入生成状态（可能附件仍在上传、Send 按钮禁用或页面存在拦截弹窗）。",
        diag,
      );
    }
  }

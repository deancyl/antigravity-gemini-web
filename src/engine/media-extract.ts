import fs from "node:fs";
import path from "node:path";
import { Locator, Page } from "playwright-core";
import {
  BridgePaths,
  resolveOutputDir,
  sleep,
  writeBufferAtomic,
} from "../storage.js";
import { MediaAsset, SelectorsConfig } from "../types.js";
import {
  findFirstVisible,
  guessExtensionFromMime,
  isTransientCodeSnippetDownloadName,
  sanitizeDomFallbackText,
} from "./pure-rules.js";

export interface EngineMediaHost {
  paths: BridgePaths;
  humanMoveAndClick: (page: Page, locator: Locator, options?: { timeout?: number }) => Promise<void>;
}
type Host = EngineMediaHost;

export async function findResponseCopyButton(host: Host, latestResponse: Locator, selectors: SelectorsConfig, timeoutMs = 1500): Promise<{ locator: Locator; selector: string } | null> {
    const responseSpecificSelectors = selectors.copyResponseButton.filter((s) => /response|回答/i.test(s));
    const fallbackCopySelectors = selectors.copyResponseButton.filter((s) => !/response|回答/i.test(s));
    const orderedSelectors = [...responseSpecificSelectors, ...fallbackCopySelectors];

    const deadline = Date.now() + Math.max(150, timeoutMs);
    while (true) {
      for (const selector of orderedSelectors) {
        try {
          const all = latestResponse.locator(selector);
          const count = await all.count().catch(() => 0);
          // Scan backwards so the response footer toolbar Copy button wins over any earlier button
          for (let i = count - 1; i >= 0; i -= 1) {
            const cand = all.nth(i);
            if (!(await cand.isVisible().catch(() => false))) continue;
            const isNonResponseCopy = await cand
              .evaluate((el) => {
                if (
                  el.closest(
                    "code-block, .code-block, [data-test-id*='code-block'], pre, spark-thinking-steps, remy-plan-pill, [data-test-id*='thinking']",
                  )
                ) {
                  return true;
                }
                const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
                if (/^copy code\b|^复制代码/.test(aria)) return true;
                return false;
              })
              .catch(() => false);
            if (!isNonResponseCopy) {
              return { locator: cand, selector };
            }
          }
        } catch {
          // ignore invalid or unmatched selector
        }
      }
      if (Date.now() >= deadline) {
        return null;
      }
      await sleep(150);
    }
  }

export async function extractMarkdownText(host: Host, page: Page, latestResponse: Locator | null, selectors: SelectorsConfig, options?: { skipClipboardHook?: boolean }): Promise<{ text: string; source: "clipboard_hook" | "dom_fallback" }> {
    if (latestResponse) {
      if (!options?.skipClipboardHook) {
        const copyFound = await findResponseCopyButton(host, latestResponse, selectors, 2500);
        if (copyFound) {
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              await copyFound.locator.scrollIntoViewIfNeeded().catch(() => undefined);
              await page.evaluate(() => {
                const w = window as unknown as Record<string, unknown>;
                w.__GEMINI_BRIDGE_CLIPBOARD__ = null;
                w.__GEMINI_BRIDGE_INTERCEPT_ACTIVE__ = true;
              });
              await host.humanMoveAndClick(page, copyFound.locator);
              let captured: string | null = null;
              const pollDeadline = Date.now() + 1500;
              while (Date.now() < pollDeadline) {
                await sleep(120);
                captured = await page.evaluate(() => {
                  const w = window as unknown as Record<string, unknown>;
                  return typeof w.__GEMINI_BRIDGE_CLIPBOARD__ === "string" ? w.__GEMINI_BRIDGE_CLIPBOARD__ : null;
                });
                if (captured && captured.trim()) break;
              }
              await page
                .evaluate(() => {
                  (window as unknown as Record<string, unknown>).__GEMINI_BRIDGE_INTERCEPT_ACTIVE__ = false;
                })
                .catch(() => undefined);
              if (captured && captured.trim()) {
                return { text: captured.trim(), source: "clipboard_hook" };
              }
            } catch {
              await page
                .evaluate(() => {
                  (window as unknown as Record<string, unknown>).__GEMINI_BRIDGE_INTERCEPT_ACTIVE__ = false;
                })
                .catch(() => undefined);
            }
            await sleep(250);
          }
        }
      }

      // Clean DOM fallback: clone container and strip thinking steps / plan pills / download & action chrome
      const strippedDomText = await latestResponse
        .evaluate((el) => {
          const clone = el.cloneNode(true) as HTMLElement;
          const noiseNodes = clone.querySelectorAll(
            "spark-thinking-steps, remy-plan-pill, [data-test-id*='thinking'], .thoughts-container, .thinking-container, message-actions, .response-footer, [data-test-id*='download'], button",
          );
          for (const node of Array.from(noiseNodes)) {
            node.remove();
          }
          return (clone.innerText || clone.textContent || "").trim();
        })
        .catch(() => "");
      const rawFallback =
        strippedDomText || (await latestResponse.innerText().catch(() => "")).trim();
      return { text: sanitizeDomFallbackText(rawFallback), source: "dom_fallback" };
    }
    return { text: "", source: "dom_fallback" };
  }

export async function extractCanvasContent(host: Host, page: Page, selectors: SelectorsConfig): Promise<string | undefined> {
    const panel = await findFirstVisible(page, selectors.canvasPanel, 1000);
    if (!panel) return undefined;
    const text = (await panel.locator.innerText().catch(() => "")).trim();
    return text || undefined;
  }

export async function downloadMediaAssets(host: Host, page: Page, latestResponse: Locator | null, selectors: SelectorsConfig, taskId: string): Promise<MediaAsset[]> {
    if (!latestResponse) return [];
    const assets: MediaAsset[] = [];
    const seenUrls = new Set<string>();
    const outDir = resolveOutputDir(host.paths, taskId);

    const saveBuffer = (
      kind: "image" | "video",
      buf: Buffer,
      mimeType: string | undefined,
      sourceUrl: string,
      index: number,
    ): MediaAsset | null => {
      if (buf.length < 1024) return null; // skip tiny icons/avatars
      const ext = guessExtensionFromMime(mimeType, sourceUrl);
      const fileName = `${kind}-${String(index).padStart(2, "0")}${ext}`;
      const targetPath = path.join(outDir, fileName);
      writeBufferAtomic(targetPath, buf);
      return {
        kind,
        localPath: targetPath,
        mimeType,
        sizeBytes: buf.length,
        sourceUrl: sourceUrl.startsWith("data:") ? "data:<inline>" : sourceUrl,
      };
    };

    // Scroll video/card into view and hover with backoff so lazy hover-only Download buttons become visible
    const firstVid = latestResponse.locator("video").first();
    const vidCard = latestResponse.locator("generated-video, .generated-video, [data-test-id*='video' i]").first();
    for (let hoverAttempt = 0; hoverAttempt < 3; hoverAttempt++) {
      const hasVid = (await firstVid.count().catch(() => 0)) > 0;
      const hasCard = (await vidCard.count().catch(() => 0)) > 0;
      if (!hasVid && !hasCard) break;
      if (hasCard) {
        await vidCard.scrollIntoViewIfNeeded().catch(() => undefined);
        await vidCard.hover().catch(() => undefined);
      }
      if (hasVid) {
        await firstVid.scrollIntoViewIfNeeded().catch(() => undefined);
        await firstVid.hover().catch(() => undefined);
      }
      await sleep(hoverAttempt === 0 ? 550 : 900);
      const visibleDl = await latestResponse
        .locator("button[aria-label*='Download' i], button[aria-label*='下载'], a[download]")
        .first()
        .isVisible()
        .catch(() => false);
      if (visibleDl) break;
    }

    // Priority 1: Use Gemini's official Download button (captures full-size uncompressed image/video/Task artifacts)
    const sanitizeDownloadName = (raw: string, fallback: string): string => {
      const base = path.basename(raw.replace(/\\/g, "/")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
      return base && base !== "." && base !== ".." ? base : fallback;
    };
    const seenDownloadNames = new Set<string>();
    const dlButtonSelector =
      "button[aria-label*='Download full size' i], button[aria-label*='Download' i], button[aria-label*='下载'], a[download]";
    const scanScopes: Locator[] = [latestResponse];
    for (const panelSel of selectors.canvasPanel) {
      const panelLoc = page.locator(panelSel).first();
      if (await panelLoc.isVisible().catch(() => false)) {
        scanScopes.push(panelLoc);
        break;
      }
    }

    let dlIdx = 1;
    for (const scope of scanScopes) {
      const dlBtns = scope.locator(dlButtonSelector);
      const dlCount = await dlBtns.count().catch(() => 0);
      for (let i = 0; i < dlCount; i++) {
        const btn = dlBtns.nth(i);
        if (!(await btn.isVisible().catch(() => false))) continue;
        // Root-cause exclusion: never click Gemini's per-code-block "Download code" icon buttons
        // (avoids triggering redundant gemini-code-<ts>.txt downloads & Chrome multi-download prompts)
        const isCodeBlockDownloadBtn = await btn
          .evaluate((el) => {
            if (el.closest("code-block, .code-block, pre")) return true;
            const aria = (el.getAttribute("aria-label") || "").trim().toLowerCase();
            if (/^download code\b|^下载代码/.test(aria)) return true;
            return false;
          })
          .catch(() => false);
        if (isCodeBlockDownloadBtn) continue;
        try {
          const [download] = await Promise.all([
            page.waitForEvent("download", { timeout: 30000 }),
            host.humanMoveAndClick(page, btn),
          ]);
          const fallbackName = `media-${String(dlIdx).padStart(2, "0")}.png`;
          const rawSuggested = download.suggestedFilename() || fallbackName;
          const originalName = sanitizeDownloadName(rawSuggested, fallbackName);
          if (isTransientCodeSnippetDownloadName(originalName)) {
            await download.cancel().catch(() => undefined);
            continue;
          }
          const dedupeKey = originalName.toLowerCase();
          if (seenDownloadNames.has(dedupeKey)) {
            await download.cancel().catch(() => undefined);
            continue;
          }
          seenDownloadNames.add(dedupeKey);

          const ext = path.extname(originalName).toLowerCase() || ".png";
          const kind: "image" | "video" | "file" = [".mp4", ".webm", ".mov"].includes(ext)
            ? "video"
            : [".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(ext)
              ? "image"
              : "file";
          const safeName =
            kind === "file"
              ? `dl-${String(dlIdx++).padStart(2, "0")}-${originalName}`
              : `${kind}-${String(dlIdx++).padStart(2, "0")}${ext}`;
          const targetPath = path.join(outDir, safeName);
          await download.saveAs(targetPath);
          if (fs.existsSync(targetPath)) {
            const stat = fs.statSync(targetPath);
            const minSize = kind === "file" ? 1 : 1024;
            if (stat.size >= minSize) {
              assets.push({
                kind,
                localPath: targetPath,
                originalName,
                mimeType:
                  kind === "video"
                    ? "video/mp4"
                    : kind === "file"
                      ? "application/octet-stream"
                      : `image/${ext.replace(".", "")}`,
                sizeBytes: stat.size,
                sourceUrl: download.url() || "gemini-download-button",
              });
            }
          }
        } catch {
          // Fall through to canvas/fetch extraction below
        }
      }
    }

    if (assets.length > 0) {
      return assets;
    }

    const fetchFromBrowser = async (url: string): Promise<{ buf: Buffer; mimeType?: string } | null> => {
      if (url.startsWith("blob:") || url.startsWith("data:")) {
        const res = await page
          .evaluate(async (u) => {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 15000);
            try {
              const resp = await fetch(u, { signal: ac.signal });
              const mime = resp.headers.get("content-type") || undefined;
              const ab = await resp.arrayBuffer();
              const bytes = new Uint8Array(ab);
              let binary = "";
              const chunk = 0x8000;
              for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
              }
              return { b64: btoa(binary), mime };
            } finally {
              clearTimeout(timer);
            }
          }, url)
          .catch(() => null);
        if (!res) return null;
        return { buf: Buffer.from(res.b64, "base64"), mimeType: res.mime };
      }

      if (/^https?:\/\//i.test(url)) {
        // Prefer in-browser fetch first so downloads use Chrome's system proxy & cookies (avoids Node ETIMEDOUT)
        const inPage = await page
          .evaluate(async (u) => {
            const ac = new AbortController();
            const timer = setTimeout(() => ac.abort(), 45000);
            try {
              const resp = await fetch(u, { credentials: "include", signal: ac.signal });
              if (!resp.ok) return null;
              const mime = resp.headers.get("content-type") || undefined;
              const ab = await resp.arrayBuffer();
              const bytes = new Uint8Array(ab);
              let binary = "";
              const chunk = 0x8000;
              for (let i = 0; i < bytes.length; i += chunk) {
                binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
              }
              return { b64: btoa(binary), mime };
            } finally {
              clearTimeout(timer);
            }
          }, url)
          .catch(() => null);
        if (inPage && inPage.b64) {
          return { buf: Buffer.from(inPage.b64, "base64"), mimeType: inPage.mime };
        }
        const resp = await page.request.get(url, { timeout: 60000 }).catch(() => null);
        if (!resp || !resp.ok()) return null;
        const mimeType = resp.headers()["content-type"];
        const buf = await resp.body();
        return { buf, mimeType };
      }
      return null;
    };

    // Priority 2: Collect generated images via fetch or offscreen canvas fallback (CSP-safe)
    const imgLoc = latestResponse.locator("img");
    const imgCount = await imgLoc.count().catch(() => 0);
    let imgIdx = 1;
    for (let i = 0; i < imgCount; i++) {
      const img = imgLoc.nth(i);
      const info = await img
        .evaluate((el) => {
          const im = el as HTMLImageElement;
          return {
            src: im.currentSrc || im.src || "",
            width: im.naturalWidth || 0,
            height: im.naturalHeight || 0,
          };
        })
        .catch(() => null);
      if (!info || !info.src || info.width < 128 || info.height < 128) continue;
      if (seenUrls.has(info.src)) continue;
      seenUrls.add(info.src);

      let downloaded = await fetchFromBrowser(info.src);
      if (!downloaded) {
        const dataUrl = await img
          .evaluate((el) => {
            const im = el as HTMLImageElement;
            const canvas = document.createElement("canvas");
            canvas.width = im.naturalWidth;
            canvas.height = im.naturalHeight;
            const ctx = canvas.getContext("2d");
            if (!ctx) return null;
            ctx.drawImage(im, 0, 0);
            return canvas.toDataURL("image/png");
          })
          .catch(() => null);
        if (dataUrl && dataUrl.startsWith("data:image/png;base64,")) {
          downloaded = {
            buf: Buffer.from(dataUrl.slice("data:image/png;base64,".length), "base64"),
            mimeType: "image/png",
          };
        }
      }

      if (downloaded) {
        const asset = saveBuffer("image", downloaded.buf, downloaded.mimeType, info.src, imgIdx++);
        if (asset) assets.push(asset);
      }
    }

    // Priority 3: Collect generated videos scoped inside latestResponse
    const vidLoc = latestResponse.locator("video, video source");
    const vidCount = await vidLoc.count().catch(() => 0);
    let vidIdx = 1;
    for (let i = 0; i < vidCount; i++) {
      const src = await vidLoc
        .nth(i)
        .evaluate((el) => {
          const v = el as HTMLVideoElement;
          return v.currentSrc || el.getAttribute("src") || "";
        })
        .catch(() => "");
      if (!src || seenUrls.has(src)) continue;
      seenUrls.add(src);
      const downloaded = await fetchFromBrowser(src);
      if (downloaded) {
        const asset = saveBuffer("video", downloaded.buf, downloaded.mimeType, src, vidIdx++);
        if (asset) assets.push(asset);
      }
    }

    return assets;
  }

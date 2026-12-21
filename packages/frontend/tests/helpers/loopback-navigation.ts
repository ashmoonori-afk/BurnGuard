import type { Page } from "../../../backend/node_modules/playwright-core";

export const LOOPBACK_NAVIGATION_ATTEMPTS = 3;

/**
 * Opens the test's own loopback server. A Windows runner can refuse a fresh connection with WSAENOBUFS, which Chromium
 * reports as `net::ERR_NO_BUFFER_SPACE` before any request reaches the server (main run 50742019519). Only that refusal
 * is tried again, at once and at most LOOPBACK_NAVIGATION_ATTEMPTS times in all; any other failure is thrown unchanged.
 */
export async function gotoLoopback(page: Pick<Page, "goto">, url: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await page.goto(url);
      return;
    } catch (error) {
      const refused = error instanceof Error && error.message.includes("net::ERR_NO_BUFFER_SPACE");
      if (!refused || attempt >= LOOPBACK_NAVIGATION_ATTEMPTS) throw error;
    }
  }
}

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { buildSandboxedArtifactSrcDoc } from "../src/components/canvas/frame-bridge";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { Script } from "node:vm";
import { launchChromiumViaNode } from "../../backend/src/services/chromium-node-launch";

type ChromePage = Awaited<ReturnType<Awaited<ReturnType<typeof launchChromiumViaNode>>["newPage"]>>;
type ChromeLocator = ReturnType<ChromePage["locator"]>;

/** Frame-side half of {@link frameTakesInput}: acknowledges each trusted pointer move the frame itself receives. */
const FRAME_INPUT_PROBE = "<script>addEventListener('pointermove',event=>{if(event.isTrusted)parent.postMessage({event:'input-probe'},'*')})</script>";

/**
 * Moves the real mouse onto `target` until the sandboxed frame itself reports a trusted pointer move.
 * Until Chrome has the out-of-process frame's hit-test data it routes input to the parent's <iframe>
 * element, so a click sent right after the frame loads can be dropped (macOS runners, about 200 ms
 * after load). The parent page logs `INPUT_PROBE:frame` for the frame's acknowledgement and
 * `INPUT_PROBE:parent` for a trusted move that landed on the <iframe> element; each move waits
 * for whichever side received it, and the whole wait is bounded by one deadline.
 */
async function frameTakesInput(page: ChromePage, target: ChromeLocator, deadlineMs = 10_000): Promise<number> {
  const deadline = performance.now() + deadlineMs;
  for (let move = 0; ; move += 1) {
    const remaining = Math.round(deadline - performance.now());
    if (remaining <= 0) throw new Error(`frame_input_timeout after ${move} moves`);
    const seen = page.waitForEvent("console", { predicate: message => message.text().startsWith("INPUT_PROBE:"), timeout: remaining });
    seen.catch(() => {});
    // hover waits until the target is visible and stable (a cold first run can lay the frame out late),
    // then moves the real mouse; alternating two points inside it makes every move a position change.
    await target.hover({ position: { x: 2 + (move % 2), y: 2 }, timeout: remaining });
    if ((await seen).text() === "INPUT_PROBE:frame") return move + 1;
  }
}

const BASE_HREF = "http://127.0.0.1:14070/api/projects/p/fs/index.html";
const pendingCanvasPolicies = new Set<() => void>();
afterEach(() => { for (const report of pendingCanvasPolicies) report(); });

const systemChromeAvailable = process.platform === "darwin"
  ? existsSync("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
  : process.platform === "win32"
    ? [process.env.PROGRAMFILES, process.env["PROGRAMFILES(X86)"], process.env.LOCALAPPDATA].some(root => root && existsSync(path.join(root, "Google/Chrome/Application/chrome.exe")))
    : existsSync("/opt/google/chrome/chrome");

test("both shipped Canvas frames omit native popup capability", async () => {
  const source = await readFile(new URL("../src/components/canvas/Canvas.tsx", import.meta.url), "utf8");
  const policies = [...source.matchAll(/sandbox="([^"]+)"/g)].map(match => (match[1] ?? "").split(/\s+/));
  expect(policies).toHaveLength(2);
  for (const policy of policies) expect(policy).toEqual(["allow-scripts"]);
});

test("Given the Canvas browser fixture When bundled as a classic IIFE script Then it parses without module-only syntax", async () => {
  const compiler = Bun.spawn([process.execPath, "build", `${import.meta.dir}/fixtures/canvas-css-browser.ts`, "--target=browser", "--format=iife"], { stdout: "pipe", stderr: "pipe" });
  const [exit, script, errors] = await Promise.all([compiler.exited, new Response(compiler.stdout).text(), new Response(compiler.stderr).text()]);
  if (exit !== 0) throw new Error(errors);
  expect(() => new Script(script)).not.toThrow();
});

/**
 * A cold first launch of system Chrome has taken 15 s and more on a fresh CI runner (the bridge gives one channel
 * 20 s). The launch has its own deadline, and a test that launches gets that deadline plus the time its own steps may
 * take: a slow launch alone must not run a test out of time while it is still waiting for its first page.
 */
const CHROME_LAUNCH_DEADLINE_MS = 30_000;
const CHROME_STEPS_BUDGET_MS = 45_000;
const CHROME_TEST_TIMEOUT_MS = CHROME_LAUNCH_DEADLINE_MS + CHROME_STEPS_BUDGET_MS;

async function launchSystemChrome(timeoutMs = CHROME_LAUNCH_DEADLINE_MS) {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), timeoutMs);
  try { return await launchChromiumViaNode({ channel: "chrome" }, controller.signal); }
  finally { clearTimeout(deadline); }
}

async function assertCanvasPolicy(
  action: "popup" | "navigation",
  launch: (server: ReturnType<typeof Bun.serve>) => ReturnType<typeof launchChromiumViaNode> =
    () => launchSystemChrome(),
) {
  const startedAt = performance.now();
  const phases: { phase: string; elapsed_ms: number }[] = [];
  const source = await readFile(new URL("../src/components/canvas/Canvas.tsx", import.meta.url), "utf8");
  const sandbox = /sandbox="([^"]+)"/.exec(source)?.[1];
  if (sandbox === undefined) throw new Error("Canvas sandbox attribute missing");
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) { requests.push(new URL(request.url).pathname); return new Response("<!doctype html><body></body>", { headers: { "content-type": "text/html" } }); } });
  let browser: Awaited<ReturnType<typeof launchChromiumViaNode>> | undefined;
  const trace = { action, phase: "launch", cleanup: "not_started" };
  const reportPending = (): void => {
    process.stderr.write(`CANVAS_POLICY_PENDING ${JSON.stringify({
      ...trace, elapsed_ms: Math.round(performance.now() - startedAt), phases,
      frame_events: requests.filter(name => name.startsWith("/_bg-csp-phase/")),
    })}\n`);
  };
  const markPhase = (phase: string): void => {
    trace.phase = phase;
    const elapsed_ms = Math.round(performance.now() - startedAt);
    phases.push({ phase, elapsed_ms });
    if (elapsed_ms >= 15_000) reportPending();
  };
  pendingCanvasPolicies.add(reportPending);
  try {
    markPhase("launch");
    browser = await launch(server);
    markPhase("new_page");
    const page = await browser.newPage();
    const base = `${server.url.origin}/api/projects/p/fs/index.html`;
    markPhase("page_navigation");
    await page.goto(server.url.origin);
    markPhase("navigation_listener");
    await page.evaluate(() => {
      window.addEventListener("message", event => {
        if (event.source !== document.querySelector("iframe")?.contentWindow) return;
        if (event.data?.event === "navigate") console.log(`NAVIGATE:${event.data.payload.href}`);
        if (event.data?.event === "input-probe") console.log("INPUT_PROBE:frame");
        if (event.data?.event === "popup-policy-checked") console.log("POPUP_POLICY:checked");
      });
      window.addEventListener("pointermove", event => { if (event.isTrusted && event.target instanceof HTMLIFrameElement) console.log("INPUT_PROBE:parent"); });
    });
    const html = buildSandboxedArtifactSrcDoc(`<html><head></head><body><button id="open" onclick="document.querySelector('output').textContent = window.open('${server.url.origin}/unexpected') === null ? 'blocked' : 'opened'; parent.postMessage({event:'popup-policy-checked'},'*')">Open</button><output></output><a href="next.html">Normal link</a><a target="_blank" href="other.html">Blank link</a>${FRAME_INPUT_PROBE}</body></html>`, base);
    markPhase("iframe_creation");
    await page.evaluate(({ html, sandbox, traceBase }) => new Promise<void>((resolve, reject) => {
      void fetch(`${traceBase}/_bg-csp-phase/start`).catch(() => {});
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", sandbox);
      const timer = setTimeout(() => {
        void fetch(`${traceBase}/_bg-csp-phase/timeout`).catch(() => {});
        reject(new Error("frame_load_timeout"));
      }, 5000);
      frame.addEventListener("load", () => {
        void fetch(`${traceBase}/_bg-csp-phase/load`).catch(() => {});
        clearTimeout(timer);
        resolve();
      }, { once: true });
      frame.srcdoc = html;
      document.body.append(frame);
    }), { html, sandbox, traceBase: server.url.origin });
    markPhase("policy_action");
    const frame = page.frameLocator("iframe");
    markPhase("frame_input");
    await frameTakesInput(page, frame.locator(action === "popup" ? "#open" : "a").first());
    markPhase("policy_click");
    if (action === "popup") {
      // A blocked popup emits no popup event. Wait for the frame to report that it tried.
      await Promise.all([
        page.waitForEvent("console", { predicate: message => message.text() === "POPUP_POLICY:checked", timeout: 5000 }),
        frame.locator("#open").click({ timeout: 5000 }),
      ]);
      expect(await frame.locator("output").textContent()).toBe("blocked");
    } else for (const [name, file] of [["Normal link", "next.html"], ["Blank link", "other.html"]] as const) {
      const navigation = page.waitForEvent("console", { predicate: message => message.text() === `NAVIGATE:${new URL(file, base).href}`, timeout: 3000 });
      navigation.catch(() => {});
      await frame.getByRole("link", { name, exact: true }).click();
      await navigation;
      expect(page.context().pages()).toEqual([page]);
    }
    expect(requests).not.toContain("/unexpected");
    markPhase("complete");
  } finally {
    trace.cleanup = "browser";
    markPhase("cleanup_browser");
    try { await browser?.close(); }
    finally {
      trace.cleanup = "server";
      markPhase("cleanup_server");
      try { await server.stop(true); }
      finally { pendingCanvasPolicies.delete(reportPending); }
    }
  }
}

for (const action of ["popup", "navigation"] as const) test.skipIf(!systemChromeAvailable)(`system Chrome Canvas ${action} policy blocks popups and preserves project links`, () => assertCanvasPolicy(action), CHROME_TEST_TIMEOUT_MS);

for (const stage of ["launch", "browser close"] as const) test(`Given ${stage} rejects When the CSP fixture owns a real server Then cleanup stops that server`, async () => {
  const failure = new Error("fixture_ownership_failure");
  let cleanup: (() => Promise<void>) | undefined;
  let assertStopped: () => void = () => { throw new Error("server_not_observed"); };
  try {
    await expect(assertCanvasPolicy("popup", async server => {
      const stopped = spyOn(server, "stop");
      cleanup = async () => { stopped.mockRestore(); await server.stop(true); };
      assertStopped = () => { expect(stopped).toHaveBeenCalledWith(true); };
      if (stage === "launch") throw failure;
      const browser = await launchSystemChrome();
      const close = browser.close.bind(browser);
      browser.close = async () => { await close(); throw failure; };
      return browser;
    })).rejects.toBe(failure);
    assertStopped();
  } finally { await cleanup?.(); }
}, CHROME_TEST_TIMEOUT_MS);

test.skipIf(!systemChromeAvailable)("system Chrome routes trusted external clicks with modifiers and preserves activation across postMessage", async () => {
  const compiler = Bun.spawn([process.execPath, "build", `${import.meta.dir}/fixtures/canvas-css-browser.ts`, "--target=browser", "--format=iife"], { stdout: "pipe", stderr: "pipe" });
  const [exit, script, errors] = await Promise.all([compiler.exited, new Response(compiler.stdout).text(), new Response(compiler.stderr).text()]);
  if (exit !== 0) throw new Error(errors);
  const requests: string[] = [];
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const pathname = new URL(request.url).pathname;
    requests.push(pathname);
    return pathname === "/bridge-fixture.js"
      ? new Response(script, { headers: { "content-type": "application/javascript" } })
      : new Response('<!doctype html><body><script src="/bridge-fixture.js"></script></body>', { headers: { "content-type": "text/html" } });
  } });
  const browser = await launchSystemChrome();
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const external = `http://localhost:${server.port}/external`;
    page.setDefaultTimeout(5000);
    const html = buildSandboxedArtifactSrcDoc(`<html><head></head><body><a target="_blank" href="${external}">External link</a><a target="_blank" href="next.html">Internal link</a><a href="#target">Fragment</a><p id="target">Target</p><button onclick="document.querySelector('output').textContent = window.open('${external}') === null ? 'blocked' : 'opened'">Script popup</button><output></output><script>parent.postMessage({__bgFrameBridge:true,type:'event',event:'navigate-external',payload:{href:'${external}'}},'*');window.addEventListener('click',event=>{if(event.isTrusted)parent.postMessage({event:'click-ack',link:event.target.closest('a')?.textContent,modifiers:{alt:event.altKey,ctrl:event.ctrlKey,meta:event.metaKey,shift:event.shiftKey}},'*')});window.addEventListener('contextmenu',event=>{if(event.isTrusted)parent.postMessage({event:'context-ack'},'*')});</script>${FRAME_INPUT_PROBE}</body></html>`, `${server.url.origin}/api/projects/p/fs/index.html`);
    // page.evaluate grants test-only user activation. Mount from real page startup
    // instead, so only the native mouse clicks below can activate the parent.
    await page.addInitScript(html => window.addEventListener("DOMContentLoaded", () => {
      if (window !== window.top) return;
      const api = Reflect.get(window, "canvasCssTest");
      const opened: { url: string; target: string | undefined; features: string | undefined; active: boolean }[] = [];
      let internal = 0;
      Reflect.set(window, "capturedOpen", opened);
      window.open = (url, target, features) => {
        opened.push({ url: String(url), target, features, active: navigator.userActivation.isActive });
        console.log(`OPEN_ACK:${JSON.stringify(opened[opened.length - 1])}`);
        return null;
      };
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", "allow-scripts");
      let loaded = false, forgedMessageReceived = false;
      const finish = () => {
        if (!loaded || !forgedMessageReceived) return;
        console.log(`EXTERNAL_READY:${JSON.stringify({ opened, active: navigator.userActivation.isActive })}`);
      };
      const received = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow) return;
        if (!forgedMessageReceived && event.data?.event === "navigate-external") { forgedMessageReceived = true; finish(); }
        if (event.data?.event === "click-ack") console.log(`CLICK_ACK:${JSON.stringify({ link: event.data.link, modifiers: event.data.modifiers, opened, internal })}`);
        if (event.data?.event === "context-ack") console.log(`CONTEXT_ACK:${JSON.stringify({ opened, internal })}`);
        if (event.data?.event === "input-probe") console.log("INPUT_PROBE:frame");
      };
      window.addEventListener("message", received);
      window.addEventListener("pointermove", event => { if (event.isTrusted && event.target === frame) console.log("INPUT_PROBE:parent"); });
      frame.addEventListener("load", () => { loaded = true; finish(); }, { once: true });
      frame.srcdoc = html;
      document.body.append(frame);
      api.subscribeFrameEvent(frame, "navigate-external", api.openFrameExternalLink);
      api.subscribeFrameEvent(frame, "navigate", (payload: { href: string }) => { internal += 1; console.log(`INTERNAL_ACK:${payload.href}`); });
    }), html);
    const ready = page.waitForEvent("console", { predicate: message => message.text().startsWith("EXTERNAL_READY:"), timeout: 5000 });
    ready.catch(() => {});
    await page.goto(server.url.origin);
    expect(JSON.parse((await ready).text().slice("EXTERNAL_READY:".length))).toEqual({ opened: [], active: false });
    const frame = page.frameLocator("iframe");
    await frameTakesInput(page, frame.getByRole("link", { name: "External link" }));
    // macOS Ctrl-left-click is an OS context-menu gesture, not link activation.
    const actions: Array<Array<"Control" | "Meta" | "Shift" | "Alt">> =
      process.platform === "darwin"
        ? [[], ["Meta"], ["Shift"], ["Alt"]]
        : [[], ["Control"], ["Meta"], ["Shift"], ["Alt"]];
    const expected: { url: string; target: string; features: string; active: boolean }[] = [];
    // The bridge posts its navigation message before the fixture's click-ack, so a
    // click is settled only once its own click-ack arrives; otherwise a late ack
    // from one click satisfies the next click's wait.
    const clickAck = (link: string) => {
      const ack = page.waitForEvent("console", { predicate: message => message.text().startsWith("CLICK_ACK:") && JSON.parse(message.text().slice("CLICK_ACK:".length)).link === link, timeout: 3000 });
      ack.catch(() => {});
      return ack.then(message => JSON.parse(message.text().slice("CLICK_ACK:".length)) as { link: string; modifiers: Record<"alt" | "ctrl" | "meta" | "shift", boolean>; opened: unknown; internal: number });
    };
    const flags = (modifiers: readonly string[]) => ({ alt: modifiers.includes("Alt"), ctrl: modifiers.includes("Control"), meta: modifiers.includes("Meta"), shift: modifiers.includes("Shift") });
    for (const modifiers of actions) {
      const macContextMenu =
        process.platform === "darwin" && modifiers[0] === "Control";
      const ack = page.waitForEvent("console", {
        predicate: message =>
          message.text().startsWith(macContextMenu ? "CONTEXT_ACK:" : "OPEN_ACK:"),
        timeout: 3000,
      });
      ack.catch(() => {});
      const clicked = macContextMenu ? null : clickAck("External link");
      await frame.getByRole("link", { name: "External link" }).click({ modifiers });
      const result = (await ack.catch(error => { throw new Error(`External click failed for ${JSON.stringify(modifiers)}`, { cause: error }); })).text();
      // macOS Ctrl-left-click is a native context-menu gesture, not a click.
      if (macContextMenu) {
        expect(JSON.parse(result.slice("CONTEXT_ACK:".length))).toEqual({ opened: expected, internal: 0 });
        await page.keyboard.press("Escape");
        continue;
      }
      const opened = { url: external, target: "_blank", features: "noopener,noreferrer", active: true };
      expected.push(opened);
      expect(JSON.parse(result.slice("OPEN_ACK:".length))).toEqual(opened);
      expect(await clicked).toEqual({ link: "External link", modifiers: flags(modifiers), opened: expected, internal: 0 });
    }
    const navigated = page.waitForEvent("console", { predicate: message => message.text() === `INTERNAL_ACK:${server.url.origin}/api/projects/p/fs/next.html`, timeout: 3000 });
    navigated.catch(() => {});
    for (const name of ["Internal link", "Fragment"]) {
      const ack = clickAck(name);
      await frame.getByRole("link", { name, exact: true }).click({ modifiers: [] });
      expect(await ack).toEqual({ link: name, modifiers: flags([]), opened: expected, internal: 1 });
      if (name === "Internal link") await navigated;
    }
    await page.evaluate(() => {
      const api = Reflect.get(window, "canvasCssTest");
      for (const href of ["javascript:alert(1)", "data:text/html,x", "file:///tmp/fixture", "/relative", `${location.origin}/api/settings`, `${location.origin}/%61pi/settings`, "https://user:secret@outside.invalid/"]) api.openFrameExternalLink({ href });
    });
    expect(await page.evaluate(() => Reflect.get(window, "capturedOpen"))).toEqual(expected);
    expect(page.context().pages()).toEqual([page]);
    expect(requests).not.toContain("/external");
    expect(await frame.getByRole("link", { name: "External link" }).count()).toBe(1);
  } finally {
    await context.close();
    await browser.close();
    await server.stop(true);
  }
}, CHROME_TEST_TIMEOUT_MS);

function metaPolicy(srcDoc: string): Map<string, string[]> {
  const content = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/u.exec(srcDoc)?.[1] ?? null;
  const out = new Map<string, string[]>();
  for (const part of (content ?? "").split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) out.set(name, values);
  }
  return out;
}

describe("sandboxed artifact policy", () => {
  test("Given an artifact with a head When sandboxed Then the CSP meta precedes the base tag and confines network to the app origin", () => {
    const srcDoc = buildSandboxedArtifactSrcDoc("<html><head><title>t</title></head><body>x</body></html>", BASE_HREF);
    const policy = metaPolicy(srcDoc);
    expect(policy.get("connect-src")).toEqual(["http://127.0.0.1:14070"]);
    expect(policy.get("form-action")).toEqual(["'none'"]);
    expect(policy.get("frame-src")).toEqual(["https://www.google.com/maps/embed", "https://www.google.com/maps/embed/"]);
    expect(policy.get("object-src")).toEqual(["'none'"]);
    expect(policy.get("base-uri")).toEqual(["http://127.0.0.1:14070"]);
    expect(srcDoc.indexOf("Content-Security-Policy")).toBeLessThan(srcDoc.indexOf("<base href"));
  });

  test("Given a bare fragment When sandboxed Then the generated head still carries the CSP meta", () => {
    const policy = metaPolicy(buildSandboxedArtifactSrcDoc("<p>fragment</p>", BASE_HREF));
    expect(policy.get("connect-src")).toEqual(["http://127.0.0.1:14070"]);
  });
});

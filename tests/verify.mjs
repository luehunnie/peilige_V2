import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ARTIFACTS_DIR = path.join(ROOT_DIR, ".artifacts");

const STRICT_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; media-src 'none'; worker-src 'none'";

const PLACEHOLDER_RE = /example\.invalid|占位/;
const CSP_ERROR_RE = /content security policy|\bcsp\b/i;

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function normalizeHexColor(color) {
  if (typeof color !== "string") return color;
  const trimmed = color.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(trimmed)) return trimmed;
  const rgbMatch = trimmed.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
  if (!rgbMatch) return trimmed;
  const hex = rgbMatch
    .slice(1, 4)
    .map((n) => Number(n).toString(16).padStart(2, "0"))
    .join("");
  return `#${hex}`;
}

function findChromeBinary() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].filter(Boolean);

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Chrome/Chromium binary not found. Checked: ${candidates.join(", ")}. Set CHROME_PATH to specify a browser.`
  );
}

function startStaticServer() {
  let sitesJsOverride = null;

  const baseHeaders = {
    "Content-Security-Policy": STRICT_CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
  };

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    let relPath = decodeURIComponent(reqUrl.pathname);
    if (relPath === "/") relPath = "/index.html";

    if (relPath === "/js/sites.js" && sitesJsOverride !== null) {
      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": MIME_TYPES[".js"],
        "Cache-Control": "no-store",
      });
      res.end(sitesJsOverride);
      return;
    }

    const fullPath = path.resolve(ROOT_DIR, "." + relPath);
    if (!fullPath.startsWith(ROOT_DIR + path.sep) && fullPath !== ROOT_DIR) {
      res.writeHead(403, baseHeaders);
      res.end("Forbidden");
      return;
    }

    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404, baseHeaders);
      res.end("Not Found");
      return;
    }

    const ext = path.extname(fullPath);
    res.writeHead(200, {
      ...baseHeaders,
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
      "Cache-Control": "no-store",
    });
    fs.createReadStream(fullPath).pipe(res);
  });

  return new Promise((resolve, reject) => {
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}/`,
        setSitesJsOverride(content) {
          sitesJsOverride = content;
        },
        close() {
          return new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

async function launchChrome(chromePath) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "peilige-verify-"));
  const proc = spawn(
    chromePath,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
      `--user-data-dir=${userDataDir}`,
      "about:blank",
    ],
    { stdio: ["ignore", "pipe", "pipe"] }
  );

  const port = await new Promise((resolve, reject) => {
    let stderr = "";
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools port. stderr:\n${stderr}`));
    }, 15000);

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      const match = stderr.match(/DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });

    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });

    proc.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited early with code ${code}. stderr:\n${stderr}`));
    });
  });

  const targetsRes = await fetch(`http://127.0.0.1:${port}/json/list`);
  const targets = await targetsRes.json();
  const pageTarget = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
  if (!pageTarget) {
    throw new Error(`No page target found in Chrome DevTools list: ${JSON.stringify(targets)}`);
  }

  return {
    wsUrl: pageTarget.webSocketDebuggerUrl,
    async close() {
      proc.kill("SIGTERM");
      await new Promise((done) => {
        const timer = setTimeout(() => {
          proc.kill("SIGKILL");
          done();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(timer);
          done();
        });
      });
      fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    },
  };
}

class CDPClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    this.pageExceptions = [];
    this.cspViolations = [];

    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(), { once: true });
      this.ws.addEventListener("error", (err) => reject(err), { once: true });
    });

    this.ws.addEventListener("message", (event) => {
      const msg = JSON.parse(event.data);
      if (msg.id !== undefined) {
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.error) {
          waiter.reject(new Error(`CDP error (${msg.error.code}): ${msg.error.message}`));
        } else {
          waiter.resolve(msg.result);
        }
        return;
      }

      if (msg.method === "Runtime.exceptionThrown") {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          "Unknown page exception";
        this.pageExceptions.push(desc);
      } else if (msg.method === "Log.entryAdded") {
        const entry = msg.params?.entry;
        const text = entry?.text || "";
        if (entry?.source === "security" || CSP_ERROR_RE.test(text)) {
          this.cspViolations.push(`[Log:${entry?.source}/${entry?.level}] ${text}`);
        }
      } else if (msg.method === "Console.messageAdded") {
        const message = msg.params?.message;
        const text = message?.text || "";
        if (message?.source === "security" || CSP_ERROR_RE.test(text)) {
          this.cspViolations.push(`[Console:${message?.source}/${message?.level}] ${text}`);
        }
      } else if (msg.method === "Audits.issueAdded") {
        const issue = msg.params?.issue;
        if (issue?.code === "ContentSecurityPolicyIssue") {
          const details = issue.details?.contentSecurityPolicyIssueDetails;
          this.cspViolations.push(
            `[Audits:CSP] ${details?.violatedDirective || "unknown"} (${details?.blockedURL || "inline"})`
          );
        }
      } else if (msg.method === "Runtime.consoleAPICalled" && msg.params?.type === "error") {
        const text = (msg.params.args || [])
          .map((arg) => arg.value ?? arg.description ?? "")
          .join(" ");
        if (CSP_ERROR_RE.test(text)) {
          this.cspViolations.push(`[Runtime:console.error] ${text}`);
        }
      }

      const eventListeners = this.listeners.get(msg.method);
      if (eventListeners) {
        for (const fn of [...eventListeners]) {
          fn(msg.params);
        }
      }
    });
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++;
    const timeoutErr = new Error(`CDP call timed out after ${timeoutMs}ms: ${method}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(timeoutErr);
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  waitForEvent(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new Error(`Timed out waiting for CDP event ${method}`));
      }, timeoutMs);

      const handler = (params) => {
        clearTimeout(timer);
        off();
        resolve(params);
      };

      const off = () => {
        const set = this.listeners.get(method);
        if (set) set.delete(handler);
      };

      if (!this.listeners.has(method)) this.listeners.set(method, new Set());
      this.listeners.get(method).add(handler);
    });
  }

  async navigate(url) {
    const loaded = this.waitForEvent("Page.loadEventFired");
    await this.send("Page.navigate", { url });
    await loaded;
  }

  async eval(expression) {
    const res = await this.send("Runtime.evaluate", {
      expression: `(${expression})`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const msg =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        "Evaluation failed";
      throw new Error(`Page evaluation error: ${msg}`);
    }
    return res.result?.value;
  }

  async setColorScheme(scheme) {
    await this.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: scheme },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    });
    await this.eval(
      "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
    );
  }

  async setViewport(width, height, mobile = false, deviceScaleFactor = 1) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor,
      mobile,
    });
  }

  async pressKey(key, code, keyCode) {
    await this.send("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key,
      code,
      windowsVirtualKeyCode: keyCode,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: keyCode,
    });
  }

  async clickMouse(x, y) {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x,
      y,
      button: "none",
      buttons: 0,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  }

  async dragMouse(x1, y1, x2, y2) {
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: x1,
      y: y1,
      button: "none",
      buttons: 0,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: x1,
      y: y1,
      button: "left",
      buttons: 1,
      clickCount: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: x2,
      y: y2,
      button: "left",
      buttons: 1,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: x2,
      y: y2,
      button: "left",
      buttons: 0,
      clickCount: 1,
    });
  }

  async saveScreenshot(filePath) {
    const { data } = await this.send("Page.captureScreenshot", {
      format: "png",
      captureBeyondViewport: true,
    });
    const buffer = Buffer.from(data, "base64");
    fs.writeFileSync(filePath, buffer);
    return buffer;
  }

  close() {
    this.ws.close();
  }
}

async function getThemeVisualState(cdp) {
  return cdp.eval(`(() => {
    const visibleIcons = [...document.querySelectorAll('.theme-toggle__icon')]
      .filter((el) => getComputedStyle(el).display !== 'none')
      .map((el) => el.getAttribute('class'));
    const toggle = document.getElementById('theme-toggle');
    const pavilionStart = document.querySelector('#peilige-pavilion .logo-pavilion-start');
    const sparkTrail = document.getElementById('spark-trail');
    const sparkRay = document.getElementById('spark-ray');
    return {
      dataTheme: document.documentElement.getAttribute('data-theme'),
      storedTheme: localStorage.getItem('peilige-theme'),
      ariaLabel: toggle.getAttribute('aria-label'),
      title: toggle.getAttribute('title'),
      visibleIcons,
      logoCount: document.querySelectorAll('.brand-logo').length,
      pavilionStartStopColor: getComputedStyle(pavilionStart).stopColor,
      sparkTrailStroke: getComputedStyle(sparkTrail).stroke,
      sparkRayStroke: getComputedStyle(sparkRay).stroke,
    };
  })()`);
}

function assertThemeMode(state, mode, label) {
  assert.equal(state.logoCount, 1, `${label}: expected 1 inline .brand-logo`);
  assert.equal(
    state.visibleIcons.length,
    1,
    `${label}: expected strictly 1 visible .theme-toggle__icon, got ${JSON.stringify(state.visibleIcons)}`
  );

  const pavilionHex = normalizeHexColor(state.pavilionStartStopColor);
  const trailHex = normalizeHexColor(state.sparkTrailStroke);
  const rayHex = normalizeHexColor(state.sparkRayStroke);

  if (mode === "light") {
    assert.ok(
      state.visibleIcons[0].includes("theme-toggle__icon--moon"),
      `${label}: expected moon icon in light mode, got ${state.visibleIcons[0]}`
    );
    assert.equal(state.ariaLabel, "切换到深色模式", `${label}: aria-label mismatch`);
    assert.equal(state.title, "切换到深色模式", `${label}: title mismatch`);
    assert.equal(pavilionHex, "#1a4b8c", `${label}: light pavilion gradient start mismatch`);
    assert.equal(trailHex, "#0ea596", `${label}: light #spark-trail stroke mismatch`);
    assert.equal(rayHex, "#fa9b2e", `${label}: light #spark-ray stroke mismatch`);
  } else {
    assert.ok(
      state.visibleIcons[0].includes("theme-toggle__icon--sun"),
      `${label}: expected sun icon in dark mode, got ${state.visibleIcons[0]}`
    );
    assert.equal(state.ariaLabel, "切换到浅色模式", `${label}: aria-label mismatch`);
    assert.equal(state.title, "切换到浅色模式", `${label}: title mismatch`);
    assert.equal(pavilionHex, "#5b9af8", `${label}: dark pavilion gradient start mismatch`);
    assert.equal(trailHex, "#4ee3c8", `${label}: dark #spark-trail stroke mismatch`);
    assert.equal(rayHex, "#ffc65b", `${label}: dark #spark-ray stroke mismatch`);
  }
}

async function readCarouselState(cdp) {
  return cdp.eval(`(() => {
    const section = document.getElementById('events-section');
    const carousel = document.getElementById('event-carousel');
    const list = document.getElementById('event-list');
    const dotsWrap = document.getElementById('event-dots');
    const listRect = list.getBoundingClientRect();
    const cards = [...document.querySelectorAll('#event-list .event-card')].map((el) => {
      const r = el.getBoundingClientRect();
      return {
        id: el.dataset.id,
        pos: el.hasAttribute('data-pos') ? el.dataset.pos : null,
        tabIndex: el.tabIndex,
        ariaHidden: el.getAttribute('aria-hidden'),
        ariaCurrent: el.getAttribute('aria-current'),
        offsetWidth: el.offsetWidth,
        offsetHeight: el.offsetHeight,
        left: r.left,
        right: r.right,
        top: r.top,
        bottom: r.bottom,
        centerX: (r.left + r.right) / 2,
        centerY: (r.top + r.bottom) / 2,
      };
    });
    const dots = [...document.querySelectorAll('#event-dots .event-carousel__dot')].map((el) => {
      const afterStyle = getComputedStyle(el, '::after');
      return {
        active: el.classList.contains('is-active'),
        progressing: el.classList.contains('is-progressing'),
        selected: el.getAttribute('aria-selected'),
        role: el.getAttribute('role'),
        ariaLabel: el.getAttribute('aria-label'),
        progressAnimationName: afterStyle.animationName,
        progressAnimationDuration: afterStyle.animationDuration,
        progressPlayState: afterStyle.animationPlayState,
      };
    });
    const meta = document.getElementById('focus-meta');
    return {
      isCarousel: carousel.classList.contains('is-carousel'),
      isPaused: section.classList.contains('is-paused'),
      hasNav: Boolean(document.getElementById('event-nav')),
      dotsHidden: dotsWrap.hidden,
      dotsDisplay: getComputedStyle(dotsWrap).display,
      scrollLeft: list.scrollLeft,
      viewportWidth: window.innerWidth,
      listRect: {
        left: listRect.left,
        right: listRect.right,
        top: listRect.top,
        bottom: listRect.bottom,
        centerX: (listRect.left + listRect.right) / 2,
        centerY: (listRect.top + listRect.bottom) / 2,
      },
      cards,
      dots,
      modalHidden: document.getElementById('focus-modal').hidden,
      modalName: document.getElementById('focus-name').textContent,
      modalMetaHidden: meta.hidden,
      modalMetaDisplay: getComputedStyle(meta).display,
      modalMetaText: meta.textContent,
    };
  })()`);
}

async function run() {
  const chromePath = findChromeBinary();
  const indexHtmlRaw = fs.readFileSync(path.join(ROOT_DIR, "index.html"), "utf8");
  const originalSitesJs = fs.readFileSync(path.join(ROOT_DIR, "js/sites.js"), "utf8");
  const carouselSitesJs = `${originalSitesJs}
const event = window.PEILIGE_EVENTS[0];
window.PEILIGE_EVENTS = ["测试头条一", "测试头条二", "测试头条三"].map((name, index) => ({
  ...event,
  id: "headline-" + (index + 1),
  name,
  meta: "测试时间 · 测试地点"
}));
`;

  const server = await startStaticServer();
  const chrome = await launchChrome(chromePath);
  const cdp = new CDPClient(chrome.wsUrl);

  const results = [];
  const check = async (name, fn) => {
    await fn();
    results.push(name);
    console.log(`PASS: ${name}`);
  };

  try {
    await cdp.ready;
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Console.enable");
    await cdp.send("Security.enable");
    await cdp.send("Audits.enable");
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `window.addEventListener("securitypolicyviolation", (event) => {
        console.error(
          "Content Security Policy violation: " +
            event.effectiveDirective +
            " blocked " +
            (event.blockedURI || "inline")
        );
      });`,
    });

    await cdp.setViewport(1280, 900, false, 1);
    await cdp.setColorScheme("light");

    await check("1. 首屏加载、站群与活动数据、官方图标", async () => {
      await cdp.navigate(server.url);

      const state = await cdp.eval(`(() => {
        const eventsSection = document.getElementById('events-section');
        const eventCarousel = document.getElementById('event-carousel');
        const eventDots = document.getElementById('event-dots');
        return {
          schoolBadgeCount: document.querySelectorAll('.school-badge').length,
          kbdCount: document.querySelectorAll('.app-card__kbd').length,
          desktopHintCount: document.querySelectorAll('.deck__desktop-hint').length,
          eventNavCount: document.querySelectorAll('#event-nav, #event-counter, #event-prev, #event-next').length,
          deckSub: document.querySelector('.deck__sub')?.textContent?.trim(),
          eventsHeading: document.getElementById('events-heading')?.textContent?.trim(),
          eventsHidden: eventsSection.hidden,
          eventsDisplay: getComputedStyle(eventsSection).display,
          isCarousel: eventCarousel.classList.contains('is-carousel'),
          dotsHidden: eventDots.hidden,
          eventCardCount: document.querySelectorAll('#event-list .event-card').length,
          dotCount: document.querySelectorAll('#event-dots .event-carousel__dot').length,
          siteNames: [...document.querySelectorAll('.app-card__name')].map((item) => item.textContent),
          eventNames: [...document.querySelectorAll('.event-card__name')].map((item) => item.textContent),
          siteUrls: window.PEILIGE_SITES.map((item) => item.url),
          eventUrls: window.PEILIGE_EVENTS.map((item) => item.url),
          icons: [...document.querySelectorAll('.event-card__icon img, .app-card__icon img')].map((icon) => ({
            src: icon.getAttribute('src'),
            loaded: icon.complete && icon.naturalWidth > 0,
          })),
          bodyText: document.body.innerText,
        };
      })()`);

      assert.equal(state.schoolBadgeCount, 0, "page must not contain .school-badge");
      assert.equal(state.kbdCount, 0, "page must not contain .app-card__kbd");
      assert.equal(state.desktopHintCount, 0, "page must not contain .deck__desktop-hint");
      assert.equal(state.eventNavCount, 0, "page must not contain #event-nav / counter / prev / next");
      assert.equal(state.deckSub, "了解培黎，从这里开始");
      assert.equal(state.eventsHeading, "今日头条");

      assert.equal(state.eventsHidden, false);
      assert.notEqual(state.eventsDisplay, "none");
      assert.equal(state.isCarousel, false);
      assert.equal(state.dotsHidden, true);
      assert.equal(state.eventCardCount, 1);
      assert.equal(state.dotCount, 0);
      assert.deepEqual(state.siteNames, ["Peiligo", "Peilike", "Peilixi"]);
      assert.deepEqual(state.eventNames, ["开造"]);
      assert.deepEqual(state.siteUrls, [
        "https://go.peiligo.com",
        "https://ke.peiligo.com",
        "https://luehunnie.github.io/peili_wash_machine/",
      ]);
      const eventUrl = "https://go.peiligo.com/events/peili-spark-tech/kaizao-ai-jam-20261121/";
      assert.deepEqual(state.eventUrls, [eventUrl]);
      assert.deepEqual(state.icons, [
        { src: "assets/sites/peiligo.svg", loaded: true },
        { src: "assets/sites/peiligo.svg", loaded: true },
        { src: "assets/sites/peilike.svg", loaded: true },
        { src: "assets/sites/peilixi.svg", loaded: true },
      ]);

      for (const [label, text] of [
        ["index.html", indexHtmlRaw],
        ["js/sites.js", originalSitesJs],
        ["document.body.innerText", state.bodyText],
      ]) {
        assert.doesNotMatch(text, PLACEHOLDER_RE, `${label} contains placeholder content`);
      }

      await cdp.eval(`document.querySelector('.event-card').click()`);
      assert.equal(await cdp.eval(`document.getElementById('focus-cta').href`), eventUrl);
      assert.match(await cdp.eval(`document.getElementById('focus-meta').textContent`), /已结束/);
    });

    await check("2. 头条数量自适应（0 条 / 1 条 / 2 条）", async () => {
      try {
        // 0 条头条
        server.setSitesJsOverride(`${originalSitesJs}\nwindow.PEILIGE_EVENTS = [];\n`);
        await cdp.navigate(server.url);
        const zeroState = await cdp.eval(`(() => {
          const eventsSection = document.getElementById('events-section');
          return {
            eventsHidden: eventsSection.hidden,
            eventsDisplay: getComputedStyle(eventsSection).display,
            isCarousel: document.getElementById('event-carousel').classList.contains('is-carousel'),
            eventCount: document.querySelectorAll('#event-list .event-card').length,
          };
        })()`);
        assert.equal(zeroState.eventsHidden, true);
        assert.equal(zeroState.eventsDisplay, "none");
        assert.equal(zeroState.isCarousel, false);
        assert.equal(zeroState.eventCount, 0);

        // 1 条头条
        server.setSitesJsOverride(
          `${originalSitesJs}\nwindow.PEILIGE_EVENTS = window.PEILIGE_EVENTS.slice(0, 1);\n`
        );
        await cdp.navigate(server.url);
        const singleState = await readCarouselState(cdp);
        const singleSection = await cdp.eval(`({
          hidden: document.getElementById('events-section').hidden,
          display: getComputedStyle(document.getElementById('events-section')).display,
        })`);
        assert.equal(singleSection.hidden, false);
        assert.notEqual(singleSection.display, "none");
        assert.equal(singleState.isCarousel, false);
        assert.equal(singleState.hasNav, false);
        assert.equal(singleState.dotsHidden, true);
        assert.equal(singleState.dotsDisplay, "none");
        assert.equal(singleState.cards.length, 1);
        assert.equal(singleState.cards[0].pos, null);

        // 2 条头条
        server.setSitesJsOverride(
          `${carouselSitesJs}\nwindow.PEILIGE_EVENTS = window.PEILIGE_EVENTS.slice(0, 2);\n`
        );
        await cdp.navigate(server.url);
        const twoInitial = await readCarouselState(cdp);
        assert.equal(twoInitial.isCarousel, true);
        assert.equal(twoInitial.hasNav, false);
        assert.equal(twoInitial.dotsHidden, false);
        assert.equal(twoInitial.cards.filter((c) => c.pos === "active").length, 1);
        assert.equal(twoInitial.cards.filter((c) => c.pos === "next").length, 1);
        assert.equal(twoInitial.cards.filter((c) => c.pos === "prev").length, 0);

        await cdp.eval(`document.querySelectorAll('#event-dots .event-carousel__dot')[1].click()`);
        const twoNext = await readCarouselState(cdp);
        assert.equal(twoNext.cards.find((c) => c.pos === "active")?.id, "headline-2");
        assert.equal(twoNext.cards.filter((c) => c.pos === "active").length, 1);
        assert.equal(twoNext.cards.filter((c) => c.pos === "prev").length, 1);
        assert.equal(twoNext.cards.filter((c) => c.pos === "next").length, 0);
      } finally {
        server.setSitesJsOverride(null);
      }
    });

    await check("3. 深浅色主题切换与内联 SVG Logo 配色", async () => {
      await cdp.setColorScheme("light");
      await cdp.navigate(server.url);
      await cdp.eval(`localStorage.clear()`);
      await cdp.navigate(server.url);

      const lightState = await getThemeVisualState(cdp);
      assert.equal(lightState.dataTheme, null);
      assertThemeMode(lightState, "light", "system light");

      await cdp.setColorScheme("dark");
      const darkState = await getThemeVisualState(cdp);
      assert.equal(darkState.dataTheme, null);
      assertThemeMode(darkState, "dark", "system dark");

      await cdp.eval(`document.getElementById('theme-toggle').click()`);
      const toggledLightState = await getThemeVisualState(cdp);
      assert.equal(toggledLightState.dataTheme, "light");
      assert.equal(toggledLightState.storedTheme, "light");
      assertThemeMode(toggledLightState, "light", "dark -> click toggle -> light");

      await cdp.navigate(server.url);
      const persistedLightState = await getThemeVisualState(cdp);
      assert.equal(persistedLightState.dataTheme, "light");
      assert.equal(persistedLightState.storedTheme, "light");
      assertThemeMode(persistedLightState, "light", "reloaded persisted light under dark OS");

      await cdp.eval(`document.getElementById('theme-toggle').click()`);
      const toggledDarkState = await getThemeVisualState(cdp);
      assert.equal(toggledDarkState.dataTheme, "dark");
      assert.equal(toggledDarkState.storedTheme, "dark");
      assertThemeMode(toggledDarkState, "dark", "light -> click toggle -> dark");

      await cdp.eval(`localStorage.clear()`);
      await cdp.setColorScheme("light");
    });

    await check("4. 点击 Logo 动效播放、打断从头重播与结束复位", async () => {
      await cdp.navigate(server.url);

      const readLogoAnimState = () =>
        cdp.eval(`(() => {
          const btn = document.getElementById('brand-logo-btn');
          const rect = btn.getBoundingClientRect();
          const readAnims = (id) =>
            document
              .getElementById(id)
              .getAnimations()
              .map((anim) => ({
                playState: anim.playState,
                currentTime: typeof anim.currentTime === 'number' ? anim.currentTime : null,
              }));
          return {
            isPlaying: btn.classList.contains('is-playing'),
            centerX: (rect.left + rect.right) / 2,
            centerY: (rect.top + rect.bottom) / 2,
            pavilion: readAnims('pavilion'),
            pageLeft: readAnims('page-left'),
            sparkCore: readAnims('spark-core'),
            sparkRay: readAnims('spark-ray'),
          };
        })()`);

      const initial = await readLogoAnimState();
      assert.equal(initial.isPlaying, false, "logo must not be playing initially");
      assert.equal(initial.pavilion.length, 0, "#pavilion must have 0 animations initially");
      assert.equal(initial.pageLeft.length, 0, "#page-left must have 0 animations initially");
      assert.equal(initial.sparkCore.length, 0, "#spark-core must have 0 animations initially");
      assert.equal(initial.sparkRay.length, 0, "#spark-ray must have 0 animations initially");

      // 首次点击启动动效
      await cdp.clickMouse(initial.centerX, initial.centerY);
      const started = await readLogoAnimState();
      assert.equal(started.isPlaying, true, "logo button must have .is-playing after click");
      for (const key of ["pavilion", "pageLeft", "sparkCore", "sparkRay"]) {
        assert.ok(started[key].length >= 1, `${key} must have active animations after click`);
        assert.ok(
          started[key].some((a) => a.playState === "running"),
          `${key} must have a running animation, got ${JSON.stringify(started[key])}`
        );
      }

      // 等待 ~700ms 后读取进度，再点击打断重播
      await delay(700);
      const midPlay = await readLogoAnimState();
      const beforeTime = midPlay.pavilion[0]?.currentTime;
      assert.ok(
        typeof beforeTime === "number" && beforeTime > 400,
        `expected #pavilion currentTime > 400ms after 700ms wait, got ${beforeTime}`
      );

      await cdp.clickMouse(initial.centerX, initial.centerY);
      const replayed = await readLogoAnimState();
      const afterTime = replayed.pavilion[0]?.currentTime;
      assert.equal(replayed.isPlaying, true, "logo button must remain .is-playing after replay");
      assert.ok(
        replayed.pavilion.some((a) => a.playState === "running"),
        "#pavilion must be running after replay"
      );
      assert.ok(
        typeof afterTime === "number" && afterTime < 250 && afterTime < beforeTime,
        `expected replayed #pavilion currentTime < 250ms (was ${beforeTime}ms), got ${afterTime}ms`
      );

      // 等待完整动画周期结束（4.3s 定时器 + 余量）
      await delay(4500);
      const finished = await readLogoAnimState();
      assert.equal(finished.isPlaying, false, ".is-playing must be removed after animation finishes");
      assert.equal(finished.pavilion.length, 0, "#pavilion must have 0 animations after finish");
      assert.equal(finished.pageLeft.length, 0, "#page-left must have 0 animations after finish");
      assert.equal(finished.sparkCore.length, 0, "#spark-core must have 0 animations after finish");
      assert.equal(finished.sparkRay.length, 0, "#spark-ray must have 0 animations after finish");
    });

    await check("5. 「今日头条」侧向预览轮播交互、5 秒自动轮播与同步进度条", async () => {
      server.setSitesJsOverride(carouselSitesJs);
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: 10,
        y: 10,
        button: "none",
        buttons: 0,
      });
      await cdp.navigate(server.url);

      const initial3 = await readCarouselState(cdp);
      assert.equal(initial3.isCarousel, true);
      assert.equal(initial3.hasNav, false);
      assert.equal(initial3.isPaused, false);
      assert.equal(initial3.cards.length, 3);
      assert.equal(initial3.dots.length, 3);
      assert.equal(initial3.dots[0].active, true);
      assert.equal(initial3.dots[0].progressing, true);
      assert.equal(initial3.dots[0].progressAnimationName, "carousel-progress");
      assert.equal(initial3.dots[0].progressAnimationDuration, "5s");
      assert.equal(initial3.dots[0].progressPlayState, "running");
      assert.equal(initial3.dots[0].selected, "true");
      assert.equal(initial3.dots[1].selected, "false");
      assert.equal(initial3.dots[2].selected, "false");

      for (const dot of initial3.dots) {
        assert.equal(dot.role, "tab");
        assert.ok(
          dot.ariaLabel?.startsWith("查看第 ") && dot.ariaLabel?.includes("条头条"),
          `unexpected dot aria-label: ${dot.ariaLabel}`
        );
      }

      const widths = new Set(initial3.cards.map((c) => c.offsetWidth));
      const heights = new Set(initial3.cards.map((c) => c.offsetHeight));
      assert.equal(widths.size, 1, `expected identical offsetWidth, got ${JSON.stringify([...widths])}`);
      assert.equal(
        heights.size,
        1,
        `expected identical offsetHeight, got ${JSON.stringify([...heights])}`
      );
      assert.ok(initial3.cards[0].offsetWidth > 0 && initial3.cards[0].offsetHeight > 0);

      const activeCard = initial3.cards.find((c) => c.pos === "active");
      const prevCard = initial3.cards.find((c) => c.pos === "prev");
      const nextCard = initial3.cards.find((c) => c.pos === "next");
      assert.equal(activeCard?.id, "headline-1");
      assert.equal(prevCard?.id, "headline-3");
      assert.equal(nextCard?.id, "headline-2");
      assert.equal(activeCard.tabIndex, 0);
      assert.equal(activeCard.ariaCurrent, "true");
      assert.equal(activeCard.ariaHidden, null);
      assert.equal(prevCard.tabIndex, 0);
      assert.equal(prevCard.ariaCurrent, null);
      assert.equal(prevCard.ariaHidden, null);
      assert.equal(nextCard.tabIndex, 0);
      assert.equal(nextCard.ariaCurrent, null);
      assert.equal(nextCard.ariaHidden, null);

      assert.ok(
        Math.abs(activeCard.centerX - initial3.listRect.centerX) <= 2,
        `active card should be centered: ${activeCard.centerX} vs ${initial3.listRect.centerX}`
      );
      assert.ok(
        prevCard.centerX < activeCard.centerX - 100,
        `prev centerX (${prevCard.centerX}) must be well left of active (${activeCard.centerX})`
      );
      assert.ok(
        prevCard.right > initial3.listRect.left + 8 && prevCard.right < activeCard.left + 1,
        "prev card must partially peek on left inside container"
      );
      assert.ok(
        nextCard.centerX > activeCard.centerX + 100,
        `next centerX (${nextCard.centerX}) must be well right of active (${activeCard.centerX})`
      );
      assert.ok(
        nextCard.left < initial3.listRect.right - 8 &&
          nextCard.left < initial3.viewportWidth &&
          nextCard.left > activeCard.right - 1,
        "next card must partially peek on right inside container"
      );

      // 点击右侧预备侧卡：只切换到居中 active，不打开弹窗；此时鼠标悬停在轮播区内会暂停进度条
      const nextClickX = (nextCard.left + initial3.listRect.right) / 2;
      const nextClickY = nextCard.centerY;
      await cdp.clickMouse(nextClickX, nextClickY);
      const afterNextClick = await readCarouselState(cdp);
      assert.equal(afterNextClick.modalHidden, true, "clicking next peek card must not open modal");
      assert.equal(afterNextClick.scrollLeft, 0, "clicking peek card must not scroll #event-list");
      assert.equal(afterNextClick.cards.find((c) => c.pos === "active")?.id, "headline-2");
      assert.equal(afterNextClick.dots[1].active, true);
      assert.equal(afterNextClick.dots[1].progressing, true);
      assert.equal(afterNextClick.isPaused, true, "hovering carousel should pause autoplay");
      assert.equal(afterNextClick.dots[1].progressPlayState, "paused");

      // 移出鼠标后恢复进度条播放
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: 10,
        y: 10,
        button: "none",
        buttons: 0,
      });
      const afterMouseLeave = await readCarouselState(cdp);
      assert.equal(afterMouseLeave.isPaused, false, "leaving carousel should resume autoplay");
      assert.equal(afterMouseLeave.dots[1].progressPlayState, "running");

      // 点击居中 active 卡：打开弹窗并暂停自动轮播，Escape 关闭后恢复
      await cdp.eval(`document.querySelector('#event-list .event-card[data-pos="active"]').click()`);
      const modalOpened = await readCarouselState(cdp);
      assert.equal(modalOpened.modalHidden, false);
      assert.equal(modalOpened.modalName, "测试头条二");
      assert.equal(modalOpened.modalMetaHidden, false);
      assert.notEqual(modalOpened.modalMetaDisplay, "none");
      assert.equal(modalOpened.modalMetaText, "测试时间 · 测试地点");
      assert.equal(modalOpened.isPaused, true, "open modal must pause autoplay");
      assert.equal(modalOpened.dots[1].progressPlayState, "paused");
      await cdp.pressKey("Escape", "Escape", 27);
      const modalClosed = await readCarouselState(cdp);
      assert.equal(modalClosed.modalHidden, true);
      assert.equal(modalClosed.isPaused, false, "closing modal must resume autoplay");
      assert.equal(modalClosed.dots[1].progressPlayState, "running");

      // 分页圆点直达
      await cdp.eval(`document.querySelectorAll('#event-dots .event-carousel__dot')[2].click()`);
      const afterDot = await readCarouselState(cdp);
      assert.equal(afterDot.cards.find((c) => c.pos === "active")?.id, "headline-3");
      assert.equal(afterDot.dots[2].active, true);
      assert.equal(afterDot.dots[2].progressing, true);

      // 焦点在 #events-section 内时方向键循环切换
      await cdp.eval(
        `document.querySelector('#event-list .event-card[data-pos="active"]').focus({ preventScroll: true })`
      );
      await cdp.pressKey("ArrowRight", "ArrowRight", 39);
      const afterArrowRight = await readCarouselState(cdp);
      assert.equal(afterArrowRight.cards.find((c) => c.pos === "active")?.id, "headline-1");
      assert.equal(afterArrowRight.scrollLeft, 0);

      await cdp.pressKey("ArrowLeft", "ArrowLeft", 37);
      const afterArrowLeft = await readCarouselState(cdp);
      assert.equal(afterArrowLeft.cards.find((c) => c.pos === "active")?.id, "headline-3");

      // 鼠标水平拖拽切页并拦截松手 click（不误开弹窗）
      const dragCenterX = initial3.listRect.centerX;
      const dragCenterY = initial3.listRect.centerY;
      await cdp.dragMouse(dragCenterX + 45, dragCenterY, dragCenterX - 45, dragCenterY);
      const afterDrag = await readCarouselState(cdp);
      assert.equal(afterDrag.cards.find((c) => c.pos === "active")?.id, "headline-1");
      assert.equal(afterDrag.modalHidden, true, "horizontal drag release must not open modal");

      // 移出鼠标、切回第 1 张，验证 5 秒倒计时自动切到第 2 张且进度条同步切换
      await cdp.send("Input.dispatchMouseEvent", {
        type: "mouseMoved",
        x: 10,
        y: 10,
        button: "none",
        buttons: 0,
      });
      await cdp.eval(`document.querySelectorAll('#event-dots .event-carousel__dot')[0].click()`);
      const beforeAuto = await readCarouselState(cdp);
      assert.equal(beforeAuto.cards.find((c) => c.pos === "active")?.id, "headline-1");
      assert.equal(beforeAuto.isPaused, false);
      assert.equal(beforeAuto.dots[0].progressPlayState, "running");

      await delay(5250);
      const afterAuto = await readCarouselState(cdp);
      assert.equal(
        afterAuto.cards.find((c) => c.pos === "active")?.id,
        "headline-2",
        "carousel must auto-advance after 5s countdown"
      );
      assert.equal(afterAuto.dots[1].active, true);
      assert.equal(afterAuto.dots[1].progressing, true);
      assert.equal(afterAuto.dots[1].progressPlayState, "running");
      server.setSitesJsOverride(null);
    });

    await check("6. 常驻站群双列布局（390px 手机端）、移除 1–9 快捷键与弹窗焦点/安全边界", async () => {
      try {
        // 390×844 手机视口双列排版校验
        await cdp.setViewport(390, 844, true, 1);
        await cdp.navigate(server.url);

        const layout = await cdp.eval(`(() => {
          const grid = document.getElementById('site-grid');
          const gridRect = grid.getBoundingClientRect();
          const cards = [...document.querySelectorAll('#site-grid .app-card')].map((el) => {
            const r = el.getBoundingClientRect();
            return {
              id: el.dataset.id,
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
            };
          });
          return {
            gridWidth: gridRect.width,
            cards,
          };
        })()`);

        assert.equal(layout.cards.length, 3);
        const [card0, card1, card2] = layout.cards;
        assert.equal(card2.id, "peilixi");
        assert.ok(
          Math.abs(card1.width - card0.width) <= 2,
          `card0/card1 widths should match: ${card0.width} vs ${card1.width}`
        );
        assert.ok(
          Math.abs(card2.width - card0.width) <= 2,
          `card2/card0 widths should match: ${card2.width} vs ${card0.width}`
        );
        assert.ok(
          card2.width < layout.gridWidth * 0.6,
          `Peilixi width (${card2.width}) must not span full container (${layout.gridWidth})`
        );
        assert.ok(
          card2.top > card0.bottom - 1,
          `Peilixi (top=${card2.top}) must be on row 2 below row 1 (bottom=${card0.bottom})`
        );
        assert.ok(
          Math.abs(card2.left - card0.left) <= 2,
          `Peilixi (left=${card2.left}) must align to row 2 left column (card0.left=${card0.left})`
        );

        // 切回 1280×900 桌面端：按数字键 1、2、3 均不会打开弹窗
        await cdp.setViewport(1280, 900, false, 1);
        await cdp.navigate(server.url);

        for (const [key, code, keyCode] of [
          ["1", "Digit1", 49],
          ["2", "Digit2", 50],
          ["3", "Digit3", 51],
        ]) {
          await cdp.pressKey(key, code, keyCode);
          const modalHidden = await cdp.eval(`document.getElementById('focus-modal').hidden`);
          assert.equal(modalHidden, true, `pressing key "${key}" must not open #focus-modal`);
        }

        // 打开 Peiligo 详情并检查关闭后焦点回到站点卡片。
        await cdp.eval(`document.querySelector('#site-grid .app-card[data-id="peiligo"]').click()`);
        const siteModal = await cdp.eval(`(() => {
          const modal = document.getElementById('focus-modal');
          const meta = document.getElementById('focus-meta');
          const cta = document.getElementById('focus-cta');
          return {
            modalHidden: modal.hidden,
            modalDisplay: getComputedStyle(modal).display,
            bodyModalOpen: document.body.classList.contains('modal-open'),
            theme: document.getElementById('focus-card').dataset.theme,
            name: document.getElementById('focus-name').textContent,
            metaHidden: meta.hidden,
            metaDisplay: getComputedStyle(meta).display,
            ctaHref: cta.getAttribute('href'),
            host: document.getElementById('focus-host').textContent,
            featuresCount: document.querySelectorAll('#focus-list li').length,
            activeId: document.activeElement?.id,
          };
        })()`);

        assert.equal(siteModal.modalHidden, false);
        assert.notEqual(siteModal.modalDisplay, "none");
        assert.equal(siteModal.bodyModalOpen, true);
        assert.equal(siteModal.theme, "search");
        assert.equal(siteModal.name, "Peiligo");
        assert.equal(siteModal.metaHidden, true);
        assert.equal(siteModal.metaDisplay, "none");
        assert.equal(siteModal.ctaHref, "https://go.peiligo.com/");
        assert.equal(siteModal.host, "go.peiligo.com");
        assert.equal(siteModal.featuresCount, 3);
        assert.equal(siteModal.activeId, "focus-close");

        await cdp.pressKey("Escape", "Escape", 27);
        const afterClose = await cdp.eval(`({
          modalHidden: document.getElementById('focus-modal').hidden,
          bodyModalOpen: document.body.classList.contains('modal-open'),
          activeDataId: document.activeElement?.dataset?.id,
        })`);
        assert.equal(afterClose.modalHidden, true);
        assert.equal(afterClose.bodyModalOpen, false);
        assert.equal(afterClose.activeDataId, "peiligo");

        // 注入非法协议站点，验证拦截
        server.setSitesJsOverride(`${originalSitesJs}
window.PEILIGE_SITES.push(
  {
    id: "unsafe-js",
    name: "UnsafeJS",
    role: "测试项",
    kind: "测试",
    summary: "测试 javascript 协议拦截",
    detail: "不应写入 href",
    features: ["禁止非 https 协议"],
    url: "javascript:alert(1)",
    theme: "search",
    icon: "assets/sites/peiligo.svg"
  },
  {
    id: "unsafe-http",
    name: "UnsafeHTTP",
    role: "测试项",
    kind: "测试",
    summary: "测试 http 协议拦截",
    detail: "不应写入 href",
    features: ["仅放行 https 协议"],
    url: "http://example.com/test",
    theme: "courses",
    icon: "assets/sites/peilike.svg"
  }
);
`);
        await cdp.navigate(server.url);

        for (const id of ["unsafe-js", "unsafe-http"]) {
          await cdp.eval(`document.querySelector('#site-grid .app-card[data-id="${id}"]').click()`);
          const modalState = await cdp.eval(`(() => {
            const cta = document.getElementById('focus-cta');
            return {
              modalHidden: document.getElementById('focus-modal').hidden,
              hasHref: cta.hasAttribute('href'),
              href: cta.getAttribute('href'),
              ariaDisabled: cta.getAttribute('aria-disabled'),
              host: document.getElementById('focus-host').textContent,
            };
          })()`);
          assert.equal(modalState.modalHidden, false, `${id}: modal should open`);
          assert.equal(modalState.hasHref, false, `${id}: unsafe URL must not set href`);
          assert.equal(modalState.href, null, `${id}: href attribute must be null`);
          assert.equal(modalState.ariaDisabled, "true", `${id}: aria-disabled should be true`);
          assert.equal(modalState.host, "", `${id}: #focus-host must be empty`);
          await cdp.pressKey("Escape", "Escape", 27);
        }
      } finally {
        server.setSitesJsOverride(null);
        await cdp.setViewport(1280, 900, false, 1);
      }
    });

    await check("7. 视觉截图留存（桌面深色、桌面浅色、手机深色至 .artifacts/）", async () => {
      fs.mkdirSync(ARTIFACTS_DIR, { recursive: true });
      const shots = [
        {
          name: "final-desktop-dark.png",
          width: 1280,
          height: 900,
          mobile: false,
          scheme: "dark",
        },
        {
          name: "final-desktop-light.png",
          width: 1280,
          height: 900,
          mobile: false,
          scheme: "light",
        },
        {
          name: "final-mobile-dark.png",
          width: 390,
          height: 844,
          mobile: true,
          scheme: "dark",
        },
      ];

      await cdp.eval(`localStorage.clear()`);
      for (const shot of shots) {
        await cdp.setViewport(shot.width, shot.height, shot.mobile, 2);
        await cdp.setColorScheme(shot.scheme);
        await cdp.navigate(server.url);
        await cdp.eval(
          "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
        );
        const outPath = path.join(ARTIFACTS_DIR, shot.name);
        const buf = await cdp.saveScreenshot(outPath);
        assert.ok(buf.length > 1024, `${shot.name}: screenshot unexpectedly small (${buf.length} bytes)`);
        assert.deepEqual(
          buf.subarray(0, 8),
          Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
          `${shot.name}: invalid PNG header`
        );
      }
    });

    assert.equal(
      cdp.pageExceptions.length,
      0,
      `Uncaught page exceptions detected: ${cdp.pageExceptions.join("; ")}`
    );
    assert.equal(
      cdp.cspViolations.length,
      0,
      `CSP violations detected: ${cdp.cspViolations.join("; ")}`
    );

    console.log(`\nALL ${results.length} CHECKS PASSED (0 page exceptions, 0 CSP violations).`);
  } finally {
    cdp.close();
    await chrome.close();
    await server.close();
  }
}

run().catch((err) => {
  console.error("VERIFY FAILED:", err);
  process.exit(1);
});

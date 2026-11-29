import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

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

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url, "http://127.0.0.1");
    let relPath = decodeURIComponent(reqUrl.pathname);
    if (relPath === "/") relPath = "/index.html";

    if (relPath === "/js/sites.js" && sitesJsOverride !== null) {
      res.writeHead(200, { "Content-Type": MIME_TYPES[".js"] });
      res.end(sitesJsOverride);
      return;
    }

    const fullPath = path.resolve(ROOT_DIR, "." + relPath);
    if (!fullPath.startsWith(ROOT_DIR + path.sep) && fullPath !== ROOT_DIR) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    if (!fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const ext = path.extname(fullPath);
    res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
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
      }

      const eventListeners = this.listeners.get(msg.method);
      if (eventListeners) {
        for (const fn of [...eventListeners]) {
          fn(msg.params);
        }
      }
    });
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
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
      features: [{ name: "prefers-color-scheme", value: scheme }],
    });
    // Blink dispatches MediaQueryList "change" events during the next rendering frame.
    await this.eval(
      "new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))"
    );
  }

  async pressKey(key, code, keyCode) {
    await this.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
    });
    await this.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key,
      code,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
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

  close() {
    this.ws.close();
  }
}

async function getThemeVisualState(cdp) {
  return cdp.eval(`(() => {
    const visibleLogos = [...document.querySelectorAll('.brand-logo')]
      .filter((el) => getComputedStyle(el).display !== 'none')
      .map((el) => el.className);
    const visibleIcons = [...document.querySelectorAll('.theme-toggle__icon')]
      .filter((el) => getComputedStyle(el).display !== 'none')
      .map((el) => el.getAttribute('class'));
    const toggle = document.getElementById('theme-toggle');
    return {
      dataTheme: document.documentElement.getAttribute('data-theme'),
      storedTheme: localStorage.getItem('peilige-theme'),
      ariaLabel: toggle.getAttribute('aria-label'),
      title: toggle.getAttribute('title'),
      visibleLogos,
      visibleIcons,
    };
  })()`);
}

function assertThemeMode(state, mode, label) {
  assert.equal(
    state.visibleLogos.length,
    1,
    `${label}: expected strictly 1 visible .brand-logo, got ${JSON.stringify(state.visibleLogos)}`
  );
  assert.equal(
    state.visibleIcons.length,
    1,
    `${label}: expected strictly 1 visible .theme-toggle__icon, got ${JSON.stringify(state.visibleIcons)}`
  );

  if (mode === "light") {
    assert.ok(
      state.visibleLogos[0].includes("brand-logo--light"),
      `${label}: expected light logo, got ${state.visibleLogos[0]}`
    );
    assert.ok(
      state.visibleIcons[0].includes("theme-toggle__icon--moon"),
      `${label}: expected moon icon in light mode, got ${state.visibleIcons[0]}`
    );
    assert.equal(state.ariaLabel, "切换到深色模式", `${label}: aria-label mismatch`);
    assert.equal(state.title, "切换到深色模式", `${label}: title mismatch`);
  } else {
    assert.ok(
      state.visibleLogos[0].includes("brand-logo--dark"),
      `${label}: expected dark logo, got ${state.visibleLogos[0]}`
    );
    assert.ok(
      state.visibleIcons[0].includes("theme-toggle__icon--sun"),
      `${label}: expected sun icon in dark mode, got ${state.visibleIcons[0]}`
    );
    assert.equal(state.ariaLabel, "切换到浅色模式", `${label}: aria-label mismatch`);
    assert.equal(state.title, "切换到浅色模式", `${label}: title mismatch`);
  }
}

async function run() {
  const chromePath = findChromeBinary();
  const originalSitesJs = fs.readFileSync(path.join(ROOT_DIR, "js/sites.js"), "utf8");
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
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.setColorScheme("light");

    await check("1. 首屏加载：重要活动专区可见并渲染「开造」，常驻站群渲染 3 张卡片", async () => {
      await cdp.navigate(server.url);
      const state = await cdp.eval(`(() => {
        const eventsSection = document.getElementById('events-section');
        const eventNames = [...document.querySelectorAll('#event-list .event-card .event-card__name')]
          .map((el) => el.textContent);
        const siteNames = [...document.querySelectorAll('#site-grid .app-card .app-card__name')]
          .map((el) => el.textContent);
        const kbds = [...document.querySelectorAll('#site-grid .app-card .app-card__kbd')]
          .map((el) => el.textContent);
        return {
          eventsHidden: eventsSection.hidden,
          eventsDisplay: getComputedStyle(eventsSection).display,
          eventNames,
          siteNames,
          kbds,
          dataTheme: document.documentElement.getAttribute('data-theme'),
        };
      })()`);

      assert.equal(state.eventsHidden, false);
      assert.notEqual(state.eventsDisplay, "none");
      assert.deepEqual(state.eventNames, ["开造"]);
      assert.deepEqual(state.siteNames, ["Peiligo", "Peilike", "Peilixi"]);
      assert.deepEqual(state.kbds, ["1", "2", "3"]);
      assert.equal(state.dataTheme, null);
    });

    await check("2. 空活动配置：清空 PEILIGE_EVENTS 后 #events-section 隐藏不占版面", async () => {
      server.setSitesJsOverride(`${originalSitesJs}\nwindow.PEILIGE_EVENTS = [];\n`);
      await cdp.navigate(server.url);
      const state = await cdp.eval(`(() => {
        const eventsSection = document.getElementById('events-section');
        return {
          eventsHidden: eventsSection.hidden,
          eventsDisplay: getComputedStyle(eventsSection).display,
          eventCount: document.querySelectorAll('#event-list .event-card').length,
        };
      })()`);

      assert.equal(state.eventsHidden, true);
      assert.equal(state.eventsDisplay, "none");
      assert.equal(state.eventCount, 0);
      server.setSitesJsOverride(null);
    });

    await check("3. 浅色、深色及深色点击切换至浅色：Logo 与切换图标严格互斥仅各可见 1 个", async () => {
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
      assertThemeMode(persistedLightState, "light", "reloaded persisted light under dark OS");

      await cdp.eval(`document.getElementById('theme-toggle').click()`);
      const toggledDarkState = await getThemeVisualState(cdp);
      assert.equal(toggledDarkState.dataTheme, "dark");
      assert.equal(toggledDarkState.storedTheme, "dark");
      assertThemeMode(toggledDarkState, "dark", "light -> click toggle -> dark");

      await cdp.eval(`localStorage.clear()`);
      await cdp.setColorScheme("light");
    });

    await check("4. 聚焦详情弹窗：Peiligo 隐藏 meta、开造显示 meta，支持 Escape 关闭及数字键展开", async () => {
      await cdp.navigate(server.url);

      await cdp.eval(`document.querySelector('#site-grid .app-card[data-id="peiligo"]').click()`);
      const peiligoModal = await cdp.eval(`(() => {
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
          ctaText: document.getElementById('focus-cta-text').textContent,
          host: document.getElementById('focus-host').textContent,
          featuresCount: document.querySelectorAll('#focus-list li').length,
          activeId: document.activeElement?.id,
        };
      })()`);

      assert.equal(peiligoModal.modalHidden, false);
      assert.notEqual(peiligoModal.modalDisplay, "none");
      assert.equal(peiligoModal.bodyModalOpen, true);
      assert.equal(peiligoModal.theme, "search");
      assert.equal(peiligoModal.name, "Peiligo");
      assert.equal(peiligoModal.metaHidden, true);
      assert.equal(peiligoModal.metaDisplay, "none");
      assert.equal(peiligoModal.ctaHref, "https://go.peiligo.com/");
      assert.equal(peiligoModal.ctaText, "访问 Peiligo");
      assert.equal(peiligoModal.host, "go.peiligo.com");
      assert.equal(peiligoModal.featuresCount, 3);
      assert.equal(peiligoModal.activeId, "focus-close");

      await cdp.pressKey("Escape", "Escape", 27);
      const afterPeiligoClose = await cdp.eval(`({
        modalHidden: document.getElementById('focus-modal').hidden,
        bodyModalOpen: document.body.classList.contains('modal-open'),
        activeDataId: document.activeElement?.dataset?.id,
      })`);
      assert.equal(afterPeiligoClose.modalHidden, true);
      assert.equal(afterPeiligoClose.bodyModalOpen, false);
      assert.equal(afterPeiligoClose.activeDataId, "peiligo");

      await cdp.eval(`document.querySelector('#event-list .event-card[data-id="kaizao"]').click()`);
      const kaizaoModal = await cdp.eval(`(() => {
        const modal = document.getElementById('focus-modal');
        const meta = document.getElementById('focus-meta');
        const cta = document.getElementById('focus-cta');
        return {
          modalHidden: modal.hidden,
          theme: document.getElementById('focus-card').dataset.theme,
          name: document.getElementById('focus-name').textContent,
          metaHidden: meta.hidden,
          metaDisplay: getComputedStyle(meta).display,
          metaText: meta.textContent,
          ctaHref: cta.getAttribute('href'),
          ctaText: document.getElementById('focus-cta-text').textContent,
          host: document.getElementById('focus-host').textContent,
        };
      })()`);

      assert.equal(kaizaoModal.modalHidden, false);
      assert.equal(kaizaoModal.theme, "event");
      assert.equal(kaizaoModal.name, "开造");
      assert.equal(kaizaoModal.metaHidden, false);
      assert.notEqual(kaizaoModal.metaDisplay, "none");
      assert.ok(kaizaoModal.metaText.includes("11月21日"));
      assert.equal(
        kaizaoModal.ctaHref,
        "https://go.peiligo.com/events/peili-spark-tech/kaizao-ai-jam-20261121/"
      );
      assert.equal(kaizaoModal.ctaText, "查看活动详情");
      assert.equal(kaizaoModal.host, "go.peiligo.com");

      await cdp.pressKey("Escape", "Escape", 27);
      const afterKaizaoClose = await cdp.eval(`({
        modalHidden: document.getElementById('focus-modal').hidden,
        activeDataId: document.activeElement?.dataset?.id,
      })`);
      assert.equal(afterKaizaoClose.modalHidden, true);
      assert.equal(afterKaizaoClose.activeDataId, "kaizao");

      await cdp.pressKey("2", "Digit2", 50);
      const kbdModal = await cdp.eval(`({
        modalHidden: document.getElementById('focus-modal').hidden,
        name: document.getElementById('focus-name').textContent,
      })`);
      assert.equal(kbdModal.modalHidden, false);
      assert.equal(kbdModal.name, "Peilike");
      await cdp.pressKey("Escape", "Escape", 27);
    });

    await check("5. 非法协议 URL（javascript: / http:）拦截，不写入 #focus-cta href 且清空 #focus-host", async () => {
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
    icon: "search"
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
    icon: "courses"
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
            host: document.getElementById('focus-host').textContent,
          };
        })()`);
        assert.equal(modalState.modalHidden, false, `${id}: modal should open`);
        assert.equal(modalState.hasHref, false, `${id}: unsafe URL must not set href`);
        assert.equal(modalState.href, null, `${id}: href attribute must be null`);
        assert.equal(modalState.host, "", `${id}: #focus-host must be empty`);
        await cdp.pressKey("Escape", "Escape", 27);
      }

      server.setSitesJsOverride(null);
    });

    await check("6. 手机 390px 常驻站群正常双列排版：第 3 张卡片与首张等宽且位于第 2 行左侧", async () => {
      try {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 390,
          height: 844,
          deviceScaleFactor: 1,
          mobile: true,
        });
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
      } finally {
        await cdp.send("Emulation.setDeviceMetricsOverride", {
          width: 1280,
          height: 900,
          deviceScaleFactor: 1,
          mobile: false,
        });
      }
    });

    await check("7. 多活动固定尺寸与侧向预备卡片轮播：单活动默认态、3 活动交互及 2 活动无重复侧卡", async () => {
      const mockEvent2 = {
        id: "spring-club",
        badge: "校园活动",
        name: "春季社团招新",
        role: "全校社团百团大战",
        meta: "3月15日 10:00 · 学院中心广场 · 自由参与",
        summary: "数十个学生社团集中展示，现场体验并报名加入心仪社团",
        detail: "春季社团联合招新活动，覆盖科技、文艺、体育与志愿服务方向。",
        features: ["覆盖全校学生社团", "现场互动体验", "支持线上扫码登记"],
        url: "https://go.peiligo.com/events/spring-club/",
        ctaLabel: "查看招新详情",
        theme: "search",
        icon: "event",
      };
      const mockEvent3 = {
        id: "photo-exhibition",
        badge: "主题展览",
        name: "校园光影摄影展",
        role: "培黎校园年度影像征集与展出",
        meta: "4月10日–4月20日 · 图书馆一楼展厅 · 免费观展",
        summary: "精选师生校园摄影作品集中展出，记录四季校园瞬间",
        detail: "征集并展出来自全校师生的校园纪实、建筑与人文摄影作品。",
        features: ["开放师生投稿", "现场人气作品投票", "展期内免费开放"],
        url: "https://go.peiligo.com/events/photo-exhibition/",
        ctaLabel: "查看展览信息",
        theme: "courses",
        icon: "event",
      };

      const readCarouselState = () =>
        cdp.eval(`(() => {
          const carousel = document.getElementById('event-carousel');
          const list = document.getElementById('event-list');
          const nav = document.getElementById('event-nav');
          const counter = document.getElementById('event-counter');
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
          const dots = [...document.querySelectorAll('#event-dots .event-carousel__dot')].map((el) => ({
            active: el.classList.contains('is-active'),
            selected: el.getAttribute('aria-selected'),
            role: el.getAttribute('role'),
            ariaLabel: el.getAttribute('aria-label'),
          }));
          return {
            isCarousel: carousel.classList.contains('is-carousel'),
            navHidden: nav.hidden,
            navDisplay: getComputedStyle(nav).display,
            dotsHidden: dotsWrap.hidden,
            dotsDisplay: getComputedStyle(dotsWrap).display,
            counter: counter.textContent,
            scrollLeft: list.scrollLeft,
            viewportWidth: window.innerWidth,
            listRect: {
              left: listRect.left,
              right: listRect.right,
              centerX: (listRect.left + listRect.right) / 2,
            },
            cards,
            dots,
            modalHidden: document.getElementById('focus-modal').hidden,
            modalName: document.getElementById('focus-name').textContent,
          };
        })()`);

      try {
        // 生产 1 活动默认加载
        server.setSitesJsOverride(null);
        await cdp.navigate(server.url);
        const singleState = await readCarouselState();
        assert.equal(singleState.isCarousel, false);
        assert.equal(singleState.navHidden, true);
        assert.equal(singleState.navDisplay, "none");
        assert.equal(singleState.dotsHidden, true);
        assert.equal(singleState.dotsDisplay, "none");
        assert.equal(singleState.cards.length, 1);
        assert.equal(singleState.cards[0].pos, null);

        // 3 活动场景
        server.setSitesJsOverride(
          `${originalSitesJs}\nwindow.PEILIGE_EVENTS.push(${JSON.stringify(mockEvent2)}, ${JSON.stringify(mockEvent3)});\n`
        );
        await cdp.navigate(server.url);

        const initial3 = await readCarouselState();
        assert.equal(initial3.isCarousel, true);
        assert.equal(initial3.navHidden, false);
        assert.notEqual(initial3.navDisplay, "none");
        assert.equal(initial3.dotsHidden, false);
        assert.notEqual(initial3.dotsDisplay, "none");
        assert.equal(initial3.counter, "1 / 3");
        assert.equal(initial3.cards.length, 3);
        assert.equal(initial3.dots.length, 3);
        assert.equal(initial3.dots[0].active, true);
        assert.equal(initial3.dots[0].selected, "true");
        assert.equal(initial3.dots[1].selected, "false");
        assert.equal(initial3.dots[2].selected, "false");
        assert.equal(initial3.dots[0].role, "tab");
        assert.equal(initial3.dots[0].ariaLabel, "查看第 1 个活动：开造");

        const widths = new Set(initial3.cards.map((c) => c.offsetWidth));
        const heights = new Set(initial3.cards.map((c) => c.offsetHeight));
        assert.equal(widths.size, 1, `expected identical offsetWidth, got ${JSON.stringify([...widths])}`);
        assert.equal(heights.size, 1, `expected identical offsetHeight, got ${JSON.stringify([...heights])}`);
        assert.ok(initial3.cards[0].offsetWidth > 0 && initial3.cards[0].offsetHeight > 0);

        const activeCard = initial3.cards.find((c) => c.pos === "active");
        const prevCard = initial3.cards.find((c) => c.pos === "prev");
        const nextCard = initial3.cards.find((c) => c.pos === "next");
        assert.equal(activeCard?.id, "kaizao");
        assert.equal(prevCard?.id, "photo-exhibition");
        assert.equal(nextCard?.id, "spring-club");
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
          `prev card must partially peek on left inside container`
        );
        assert.ok(
          nextCard.centerX > activeCard.centerX + 100,
          `next centerX (${nextCard.centerX}) must be well right of active (${activeCard.centerX})`
        );
        assert.ok(
          nextCard.left < initial3.listRect.right - 8 &&
            nextCard.left < initial3.viewportWidth &&
            nextCard.left > activeCard.right - 1,
          `next card must partially peek on right inside container`
        );

        // 点击右侧预备卡：只切换到居中 active，不打开弹窗
        const nextClickX = (nextCard.left + initial3.listRect.right) / 2;
        const nextClickY = nextCard.centerY;
        await cdp.clickMouse(nextClickX, nextClickY);
        const afterNextClick = await readCarouselState();
        assert.equal(afterNextClick.modalHidden, true, "clicking next peek card must not open modal");
        assert.equal(afterNextClick.counter, "2 / 3");
        assert.equal(afterNextClick.scrollLeft, 0, "clicking peek card must not scroll #event-list");
        assert.equal(
          afterNextClick.cards.find((c) => c.id === "spring-club")?.pos,
          "active"
        );
        assert.equal(afterNextClick.dots[1].active, true);
        assert.equal(afterNextClick.dots[1].selected, "true");

        // 再点击当前居中 active 卡：打开弹窗并展示第 2 个活动名称，Escape 关闭
        await cdp.eval(`document.querySelector('#event-list .event-card[data-pos="active"]').click()`);
        const modalOpened = await readCarouselState();
        assert.equal(modalOpened.modalHidden, false);
        assert.equal(modalOpened.modalName, "春季社团招新");
        await cdp.pressKey("Escape", "Escape", 27);
        const modalClosed = await readCarouselState();
        assert.equal(modalClosed.modalHidden, true);

        // 点击 #event-prev 验证循环切换（2/3 -> 1/3 -> 3/3）
        await cdp.eval(`document.getElementById('event-prev').click()`);
        const afterPrev1 = await readCarouselState();
        assert.equal(afterPrev1.counter, "1 / 3");
        assert.equal(afterPrev1.cards.find((c) => c.pos === "active")?.id, "kaizao");

        await cdp.eval(`document.getElementById('event-prev').click()`);
        const afterPrev2 = await readCarouselState();
        assert.equal(afterPrev2.counter, "3 / 3");
        assert.equal(afterPrev2.cards.find((c) => c.pos === "active")?.id, "photo-exhibition");

        // 点击分页圆点直接跳转
        await cdp.eval(`document.querySelectorAll('#event-dots .event-carousel__dot')[1].click()`);
        const afterDot = await readCarouselState();
        assert.equal(afterDot.counter, "2 / 3");
        assert.equal(afterDot.cards.find((c) => c.pos === "active")?.id, "spring-club");

        // 焦点在 #events-section 内时方向键切换
        await cdp.eval(`document.querySelector('#event-list .event-card[data-pos="active"]').focus({ preventScroll: true })`);
        await cdp.pressKey("ArrowRight", "ArrowRight", 39);
        const afterArrowRight = await readCarouselState();
        assert.equal(afterArrowRight.counter, "3 / 3");
        assert.equal(afterArrowRight.scrollLeft, 0);
        await cdp.pressKey("ArrowLeft", "ArrowLeft", 37);
        const afterArrowLeft = await readCarouselState();
        assert.equal(afterArrowLeft.counter, "2 / 3");

        // 水平拖拽切页且拦截松手 click（不误开弹窗）
        const activeCenterX = initial3.listRect.centerX;
        const activeCenterY = activeCard.centerY;
        await cdp.dragMouse(activeCenterX + 40, activeCenterY, activeCenterX - 40, activeCenterY);
        const afterDrag = await readCarouselState();
        assert.equal(afterDrag.counter, "3 / 3");
        assert.equal(afterDrag.modalHidden, true, "horizontal drag release must not open modal");

        // 2 活动场景：不出现重复侧卡
        server.setSitesJsOverride(
          `${originalSitesJs}\nwindow.PEILIGE_EVENTS.push(${JSON.stringify(mockEvent2)});\n`
        );
        await cdp.navigate(server.url);

        const twoInitial = await readCarouselState();
        assert.equal(twoInitial.isCarousel, true);
        assert.equal(twoInitial.counter, "1 / 2");
        assert.equal(twoInitial.cards.filter((c) => c.pos === "active").length, 1);
        assert.equal(twoInitial.cards.filter((c) => c.pos === "next").length, 1);
        assert.equal(twoInitial.cards.filter((c) => c.pos === "prev").length, 0);

        await cdp.eval(`document.getElementById('event-next').click()`);
        const twoNext = await readCarouselState();
        assert.equal(twoNext.counter, "2 / 2");
        assert.equal(twoNext.cards.filter((c) => c.pos === "active").length, 1);
        assert.equal(twoNext.cards.filter((c) => c.pos === "prev").length, 1);
        assert.equal(twoNext.cards.filter((c) => c.pos === "next").length, 0);
      } finally {
        server.setSitesJsOverride(null);
      }
    });

    assert.equal(
      cdp.pageExceptions.length,
      0,
      `Uncaught page exceptions detected: ${cdp.pageExceptions.join("; ")}`
    );

    console.log(`\nALL ${results.length} CHECKS PASSED (0 page exceptions).`);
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

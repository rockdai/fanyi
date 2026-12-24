import { execFileSync } from "node:child_process";
import http from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type BrowserContext, type Page, type Worker } from "playwright-core";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PageStateResponse } from "../src/messages";
import { DEFAULT_SETTINGS } from "../src/settings";

// 后台 Service Worker 发出的请求默认不经过 Playwright 路由，开启实验开关后才能拦截 Google 接口
process.env.PW_EXPERIMENTAL_SERVICE_WORKER_NETWORK_EVENTS = "1";

const root = fileURLToPath(new URL("..", import.meta.url));
const TITLE = "Field notes";
const HEADING = "Reading in the wild";
const LEAD = "Language shapes how we see the world.";
const BODY = "A good translation should feel like it was always there.";
const INNER = "Inner paragraph inside a quote wrapper.";
const SIDEBAR = "Sidebar paragraph text.";
const FAR = "A paragraph far below the fold.";
const MASTHEAD = "Masthead text in the header.";
const FRESH_FIRST = "A paragraph added after the first run.";
const FRESH_SECOND = "Another paragraph added after the first run.";

const ARTICLE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${TITLE}</title></head>
<body style="margin: 0; padding: 24px; font: 16px/1.5 Georgia, serif">
<header><p id="masthead">${MASTHEAD}</p></header>
<nav><a id="navlink" href="#">Navigation link text.</a></nav>
<main>
  <h1 id="heading">${HEADING}</h1>
  <p id="lead">${LEAD}</p>
  <p id="body">${BODY}</p>
  <p id="hidden" hidden>Hidden paragraph must stay untouched.</p>
  <p id="invisible" style="visibility: hidden">Invisible paragraph must stay untouched.</p>
  <p id="transparent" style="opacity: 0">Transparent paragraph must stay untouched.</p>
  <p id="decorative" aria-hidden="true">Decorative paragraph must stay untouched.</p>
  <p id="editable" contenteditable="true">Editable paragraph must stay untouched.</p>
  <pre id="snippet">const answer = 42;</pre>
  <blockquote id="wrapper"><p id="inner">${INNER}</p></blockquote>
  <p id="crowded"><b>one</b> <b>two</b> <b>three</b> <b>four</b> <b>five</b> <b>six</b> <b>seven</b> <b>eight</b> <b>nine</b> <b>ten</b> <b>eleven</b> <b>twelve</b> <b>thirteen</b></p>
  <p id="symbols">••• — •••</p>
  <p id="short">A</p>
  <textarea id="field">Text inside a form field.</textarea>
  <button id="cta">Call to action</button>
  <div style="height: 2000px"></div>
  <p id="far">${FAR}</p>
</main>
<aside><p id="sidebar">${SIDEBAR}</p></aside>
<footer><p id="legal">Footer legal text.</p></footer>
</body></html>`;

const CHINESE = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>中文页面</title></head><body><p id="cn">这是一段已经是中文的正文。</p></body></html>`;
// 繁体正文：语言检测只会给出笼统的 zh，简繁之分只存在于页面声明里
const TRADITIONAL_LEAD = "閱讀不同語言的文章能夠幫助我們理解世界的另一面。";
const TRADITIONAL_BODY = "良好的翻譯應該保留原文的含義，同時讓讀者感覺不到轉換的痕跡，這需要譯者對兩種語言都有足夠的體會。";
const TRADITIONAL = `<!doctype html><html lang="zh-TW"><head><meta charset="utf-8"><title>繁體頁面</title></head><body><p id="tw-lead">${TRADITIONAL_LEAD}</p><p id="tw-body">${TRADITIONAL_BODY}</p></body></html>`;
// 页面声明的是英文，正文却是繁体中文：检测只会说 zh，简繁只能从正文的专用字看出来
const DECLARED_EN_TRADITIONAL = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mail</title></head><body><p id="tw-mail">${TRADITIONAL_LEAD}${TRADITIONAL_BODY}</p></body></html>`;
// 很长的中文配一整段英文：英文占比被稀释到 7% 左右，但它仍是三句完整正文
const LONG_CHINESE = "阅读不同语言的文章能够帮助我们理解世界的另一面。良好的翻译应该保留原文的含义，同时让读者感觉不到转换的痕迹，这需要译者对两种语言都有足够的体会。".repeat(20);
const LONG_ENGLISH = "Reading in another language can help us understand the world. A good translation preserves the meaning of the original text and makes difficult ideas easier to understand. Please read this message carefully and reply when you have finished reviewing the information.";
const FAINT_ENGLISH = "Please reply before Friday.";
// 常用字表收不全：这段繁体正文一个收录字都没有，脚本判不出来时不能当成简体
const UNLISTED_TRADITIONAL = "早餐吃雞蛋和麵包，午餐吃豬肉和米飯，晚餐喝魚湯。餐廳有咖啡、牛奶和紅茶，也有蘋果、香蕉和葡萄。廚房有冰箱、烤箱和微波爐。飯後用熱水清洗碗盤，保持廚房乾淨整潔。";
const UNLISTED_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Menu</title></head><body><p id="unlisted">${UNLISTED_TRADITIONAL}</p></body></html>`;
// 同一段英文配长短不同的中文：它该不该翻译只取决于它自己有多长
// 中文足够长时检测会把这段英文的占比截断为 0%，那时占比已经判不出它有多长
const SAME_ENGLISH = "Read this message carefully. Review the report and send your comments before Friday.";
const englishBeside = (chinese: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>报告</title></head><body><p id="beside-cn">${chinese}</p><p id="beside-en">${SAME_ENGLISH}</p></body></html>`;
// 同样的文字挤在一个段落里：段内检测同样只把英文报成 0%
const ONE_PARAGRAPH = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>报告</title></head><body><p id="one-para">${SAME_ENGLISH} ${LONG_CHINESE.repeat(2).slice(0, 3108)}</p></body></html>`;
// 47 字节英文：超过门槛，但 Chromium 对不足 50 字节的输入一律标记为不可靠
const SHORT_ENGLISH = "Please read the report and reply before Friday.";
const SHORT_ENGLISH_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>报告</title></head><body><p id="short-en">${SHORT_ENGLISH}</p><p id="short-cn">${LONG_CHINESE.repeat(2).slice(0, 3108)}</p></body></html>`;
const longPage = (english: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>长文</title></head><body><p id="long-cn">${LONG_CHINESE}</p><p id="long-en">${english}</p></body></html>`;
// 以中文为主但仍有整段英文：检测会同时报出两种语言，英文那段正是要翻译的
const MIXED_CHINESE = "这是一段中文说明，用来占据页面的大部分篇幅。";
const MIXED_CHINESE_MORE = "良好的翻译应该保留原文的含义，同时让读者感觉不到转换的痕迹，这需要译者对两种语言都有足够的体会。";
const MIXED_ENGLISH = "The report argues that automation will reshape entry level work across many industries, and that companies should invest in retraining long before the pressure becomes visible in hiring numbers.";
const MIXED = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>混合页面</title></head><body><p id="mixed-cn">${MIXED_CHINESE}</p><p id="mixed-cn2">${MIXED_CHINESE_MORE}</p><p id="mixed-en">${MIXED_ENGLISH}</p></body></html>`;
// 框架里的正文：同源、跨源（另一个主机名）和 srcdoc 三种形态
const FRAMED_TEXT = "Every translation is a small act of interpretation.";
const FRAME_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><p id="inner">${FRAMED_TEXT}</p></body></html>`;
const framesPage = (crossOrigin: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Frames</title></head><body><p id="lead">${LEAD}</p><p id="second">${BODY}</p><iframe id="same" src="/frame" style="width:600px;height:120px;border:0"></iframe><iframe id="cross" src="${crossOrigin}/frame" style="width:600px;height:120px;border:0"></iframe><iframe id="doc" srcdoc="<p id='inner'>${FRAMED_TEXT}</p>" style="width:600px;height:120px;border:0"></iframe></body></html>`;
// 中文界面里嵌一个英文正文的框架：顶层自己不需要翻译，整页却需要
const CHINESE_SHELL_FRAMED = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>收件箱</title></head><body><p id="shell">这是一封邮件的中文界面文字，用来占据顶层页面的正文。</p><iframe id="mail" src="/frame" style="width:700px;height:300px;border:0"></iframe></body></html>`;
// 英文顶层里嵌一个中文框架：换目标语言后这个框架也要重新评估
const CHINESE_FRAME = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"></head><body><p id="inner">这是一段已经是中文的正文，用来测试框架的语言判断。</p></body></html>`;
const ENGLISH_WITH_CHINESE_FRAME = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Mixed</title></head><body><p id="lead">${LEAD}</p><iframe id="cn" src="/cn-frame" style="width:700px;height:300px;border:0"></iframe></body></html>`;
// 可折叠的框架：折叠期间改目标语言，展开后要按新设置重译
const COLLAPSIBLE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Collapsible</title></head><body><p id="lead">${LEAD}</p><iframe id="box" src="/frame" style="width:700px;height:300px;border:0"></iframe></body></html>`;
// 1x1 框架里放定宽正文：框架本身看不见，不该触发翻译请求
const TINY_FRAMES = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Tiny</title></head><body><p id="lead">${LEAD}</p>${Array.from({ length: 5 }, (_, index) => `<iframe src="/wide?${index}" style="width:1px;height:1px;border:0"></iframe>`).join("")}</body></html>`;
const WIDE_IN_TINY = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><p id="inner" style="width:600px">Reading in another language can help us understand the world around us.</p></body></html>`;
// 邮箱一类 Web 应用把界面语言写在 <html lang> 上，正文却是另一种语言
const CHINESE_SHELL = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>收件箱</title></head><body><nav><a href="#">收件箱</a></nav><p id="mail-lead">${LEAD}</p><p id="mail-body">${BODY}</p><p id="mail-inner">${INNER}</p></body></html>`;

interface DomNode {
  nodeType: number;
  nodeValue: string;
  attributes?: string[];
  children?: DomNode[];
  shadowRoots?: DomNode[];
}

interface AiRequest {
  authorization: string;
  model: string;
  prompt: string;
}

let server: http.Server;
let origin: string;
// 第二个服务器只为提供另一个主机名，用来验证跨源框架
let otherServer: http.Server;
let otherOrigin: string;
let context: BrowserContext;
let worker: Worker;
let page: Page;
const googleRequests: string[][] = [];
const aiRequests: AiRequest[] = [];
let aiRejects = false;

function startServer(): Promise<void> {
  server = http.createServer((request, response) => {
    response.setHeader("access-control-allow-origin", "*");
    response.setHeader("access-control-allow-headers", "authorization, content-type");
    if (request.method === "OPTIONS") {
      response.end();
      return;
    }
    if (request.url === "/v1/chat/completions") {
      let body = "";
      request.on("data", (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on("end", () => {
        const { model, messages } = JSON.parse(body) as { model: string; messages: Array<{ content: string }> };
        const prompt = messages[1].content;
        aiRequests.push({ authorization: request.headers.authorization ?? "", model, prompt });
        response.setHeader("content-type", "application/json");
        if (aiRejects) {
          response.statusCode = 400;
          response.end(JSON.stringify({ error: { message: "invalid api key" } }));
          return;
        }
        const texts = prompt.slice(prompt.indexOf(": ") + 2).split("\n\n%%\n\n");
        response.end(JSON.stringify({ choices: [{ message: { content: texts.map((text) => `AI ${text}`).join("\n\n%%\n\n") } }] }));
      });
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    const pages: Record<string, string> = { "/zh": CHINESE, "/zh-shell": CHINESE_SHELL, "/zh-tw": TRADITIONAL, "/mixed": MIXED, "/en-tw": DECLARED_EN_TRADITIONAL, "/long-mixed": longPage(LONG_ENGLISH), "/long-faint": longPage(FAINT_ENGLISH), "/unlisted": UNLISTED_PAGE, "/beside-long": englishBeside(LONG_CHINESE), "/beside-short": englishBeside(LONG_CHINESE.slice(0, 111)), "/beside-huge": englishBeside(LONG_CHINESE.repeat(3).slice(0, 3096)), "/one-para": ONE_PARAGRAPH, "/short-en": SHORT_ENGLISH_PAGE, "/frame": FRAME_PAGE, "/frames": framesPage(otherOrigin), "/shell-frame": CHINESE_SHELL_FRAMED, "/cn-frame": CHINESE_FRAME, "/en-cn-frame": ENGLISH_WITH_CHINESE_FRAME, "/tiny-frames": TINY_FRAMES, "/collapsible": COLLAPSIBLE };
    if (request.url?.startsWith("/wide")) {
      response.end(WIDE_IN_TINY);
      return;
    }
    response.end(pages[request.url ?? ""] ?? ARTICLE);
  });
  otherServer = http.createServer((_request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    response.end(FRAME_PAGE);
  });
  return new Promise((resolve) => {
    otherServer.listen(0, "localhost", () => {
      const other = otherServer.address();
      if (!other || typeof other === "string") throw new Error("second server did not bind to a port");
      otherOrigin = `http://localhost:${other.port}`;
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("server did not bind to a port");
        origin = `http://127.0.0.1:${address.port}`;
        resolve();
      });
    });
  });
}

// 主框架排在第一位，其后依次是同源、跨源和 srcdoc 三个框架
function framedTranslations(target: Page): Promise<(string | null)[]> {
  return Promise.all(target.frames().slice(1).map((frame) => frame.evaluate(() => document.querySelector("#inner .fanyi-translation, #inner + .fanyi-translation")?.textContent ?? null).catch(() => null)));
}

// 快捷键和右键菜单都是后台向当前标签页发这条消息，测试从同一位置发起
function askActiveTab(type: "TOGGLE_PAGE" | "GET_PAGE_STATE"): Promise<PageStateResponse> {
  return worker.evaluate(async (type) => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error("no active tab");
    const state: PageStateResponse = await chrome.tabs.sendMessage(tab.id, { type });
    return state;
  }, type);
}

function badgeText(): Promise<string> {
  return worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return chrome.action.getBadgeText({ tabId: tab?.id });
  });
}

const translationOf = (id: string): Promise<string | null> => page.evaluate((id) => document.querySelector(`#${id} .fanyi-translation, #${id} + .fanyi-translation`)?.textContent ?? null, id);
const settled = (count: number): Promise<unknown> => page.waitForFunction((count) => document.querySelectorAll(".fanyi-translation").length === count && !document.querySelector(".fanyi-translation[data-loading]"), count, { timeout: 15000 });
const noticeText = (): Promise<string | null> => page.evaluate(() => document.querySelector(".fanyi-notice")?.textContent ?? null);

async function openPopup(): Promise<Page> {
  // 弹窗以后台标签页打开，这样它眼里的“当前标签页”仍是文章页
  const opened = context.waitForEvent("page");
  await worker.evaluate(() => chrome.tabs.create({ url: chrome.runtime.getURL("popup.html"), active: false }));
  const popup = await opened;
  // 开关从静态的未选中变成已选中，说明弹窗已拿到设置和页面状态
  await popup.waitForFunction(() => document.querySelector<HTMLInputElement>("#selection-enabled")?.checked, undefined, { polling: 100 });
  return popup;
}

async function openOptions(section: string): Promise<Page> {
  const options = await context.newPage();
  await options.goto(`chrome-extension://${new URL(worker.url()).host}/options.html#${section}`);
  await options.waitForFunction(() => document.querySelectorAll("#options-target-language option").length > 0);
  return options;
}

async function setOption(options: Page, selector: string, value: string): Promise<void> {
  const field = options.locator(selector);
  await field.fill(value);
  await field.blur();
}

const textOf = (node: DomNode): string => (node.nodeType === 3 ? node.nodeValue : (node.children ?? []).map(textOf).join(""));

function textWithin(node: DomNode, className: string): string | undefined {
  const attributes = node.attributes ?? [];
  const index = attributes.indexOf("class");
  if (index >= 0 && attributes[index + 1].split(" ").includes(className)) return textOf(node);
  for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
    const found = textWithin(child, className);
    if (found !== undefined) return found;
  }
  return undefined;
}

async function selectionCard(): Promise<string | undefined> {
  // 划词卡片在 closed shadow root 里，页面脚本看不到，只有 CDP 能穿透
  const cdp = await context.newCDPSession(page);
  try {
    const { root } = await cdp.send("DOM.getDocument", { depth: 0 });
    const { nodeId } = await cdp.send("DOM.querySelector", { nodeId: root.nodeId, selector: "[data-fanyi-root='selection']" });
    if (!nodeId) return undefined;
    const { node } = await cdp.send("DOM.describeNode", { nodeId, depth: -1, pierce: true });
    return textWithin(node, "result");
  } finally {
    await cdp.detach();
  }
}

async function selectByMouse(id: string): Promise<void> {
  // 先点一下空白处清掉上次的选区，否则在已选中的文字上按下拖动会变成拖拽文本
  await page.mouse.click(5, 5);
  const box = await page.locator(`#${id}`).boundingBox();
  if (!box) throw new Error(`missing #${id}`);
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + 1, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width - 1, y, { steps: 4 });
  await page.mouse.up();
}

beforeAll(async () => {
  execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: root, stdio: "ignore" });
  await startServer();
  const extension = join(root, "dist");
  // 品牌版 Chrome 已不再接受 --load-extension，扩展只能装进 Playwright 的 Chrome for Testing
  context = await chromium.launchPersistentContext("", { channel: "chromium", headless: true, ignoreDefaultArgs: ["--disable-extensions"], args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
  worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
  await context.route("https://translate.googleapis.com/**", async (route) => {
    const request = route.request();
    const texts = new URLSearchParams(request.postData() ?? "").getAll("q");
    googleRequests.push(texts);
    const query = new URL(request.url()).searchParams;
    const auto = query.get("sl") === "auto";
    // 默认目标简体中文时保持「译文」，其余目标带上语言代码，便于验证重译确实用了新设置
    const target = query.get("tl");
    const mark = (text: string): string => (target === "zh-CN" ? `译文 ${text}` : `${target} 译文 ${text}`);
    await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(texts.map((text) => (auto ? [mark(text), "en"] : mark(text)))) });
  });
  page = await context.newPage();
  await page.goto(`${origin}/article`);
}, 90000);

afterAll(async () => {
  await context?.close();
  server?.close();
  otherServer?.close();
});

describe("the built extension in Chrome", () => {
  it("translates what a reader can see, skips the rest, and restores the page when toggled off", async () => {
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await settled(6);
    for (const [id, text] of [["heading", HEADING], ["lead", LEAD], ["body", BODY], ["inner", INNER], ["sidebar", SIDEBAR], ["far", FAR]]) {
      expect(await translationOf(id)).toBe(`译文 ${text}`);
    }
    expect(await page.title()).toBe(`译文 ${TITLE} | ${TITLE}`);
    expect(await badgeText()).toBe("ON");
    expect(googleRequests.flat().sort()).toEqual([TITLE, HEADING, LEAD, BODY, INNER, SIDEBAR, FAR].sort());
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ active: true, translating: false, translatedCount: 6 });

    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: false, translatedCount: 0 });
    expect(await page.evaluate(() => document.querySelectorAll(".fanyi-translation, [data-fanyi-processed]").length)).toBe(0);
    expect(await page.title()).toBe(TITLE);
    expect(await badgeText()).toBe("");
  }, 30000);

  it("serves the next run from the background cache without asking the service again", async () => {
    const requestsBefore = googleRequests.length;
    await askActiveTab("TOGGLE_PAGE");
    await settled(6);
    expect(await translationOf("lead")).toBe(`译文 ${LEAD}`);
    expect(await page.title()).toBe(`译文 ${TITLE} | ${TITLE}`);
    expect(googleRequests.length).toBe(requestsBefore);
    await askActiveTab("TOGGLE_PAGE");
  }, 30000);

  it("saves the in-place style from options, applies it live in every frame and restores the originals", async () => {
    await askActiveTab("TOGGLE_PAGE");
    await settled(6);
    const options = await openOptions("appearance");
    await options.locator("label:has(input[value='in-place'])").click();
    await page.waitForFunction((text) => document.querySelector("#lead")?.textContent === text, `译文 ${LEAD}`);
    expect(await page.title()).toBe(`译文 ${TITLE}`);
    expect(await page.locator(".fanyi-translation").count()).toBe(0);
    await page.bringToFront();
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ active: true, translatedCount: 6 });

    await options.reload();
    await options.waitForFunction(() => document.querySelector<HTMLInputElement>("input[value='in-place']")?.checked);
    for (const key of ["fontScale", "translationFirst", "sentenceBreaks"]) {
      expect(await options.locator(`[data-setting='${key}']`).isDisabled()).toBe(true);
    }
    expect(await options.locator("[data-setting='loadingStyle']").isEnabled()).toBe(true);
    for (const width of [880, 1280]) {
      await options.setViewportSize({ width, height: 900 });
      const cards = await options.locator(".preview-card").evaluateAll((elements) => elements.map((element) => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, top: rect.top, right: rect.right, width: rect.width };
      }));
      expect(cards).toHaveLength(4);
      expect(cards.every((card) => card.width > 150 && card.right <= width)).toBe(true);
      expect(cards[0].top).toBe(cards[1].top);
      expect(cards[2].top).toBe(cards[3].top);
      expect(cards[2].top).toBeGreaterThan(cards[0].top);
    }

    const framed = await context.newPage();
    await framed.goto(`${origin}/frames`);
    await expect.poll(() => Promise.all(framed.frames().slice(1).map((frame) => frame.locator("#inner").textContent())), { timeout: 15000 }).toEqual(Array(3).fill(`译文 ${FRAMED_TEXT}`));
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: false });
    await expect.poll(() => Promise.all(framed.frames().slice(1).map((frame) => frame.locator("#inner").textContent()))).toEqual(Array(3).fill(FRAMED_TEXT));
    await expect.poll(() => page.locator("#lead").textContent()).toBe(LEAD);
    expect(await page.title()).toBe(TITLE);
    await framed.close();

    await options.locator("label:has(input[value='soft'])").click();
    await expect.poll(() => options.locator("[data-setting='fontScale']").isEnabled()).toBe(true);
    await options.close();
    await page.bringToFront();
  }, 30000);

  it("requests only the paragraphs that are new and keeps every translation on its own paragraph", async () => {
    // 新段落夹在已缓存的段落之间，同一批请求里既有命中也有未命中，回填时必须按原位置归位
    await page.evaluate(([first, second]) => {
      document.querySelector("#heading")?.insertAdjacentHTML("afterend", `<p id="fresh-first">${first}</p>`);
      document.querySelector("#body")?.insertAdjacentHTML("afterend", `<p id="fresh-second">${second}</p>`);
    }, [FRESH_FIRST, FRESH_SECOND]);
    const requestsBefore = googleRequests.length;
    await askActiveTab("TOGGLE_PAGE");
    await settled(8);
    expect(googleRequests.slice(requestsBefore).flat().sort()).toEqual([FRESH_FIRST, FRESH_SECOND].sort());
    for (const [id, text] of [["heading", HEADING], ["fresh-first", FRESH_FIRST], ["lead", LEAD], ["body", BODY], ["fresh-second", FRESH_SECOND], ["inner", INNER], ["sidebar", SIDEBAR], ["far", FAR]]) {
      expect(await translationOf(id)).toBe(`译文 ${text}`);
    }
    await askActiveTab("TOGGLE_PAGE");
    await page.evaluate(() => document.querySelectorAll("#fresh-first, #fresh-second").forEach((element) => element.remove()));
  }, 30000);

  it("refuses a page that is already in the target language", async () => {
    const requestsBefore = googleRequests.length;
    const chinese = await context.newPage();
    await chinese.goto(`${origin}/zh`);
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: false, translatedCount: 0 });
    await chinese.waitForFunction(() => document.querySelector(".fanyi-notice")?.textContent === "页面语言与目标语言相同，无需翻译");
    expect(await chinese.evaluate(() => document.querySelectorAll(".fanyi-translation").length)).toBe(0);
    expect(googleRequests.length).toBe(requestsBefore);
    // 点「翻译」即使本页不需要翻译也会打开本站开关，正文可能在框架里；这里先关掉再继续
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: false });
    await chinese.close();
    await page.bringToFront();
    await page.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);
  }, 30000);

  it("translates a page whose interface language is the target language but whose text is not", async () => {
    const mailbox = await context.newPage();
    await mailbox.goto(`${origin}/zh-shell`);
    await mailbox.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await mailbox.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 3, undefined, { timeout: 15000 });
    const translations = await mailbox.evaluate(() => ["mail-lead", "mail-body", "mail-inner"].map((id) => document.querySelector(`#${id} .fanyi-translation, #${id} + .fanyi-translation`)?.textContent ?? null));
    expect(translations).toEqual([`译文 ${LEAD}`, `译文 ${BODY}`, `译文 ${INNER}`]);
    expect(await mailbox.evaluate(() => Boolean(document.querySelector(".fanyi-notice")))).toBe(false);

    await askActiveTab("TOGGLE_PAGE");
    await mailbox.close();
    await page.bringToFront();
  }, 30000);

  it("keeps simplified and traditional Chinese apart although the detector only reports Chinese", async () => {
    const traditional = await context.newPage();
    await traditional.goto(`${origin}/zh-tw`);
    await traditional.bringToFront();
    // 检测只说“中文”，繁体正文翻成简体这件事仍然要做
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await traditional.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 2, undefined, { timeout: 15000 });
    expect(await traditional.evaluate(() => document.querySelector("#tw-lead .fanyi-translation, #tw-lead + .fanyi-translation")?.textContent ?? null)).toBe(`译文 ${TRADITIONAL_LEAD}`);
    await askActiveTab("TOGGLE_PAGE");
    await traditional.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);

    // 目标语言换成繁体后，同一页就该被判为无需翻译
    const options = await openOptions("general");
    await options.selectOption("#options-target-language", "zh-TW");
    await traditional.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: false, translatedCount: 0 });
    await traditional.waitForFunction(() => document.querySelector(".fanyi-notice")?.textContent === "页面语言与目标语言相同，无需翻译");
    expect(await traditional.evaluate(() => document.querySelectorAll(".fanyi-translation").length)).toBe(0);
    // 本页不需要翻译也会打开本站开关，关掉再收尾
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: false });

    await options.bringToFront();
    await options.selectOption("#options-target-language", "zh-CN");
    await options.close();
    await traditional.close();
    await page.bringToFront();
  }, 30000);

  it("translates a page that is mostly in the target language but still carries a foreign paragraph", async () => {
    const mixed = await context.newPage();
    await mixed.goto(`${origin}/mixed`);
    await mixed.bringToFront();
    // 检测把中文排在第一位，但英文那段仍然要翻译，已是中文的段落不重复展示
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await mixed.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    expect(await mixed.evaluate(() => document.querySelector("#mixed-en .fanyi-translation, #mixed-en + .fanyi-translation")?.textContent ?? null)).toBe(`译文 ${MIXED_ENGLISH}`);
    expect(await mixed.evaluate(() => document.querySelector("#mixed-cn .fanyi-translation, #mixed-cn + .fanyi-translation")?.textContent ?? null)).toBeNull();
    expect(await mixed.evaluate(() => Boolean(document.querySelector(".fanyi-notice")))).toBe(false);
    await askActiveTab("TOGGLE_PAGE");
    await mixed.close();
    await page.bringToFront();
  }, 30000);

  it("translates traditional text even when the page declares another language", async () => {
    const mail = await context.newPage();
    await mail.goto(`${origin}/en-tw`);
    await mail.bringToFront();
    // 检测只说 zh，声明又是 en，简繁只能从正文的专用字判断
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await mail.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    expect(await mail.evaluate(() => document.querySelector("#tw-mail .fanyi-translation, #tw-mail + .fanyi-translation")?.textContent ?? null)).toBe(`译文 ${TRADITIONAL_LEAD}${TRADITIONAL_BODY}`);
    await askActiveTab("TOGGLE_PAGE");
    await mail.close();
    await page.bringToFront();
  }, 30000);

  it("tells a whole foreign paragraph from a few foreign words however long the rest of the page is", async () => {
    // 英文整段只占约 7%，但它是三句完整正文，仍然要翻译
    const mixed = await context.newPage();
    await mixed.goto(`${origin}/long-mixed`);
    await mixed.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await mixed.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    expect(await mixed.evaluate(() => document.querySelector("#long-en .fanyi-translation, #long-en + .fanyi-translation")?.textContent ?? null)).toBe(`译文 ${LONG_ENGLISH}`);
    await askActiveTab("TOGGLE_PAGE");
    await mixed.close();

    // 同一篇中文只带一句英文时仍算零星外语，不该整页重译
    const faint = await context.newPage();
    await faint.goto(`${origin}/long-faint`);
    await faint.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: false, translatedCount: 0 });
    await faint.waitForFunction(() => document.querySelector(".fanyi-notice")?.textContent === "页面语言与目标语言相同，无需翻译");
    expect(await faint.evaluate(() => document.querySelectorAll(".fanyi-translation").length)).toBe(0);
    // 本页不需要翻译也会打开本站开关，关掉再收尾
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: false });
    await faint.close();
    await page.bringToFront();
  }, 30000);

  it("translates traditional text whose characters the script table does not list", async () => {
    const menu = await context.newPage();
    await menu.goto(`${origin}/unlisted`);
    await menu.bringToFront();
    // 判不出简繁就是未知，不能当成已经是简体而拒译
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await menu.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    expect(await menu.evaluate(() => document.querySelector("#unlisted .fanyi-translation, #unlisted + .fanyi-translation")?.textContent ?? null)).toBe(`译文 ${UNLISTED_TRADITIONAL}`);
    await askActiveTab("TOGGLE_PAGE");
    await menu.close();
    await page.bringToFront();
  }, 30000);

  it("decides on the same english paragraph the same way however much chinese sits next to it", async () => {
    // 中文最长的那一页里英文占比被截断为 0%，仍要按这段英文自己的长度决定
    for (const path of ["/beside-short", "/beside-long", "/beside-huge"]) {
      const beside = await context.newPage();
      await beside.goto(`${origin}${path}`);
      await beside.bringToFront();
      expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
      await beside.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
      expect(await beside.evaluate(() => document.querySelector("#beside-en .fanyi-translation, #beside-en + .fanyi-translation")?.textContent ?? null)).toBe(`译文 ${SAME_ENGLISH}`);
      await askActiveTab("TOGGLE_PAGE");
      await beside.close();
    }
    await page.bringToFront();
  }, 30000);

  it("still translates when the foreign text shares a paragraph or is only just long enough", async () => {
    // 英文和中文挤在同一段里，段内检测把英文报成 0%，不能因此认定整段已是中文
    const single = await context.newPage();
    await single.goto(`${origin}/one-para`);
    await single.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await single.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    expect(await single.evaluate(() => document.querySelector("#one-para .fanyi-translation, #one-para + .fanyi-translation")?.textContent ?? "")).toContain("译文");
    await askActiveTab("TOGGLE_PAGE");
    await single.close();

    // 47 字节的英文段落刚过门槛，检测却因为不足 50 字节被标为不可靠
    const short = await context.newPage();
    await short.goto(`${origin}/short-en`);
    await short.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await short.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    expect(await short.evaluate(() => document.querySelector("#short-en .fanyi-translation, #short-en + .fanyi-translation")?.textContent ?? null)).toBe(`译文 ${SHORT_ENGLISH}`);
    await askActiveTab("TOGGLE_PAGE");
    await short.close();
    await page.bringToFront();
  }, 30000);

  it("translates the text inside frames and lets the page's site rules reach them", async () => {
    const framed = await context.newPage();
    await framed.goto(`${origin}/frames`);
    await framed.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await framed.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 2, undefined, { timeout: 15000 });
    // 顶层页面有两段、每个框架各一段：页面状态必须来自顶层框架，而不是先应答的那个框架
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ active: true, translatedCount: 2 });
    // 同源、跨源和 srcdoc 三个框架的正文都要翻译
    await expect.poll(() => framedTranslations(framed), { timeout: 15000 }).toEqual([`译文 ${FRAMED_TEXT}`, `译文 ${FRAMED_TEXT}`, `译文 ${FRAMED_TEXT}`]);

    // 排除的是顶层页面的站点，另一个主机上的框架也要跟着恢复原文
    const options = await openOptions("sites");
    await setOption(options, "#excluded-sites", "127.0.0.1");
    await framed.bringToFront();
    await expect.poll(() => framedTranslations(framed)).toEqual([null, null, null]);
    expect(await framed.evaluate(() => document.querySelectorAll(".fanyi-translation").length)).toBe(0);

    await options.bringToFront();
    await setOption(options, "#excluded-sites", "");
    await options.close();
    await framed.bringToFront();
    await expect.poll(async () => (await askActiveTab("GET_PAGE_STATE")).supported).toBe(true);
    await expect.poll(async () => (await askActiveTab("TOGGLE_PAGE")).enabled).toBe(false);
    await expect.poll(() => framedTranslations(framed)).toEqual([null, null, null]);
    await framed.close();
    await page.bringToFront();
  }, 30000);

  it("starts frame translation from the popup although the top document needs none", async () => {
    const mailbox = await context.newPage();
    await mailbox.goto(`${origin}/shell-frame`);
    await mailbox.bringToFront();
    const popup = await openPopup();
    expect(await popup.textContent("#translate-page")).toBe("翻译");
    await popup.click("#translate-page");
    // 顶层是中文界面，自己不需要翻译，但邮件正文在框架里
    await expect.poll(() => framedTranslations(mailbox), { timeout: 15000 }).toEqual([`译文 ${FRAMED_TEXT}`]);
    await expect.poll(() => popup.textContent("#translate-page")).toBe("显示原文");
    expect(await mailbox.evaluate(() => document.querySelectorAll(".fanyi-translation").length)).toBe(0);
    // 顶层不需要翻译时不能替整页下结论
    expect(await mailbox.evaluate(() => Boolean(document.querySelector(".fanyi-notice")))).toBe(false);

    await popup.click("#translate-page");
    await expect.poll(() => framedTranslations(mailbox)).toEqual([null]);
    await popup.close();
    await mailbox.close();
    await page.bringToFront();
  }, 30000);

  it("re-evaluates a frame that needed no translation when the popup picks another target language", async () => {
    const mixed = await context.newPage();
    await mixed.goto(`${origin}/en-cn-frame`);
    await mixed.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await mixed.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    // 框架已经是简体中文，先按目标语言跳过
    expect(await framedTranslations(mixed)).toEqual([null]);

    const popup = await openPopup();
    await popup.selectOption("#target-language", "en");
    // 换成英语后这个框架不用刷新就该翻译
    await expect.poll(() => framedTranslations(mixed), { timeout: 15000 }).toEqual(["en 译文 这是一段已经是中文的正文，用来测试框架的语言判断。"]);

    await popup.selectOption("#target-language", "zh-CN");
    await popup.click("#translate-page");
    await expect.poll(() => popup.textContent("#translate-page")).toBe("翻译");
    await popup.close();
    await mixed.close();
    await page.bringToFront();
  }, 30000);

  it("leaves frames too small to read out of the first requests", async () => {
    const requestsBefore = googleRequests.length;
    const tiny = await context.newPage();
    await tiny.goto(`${origin}/tiny-frames`);
    await tiny.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await tiny.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    await tiny.waitForTimeout(1500);
    // 五个 1x1 框架里的正文虽然定宽 600px，但框架本身不可阅读
    expect(await framedTranslations(tiny)).toEqual([null, null, null, null, null]);
    expect(googleRequests.length - requestsBefore).toBeLessThanOrEqual(2);
    await askActiveTab("TOGGLE_PAGE");
    await tiny.close();
    await page.bringToFront();
  }, 30000);

  it("re-translates a frame that was collapsed while the target language changed", async () => {
    const collapsible = await context.newPage();
    await collapsible.goto(`${origin}/collapsible`);
    await collapsible.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ active: true, supported: true });
    await expect.poll(() => framedTranslations(collapsible), { timeout: 15000 }).toEqual([`译文 ${FRAMED_TEXT}`]);

    // 折叠成 1x1 后改目标语言，再展开回原尺寸
    await collapsible.evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>("#box");
      if (frame) frame.style.cssText = "width:1px;height:1px;border:0";
    });
    const popup = await openPopup();
    await popup.selectOption("#target-language", "ja");
    await collapsible.bringToFront();
    await collapsible.evaluate(() => {
      const frame = document.querySelector<HTMLIFrameElement>("#box");
      if (frame) frame.style.cssText = "width:700px;height:300px;border:0";
    });
    // 展开后必须按新的目标语言重译，而不是留着旧译文
    await expect.poll(() => framedTranslations(collapsible), { timeout: 15000 }).toEqual([`ja 译文 ${FRAMED_TEXT}`]);

    await popup.selectOption("#target-language", "zh-CN");
    await popup.click("#translate-page");
    await expect.poll(() => popup.textContent("#translate-page")).toBe("翻译");
    await popup.close();
    await collapsible.close();
    await page.bringToFront();
  }, 30000);

  it("drives page translation from the popup and lets it switch selection translation off and on", async () => {
    const popup = await openPopup();
    expect(await popup.textContent("#translate-page")).toBe("翻译");
    expect(await popup.isEnabled("#translate-page")).toBe(true);
    await popup.click("#translate-page");
    await settled(6);
    // 弹窗保持打开也能看到翻译完成，按钮就地变成关闭入口
    await expect.poll(() => popup.textContent("#translate-page")).toBe("显示原文");
    expect(await popup.getAttribute("#translate-page", "aria-pressed")).toBe("true");
    expect(await popup.isEnabled("#translate-page")).toBe(true);
    expect(await badgeText()).toBe("ON");
    await popup.click("#translate-page");
    await page.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);
    await expect.poll(() => popup.textContent("#translate-page")).toBe("翻译");
    expect(await badgeText()).toBe("");

    // 从快捷键入口开关时弹窗同样跟着变
    await askActiveTab("TOGGLE_PAGE");
    await expect.poll(() => popup.textContent("#translate-page")).toBe("显示原文");
    await askActiveTab("TOGGLE_PAGE");
    await expect.poll(() => popup.textContent("#translate-page")).toBe("翻译");

    await popup.click("label.selection-row");
    expect(await popup.isChecked("#selection-enabled")).toBe(false);
    await selectByMouse("masthead");
    await page.waitForTimeout(800);
    expect(await selectionCard()).toBeUndefined();

    await popup.click("label.selection-row");
    expect(await popup.isChecked("#selection-enabled")).toBe(true);
    // 页眉不参与网页翻译，划词请求不会命中后台缓存
    await selectByMouse("masthead");
    await expect.poll(selectionCard, { timeout: 10000 }).toBe(`译文 ${MASTHEAD}`);
    expect(googleRequests.at(-1)).toEqual([MASTHEAD]);
    await page.mouse.click(5, 5);
    await expect.poll(selectionCard).toBeUndefined();
    await popup.close();
  }, 30000);

  it("keeps the popup and all tabs of the same host in sync", async () => {
    const popup = await openPopup();
    expect(await popup.inputValue("#provider")).toBe("google");
    expect(await popup.textContent("#site-host")).toBe(new URL(origin).host);
    await popup.click("#translate-page");
    await settled(6);
    await expect.poll(() => popup.textContent("#translate-page")).toBe("显示原文");

    // 同一网站的新页面也应自动翻译
    const second = await context.newPage();
    await second.goto(`${origin}/article`);
    await second.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 6 && !document.querySelector(".fanyi-translation[data-loading]"), undefined, { timeout: 15000 });
    expect(await second.evaluate(() => document.querySelector("#lead .fanyi-translation, #lead + .fanyi-translation")?.textContent ?? null)).toBe(`译文 ${LEAD}`);

    // 在一个标签页关闭时，同一网站的其他标签页恢复原文
    await second.bringToFront();
    await askActiveTab("TOGGLE_PAGE");
    await second.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);
    await second.close();
    await page.bringToFront();
    await page.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);
    await expect.poll(() => popup.textContent("#translate-page")).toBe("翻译");
    await popup.close();
  }, 30000);

  it("manages independent hosts live without changing the selection switch or other tabs", async () => {
    const host = new URL(origin).host;
    const otherHost = new URL(otherOrigin).host;
    const options = await openOptions("sites");
    const hosts = () => options.locator("#translated-sites strong").allTextContents();
    await options.locator("#no-translated-sites").waitFor();
    const other = await context.newPage();
    await other.goto(`${otherOrigin}/frame`);
    await other.bringToFront();
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ host: otherHost, enabled: false });

    await page.bringToFront();
    const popup = await openPopup();
    await popup.click("#translate-page");
    await settled(6);
    await expect.poll(hosts).toEqual([host]);
    await other.bringToFront();
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ enabled: false, active: false, translatedCount: 0 });
    await other.reload();
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ enabled: false, active: false });
    const otherPopup = await openPopup();
    expect(await otherPopup.textContent("#site-host")).toBe(otherHost);
    expect(await otherPopup.getAttribute("#translate-page", "aria-pressed")).toBe("false");
    await otherPopup.close();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: true, active: true });
    await other.waitForSelector(".fanyi-translation:not([data-loading])");
    await expect.poll(hosts).toEqual([host, otherHost].sort());

    await options.bringToFront();
    await options.reload();
    await expect.poll(hosts).toEqual([host, otherHost].sort());
    await options.getByRole("button", { name: `关闭 ${host} 的网页翻译` }).click();
    await expect.poll(hosts).toEqual([otherHost]);
    await expect.poll(() => popup.getAttribute("#translate-page", "aria-pressed")).toBe("false");
    expect(await popup.isChecked("#selection-enabled")).toBe(true);
    expect(await page.title()).toBe(TITLE);
    expect(await page.locator(".fanyi-translation").count()).toBe(0);
    expect(await other.locator(".fanyi-translation").textContent()).toBe(`译文 ${FRAMED_TEXT}`);
    await popup.close();

    await page.bringToFront();
    await page.reload();
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ enabled: false, active: false });
    await other.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: false, active: false });
    await expect.poll(hosts).toEqual([]);
    expect(await options.locator("#no-translated-sites").isVisible()).toBe(true);
    await other.close();
    await options.close();
    await page.bringToFront();
  }, 30000);

  it("keeps subdomains and ports separate and never lets an enabled frame host turn on its parent", async () => {
    const article = await context.newPage();
    await article.route("**/*", (route) => {
      const url = new URL(route.request().url());
      const body = url.pathname === "/embed" ? '<iframe src="https://reader.test/story" width="600" height="200"></iframe>' : FRAME_PAGE;
      return route.fulfill({ contentType: "text/html; charset=utf-8", body });
    });
    await article.goto("https://reader.test/story");
    await article.bringToFront();
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ host: "reader.test", enabled: true, active: true });
    await article.waitForSelector(".fanyi-translation:not([data-loading])");
    for (const url of ["https://news.reader.test/embed", "https://reader.test:8443/story"]) {
      await article.goto(url);
      expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ host: new URL(url).host, enabled: false, active: false });
      expect(await article.locator(".fanyi-translation").count()).toBe(0);
      if (url.endsWith("/embed")) {
        await article.frameLocator("iframe").locator("#inner").waitFor();
        expect(await framedTranslations(article)).toEqual([null]);
      }
    }
    await article.goto("https://reader.test/next?story=1");
    await article.waitForSelector(".fanyi-translation:not([data-loading])");
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ enabled: true, active: true });
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: false });
    await article.close();
    await page.bringToFront();
  }, 30000);

  it("turns the site switch off from a supported page that needs no translation", async () => {
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: true, active: true });
    await settled(6);
    const chinese = await context.newPage();
    await chinese.goto(`${origin}/zh`);
    await chinese.waitForFunction(() => document.querySelector(".fanyi-notice")?.textContent === "页面语言与目标语言相同，无需翻译");
    await chinese.bringToFront();

    // 这一页因为语言相同没有译文，但本站开关是开的，弹窗照样给出关闭入口
    const popup = await openPopup();
    expect(await popup.textContent("#translate-page")).toBe("显示原文");
    await popup.click("#translate-page");
    await expect.poll(() => popup.textContent("#translate-page")).toBe("翻译");
    expect(await popup.getAttribute("#translate-page", "aria-pressed")).toBe("false");
    await popup.close();
    await chinese.close();
    await page.bringToFront();
    await page.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);

    // 关掉之后新打开的英文页不再自动翻译
    const fresh = await context.newPage();
    await fresh.goto(`${origin}/article`);
    await fresh.waitForTimeout(1000);
    expect(await fresh.evaluate(() => document.querySelectorAll(".fanyi-translation").length)).toBe(0);
    await fresh.close();
    await page.bringToFront();
  }, 30000);

  it("translates a page that needed no translation once the popup picks another target language", async () => {
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: true, active: true });
    await settled(6);
    const chinese = await context.newPage();
    await chinese.goto(`${origin}/zh`);
    await chinese.waitForFunction(() => document.querySelector(".fanyi-notice")?.textContent === "页面语言与目标语言相同，无需翻译");
    await chinese.bringToFront();
    const popup = await openPopup();

    // 本站开关开着，换一种目标语言后这一页不用刷新就该有译文
    await popup.selectOption("#target-language", "en");
    await chinese.waitForFunction(() => document.querySelectorAll(".fanyi-translation:not([data-loading])").length === 1, undefined, { timeout: 15000 });
    expect(await chinese.evaluate(() => document.querySelector("#cn .fanyi-translation, #cn + .fanyi-translation")?.textContent ?? null)).toBe("en 译文 这是一段已经是中文的正文。");

    await popup.selectOption("#target-language", "zh-CN");
    await chinese.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);
    await popup.click("#translate-page");
    await expect.poll(() => popup.textContent("#translate-page")).toBe("翻译");
    await popup.close();
    await chinese.close();
    await page.bringToFront();
    await page.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);
  }, 30000);

  it("stays off after being turned off even when translate-to-bottom is on", async () => {
    const options = await openOptions("general");
    await options.click("label.switch-row:has(input[data-setting='translateFullPage'])");
    await expect.poll(() => options.isChecked("input[data-setting='translateFullPage']")).toBe(true);
    await page.bringToFront();

    await askActiveTab("TOGGLE_PAGE");
    await settled(6);
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: false, active: false });

    // 明确关掉后，“立即翻译到页面底部”不再把新打开的网页重新打开翻译
    const fresh = await context.newPage();
    await fresh.goto(`${origin}/article`);
    await fresh.waitForTimeout(1000);
    expect(await fresh.evaluate(() => document.querySelectorAll(".fanyi-translation").length)).toBe(0);
    await fresh.close();

    await options.bringToFront();
    await options.click("label.switch-row:has(input[data-setting='translateFullPage'])");
    await expect.poll(() => options.isChecked("input[data-setting='translateFullPage']")).toBe(false);
    await options.close();
    await page.bringToFront();
  }, 30000);

  it("applies options live: a small eager budget defers paragraphs below the fold and excluding the site turns translation off", async () => {
    const options = await openOptions("general");
    await setOption(options, "input[data-setting='eagerCharacters']", "60");
    await page.bringToFront();
    await askActiveTab("TOGGLE_PAGE");
    await settled(4);
    expect(await translationOf("far")).toBeNull();
    expect(await translationOf("sidebar")).toBeNull();
    await page.locator("#far").scrollIntoViewIfNeeded();
    await settled(6);
    expect(await translationOf("far")).toBe(`译文 ${FAR}`);

    await options.bringToFront();
    await options.click("nav button[data-section='sites']");
    await setOption(options, "#excluded-sites", "127.0.0.1");
    await page.bringToFront();
    await page.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);
    expect(await askActiveTab("GET_PAGE_STATE")).toMatchObject({ enabled: false, active: false, supported: false });
    expect(await askActiveTab("TOGGLE_PAGE")).toMatchObject({ enabled: false, active: false, supported: false });
    expect(await badgeText()).toBe("");
    await expect.poll(() => options.locator("#translated-sites .local-badge").textContent()).toBe("已排除，暂停翻译");

    await options.bringToFront();
    await setOption(options, "#excluded-sites", "");
    await options.click("nav button[data-section='general']");
    await setOption(options, "input[data-setting='eagerCharacters']", "4999");
    await page.bringToFront();
    await expect.poll(async () => (await askActiveTab("GET_PAGE_STATE")).supported).toBe(true);
    await options.close();
    // 站点重新可用后本页跟着开关继续翻译，用例收尾时把开关关掉
    await expect.poll(async () => (await askActiveTab("TOGGLE_PAGE")).enabled).toBe(false);
    await page.waitForFunction(() => document.querySelectorAll(".fanyi-translation").length === 0);
  }, 30000);

  it("uses a self-hosted AI service configured on the options page and recovers from a rejected request through the retry link", async () => {
    const options = await openOptions("service");
    await options.click("label.option:has(input[value='openai'])");
    await setOption(options, "#api-base-url", `${origin}/v1`);
    await setOption(options, "#api-key", "local-test-key");
    await setOption(options, "#api-model", "test-model");
    await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("apiModel")).apiModel)).toBe("test-model");
    await options.close();

    aiRejects = true;
    await page.bringToFront();
    await askActiveTab("TOGGLE_PAGE");
    await page.waitForFunction(() => document.querySelectorAll(".fanyi-translation[data-error]").length === 6 && !document.querySelector(".fanyi-translation[data-loading]"), undefined, { timeout: 15000 });
    expect(await translationOf("lead")).toBe("翻译失败：invalid api key 重试");
    await expect.poll(noticeText).toBe("6 个段落翻译失败：invalid api key");
    expect(aiRequests.at(-1)).toMatchObject({ authorization: "Bearer local-test-key", model: "test-model" });
    expect(aiRequests.some(({ prompt }) => prompt.includes(LEAD))).toBe(true);

    aiRejects = false;
    const requestsBefore = aiRequests.length;
    await page.click("#lead .fanyi-retry, #lead + .fanyi-translation .fanyi-retry");
    await expect.poll(() => translationOf("lead"), { timeout: 10000 }).toBe(`AI ${LEAD}`);
    expect(await translationOf("body")).toBe("翻译失败：invalid api key 重试");
    expect(aiRequests.length).toBe(requestsBefore + 1);
    expect(aiRequests.at(-1)?.prompt).toBe(`Translate to Simplified Chinese: ${LEAD}`);
    await askActiveTab("TOGGLE_PAGE");
  }, 30000);
});

describe("options editing while a save completes", () => {
  let options: Page;

  beforeEach(async () => {
    await worker.evaluate(async (settings) => {
      await chrome.storage.local.clear();
      await chrome.storage.local.set(settings);
    }, { ...DEFAULT_SETTINGS, provider: "openai", apiModel: "saved-model", excludedSites: ["saved.example"] });
    options = await openOptions("general");
    await options.waitForFunction(() => document.querySelector<HTMLInputElement>("#api-model")?.value === "saved-model");
  });

  afterEach(async () => {
    await options?.close();
  });

  async function holdNextSettingsRead(): Promise<void> {
    await options.evaluate(() => {
      const storage = chrome.storage.local;
      const get = storage.get.bind(storage);
      document.querySelector("#save-state")?.classList.remove("visible");
      Object.defineProperty(storage, "get", {
        configurable: true,
        value: async (keys: null) => {
          Object.defineProperty(storage, "get", { configurable: true, value: get });
          const saved = await get(keys);
          await new Promise<void>((resolve) => {
            document.addEventListener("release-settings-read", () => resolve(), { once: true });
            document.documentElement.dataset.settingsReadPending = "true";
          });
          return saved;
        },
      });
    });
  }

  async function saveAndHold(selector: string, value: string): Promise<void> {
    await holdNextSettingsRead();
    await setOption(options, selector, value);
    await options.waitForFunction(() => document.documentElement.dataset.settingsReadPending === "true");
  }

  async function releaseSave(): Promise<void> {
    await options.evaluate(() => {
      document.querySelector("#save-state")?.classList.remove("visible");
      document.dispatchEvent(new Event("release-settings-read"));
    });
    await options.waitForFunction(() => document.querySelector("#save-state")?.classList.contains("visible"));
  }

  it.each([
    { section: "service", selector: "#api-model", key: "apiModel", draft: "  edited-model  ", saved: "edited-model" },
    { section: "service", selector: "#api-base-url", key: "apiBaseUrl", draft: "https://edited.example/v1", saved: "https://edited.example/v1" },
    { section: "service", selector: "#api-key", key: "apiKey", draft: "local-test-key", saved: "local-test-key" },
    { section: "service", selector: "#extra-body", key: "extraBody", draft: "  {\n  \"max_tokens\": 256\n}  ", saved: "{\n  \"max_tokens\": 256\n}" },
    { section: "general", selector: "[data-setting='minParagraphLength']", key: "minParagraphLength", draft: "999", saved: 200 },
    { section: "sites", selector: "#excluded-sites", key: "excludedSites", draft: "  edited.example\n\n second.example  ", saved: ["edited.example", "second.example"] },
  ])("preserves the focused $key draft and saves it on blur", async ({ section, selector, key, draft, saved }) => {
    await saveAndHold("[data-setting='eagerCharacters']", "4500");
    await options.click(`nav button[data-section='${section}']`);
    const field = options.locator(selector);
    const storedBefore = await worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key);
    await field.fill(draft);
    const selection = await field.evaluate((element) => {
      if (!(element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) throw new Error("missing editable field");
      if (element.selectionStart !== null) element.setSelectionRange(2, 6);
      return [element.selectionStart, element.selectionEnd];
    });

    await releaseSave();

    expect(await field.inputValue()).toBe(draft);
    expect(await field.evaluate((element) => document.activeElement === element)).toBe(true);
    expect(await field.evaluate((element) => element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? [element.selectionStart, element.selectionEnd] : [])).toEqual(selection);
    expect(await worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key)).toEqual(storedBefore);

    await field.blur();
    await expect.poll(() => worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key)).toEqual(saved);
    const rendered = Array.isArray(saved) ? saved.join("\n") : String(saved);
    await expect.poll(() => field.inputValue()).toBe(rendered);
    await options.reload();
    await expect.poll(() => options.locator(selector).inputValue()).toBe(rendered);
  });

  it("preserves a new edit to the same field while its previous save completes", async () => {
    await options.click("nav button[data-section='service']");
    await saveAndHold("#api-model", "first-model");
    await options.locator("#api-model").fill("second-model");

    await releaseSave();

    expect(await options.locator("#api-model").inputValue()).toBe("second-model");
    expect(await worker.evaluate(async () => (await chrome.storage.local.get("apiModel")).apiModel)).toBe("first-model");
    await options.locator("#api-model").blur();
    await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("apiModel")).apiModel)).toBe("second-model");
  });

  it.each([
    { section: "service", selector: "#api-model", key: "apiModel", submitted: "  edited-model  ", saved: "edited-model" },
    { section: "general", selector: "[data-setting='minParagraphLength']", key: "minParagraphLength", submitted: "999", saved: 200 },
  ])("normalizes an unchanged focused $key after Enter commits it", async ({ section, selector, key, submitted, saved }) => {
    await options.click(`nav button[data-section='${section}']`);
    await holdNextSettingsRead();
    const field = options.locator(selector);
    await field.fill(submitted);
    await field.press("Enter");
    await options.waitForFunction(() => document.documentElement.dataset.settingsReadPending === "true");
    expect(await field.evaluate((element) => document.activeElement === element)).toBe(true);
    expect(await worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key)).toBe(saved);

    await releaseSave();

    expect(await field.inputValue()).toBe(String(saved));
    expect(await field.evaluate((element) => document.activeElement === element)).toBe(true);
    await field.blur();
    expect(await field.inputValue()).toBe(String(saved));
    await options.reload();
    await expect.poll(() => options.locator(selector).inputValue()).toBe(String(saved));
  });

  it.each([
    { section: "service", selector: "#api-model", key: "apiModel", submitted: "  first-model  ", saved: "first-model", draft: "  second-model  ", next: "second-model" },
    { section: "general", selector: "[data-setting='minParagraphLength']", key: "minParagraphLength", submitted: "999", saved: 200, draft: "998", next: 200 },
  ])("preserves newer raw $key edits after an Enter commit", async ({ section, selector, key, submitted, saved, draft, next }) => {
    await options.click(`nav button[data-section='${section}']`);
    await holdNextSettingsRead();
    const field = options.locator(selector);
    await field.fill(submitted);
    await field.press("Enter");
    await options.waitForFunction(() => document.documentElement.dataset.settingsReadPending === "true");
    await field.fill(draft);

    await releaseSave();

    expect(await field.inputValue()).toBe(draft);
    expect(await field.evaluate((element) => document.activeElement === element)).toBe(true);
    expect(await worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key)).toBe(saved);
    await field.blur();
    await expect.poll(() => worker.evaluate(async (key) => (await chrome.storage.local.get(key))[key], key)).toBe(next);
    await expect.poll(() => field.inputValue()).toBe(String(next));
  });

  it("preserves a newer focused checkbox state when an older save returns", async () => {
    const field = options.locator("[data-setting='translateFullPage']");
    await holdNextSettingsRead();
    await field.focus();
    await field.press("Space");
    await options.waitForFunction(() => document.documentElement.dataset.settingsReadPending === "true");
    expect(await field.isChecked()).toBe(true);
    await field.press("Space");
    await options.waitForFunction(() => document.querySelector("#save-state")?.classList.contains("visible"));
    expect(await worker.evaluate(async () => (await chrome.storage.local.get("translateFullPage")).translateFullPage)).toBe(false);

    await releaseSave();

    expect(await field.evaluate((element) => document.activeElement === element)).toBe(true);
    expect(await field.isChecked()).toBe(false);
  });

  it("keeps the focused range value and its live percentage together", async () => {
    await saveAndHold("[data-setting='eagerCharacters']", "4500");
    await options.click("nav button[data-section='appearance']");
    await options.locator("#font-scale").evaluate((element) => {
      if (!(element instanceof HTMLInputElement)) throw new Error("missing font scale");
      element.focus();
      element.value = "110";
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await releaseSave();

    expect(await options.locator("#font-scale").inputValue()).toBe("110");
    expect(await options.locator("#font-scale-output").textContent()).toBe("110%");
    expect(await worker.evaluate(async () => (await chrome.storage.local.get("fontScale")).fontScale)).toBe(95);
    await options.locator("#font-scale").dispatchEvent("change");
    await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("fontScale")).fontScale)).toBe(110);
  });

  it("still updates provider visibility and in-place control availability after saving", async () => {
    await options.click("nav button[data-section='service']");
    for (const provider of ["google", "openai"]) {
      await options.locator(`label:has(input[name='provider'][value='${provider}'])`).click();
      await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("provider")).provider)).toBe(provider);
      await expect.poll(() => options.locator("#openai-settings").isVisible()).toBe(provider === "openai");
    }
    await options.click("nav button[data-section='appearance']");
    for (const style of ["in-place", "soft"]) {
      await options.locator(`label:has(input[name='translation-style'][value='${style}'])`).click();
      await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("translationStyle")).translationStyle)).toBe(style);
      for (const key of ["fontScale", "translationFirst", "sentenceBreaks"]) {
        await expect.poll(() => options.locator(`[data-setting='${key}']`).isDisabled()).toBe(style === "in-place");
      }
    }
  });

  it("renders stored values on load and lets an explicit reset replace focused drafts", async () => {
    expect(await options.locator("#api-model").inputValue()).toBe("saved-model");
    expect(await options.locator("#excluded-sites").inputValue()).toBe("saved.example");
    await options.click("nav button[data-section='sites']");
    await options.locator("#excluded-sites").fill("unsaved.example");
    options.once("dialog", (dialog) => void dialog.accept());
    await options.evaluate(() => document.querySelector<HTMLButtonElement>("#reset-settings")?.click());
    await options.waitForFunction(() => document.querySelector("#toast")?.textContent === "已恢复默认设置");

    expect(await options.locator("#excluded-sites").inputValue()).toBe("");
    expect(await options.locator("#api-model").inputValue()).toBe(DEFAULT_SETTINGS.apiModel);
    expect(await options.locator("input[name='provider'][value='google']").isChecked()).toBe(true);
    expect(await worker.evaluate(() => chrome.storage.local.get(null))).toEqual({});
  });
});

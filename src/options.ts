import type { RuntimeMessage, TranslationResponse } from "./messages";
import { DEFAULT_SETTINGS, getSettings, isSiteExcluded, normalizeDomain, PAGE_TRANSLATION_PREFIX, saveSettings, setPageTranslation, SOURCE_LANGUAGES, TARGET_LANGUAGES, translatedHosts, type Settings } from "./settings";

type SettingInput = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const sectionMeta: Record<string, { title: string; description: string }> = {
  general: { title: "通用设置", description: "设置默认语言与翻译行为。" },
  service: { title: "翻译服务", description: "选择免费引擎或连接自己的 AI 服务。" },
  appearance: { title: "阅读样式", description: "让译文自然融入不同网页。" },
  sites: { title: "网站管理", description: "控制 fanyi 在哪些网站运行。" },
  privacy: { title: "隐私说明", description: "了解文本和密钥如何被处理。" },
};

const settingInputs = Array.from(document.querySelectorAll<SettingInput>("[data-setting]"));
const sourceSelect = document.querySelector<HTMLSelectElement>("#options-source-language")!;
const targetSelect = document.querySelector<HTMLSelectElement>("#options-target-language")!;
const apiBaseUrl = document.querySelector<HTMLInputElement>("#api-base-url")!;
const apiKey = document.querySelector<HTMLInputElement>("#api-key")!;
const apiModel = document.querySelector<HTMLInputElement>("#api-model")!;
const fontScale = document.querySelector<HTMLInputElement>("#font-scale")!;
const fontScaleOutput = document.querySelector<HTMLOutputElement>("#font-scale-output")!;
const excludedSites = document.querySelector<HTMLTextAreaElement>("#excluded-sites")!;
const translatedSites = document.querySelector<HTMLUListElement>("#translated-sites")!;
const noTranslatedSites = document.querySelector<HTMLElement>("#no-translated-sites")!;
const saveState = document.querySelector<HTMLElement>("#save-state")!;
const openAISettings = document.querySelector<HTMLElement>("#openai-settings")!;
const testButton = document.querySelector<HTMLButtonElement>("#test-provider")!;
const testResult = document.querySelector<HTMLElement>("#test-result")!;
const toast = document.querySelector<HTMLElement>("#toast")!;

let settings: Settings;
let ready = false;
let saveTimer: number | undefined;
let toastTimer: number | undefined;

function fillLanguages(): void {
  sourceSelect.replaceChildren(...SOURCE_LANGUAGES.map(({ code, label }) => new Option(label, code)));
  targetSelect.replaceChildren(...TARGET_LANGUAGES.map(({ code, label }) => new Option(label, code)));
}

function settingKey(input: SettingInput): keyof Settings {
  const key = input.dataset.setting ?? "";
  if (!(key in DEFAULT_SETTINGS)) throw new Error(`未知设置项：${key}`);
  return key as keyof Settings;
}

function renderInput(input: SettingInput, focusedInput: Element | null): void {
  const key = settingKey(input);
  const value = settings[key];
  if (["fontScale", "translationFirst", "sentenceBreaks"].includes(key)) input.disabled = settings.translationStyle === "in-place";
  if (input === focusedInput) return;
  if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = value === true;
  else if (input instanceof HTMLInputElement && input.type === "radio") input.checked = input.value === value;
  else input.value = String(value);
}

function readInput(input: SettingInput): Partial<Settings> {
  const key = settingKey(input);
  const fallback = DEFAULT_SETTINGS[key];
  let value: unknown = input.value.trim();
  if (typeof fallback === "boolean") value = input instanceof HTMLInputElement && input.checked;
  if (typeof fallback === "number" && input instanceof HTMLInputElement) {
    const parsed = Number(input.value);
    value = Number.isFinite(parsed) ? Math.min(Number(input.max || Infinity), Math.max(Number(input.min || -Infinity), parsed)) : fallback;
  }
  return { [key]: value } as Partial<Settings>;
}

function render(preserveFocusedInput = false): void {
  const focusedInput = preserveFocusedInput ? document.activeElement : null;
  settingInputs.forEach((input) => renderInput(input, focusedInput));
  fontScaleOutput.value = `${fontScale.value}%`;
  if (excludedSites !== focusedInput) excludedSites.value = settings.excludedSites.join("\n");
  openAISettings.style.display = settings.provider === "openai" ? "block" : "none";
}

function flashSaved(): void {
  saveState.classList.add("visible");
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => saveState.classList.remove("visible"), 1500);
}

function showToast(message: string): void {
  toast.textContent = message;
  toast.classList.add("visible");
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toast.classList.remove("visible"), 2200);
}

function siteRow(host: string, excluded: boolean): HTMLLIElement {
  const row = document.createElement("li");
  const name = document.createElement("strong");
  name.textContent = host;
  row.append(name);
  if (excluded) {
    const badge = document.createElement("span");
    badge.className = "local-badge";
    badge.textContent = "已排除，暂停翻译";
    row.append(badge);
  }
  const button = document.createElement("button");
  button.className = "secondary-button";
  button.textContent = "关闭网页翻译";
  button.setAttribute("aria-label", `关闭 ${host} 的网页翻译`);
  button.addEventListener("click", async () => {
    button.disabled = true;
    try {
      await setPageTranslation(host, false);
      flashSaved();
    } catch {
      button.disabled = false;
      showToast("无法关闭该网站的翻译，请重试");
    }
  });
  row.append(button);
  return row;
}

async function renderSites(): Promise<void> {
  const stored = await chrome.storage.local.get<Partial<Settings> & Record<string, unknown>>(null);
  const hosts = translatedHosts(stored);
  translatedSites.replaceChildren(...hosts.map((host) => siteRow(host, isSiteExcluded(normalizeDomain(host), stored.excludedSites ?? []))));
  noTranslatedSites.hidden = hosts.length > 0;
}

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local" || !document.querySelector("#sites.active")) return;
  if (changes.excludedSites || Object.keys(changes).some((key) => key.startsWith(PAGE_TRANSLATION_PREFIX))) void renderSites();
});

async function persist(patch: Partial<Settings>, input?: SettingInput): Promise<void> {
  if (!ready) return;
  const committedValue = input?.value;
  const committedChecked = input instanceof HTMLInputElement ? input.checked : undefined;
  settings = await saveSettings(patch);
  render(true);
  if (input && input === document.activeElement && input.value === committedValue &&
    (!(input instanceof HTMLInputElement) || input.checked === committedChecked)) {
    renderInput(input, null);
  }
  flashSaved();
}

document.querySelectorAll<HTMLButtonElement>("nav button[data-section]").forEach((button) => {
  button.addEventListener("click", () => {
    const section = button.dataset.section!;
    document.querySelectorAll("nav button").forEach((item) => item.classList.toggle("active", item === button));
    document.querySelectorAll(".settings-section").forEach((item) => item.classList.toggle("active", item.id === section));
    document.querySelector<HTMLElement>("#section-title")!.textContent = sectionMeta[section].title;
    document.querySelector<HTMLElement>("#section-description")!.textContent = sectionMeta[section].description;
    if (section === "sites") void renderSites();
    history.replaceState(null, "", `#${section}`);
  });
});

settingInputs.forEach((input) => input.addEventListener("change", () => void persist(readInput(input), input)));
excludedSites.addEventListener("change", () => void persist({ excludedSites: excludedSites.value.split("\n").map((site) => site.trim()).filter(Boolean) }));
fontScale.addEventListener("input", () => {
  fontScaleOutput.value = `${fontScale.value}%`;
});

document.querySelector("#toggle-api-key")?.addEventListener("click", (event) => {
  const button = event.currentTarget as HTMLButtonElement;
  apiKey.type = apiKey.type === "password" ? "text" : "password";
  button.textContent = apiKey.type === "password" ? "显示" : "隐藏";
});

function requestApiPermission(): Promise<boolean> {
  if (settings.provider !== "openai") return Promise.resolve(true);
  try {
    const origin = `${new URL(settings.apiBaseUrl).origin}/*`;
    return chrome.permissions.request({ origins: [origin] });
  } catch {
    return Promise.resolve(false);
  }
}

testButton.addEventListener("click", async () => {
  settings = { ...settings, apiBaseUrl: apiBaseUrl.value.trim(), apiKey: apiKey.value.trim(), apiModel: apiModel.value.trim() };
  const permissionRequest = requestApiPermission();
  await persist({ apiBaseUrl: apiBaseUrl.value.trim(), apiKey: apiKey.value.trim(), apiModel: apiModel.value.trim() });
  testButton.disabled = true;
  testResult.textContent = "正在连接…";
  const hasPermission = await permissionRequest;
  if (!hasPermission) {
    testResult.textContent = "未获得该接口的访问权限";
    testButton.disabled = false;
    return;
  }
  try {
    const response = await chrome.runtime.sendMessage({ type: "TEST_PROVIDER" } satisfies RuntimeMessage) as TranslationResponse;
    testResult.textContent = response.ok ? `连接成功：${response.translations?.[0] ?? ""}` : response.error ?? "连接失败";
  } catch {
    testResult.textContent = "连接失败，请检查接口配置";
  }
  testButton.disabled = false;
});

document.querySelector("#reset-settings")?.addEventListener("click", async () => {
  if (!confirm("确定恢复所有默认设置？API Key 也会被清除。")) return;
  await chrome.storage.local.clear();
  settings = { ...DEFAULT_SETTINGS };
  render();
  showToast("已恢复默认设置");
});

async function initialize(): Promise<void> {
  fillLanguages();
  settings = await getSettings();
  render();
  ready = true;
  const initialSection = location.hash.slice(1);
  if (sectionMeta[initialSection]) document.querySelector<HTMLButtonElement>(`button[data-section='${initialSection}']`)?.click();
}

void initialize();

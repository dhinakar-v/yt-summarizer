import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { vi } from "vitest";

const EXTENSION = resolve(import.meta.dirname, "../../src/extension");

function event() {
  const listeners = [];
  return { addListener: (f) => listeners.push(f), emit: (...args) => listeners.map((f) => f(...args)) };
}

function storageArea(data, changed, area) {
  const pick = (query) => {
    if (query === undefined) return data;
    if (typeof query === "string") return query in data ? { [query]: data[query] } : {};
    return { ...query, ...Object.fromEntries(Object.entries(data).filter(([key]) => key in query)) };
  };
  return {
    data,
    get: async (query) => structuredClone(pick(query)),
    set: async (items) => {
      const changes = Object.fromEntries(Object.entries(items).map(([key, newValue]) => [key, { oldValue: data[key], newValue }]));
      Object.assign(data, structuredClone(items));
      changed.emit(changes, area);
    },
    remove: async (keys) => {
      const changes = Object.fromEntries([keys].flat().filter((key) => key in data).map((key) => [key, { oldValue: data[key] }]));
      for (const key of [keys].flat()) delete data[key];
      changed.emit(changes, area);
    },
  };
}

/** An in-memory `chrome` with the parts the extension uses. */
export function fakeChrome({ tab, local = {}, session = {} } = {}) {
  const changed = event();
  const chrome = {
    ports: [],
    tab,
    action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn(), setBadgeTextColor: vi.fn() },
    sidePanel: { setPanelBehavior: vi.fn() },
    scripting: { executeScript: vi.fn() },
    tabs: { query: vi.fn(async () => chrome.tab ? [chrome.tab] : []), onActivated: event(), onUpdated: event(), create: vi.fn() },
    storage: { local: storageArea(local, changed, "local"), session: storageArea(session, changed, "session"), onChanged: changed },
    runtime: {
      lastError: undefined,
      onMessage: event(),
      openOptionsPage: vi.fn(),
      getURL: (path) => `chrome-extension://test/${path}`,
      sendMessage: vi.fn(async () => undefined),
      sendNativeMessage: vi.fn(async () => ({ type: "none" })),
      connectNative: vi.fn(() => {
        const port = { onMessage: event(), onDisconnect: event(), postMessage: vi.fn(), disconnect: vi.fn() };
        chrome.ports.push(port);
        return port;
      }),
    },
  };
  vi.stubGlobal("chrome", chrome);
  return chrome;
}

/** Put a real extension page in the document, check the files it links to, and run its script. */
export async function openPage(name) {
  // jsdom doesn't lay pages out, so it has no scrolling element.
  Object.defineProperty(document, "scrollingElement", { value: { scrollTop: 0 }, configurable: true });
  document.documentElement.innerHTML = readFileSync(resolve(EXTENSION, name), "utf8");
  for (const node of document.querySelectorAll("[src], link[href]")) {
    const file = node.getAttribute("src") ?? node.getAttribute("href");
    if (!existsSync(resolve(EXTENSION, file))) throw new Error(`${name} links to a missing file: ${file}`);
  }
  await runScript(document.querySelector("script[src]").getAttribute("src"));
}

/** Each call runs the script afresh, as a page load or worker start does. */
export async function runScript(name) {
  vi.resetModules();
  await import(`../../src/extension/${name.replace(/\.js$/, "")}.js`);
}

export const buttonNamed = (name) => {
  const found = [...document.querySelectorAll("button")].find((b) => b.textContent === name);
  if (!found) throw new Error(`No "${name}" button in: ${document.body.textContent}`);
  return found;
};

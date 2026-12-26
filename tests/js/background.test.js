import { beforeEach, expect, test, vi } from "vitest";
import { fakeChrome, runScript } from "./fakes.js";

const ID = "jNQXAC9IVRw", KEY = `job:${ID}`;
const request = { url: `https://www.youtube.com/watch?v=${ID}`, language: "English", source: "audio" };
const done = { status: "done", request, summary: "old" };
let chrome;

const boot = async (session = {}) => {
  chrome = fakeChrome({ session, local: { groqKey: "gsk_secret" } });
  await runScript("background.js");
};
const job = () => chrome.storage.session.data[KEY];
const tell = (message) => {
  const reply = vi.fn();
  chrome.runtime.onMessage.emit({ id: ID, ...message }, {}, reply);
  return reply;
};
const start = async () => {
  const before = chrome.ports.length;
  tell({ type: "start", request });
  await vi.waitFor(() => expect(chrome.ports.length).toBe(before + 1));
  return chrome.ports.at(-1);
};

beforeEach(() => boot());

test("a job goes from working to done, and keys stay out of the saved job", async () => {
  const port = await start();
  expect(port.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: "summarize", ...request,
    settings: expect.objectContaining({ groqKey: "gsk_secret" }) }));
  port.onMessage.emit({ type: "progress", step: 1, source: "captions" });
  expect(job()).toMatchObject({ status: "working", step: 1, source: "captions", request });
  port.onMessage.emit({ type: "done", summary: "new" });
  expect(job()).toEqual({ status: "done", summary: "new", request });
  expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: "✓" });
  expect(JSON.stringify(chrome.storage.session.data)).not.toContain("gsk_secret");
  port.onMessage.emit({ type: "progress", step: 2 });
  port.onDisconnect.emit();
  expect(job().status).toBe("done");
});

test("a second start for the same video is ignored while one runs", async () => {
  await start();
  tell({ type: "start", request });
  await new Promise((r) => setTimeout(r));
  expect(chrome.ports).toHaveLength(1);
});

test.each([
  ["Specified native messaging host not found.", "The helper isn't installed. Run install.ps1, then try again."],
  ["Native host has exited.", "The helper stopped unexpectedly. Native host has exited."],
  [undefined, "The helper stopped unexpectedly. "],
])("losing the helper is explained: %s", async (message, shown) => {
  const port = await start();
  chrome.runtime.lastError = message && { message };
  port.onDisconnect.emit();
  expect(job()).toMatchObject({ status: "error", code: "host", message: shown });
  expect(chrome.action.setBadgeText).toHaveBeenLastCalledWith({ text: "!" });
});

test("cancelling removes a first job but brings back an earlier summary", async () => {
  const port = await start();
  tell({ type: "cancel" });
  expect(port.disconnect).toHaveBeenCalled();
  expect(job()).toBeUndefined();

  await boot({ [KEY]: done });
  await start();
  tell({ type: "cancel" });
  expect(job()).toEqual(done);
  tell({ type: "cancel" });
  expect(job()).toEqual(done);
});

test("cancelling before the helper starts never starts it", async () => {
  tell({ type: "start", request });
  tell({ type: "cancel" });
  await new Promise((r) => setTimeout(r));
  expect(chrome.ports).toHaveLength(0);
});

test("jobs cut off by a browser restart become errors", async () => {
  await boot({ [KEY]: { status: "working", request }, "job:aaaaaaaaaaa": done });
  await vi.waitFor(() => expect(job()).toMatchObject({ status: "error", code: "interrupted", request }));
  expect(chrome.storage.session.data["job:aaaaaaaaaaa"]).toEqual(done);
});

test("a summary kept by the helper is restored, unless there is a newer job", async () => {
  chrome.runtime.sendNativeMessage.mockResolvedValue({ type: "done", request, summary: "kept" });
  const reply = tell({ type: "restore" });
  await vi.waitFor(() => expect(reply).toHaveBeenCalled());
  expect(job()).toEqual({ status: "done", request, summary: "kept" });

  await boot({ [KEY]: done });
  chrome.runtime.sendNativeMessage.mockResolvedValue({ type: "done", request, summary: "kept" });
  const again = tell({ type: "restore" });
  await vi.waitFor(() => expect(again).toHaveBeenCalled());
  expect(job()).toEqual(done);
});

test("restoring without a helper leaves nothing behind", async () => {
  chrome.runtime.sendNativeMessage.mockRejectedValue(new Error("not found"));
  const reply = tell({ type: "restore" });
  await vi.waitFor(() => expect(reply).toHaveBeenCalled());
  expect(job()).toBeUndefined();
});

test("opening the full page reports what went wrong", () => {
  const answers = [{ type: "opened" }, { type: "error", message: "No page" }, undefined];
  chrome.runtime.sendNativeMessage.mockImplementation((_host, _message, callback) => callback(answers.shift()));
  expect(tell({ type: "open" })).toHaveBeenCalledWith(undefined);
  expect(tell({ type: "open" })).toHaveBeenCalledWith("No page");
  chrome.runtime.lastError = { message: "Access forbidden" };
  expect(tell({ type: "open" })).toHaveBeenCalledWith(expect.stringContaining("isn't installed"));
});

test("unknown messages are ignored", () => {
  expect(tell({ type: "other" })).not.toHaveBeenCalled();
});

test("Groq limits are kept per model with the time, without touching the job or keeping the key", async () => {
  vi.spyOn(Date, "now").mockReturnValue(5000);
  const port = await start();
  const before = structuredClone(job());
  const requests = { limit: 1000, remaining: 988, resetSeconds: 180 };
  port.onMessage.emit({ type: "limits", model: "whisper-large-v3" });
  port.onMessage.emit({ type: "limits", model: "openai/gpt-oss-120b", requests, tokensPerMinute: 8000 });
  expect(chrome.storage.local.data).toEqual({
    groqKey: "gsk_secret",
    "groqLimits:whisper-large-v3": { at: 5000 },
    "groqLimits:openai/gpt-oss-120b": { at: 5000, requests, tokensPerMinute: 8000 },
  });
  expect(job()).toEqual(before);
  port.onMessage.emit({ type: "done", summary: "new" });
  expect(job().status).toBe("done");
});

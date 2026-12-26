import { clearLimits, LIMITS, loadSettings, saveSettings } from "./settings.js";

const $ = (id) => document.getElementById(id);
const MIN_CONTEXT = 32000; // leaves out speech, safety and other models that can't hold a transcript

const JOBS = { audio: "AudioModel", summary: "Model" }; // job -> the setting that holds its model
const suffixes = Object.values(JOBS);
const byId = (models) => models.map((m) => m.id).sort();
const isFree = (m) => Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0;
const freeFirst = (models) => ({ Free: byId(models.filter(isFree)), Paid: byId(models.filter((m) => !isFree(m))) });

// `models` returns { group label: model ids } for a job's dropdown.
const PROVIDERS = {
  groq: {
    name: "Groq",
    testUrl: "https://api.groq.com/openai/v1/models",
    needsKeyToList: true,
    async models(suffix, key) {
      const { data } = await getJson("https://api.groq.com/openai/v1/models", key);
      return { Models: byId(data.filter((m) => suffix === "AudioModel" ? m.id.startsWith("whisper")
        : m.context_window >= MIN_CONTEXT && !m.id.includes("safeguard"))) };
    },
  },
  openrouter: {
    name: "OpenRouter",
    testUrl: "https://openrouter.ai/api/v1/key",
    async models(suffix) {
      if (suffix === "AudioModel") {
        const { data } = await getJson("https://openrouter.ai/api/v1/models?output_modalities=transcription");
        return freeFirst(data.filter((m) => !m.id.endsWith(":batch")));
      }
      const { data } = await getJson("https://openrouter.ai/api/v1/models");
      return freeFirst(data.filter((m) => m.context_length >= MIN_CONTEXT && m.architecture.output_modalities.join() === "text"));
    },
  },
};

async function getJson(url, key) {
  const reply = await fetch(url, key ? { headers: { Authorization: `Bearer ${key}` } } : {});
  if (!reply.ok) throw Object.assign(new Error(`Error ${reply.status}`), { status: reply.status });
  return reply.json();
}

const rejected = (error) => [401, 403].includes(error.status);

function setStatus(id, text, kind = "") {
  $(id).textContent = text;
  $(id).className = `status ${kind}`;
}

async function fillModels(provider, suffix) {
  const id = provider + suffix, select = $(id), status = `${id}Status`, { name, models, needsKeyToList } = PROVIDERS[provider];
  const { [id]: chosen, [`${provider}Key`]: key } = await loadSettings();
  const option = (model) => new Option(model, model, false, model === chosen);
  select.replaceChildren(option(chosen));
  if (needsKeyToList && !key) return setStatus(status, `Add a ${name} key to see its other models.`);
  try {
    const groups = await models(suffix, key);
    const listed = Object.values(groups).flat().includes(chosen);
    select.replaceChildren(...(listed ? [] : [option(chosen)]), ...Object.entries(groups).map(([label, ids]) => {
      const group = Object.assign(document.createElement("optgroup"), { label });
      group.append(...ids.map(option));
      return group;
    }));
    setStatus(status, listed ? "" : `${name} no longer lists this model. Pick another one.`, listed ? "" : "bad");
  } catch (e) {
    setStatus(status, rejected(e) ? `${name} rejected the saved key, so its models can't be listed.`
      : `Couldn't load the model list from ${name}. Reload this page to try again.`, "bad");
  }
}

const count = (n) => n.toLocaleString();
const clock = (time, zone) => new Date(time).toLocaleString([],
  { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h12", timeZoneName: zone });
const resetTime = (time) => clock(time, "shortOffset"); // such as "27 Dec, 5:30 am GMT+5:30"

// Both providers' daily requests read the same way.
const requestsLeft = ({ remaining, limit }, resets, note = "") =>
  `${count(remaining)} of ${count(limit)} daily requests left${note}. Resets ${resetTime(resets)}.`;

function groqLimits(suffix, limits) {
  if (!limits) return { text: `Limits show here after Groq's next ${suffix === "AudioModel" ? "transcription" : "summary"}.` };
  const { at, requests, tokensPerMinute, retrySeconds = 0 } = limits, parts = [], now = Date.now();
  const retry = at + retrySeconds * 1000, resets = at + (requests?.resetSeconds ?? 0) * 1000;
  if (retry > now) parts.push(`Limit reached. Try again after ${resetTime(retry)}.`);
  if (requests) parts.push(resets > now ? requestsLeft(requests, resets)
    : `Limit of ${count(requests.limit)} daily requests. Last reset ${resetTime(resets)}.`);
  if (tokensPerMinute) parts.push(`${count(tokensPerMinute)} tokens per minute.`);
  if (requests && resets > now) parts.push(`Last checked ${clock(at)}.`);
  const usedUp = retry > now || (requests?.remaining === 0 && resets > now);
  return { text: parts.join(" "), kind: usedUp ? "bad" : "", link: !requests };
}

async function showGroqLimits() {
  const settings = await loadSettings();
  for (const suffix of suffixes) {
    if (!settings.groqKey) {
      setStatus(`groq${suffix}Limits`, "");
      continue;
    }
    const id = LIMITS + settings[`groq${suffix}`];
    const { text, kind, link } = groqLimits(suffix, (await chrome.storage.local.get(id))[id]);
    setStatus(`groq${suffix}Limits`, text, kind);
    if (link) $(`groq${suffix}Limits`).append(text && " ", Object.assign(document.createElement("a"),
      { href: "https://console.groq.com/settings/limits", target: "_blank", textContent: "See this model's limits on Groq" }));
  }
}

const dollars = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });

function openrouterLimits(model, { free_model_daily_requests: free, usage_daily, usage_monthly, limit, limit_remaining, limit_reset }) {
  if (/[:/]free$/.test(model)) {
    if (!free) return { text: "OpenRouter doesn't report a free request limit for this key." };
    return { text: requestsLeft(free, new Date().setUTCHours(24, 0, 0, 0), ", shared by all free models"),
      kind: free.remaining > 0 ? "" : "bad" };
  }
  const spent = `This key spent ${dollars(usage_daily)} today and ${dollars(usage_monthly)} this month.`;
  if (limit === null) return { text: spent };
  return { text: `${spent} ${dollars(limit_remaining)} left of its ${dollars(limit)} ${limit_reset ? `${limit_reset} ` : ""}cap.`,
    kind: limit_remaining > 0 ? "" : "bad" };
}

async function showOpenRouterLimits() {
  const { openrouterKey: key } = await loadSettings();
  const show = (suffix, { text, kind }) => setStatus(`openrouter${suffix}Limits`, text, kind);
  if (!key) return suffixes.forEach((suffix) => show(suffix, { text: "" }));
  let lines;
  try {
    const { data } = await getJson(PROVIDERS.openrouter.testUrl, key);
    const settings = await loadSettings();
    lines = suffixes.map((suffix) => openrouterLimits(settings[`openrouter${suffix}`], data));
  } catch (e) {
    const text = rejected(e) ? "OpenRouter rejected the saved key, so your usage can't be shown."
      : "Couldn't load your usage from OpenRouter. Reload this page to try again.";
    lines = suffixes.map(() => ({ text, kind: "bad" }));
  }
  if ((await loadSettings()).openrouterKey !== key) return; // the key changed meanwhile, and that started a newer lookup
  suffixes.forEach((suffix, i) => show(suffix, lines[i]));
}

async function showFallback(job) {
  const settings = await loadSettings(), first = $(`${job}Primary`).value, second = first === "groq" ? "openrouter" : "groq";
  const [main, other] = [first, second].map((p) => PROVIDERS[p].name);
  for (const [provider, role] of [[first, "primary"], [second, "fallback"]]) {
    document.querySelector(`label[for=${provider}${JOBS[job]}]`).textContent = `${PROVIDERS[provider].name} model (${role})`;
  }
  const hasMain = Boolean(settings[`${first}Key`]), hasOther = Boolean(settings[`${second}Key`]);
  const text = hasMain && hasOther ? `If it fails or hits a limit, ${other} is used instead.`
    : hasMain ? `No fallback yet. Add your ${other} key above to have one.`
    : hasOther ? `${main} has no key, so ${other} does this job.`
    : "Add an API key above first.";
  setStatus(`${job}Fallback`, text, hasMain || hasOther ? "" : "bad");
}

async function testKey(provider) {
  const { name, testUrl } = PROVIDERS[provider], status = `${provider}Status`;
  setStatus(status, "Checking…");
  try {
    await getJson(testUrl, (await loadSettings())[`${provider}Key`]);
    setStatus(status, `${name} accepted this key.`, "good");
  } catch (e) {
    setStatus(status, rejected(e) ? `${name} rejected this key.` : `Couldn't check with ${name}. ${e.message}`, "bad");
  }
}

function mask(key) {
  if (key.length < 16) return "••••••••";
  return `${key.match(/^(gsk_|sk-or-v1-)/)?.[0] ?? ""}••••••••${key.slice(-4)}`;
}

// A saved key is only ever shown masked. To change it, delete it and paste the new one.
function showKey(provider, key) {
  const field = document.querySelector(`.key[data-provider=${provider}]`);
  field.querySelector(".add").hidden = Boolean(key);
  field.querySelector(".saved").hidden = !key;
  field.querySelector(".masked").textContent = key ? mask(key) : "";
  $(`${provider}Key`).value = "";
}

async function setKey(provider, key) {
  await saveSettings({ [`${provider}Key`]: key });
  if (provider === "groq" && !key) await clearLimits();
  showKey(provider, key);
  if (PROVIDERS[provider].needsKeyToList) suffixes.forEach((suffix) => fillModels(provider, suffix));
  Object.keys(JOBS).forEach(showFallback);
}

const settings = await loadSettings();
for (const [provider, { name }] of Object.entries(PROVIDERS)) {
  const field = document.querySelector(`.key[data-provider=${provider}]`);
  showKey(provider, settings[`${provider}Key`]);
  field.querySelector(".add").addEventListener("submit", async (event) => {
    event.preventDefault();
    const key = $(`${provider}Key`).value.trim();
    if (!key) return setStatus(`${provider}Status`, "Paste a key first.", "bad");
    await setKey(provider, key);
    field.querySelector(".test").focus();
    testKey(provider);
  });
  field.querySelector(".test").addEventListener("click", () => testKey(provider));
  field.querySelector(".delete").addEventListener("click", async () => {
    if (!confirm(`Delete the ${name} key from this extension? It stays active in your ${name} account.`)) return;
    await setKey(provider, "");
    $(`${provider}Key`).focus();
    setStatus(`${provider}Status`, "Key deleted.");
  });
}
for (const job of Object.keys(JOBS)) {
  $(`${job}Primary`).value = settings[`${job}Primary`];
  $(`${job}Primary`).addEventListener("change", () => showFallback(job));
  showFallback(job);
}
for (const select of document.querySelectorAll("select")) select.addEventListener("change", () => saveSettings({ [select.id]: select.value }));
showGroqLimits();
showOpenRouterLimits();
chrome.storage.onChanged.addListener((changes) => {
  const changed = Object.entries(changes), jobEnded = changed.some(([key, { newValue }]) =>
    key.startsWith("job:") && ["done", "error"].includes(newValue?.status));
  if (changed.some(([key]) => key.startsWith("groq"))) showGroqLimits();
  if (jobEnded || changed.some(([key]) => key.startsWith("openrouter"))) showOpenRouterLimits();
});
await Promise.all(Object.keys(PROVIDERS).flatMap((provider) => suffixes.map((suffix) => fillModels(provider, suffix))));

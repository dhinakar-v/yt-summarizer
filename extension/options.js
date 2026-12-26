import { loadSettings, saveSettings } from "./settings.js";

const $ = (id) => document.getElementById(id);
const MIN_CONTEXT = 32000; // leaves out speech, safety and other models that can't hold a transcript

const suffixes = ["AudioModel", "Model"];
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
  } catch {
    setStatus(status, `Couldn't load the model list from ${name}.`, "bad");
  }
}

function showFallback(job) {
  const other = $(`${job}Primary`).value === "groq" ? "openrouter" : "groq";
  setStatus(`${job}Fallback`, `If it fails or hits a limit, ${PROVIDERS[other].name} is used instead.`);
}

async function testKey(provider) {
  const { name, testUrl } = PROVIDERS[provider], status = `${provider}Status`;
  setStatus(status, "Checking…");
  try {
    await getJson(testUrl, (await loadSettings())[`${provider}Key`]);
    setStatus(status, `${name} accepted this key.`, "good");
  } catch (e) {
    setStatus(status, [401, 403].includes(e.status) ? `${name} rejected this key.` : `Couldn't check with ${name}. ${e.message}`, "bad");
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
  showKey(provider, key);
  if (PROVIDERS[provider].needsKeyToList) suffixes.forEach((suffix) => fillModels(provider, suffix));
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
    testKey(provider);
  });
  field.querySelector(".test").addEventListener("click", () => testKey(provider));
  field.querySelector(".delete").addEventListener("click", async () => {
    if (!confirm(`Delete the ${name} key from this extension? It stays active in your ${name} account.`)) return;
    await setKey(provider, "");
    setStatus(`${provider}Status`, "Key deleted.");
  });
}
for (const job of ["audio", "summary"]) {
  $(`${job}Primary`).value = settings[`${job}Primary`];
  $(`${job}Primary`).addEventListener("change", () => showFallback(job));
  showFallback(job);
}
for (const select of document.querySelectorAll("select")) select.addEventListener("change", () => saveSettings({ [select.id]: select.value }));
await Promise.all(Object.keys(PROVIDERS).flatMap((provider) => suffixes.map((suffix) => fillModels(provider, suffix))));

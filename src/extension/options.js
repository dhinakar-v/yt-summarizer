import { canSpeak, clearLimits, LIMITS, loadSettings, saveSettings, SPEECH, SPEECH_USE, speechChoices } from "./settings.js";

const $ = (id) => document.getElementById(id);
const MIN_CONTEXT = 32000; // leaves out speech, safety and other models that can't hold a transcript

const JOBS = { audio: "AudioModel", summary: "Model" }; // job -> the setting that holds its model
const SPEECH_MODEL = "SpeechModel"; // the same for a service that reads summaries aloud
const byId = (models) => models.map((m) => m.id).sort();
const isFree = (m) => Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0;
const freeFirst = (models) => ({ Free: byId(models.filter(isFree)), Paid: byId(models.filter((m) => !isFree(m))) });

// `models` returns { group label: model ids } for a job's dropdown, and `voices` returns [{ id, name }].
const PROVIDERS = {
  groq: {
    name: "Groq",
    testUrl: "https://api.groq.com/openai/v1/models",
    suffixes: ["AudioModel", "Model"],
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
    suffixes: ["AudioModel", "Model", SPEECH_MODEL],
    async models(suffix) {
      if (suffix === "AudioModel") {
        const { data } = await getJson("https://openrouter.ai/api/v1/models?output_modalities=transcription");
        return freeFirst(data.filter((m) => !m.id.endsWith(":batch")));
      }
      if (suffix === SPEECH_MODEL) return { Free: byId(await openrouterVoiceModels()) };
      const { data } = await getJson("https://openrouter.ai/api/v1/models");
      return freeFirst(data.filter((m) => m.context_length >= MIN_CONTEXT && m.architecture.output_modalities.join() === "text"));
    },
    async voices(settings) {
      const model = (await openrouterVoiceModels()).find((m) => m.id === settings.openrouterSpeechModel);
      return (model ? voicesOf(model) : []).map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) }));
    },
  },
  fish: {
    name: SPEECH.fish,
    testUrl: "https://api.fish.audio/wallet/self/api-credit", // most keys can't read this, but only a real one is told so
    suffixes: [SPEECH_MODEL],
    models: async () => ({ Free: ["s3-pro-free"] }), // Fish bills a name it doesn't know as its paid model
    needsKeyForVoices: true,
    async voices({ fishKey }) {
      // Designed and licensed voices only, which leaves out copies of real people that users uploaded.
      const query = "language=en&sort_by=score&page_size=40&source=voice_design&source=licensed";
      const { items } = await getJson(`https://api.fish.audio/model?${query}`, fishKey);
      return items.map(({ _id, title, tags }) => ({ id: _id, name: tags.length ? `${title} (${tags.slice(0, 3).join(", ")})` : title }));
    },
  },
  elevenlabs: {
    name: SPEECH.elevenlabs,
    testUrl: "https://api.elevenlabs.io/v1/user/subscription",
    suffixes: [SPEECH_MODEL],
    headers: (key) => ({ "xi-api-key": key }),
    models: async () => ({ Models: ["eleven_v4", "eleven_v3", "eleven_multilingual_v2"] }), // one credit per character each
    needsKeyForVoices: true,
    async voices({ elevenlabsKey }) {
      const url = "https://api.elevenlabs.io/v1/voices";
      const { voices } = await getJson(url, elevenlabsKey, PROVIDERS.elevenlabs.headers).catch((e) => {
        if (!e.lacksPermission) throw e;
        return getJson(url); // anyone can list the standard voices
      });
      return voices.map(({ voice_id, name }) => ({ id: voice_id, name }));
    },
  },
  phonon: { // runs on this PC, so it has no key
    name: SPEECH.phonon,
    suffixes: [SPEECH_MODEL],
    models: async () => ({ "On this PC": ["phonon-31m-en"] }),
    voices: async () => Object.entries(PHONON_VOICES).flatMap(([kind, names]) => names.map((name) => ({ id: name, name: `${name} (${kind})` }))),
  },
};

// Phonon's English voices, apart from its fairy-tale characters. The helper uses a fixed version of the catalog, so they don't change.
const PHONON_VOICES = {
  "British, female": ["Maeve", "Freya", "Pippa", "Elodie-Rose", "Imogen", "Lottie", "Bryony", "Tilly"],
  "British, male": ["Alfie", "Hugh", "Edwin", "Spencer", "Toby", "Teddy", "Reuben"],
  "American, female": ["Zoey", "Juniper", "Everly", "Harper", "Hadley", "Delia", "Marlowe", "Brooklyn"],
  "American, male": ["Easton", "Micah", "Trevor", "Russell", "Preston", "Miles", "Sterling"],
};

const voicesOf = (model) => model.output_modalities[0].supported_parameters.voice?.values ?? [];
async function openrouterVoiceModels() {
  const { data } = await getJson("https://openrouter.ai/api/v1/audio/speech/models");
  return data.filter((m) => m.id.endsWith(":free") && voicesOf(m).length);
}

async function getJson(url, key, headers = (key) => ({ Authorization: `Bearer ${key}` })) {
  const reply = await fetch(url, key ? { headers: headers(key) } : {});
  if (reply.ok) return reply.json();
  const body = await reply.json().catch(() => null);
  // The key is real, but isn't allowed to do this. ElevenLabs and Fish Audio each have their own way to say so.
  const lacksPermission = body?.detail?.status === "missing_permissions" || body?.code === "api_key_scope_forbidden";
  throw Object.assign(new Error(`Error ${reply.status}`), { status: reply.status, lacksPermission });
}

// Lookups overlap, so only the latest one for each part of the page may change it.
const latest = {};
function startLookup(part) {
  const turn = latest[part] = (latest[part] ?? 0) + 1;
  return () => latest[part] === turn;
}

const rejected = (error) => [401, 403].includes(error.status) && !error.lacksPermission;
const NO_USER_ACCESS = "This key can't read your credits. In ElevenLabs, set its User permission to Access.";

function setStatus(id, text, kind = "") {
  $(id).textContent = text;
  $(id).className = `status ${kind}`;
}

async function fillModels(provider, suffix) {
  const id = provider + suffix, select = $(id), status = `${id}Status`, { name, models, needsKeyToList } = PROVIDERS[provider];
  const isLatest = startLookup(id);
  const { [id]: chosen, [`${provider}Key`]: key } = await loadSettings();
  if (!isLatest()) return;
  const option = (model) => new Option(model, model, false, model === chosen);
  select.replaceChildren(option(chosen));
  if (needsKeyToList && !key) return setStatus(status, `Add a ${name} key to see its other models.`);
  try {
    const groups = await models(suffix, key);
    if (!isLatest()) return;
    const listed = Object.values(groups).flat().includes(chosen);
    select.replaceChildren(...(listed ? [] : [option(chosen)]), ...Object.entries(groups).map(([label, ids]) => {
      const group = Object.assign(document.createElement("optgroup"), { label });
      group.append(...ids.map(option));
      return group;
    }));
    setStatus(status, listed ? "" : `${name} no longer lists this model. Pick another one.`, listed ? "" : "bad");
  } catch (e) {
    if (isLatest()) setStatus(status, rejected(e) ? `${name} rejected the saved key, so its models can't be listed.`
      : `Couldn't load the model list from ${name}. Reload this page to try again.`, "bad");
  }
}

async function fillVoices(service) {
  const id = `${service}Voice`, select = $(id), status = `${id}Status`, { name, voices, needsKeyForVoices } = PROVIDERS[service];
  const isLatest = startLookup(id), settings = await loadSettings(), chosen = settings[id];
  if (!isLatest()) return;
  select.replaceChildren(new Option(chosen, chosen));
  if (needsKeyForVoices && !settings[`${service}Key`]) return setStatus(status, `Add a${/^[AEIOU]/.test(name) ? "n" : ""} ${name} key to see its voices.`);
  try {
    const found = await voices(settings), listed = found.some((v) => v.id === chosen);
    if (!isLatest()) return;
    select.replaceChildren(...(listed ? [] : [new Option(chosen, chosen)]), ...found.map((v) => new Option(v.name, v.id)));
    select.value = chosen;
    setStatus(status, listed ? "" : `${name} no longer lists this voice. Pick another one.`, listed ? "" : "bad");
  } catch (e) {
    if (isLatest()) setStatus(status, rejected(e) ? `${name} rejected the saved key, so its voices can't be listed.`
      : `Couldn't load the voices from ${name}. Reload this page to try again.`, "bad");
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
  for (const suffix of PROVIDERS.groq.suffixes) {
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
  const isLatest = startLookup("openrouterLimits");
  const { openrouterKey: key } = await loadSettings(), { suffixes } = PROVIDERS.openrouter;
  const show = (suffix, { text, kind }) => setStatus(`openrouter${suffix}Limits`, text, kind);
  if (!isLatest()) return;
  if (!key) return suffixes.forEach((suffix) => show(suffix, { text: "" }));
  let lines;
  try {
    const { data } = await getJson(PROVIDERS.openrouter.testUrl, key);
    const settings = await loadSettings();
    const use = await speechUse("openrouter");
    lines = suffixes.map((suffix) => {
      const line = openrouterLimits(settings[`openrouter${suffix}`], data);
      return suffix === SPEECH_MODEL ? joinLimits(use.refusal, line, use.today) : line;
    });
  } catch (e) {
    const text = rejected(e) ? "OpenRouter rejected the saved key, so your usage can't be shown."
      : "Couldn't load your usage from OpenRouter. Reload this page to try again.";
    lines = suffixes.map(() => ({ text, kind: "bad" }));
  }
  if (!isLatest()) return;
  suffixes.forEach((suffix, i) => show(suffix, lines[i]));
}

const joinLimits = (...lines) => ({ text: lines.map((l) => l.text).filter(Boolean).join(" "), kind: lines.some((l) => l.kind === "bad") ? "bad" : "" });

/** What this browser recorded about a speech service: its refusals and what it made today. */
async function speechUse(service) {
  const id = SPEECH_USE + service, saved = (await chrome.storage.local.get(id))[id];
  const isToday = saved?.day === new Date().toDateString(), { requests, characters } = isToday ? saved : { requests: 0, characters: 0 };
  const { refusedAt = 0, retrySeconds = 0 } = saved ?? {}, retry = refusedAt + retrySeconds * 1000;
  return {
    refusal: retry > Date.now() ? { text: `Limit reached. Try again after ${resetTime(retry)}.`, kind: "bad" }
      : new Date(refusedAt).toDateString() !== new Date().toDateString() ? { text: "" } : { text: `Last refused for its limit ${clock(refusedAt)}.` },
    today: { text: `${count(requests)} ${requests === 1 ? "recording" : "recordings"} and ${count(characters)} characters today in this browser.` },
  };
}

async function showFishLimits() {
  const { fishKey } = await loadSettings(), { refusal, today } = await speechUse("fish");
  const { text, kind } = joinLimits(refusal, today, { text: "Fish Audio doesn't publish a limit or a reset time for its free model." });
  setStatus("fishSpeechModelLimits", fishKey ? text : "", kind);
}

async function showPhononUse() {
  const { today } = await speechUse("phonon");
  setStatus("phononSpeechModelLimits", `No limit, since it runs on this PC. ${today.text}`);
}

async function showElevenLabsLimits() {
  const isLatest = startLookup("elevenlabsLimits"), { elevenlabsKey: key } = await loadSettings();
  const show = ({ text, kind }) => setStatus("elevenlabsSpeechModelLimits", text, kind);
  if (!isLatest()) return;
  if (!key) return show({ text: "" });
  let credits;
  try {
    const account = await getJson(PROVIDERS.elevenlabs.testUrl, key, PROVIDERS.elevenlabs.headers);
    const { character_count: used, character_limit: limit, next_character_count_reset_unix: resets } = account, left = Math.max(limit - used, 0);
    credits = { text: `${count(left)} of ${count(limit)} credits left, and each character uses one.${resets ? ` Resets ${resetTime(resets * 1000)}.` : ""}`, kind: left > 0 ? "" : "bad" };
  } catch (e) {
    credits = { kind: "bad", text: e.lacksPermission ? NO_USER_ACCESS : rejected(e) ? "ElevenLabs rejected the saved key, so your usage can't be shown."
      : "Couldn't load your usage from ElevenLabs. Reload this page to try again." };
  }
  const { refusal, today } = await speechUse("elevenlabs");
  if (isLatest()) show(joinLimits(refusal, credits, today));
}

/** Who reads summaries aloud. Only the primary does, unless it fails. */
async function showListen() {
  const settings = await loadSettings(), { listenPrimary: first, listenFallback: second } = settings;
  $("listenPrimary").value = first;
  $("listenFallback").value = second;
  for (const option of $("listenFallback").options) option.disabled = option.value === first;
  for (const [service, name] of Object.entries(SPEECH)) {
    const role = service === first ? "primary" : service === second ? "fallback" : "not used";
    document.querySelector(`label[for=${service}SpeechModel]`).textContent = `${name} model (${role})`;
  }
  const missing = speechChoices(settings).filter((choice) => !canSpeak(choice)).map(({ service }) => SPEECH[service]);
  const roles = `${SPEECH[first]} reads your summaries. ${second === "none" ? "There is no fallback."
    : `If it fails or hits a limit, ${SPEECH[second]} reads the whole summary instead.`}`;
  setStatus("listenStatus", missing.length ? `${roles} Add a key above for ${missing.join(" and ")}.` : roles, missing.length ? "bad" : "");
}

async function pickPrimary() {
  const { listenPrimary: before, listenFallback } = await loadSettings(), listenPrimary = $("listenPrimary").value;
  await saveSettings({ listenPrimary, listenFallback: listenFallback === listenPrimary ? before : listenFallback });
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
  const { name, testUrl, headers } = PROVIDERS[provider], status = `${provider}Status`;
  setStatus(status, "Checking…");
  try {
    await getJson(testUrl, (await loadSettings())[`${provider}Key`], headers).catch((e) => {
      if (provider !== "fish" || !e.lacksPermission) throw e;
    });
    setStatus(status, `${name} accepted this key.`, "good");
  } catch (e) {
    setStatus(status, e.lacksPermission ? NO_USER_ACCESS : rejected(e) ? `${name} rejected this key.` : `Couldn't check with ${name}. ${e.message}`, "bad");
  }
}

function mask(key) {
  if (key.length < 16) return "••••••••";
  return `${key.match(/^(gsk_|sk-or-v1-|sk-fish-|sk_)/)?.[0] ?? ""}••••••••${key.slice(-4)}`;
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
  const { needsKeyToList, needsKeyForVoices, suffixes } = PROVIDERS[provider];
  if (needsKeyToList) suffixes.forEach((suffix) => fillModels(provider, suffix));
  if (needsKeyForVoices) fillVoices(provider);
  Object.keys(JOBS).forEach(showFallback);
}

const settings = await loadSettings();
for (const [provider, { name }] of Object.entries(PROVIDERS)) {
  const field = document.querySelector(`.key[data-provider=${provider}]`);
  if (!field) continue;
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
showListen();
$("listenPrimary").addEventListener("change", pickPrimary);
for (const select of document.querySelectorAll("select:not(#listenPrimary)")) select.addEventListener("change", () => saveSettings({ [select.id]: select.value }));
showGroqLimits();
showOpenRouterLimits();
showFishLimits();
showElevenLabsLimits();
showPhononUse();
chrome.storage.onChanged.addListener((changes) => {
  const changed = Object.entries(changes), jobEnded = changed.some(([key, { newValue }]) =>
    key.startsWith("job:") && ["done", "error"].includes(newValue?.status));
  const about = (service) => changed.some(([key]) => key.startsWith(service) || key === SPEECH_USE + service);
  if (about("groq")) showGroqLimits();
  if (jobEnded || about("openrouter")) showOpenRouterLimits();
  if (about("fish")) showFishLimits();
  if (about("elevenlabs")) showElevenLabsLimits();
  if (about("phonon")) showPhononUse();
  if (changed.some(([key]) => /^listen(Primary|Fallback)$|^(fish|elevenlabs|openrouter)Key$/.test(key))) showListen();
  if (changed.some(([key]) => key === "openrouterSpeechModel")) fillVoices("openrouter");
});
await Promise.all([
  ...Object.entries(PROVIDERS).flatMap(([provider, { suffixes }]) => suffixes.map((suffix) => fillModels(provider, suffix))),
  ...Object.keys(SPEECH).map(fillVoices),
]);

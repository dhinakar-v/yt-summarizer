# YT Summarize

Summarize the YouTube video you're watching, in a browser side panel, while it keeps playing.

YT Summarize is a Brave extension with a small local helper for Windows. It uses your own [Groq](https://console.groq.com) or [OpenRouter](https://openrouter.ai) API key, and both services have free models.

## Features

- A short overview, key takeaways and a section-by-section breakdown, with timestamps that jump to that point in the video.
- Transcripts from the audio or from YouTube's captions, your choice for each video.
- Summaries in English, Hindi, Tamil, Telugu, Kannada, Malayalam, Bengali, Marathi, Gujarati or Punjabi.
- Groq or OpenRouter as the primary provider for each job, with the other as an automatic fallback.
- A recording of any English summary in a natural voice from Fish Audio, ElevenLabs, OpenRouter or a model that runs on your PC, made when you ask for it.
- Your usage and limits for each model in settings, with the time they reset when the provider reports it.
- The last 50 summaries saved on your PC, so a video isn't summarized again unless you ask.
- Nothing running in the background. The browser starts the helper when it's needed, and it exits when it's done.

## Requirements

- Windows and [Brave](https://brave.com). It has only been tested in Brave on Windows 11.
- [uv](https://docs.astral.sh/uv/getting-started/installation/), which installs the Python packages for you.
- [Node.js](https://nodejs.org), which yt-dlp uses to read YouTube pages.
- An API key from [Groq](https://console.groq.com/keys) or [OpenRouter](https://openrouter.ai/settings/keys). With both, each can be the other's fallback.
- Optional, to listen to summaries: a key from [Fish Audio](https://fish.audio/app/api-keys) or [ElevenLabs](https://elevenlabs.io/app/settings/api-keys). An OpenRouter key works for this too, and Phonon needs none.

## Install

1. Download the zip from the [latest release](https://github.com/dhinakar-v/yt-summarizer/releases/latest) and extract it into a folder you'll keep.
2. In that folder, the one with `install.ps1`, register the helper from PowerShell:

   ```powershell
   powershell -ExecutionPolicy Bypass -File install.ps1
   ```

3. Open `brave://extensions`, turn on **Developer mode**, select **Load unpacked**, and choose the `extension` folder.
4. Select the extension's toolbar icon on a YouTube video, then **Add an API key**.

After updating the files, select **Reload** on the extension's card on `brave://extensions`. The helper updates by itself, and the two have to match.

If you move the folder, run `install.ps1` again and load the extension from its new location.

To run from a clone of this repository instead, do the same steps inside its `src` folder.

**Updating from an older copy:** the files in the repository moved into `src`. Run `install.ps1` from the new location, then load the new `extension` folder without removing the old extension first. Removing it deletes your saved API keys.

## Audio or captions

| You pick | What happens |
|---|---|
| Audio | The primary provider transcribes it, then the fallback, then YouTube's captions. Videos over 30 minutes go straight to captions. |
| Captions | YouTube's captions, with no length limit. If there are none, you can switch to audio or paste a transcript. |

The panel says when a fallback was used, and why. Free models have their own rate limits, and free OpenRouter models can be busy.

## Usage and limits

In settings, each provider has a row with its role, the chosen model or voice and what is left of its limit. Open the row to change the model and see the details. Problems, such as a reached limit or a rejected key, show in red on the row itself.

These are the limits it shows for providers with a key:

| Provider | What it shows | Where it comes from |
|---|---|---|
| Groq | Daily requests left, when they reset, and the tokens per minute limit. After a refusal, when to try again. | Groq's last reply to a job, so there's nothing to show until the first one, and use by other apps since then isn't counted. |
| OpenRouter | For a free model, daily requests left and when they reset. For a paid one, what the key spent, and what's left of its cap if it has one. | Looked up when settings opens and after each job. This doesn't use up any requests. |

Groq doesn't report every limit, such as audio seconds per day. Its [limits page](https://console.groq.com/settings/limits) lists them all.

## Listen to a summary

1. In settings, under **Listen**, pick a primary service and, if you like, a fallback. Each has its own model and voice. Fish Audio is the primary and OpenRouter the fallback until you change them.
2. In the side panel, choose **Open full page**, then **Listen** at the top of the page.

The helper has the summary read in parts, and a bar shows how far it is. Playback starts when every part is ready. Then you can pause, skip 10 seconds or a part, move to any point, and change the speed and volume.

- Nothing is recorded until you choose **Listen**, and only the primary service is used. If it fails, the fallback reads the whole summary, so the voice doesn't change halfway.
- It reads the summary, not the transcript. Only English summaries have the button for now.
- The recordings are kept with the summary, so listening again uses none of your limit, even if the fallback made them. Another voice, model or service, or summarizing the video again, makes new ones.
- After a failure, **Try again** only makes the parts that are missing.

| Service | Free use | What settings shows |
|---|---|---|
| Fish Audio | Its free model, which it offers for testing, prototyping and development under fair use. It publishes no limit. | What this browser recorded today, and any refusal |
| ElevenLabs | Monthly credits, one per character, for personal use | Credits left, when they reset, and what this browser recorded today |
| OpenRouter | Its free voice models, which share the free daily requests | Daily requests left, when they reset, and what this browser recorded today |
| Phonon | No limit and no key, since it runs on your PC | What this browser recorded today |

[Phonon](https://huggingface.co/gradium/phonon-31m-en) is an open English voice model by Gradium, under the Apache 2.0 license. The first time you listen with it, the helper downloads the model, about 65 MB, from Hugging Face, and each voice when you first use it. After that it works offline. On Intel and AMD PCs it needs a processor with AVX2.

The helper checks your ElevenLabs credits first and stops if there are too few. For that, the key needs **Access** to **User** as well as **Text to Speech**.

## Privacy

- API keys are stored unencrypted in your browser profile, and each is sent only to its own provider.
- The audio goes to the provider that transcribes it, and the transcript goes to the provider that summarizes it.
- Groq's last reported limits are kept in your browser profile until you delete the Groq key.
- How much each voice service recorded today is counted in your browser profile.
- When you choose **Listen**, the summary goes to the voice service you picked, or to its fallback. Check their terms: free plans may keep what you send or use it to improve their models. Phonon reads the summary on your PC and sends it nowhere.
- Summaries, pages, transcripts and recordings are kept in `%TEMP%\yt-summarize`. Clearing the temp folder removes them. Phonon's files are kept in `%USERPROFILE%\.cache\huggingface`.
- There is no analytics and no server of its own.

## Change the summary format

Edit `helper/summary_rules.md`. It applies to every model from the next summary on. Keep `{language}`, `{takeaways}` and `{sections}`, which are filled in for each video.

## Troubleshooting

- **Downloads stop working:** YouTube changes often. Run `install.ps1` again to update yt-dlp.
- **"The helper isn't installed":** run `install.ps1`, then try again.

## Uninstall

Run `powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall`, then remove the extension on `brave://extensions`.

## Development

You need [uv](https://docs.astral.sh/uv/) and Node.js 24.15 or later.

```powershell
uv sync          # creates .venv with Python 3.12
npm install
npm run check    # everything CI checks
```

| Path | What it holds |
|---|---|
| `src/extension/` | The side panel, full summary page, settings page and background script |
| `src/helper/host.py` | The native messaging helper: download, transcribe, summarize, record, save |
| `src/helper/summary_rules.md` | The summary format |
| `src/install.ps1` | Registers the helper with Brave |
| `tests/python/`, `tests/js/` | Unit tests. Each side must keep at least 90% coverage. |
| `scripts/build.py` | Packages `src/` into `dist/`, which git ignores |

| Command | What it does |
|---|---|
| `npm run check:py` | ruff, black and pytest with coverage |
| `npm run check:js` | ESLint, html-validate and Vitest with coverage |
| `npm run audit` | pip-audit and npm audit |
| `npm run build` | Writes the release zip and its checksum to `dist/` |

### Contributing a change

1. Branch from `main`. Start the name with `feature/`, `fix/`, `docs/` or `chore/`.
2. Run `npm run check`.
3. Open a pull request. CI runs the same checks, with the Python tests on Windows.

### Releasing

1. In a pull request, set the new `version` in `src/extension/manifest.json`.
2. After it's merged, tag that commit on `main` with the same version and push the tag, for example `git tag v0.1.1` and `git push origin v0.1.1`.

GitHub Actions checks the tag, then publishes a release with the zip and its SHA-256 checksum.

## License

[MIT](LICENSE)

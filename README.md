# YT Summarize

Summarize the YouTube video you're watching, in a browser side panel, while it keeps playing.

YT Summarize is a Brave extension with a small local helper for Windows. It uses your own [Groq](https://console.groq.com) or [OpenRouter](https://openrouter.ai) API key, and both services have free models.

## Features

- A short overview, key takeaways and a section-by-section breakdown, with timestamps that jump to that point in the video.
- Transcripts from the audio or from YouTube's captions, your choice for each video.
- Summaries in English, Hindi, Tamil, Telugu, Kannada, Malayalam, Bengali, Marathi, Gujarati or Punjabi.
- Groq or OpenRouter as the primary provider for each job, with the other as an automatic fallback.
- Your usage and limits under each model in settings, with the time they reset.
- The last 50 summaries saved on your PC, so a video isn't summarized again unless you ask.
- Nothing running in the background. The browser starts the helper when it's needed, and it exits when it's done.

## Requirements

- Windows and [Brave](https://brave.com). It has only been tested in Brave on Windows 11.
- [uv](https://docs.astral.sh/uv/getting-started/installation/), which installs the Python packages for you.
- [Node.js](https://nodejs.org), which yt-dlp uses to read YouTube pages.
- An API key from [Groq](https://console.groq.com/keys) or [OpenRouter](https://openrouter.ai/settings/keys). With both, each can be the other's fallback.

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

Settings shows a line under each model whose provider has a key:

| Provider | What it shows | Where it comes from |
|---|---|---|
| Groq | Requests left today, when they're full again, and the tokens per minute limit. After a refusal, when to try again. | Groq's last reply to a job, so there's nothing to show until the first one, and use by other apps since then isn't counted. |
| OpenRouter | For a free model, today's free requests and when they reset. For a paid one, what the key spent, and what's left of its cap if it has one. | Looked up when settings opens and after each job. This doesn't use up any requests. |

Groq doesn't report every limit, such as audio seconds per day. Its [limits page](https://console.groq.com/settings/limits) lists them all.

## Read a summary aloud

Choose **Listen** at the top of a summary's full page. A bar opens with play, pause and skip buttons, the voice and the speed. Pitch, volume, keyboard shortcuts and a reset are under **More options**. To start somewhere else, point at a heading or point and choose the play button beside it.

- It reads the summary, not the transcript, and marks each sentence as it goes.
- Only voices installed on your PC are listed, and only those for the summary's language. To add one, open **Settings > Time & language > Speech** in Windows and look under **Manage voices**. Windows doesn't have a voice for every language.
- Your choices are saved in the browser that opens the page.
- Pages saved before this feature don't have the button. Summarize the video again to add it.

## Privacy

- API keys are stored unencrypted in your browser profile, and each is sent only to its own provider.
- The audio goes to the provider that transcribes it, and the transcript goes to the provider that summarizes it.
- Groq's last reported limits are kept in your browser profile until you delete the Groq key.
- Summaries, pages and transcripts are kept in `%TEMP%\yt-summarize`. Clearing the temp folder removes them.
- Reading aloud uses voices on your PC, so the text isn't sent anywhere.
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
| `src/extension/` | The side panel, settings page and background script |
| `src/helper/host.py` | The native messaging helper: download, transcribe, summarize, save |
| `src/helper/summary_rules.md` | The summary format |
| `src/helper/reader.js`, `reader.css` | The reader that `host.py` embeds in each full page |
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

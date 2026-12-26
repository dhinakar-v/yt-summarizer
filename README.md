# YT Summarize

Summarize the YouTube video you're watching, in a browser side panel, while it keeps playing.

YT Summarize is a Brave extension with a small local helper for Windows. It uses your own [Groq](https://console.groq.com) or [OpenRouter](https://openrouter.ai) API key, and both services have free models.

## Features

- A short overview, key takeaways and a section-by-section breakdown, with timestamps that jump to that point in the video.
- Transcripts from the audio or from YouTube's captions, your choice for each video.
- Summaries in English, Hindi, Tamil, Telugu, Kannada, Malayalam, Bengali, Marathi, Gujarati or Punjabi.
- Groq or OpenRouter as the primary provider for each job, with the other as an automatic fallback.
- The last 50 summaries saved on your PC, so a video isn't summarized again unless you ask.
- Nothing running in the background. The browser starts the helper when it's needed, and it exits when it's done.

## Requirements

- Windows and [Brave](https://brave.com). It has only been tested in Brave on Windows 11.
- [uv](https://docs.astral.sh/uv/getting-started/installation/), which installs the Python packages for you.
- [Node.js](https://nodejs.org), which yt-dlp uses to read YouTube pages.
- An API key from [Groq](https://console.groq.com/keys) or [OpenRouter](https://openrouter.ai/settings/keys). With both, each can be the other's fallback.

## Install

1. Download or clone this repository into a folder you'll keep.
2. In that folder, register the helper from PowerShell:

   ```powershell
   powershell -ExecutionPolicy Bypass -File install.ps1
   ```

3. Open `brave://extensions`, turn on **Developer mode**, select **Load unpacked**, and choose the `extension` folder.
4. Select the extension's toolbar icon on a YouTube video, then **Add an API key**.

If you move the folder, run `install.ps1` again and reload the extension from its new location.

## Audio or captions

| You pick | What happens |
|---|---|
| Audio | The primary provider transcribes it, then the fallback, then YouTube's captions. Videos over 30 minutes go straight to captions. |
| Captions | YouTube's captions, with no length limit. If there are none, you can switch to audio or paste a transcript. |

The panel says when a fallback was used, and why. Free models have their own rate limits, and free OpenRouter models can be busy.

## Privacy

- API keys are stored unencrypted in your browser profile, and each is sent only to its own provider.
- The audio goes to the provider that transcribes it, and the transcript goes to the provider that summarizes it.
- Summaries, pages and transcripts are kept in `%TEMP%\yt-summarize`. Clearing the temp folder removes them.
- There is no analytics and no server of its own.

## Change the summary format

Edit `helper/summary_rules.md`. It applies to every model from the next summary on. Keep `{language}`, `{takeaways}` and `{sections}`, which are filled in for each video.

## Troubleshooting

- **Downloads stop working:** YouTube changes often. Run `install.ps1` again to update yt-dlp.
- **"The helper isn't installed":** run `install.ps1`, then try again.

## Uninstall

Run `powershell -ExecutionPolicy Bypass -File install.ps1 -Uninstall`, then remove the extension on `brave://extensions`.

## Development

| Path | What it holds |
|---|---|
| `extension/` | The side panel, settings page and background script. There is no build step. |
| `helper/host.py` | The native messaging helper: download, transcribe, summarize, save |
| `helper/summary_rules.md` | The summary format |

Run the tests with `uv run --with pytest pytest helper`.

## License

[MIT](LICENSE)

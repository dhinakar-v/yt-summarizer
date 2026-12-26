# YT Summarize

A Brave side panel that summarizes the YouTube video you're watching. The transcript comes from the audio or from YouTube's captions. Groq and OpenRouter models do the transcribing and write the summary. Nothing runs in the background: Brave starts a small helper for each job, and it exits when the job ends.

## Set up

You need `uv` and Node.js.

1. In PowerShell, in this folder, run `powershell -ExecutionPolicy Bypass -File install.ps1`.
2. Open `brave://extensions`, turn on **Developer mode**, select **Load unpacked**, and choose the `extension` folder.
3. Open the side panel on a video, select **Settings**, and add your API keys. Brave stores them unencrypted in your profile.

## How it chooses

Transcription and summary each have a primary provider, Groq or OpenRouter, which you set in **Settings** along with the models. The other provider is the fallback, and needs its own API key.

| You pick | What happens |
|---|---|
| Audio | The primary provider transcribes it, then the fallback, then YouTube's captions. Videos over 30 minutes go straight to captions. |
| Captions | YouTube's captions, with no length limit. If there are none, you can switch to audio or paste a transcript. |

The panel says when a fallback was used, and why.

## Change the summary format

Edit `helper/summary_rules.md`. It applies to every model from the next summary on. Keep `{language}`, `{takeaways}` and `{sections}`, which are filled in for each video.

## Troubleshooting

- **Downloads stop working:** YouTube changes often. Rerun `install.ps1` to update yt-dlp.
- **An old summary is gone:** the newest 50 videos are kept in `%TEMP%\yt-summarize`, and nowhere else. Clearing the temp folder removes them.

## Tests

`uv run --with pytest pytest helper`

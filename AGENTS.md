# YT Summarize: instructions for coding agents

A Brave side panel (`src/extension/`) that starts a Python native messaging helper (`src/helper/host.py`) on Windows to summarize YouTube videos. The [README](README.md) covers setup, folders, commands and releasing.

## Workflow

- Never commit to `main`. Work on a `feature/`, `fix/`, `docs/` or `chore/` branch and open a pull request.
- Write commit messages as [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/).
- Run `npm run check` before pushing. CI runs the same checks.
- Only a maintainer pushes `v*` tags, because a tag publishes a release.

## Code

- Python: black and ruff at 120 columns, Python 3.11 syntax. Fix ruff findings instead of adding ignores to `ruff.toml`. When a finding is deliberate, use `# noqa: CODE` and give the reason.
- JavaScript: plain ES modules with no build step and no runtime packages. The browser loads `src/extension/` as it is.
- Everything tracked in `src/` ships to users. Keep tests and tools out of it.

## Tests

- Python and JavaScript must each keep at least 90% coverage, branches included. Don't exclude files to reach it.
- Tests never call YouTube, Groq or OpenRouter. Use the fakes in `tests/python/test_job.py` and `tests/js/fakes.js`.
- JavaScript tests load the real HTML pages, so changing an element's id or class can break them.

## Easy to get wrong

- Python dependencies are listed twice: at the top of `src/helper/host.py` for users, and in `pyproject.toml` for development. Change both, then run `uv lock`. A test compares them.
- `src/extension/manifest.json` holds the only version number. Leave the `version` in `pyproject.toml` alone.
- Don't change `key` in the manifest. It fixes the extension ID that `install.ps1` allows, and a new ID would lose users' saved settings.
- The helper's stdout carries native messages. Print to stderr only.
- API keys must never reach session storage, saved summaries or logs.
- `install.ps1` changes the registry and the user's installed helper. Don't run it unless asked.

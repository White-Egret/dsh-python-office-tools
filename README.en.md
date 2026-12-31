# dsh-python-office-tools

Bridges a local Python environment into 12 AI tools for the DeepSeek Harness (DSH), with the installer built into the plugin — no DSH-Desktop required.

中文版本：[README.md](./README.md)

> **Provenance**: this plugin was originally the Python capability bridge shipped inside [White-Egret/DSH-Desktop](https://github.com/White-Egret/DSH-Desktop) (`py-bridge` + `py-bridge-bundle`; the desktop app's "basic install" installed dependencies, released code and wrote config). It is now standalone: the installer responsibilities (Python detection / venv / pip installs / releasing the .py files / self-filling spawn parameters) live in the plugin itself. The twelve Python sources under `py-bridge/` and the bridge protocol are carried over verbatim from the upstream project, with thanks.

## Features

12 tools: `convert_file_to_markdown` (three-route engine), `convert_files_to_markdown` (batch, local engines only), `markitdown_capabilities`, `read_docx_text` / `generate_word_report`, `read_pptx_outline` / `add_resized_image_to_pptx`, `read_excel_data` / `create_styled_excel`, `execute_python_sandbox` (restricted sandbox), `get_python_environment_info` / `describe_python_capabilities`.

**Sandbox boundaries** (`execute_python_sandbox`): imports of os / sys / subprocess / socket / io / pathlib and other system, network and path modules are blocked (`SandboxImportBlocked`); eval / exec / compile are removed and `__import__` is a whitelist-guarded importer. **The built-in `open` and the whitelisted document libraries can read and write files by path — the sandbox is not a file-permission boundary** (file permissions belong to DSH's own sandbox/approval layer).

Three conversion routes: **fast** (local anydoc preferred, markitdown fallback — DOCX/CSV/clean text-layer PDF/LaTeX) → **structural** (cloud engines: optional paid DeepSeek OCR, free OXR fallback — two-column/table/exam-sheet documents) → **accuracy** (pages rendered to images, read by the agent — verbatim quotes, early printed books, handwriting). Vertical text and OCR-hidden text layers are detected automatically; early prints route to accuracy with transcription rules.

## DeepSeek OCR (paid fourth engine, off by default)

The settings page **Settings → Python Office Tools** has a "DeepSeek OCR" switch:

- **When on**: modern structural documents (tables / vertical text / dictionaries / modern scans) go through the official DeepSeek OCR API (`api.deepseek.com/v1/tools/ocr`, **¥1.5 per 1,000 pages**, billed by successfully recognized pages; every result's note states the page count and estimated cost). Output matching early-print signals (long-s misread as f) automatically upgrades to agent vision; failures / missing key / insufficient balance fall back to the free OXR — never an error.
- **When off (default)**: behaviour is exactly as if the engine did not exist — zero cost. `prefer="layout"` always means the free OXR and never enters the paid path.
- **API key**: this page never stores the key. It is read from the `DSH_DEEPSEEK_API_KEY` environment variable, then `<DSH_HOME>\.credentials.yaml` (`DEEPSEEK_API_KEY` field); the settings page only shows "detected (source) / not detected".
- The switch is persisted in `<DSH_HOME>/py-bridge-office-tools/plugin-settings.json` and is wiped when the plugin is uninstalled (a reinstall starts from the default: off).

## Installation

Prerequisite: **Python ≥ 3.10** — an existing interpreter is reused (never reinstalled). When none exists, click the **"Install Python"** button on the settings page: the latest stable release is resolved from python.org (**within the toolchain's bound**: markitdown requires <3.15, so the installer picks a 3.14-series patch — installing 3.15+ would make pip resolve markitdown back to the pre-extras 0.0.2 build, which drags pandas/dateutil/tzdata in as its own dependencies and breaks the dependency boundary the desktop app verified). The installer's SHA-256 is fetched from the official release page and strictly verified, then a silent per-user `/passive` install runs with no UAC prompt — and every step (download / verify / install / dependencies) scrolls in the "Task" card. After installing, the **landing directory is verified**: since 3.15 the official full installer is deprecated and may ignore a custom `TargetDir` (returning success yet installing to the default place) — the plugin aborts and reports the actual location instead of silently accepting it. Fill in **"Install location"** first (empty = official default; validation mirrors the desktop app: system dirs, the whole Program Files tree, drive roots and UNC paths are refused at save time and never silently fall back), or click **"Browse…"** to pick via the system folder dialog (shown when the host mounts a native picker; the pick is validated and saved immediately). Installing the interpreter is deliberately **not** automatic on first load — an unattended install would beat the user filling in the directory (real-world feedback, 2026-11-18). You can pin an interpreter via `pythonPath` — if the pinned one is unusable the plugin reports an error instead of silently installing a different one.

**Installer cache**: once the official installer passes verification it is stored under **`dsh-python\` inside the npm cache directory** (the location is resolved by asking npm itself — `npm config get cache` — which is the same "npm cache location" the desktop app configures, right next to the desktop app's `dsh-office\` installer cache; deliberately *not* under DSH_HOME, so every big installer file lives in one cleanable place). Installing the same version again **reuses it instead of downloading** (the settings page's "Installer cache" row shows how many packages are cached and how large they are). The cache-hit criterion is "the local file's SHA-256 equals the SHA-256 just fetched from the official release page" — a mismatch is deleted and re-downloaded, so an installer of unknown provenance is never executed (same discipline as the desktop app's OnlyOffice installer cache). Downloads resume where they stopped (up to 4 attempts), so a flaky link no longer wastes every byte already fetched. **pip's package cache lives under the same root** (`dsh-python\pip-cache\`, via `PIP_CACHE_DIR`, never touching the user's pip.conf) — reinstalling dependencies hits the cache in seconds, and one directory cleanup covers installers and wheels alike. Override the location with `installerCacheDir`.

```sh
dsh plugin --profile <name> add <dir|tarball|package-name>
```

### Install from npm (recommended)

```sh
dsh plugin --profile <name> add dsh-python-office-tools
```

### Install from GitHub

This repository *is* the plugin; DSH can install bundles straight from a Git repository (pin a commit for reproducibility, so a moving branch can never change what you get):

```sh
# pin a commit (recommended: reproducible)
dsh plugin --profile <name> add github:White-Egret/dsh-python-office-tools#<commit>

# or the latest of the branch (a branch move changes what you get)
dsh plugin --profile <name> add github:White-Egret/dsh-python-office-tools
```

### Install from a tarball

The Releases page ships a packed `.tgz` (equivalent to the `npm pack` output):

```sh
dsh plugin --profile <name> add ./dsh-python-office-tools-1.2.10.tgz
```

> The repository is **public**: installing from Git is open to everyone; you can also use the npm install above and skip the manual download.

### Install from a local directory (development)

```sh
dsh plugin --profile <name> add D:\path\to\dsh-python-office-tools
```

First load auto-provisions in the background (never blocks DSH startup): releases `py-bridge/*.py` into `<DSH_HOME>/py-bridge-office-tools/` → creates an isolated venv (`<DSH_HOME>/py-venv-office-tools/`) → `pip install`s the basic set + `dsh-python-bridge` → spawns the bridge and registers the 12 tools.

> **Installed ≠ ready — don't restart yet.** The plugin page showing "installed" only means the npm layer is done; the provisioning above (venv creation + dependency download) is still running in the background and typically takes a few minutes. Open **Settings → "Python Office Tools"** and wait until the **basic dependencies row reads "complete (12 tools available)" and the bridge-process row reads "running (12 tools registered)"** — progress scrolls line by line in the "Task" card — before restarting DSH. **Restarting mid-flight interrupts pip**: an interrupted provisioning writes no success stamp, so the next start treats it as a reinstall — it wipes the half-built venv and rebuilds **from a clean baseline** (no resume; the pip cache speeds it up, but the completed download/extract work is wasted). If you do interrupt it, nothing is corrupted — just let the next run finish.

## Where the settings live

**Settings → "Python Office Tools"** (a first-level settings page, listed after all built-in ones). Everything happens there: installing Python, choosing the install location, installing/removing the data-analysis extras, the DeepSeek OCR switch, and the live task log.

The plugin's own page (left sidebar → Plugins → this plugin) keeps a short status summary pointing at that settings page — the full settings are not there, so nobody has to scroll to find them.

## Data-analysis extras (optional)

Settings → **Python Office Tools** installs `pandas / python-dateutil / tzdata` with one click (same venv, system Python untouched).

**About numpy**: it is not part of that install list — markitdown unconditionally imports `magika`, and `magika → onnxruntime` hard-depends on numpy, so numpy is present from the basic install anyway. **"Uninstall extras" removes only the three above and keeps numpy**: without numpy, onnxruntime does not raise a Python error but crashes the process with an access violation (0xC0000005), so even `import markitdown` segfaults. After uninstalling, the plugin runs a health check through its *own* conversion path (the bridge's magika stub + lazy MarkItDown construction), not a bare `import markitdown`.

> **Known platform issue (upstream; the plugin tools are unaffected)**: on some Python 3.14 / Windows machines the `magika → onnxruntime` native extension crashes the process during initialization (`0xC0000005`), so a bare `import onnxruntime` / `import magika` / `import markitdown` dies before Python can raise anything. The plugin never needs onnxruntime: the bridge installs a magika stub before importing markitdown, so all 12 tools and document conversion work. **Since 1.2.6** provisioning also drops the same stub into the venv's site-packages as a `magika_stub` module plus a `magika-stub.pth` hook, so your own scripts can `import magika_stub` before `import markitdown` and no longer hit the crash (only magika's file-type guessing is affected — markitdown falls back to extensions, exactly as the bridge already does). This works around onnxruntime rather than fixing it; the plugin does not modify third-party packages for you.

## How to uninstall

**Just click the red "Uninstall" button at the top-right of this plugin's page** — there is no extra button to press first. Removing the plugin **automatically** deletes the isolated venv (office and extras packages go with it) and the bridge code directory (settings and logs included), leaving nothing pointing at a deleted environment.

- The only things kept are the **Python interpreter itself** (deliberately untouched — it is not a plugin asset; remove it via Windows Settings → Apps) and the **installers** in the npm cache (they make a reinstall instant).
- The decision is based on the real profile manifests: the host removes the bundle from `dsh.profile.bundles`, unloads the runtime, and only then runs `pnpm remove` — this plugin **waits for pnpm to settle and re-reads `dependencies`**, deleting the environment only when no profile depends on it any more. Disabling the plugin therefore never wipes the environment (disabling only touches `bundles`).
- If the process exits before that check runs (uninstalling and quitting DSH at once), the next install's startup sweep finishes the job — the two paths back each other up.

- **The Python interpreter itself is never uninstalled.** To remove the interpreter, use your system's package management (Windows "Settings → Apps", or Python's own uninstaller).
- If you never reinstall, only two plugin-managed directories remain (`<DSH_HOME>/py-venv-office-tools`, `<DSH_HOME>/py-bridge-office-tools`) — pure disk space, safe to delete manually.
- Upgrade reinstalls take the same clean-baseline path (one dependency reinstall, ~1–2 minutes with a warm pip cache).

## URLs & privacy

- pip uses **the real PyPI only** (`--index-url https://pypi.org/simple` pinned on the command line; no proxied indexes);
- OXR defaults to `https://free-oxr.somark.cn/api/v1` (override with `DSH_OXR_BASE_URL`). **The structural route uploads the document to the free SoMark service** (≤10 MB / ≤20 pages) — use `prefer="fast"` or a self-hosted endpoint for sensitive files;
- DeepSeek OCR (optional, off by default) uses only the real `https://api.deepseek.com`, no proxies; enabling it means per-page billing (¥1.5/1000 pages), staying off means zero cost;
- anydoc `ocr="hosted"` is never enabled.

## Configuration (row config in cordis.patch.yml)

| Field | Default | Notes |
|---|---|---|
| `pythonPath` | empty = auto-detect | When set, no venv; dependencies install into that interpreter |
| `bridgeDir` / `venvDir` | `<DSH_HOME>/py-bridge-office-tools` / `<DSH_HOME>/py-venv-office-tools` | Plugin-managed data dirs |
| `cwd` | empty | **Never point it at bridgeDir** (a process cwd locks the directory on Windows) |
| `entryModule` | `bridge_entry` | Bridge entry |
| `installerCacheDir` | empty = `<npm cache root>\dsh-python` (next to the desktop app's `dsh-office`) | Python installer cache dir |
| `autoProvision` | `true` | Disable to skip bootstrapping |
| `failOnStartupError` | `false` | Bridge failures never take down DSH |

The environment variable `DSH_PYTHON` is equivalent to `config.pythonPath`.

## Relationship to the DSH-Desktop bridge plugin

Registers the **same 12 tool names** as the desktop-bundled `@local/dsh-desktop-python-bridge` — they cannot coexist. Disable or remove the old bridge first.

Known limitations: designed for the Web GUI (injects `webServer`; headless profiles won't load it); first in-process load of numpy/pandas C extensions can be pathologically slow on some Windows machines (known upstream issue; document conversion is unaffected).

## License

MIT (same as upstream [White-Egret/DSH-Desktop](https://github.com/White-Egret/DSH-Desktop); see [LICENSE](./LICENSE)).

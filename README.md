# AiCoded Desktop

Electron shell for the AiCoded computer app (Windows, macOS and Linux). It opens the live website **https://aicoded.co.uk** in its own window, so app updates ship with the website. Accounts, chats, library, applets and sync are the same as the website. API keys stay in the app's local browser storage and are never sent to AiCoded servers.

## What it adds

- Own window, taskbar / dock icon and app menu (copy, paste, zoom, full screen).
- Links to other websites open in the normal browser.
- Microphone permission for voice dictation.
- Remembers window size and position.
- Shows an offline page when there is no connection.
- `window.aicodedDesktop` (`platform`, `version`) so the website can detect the app.
- **JetBrains plugin included (1.2.0):** the AiCoded Companion plugin (0.1.0) is bundled in the app resources (`resources/jetbrains/`, packaged as `resources/jetbrains`): both the extracted `aicoded-companion-plugin/` folder and `aicoded-companion-plugin-0.1.0.zip`. Under **Desktop access → JetBrains plugin**, **Install in JetBrains IDE** finds JetBrains settings folders for IntelliJ IDEA, WebStorm, PyCharm, PhpStorm, RubyMine, GoLand, CLion, Rider, DataGrip, DataSpell, RustRover, Aqua, Fleet, Writerside and Android Studio, copies the plugin into each `plugins/aicoded-companion-plugin` folder, and shows which IDEs are installed. **Save plugin ZIP** copies the zip to the Downloads folder. **Refresh** rescans after opening an IDE for the first time. The list comes from standard JetBrains config roots: `~/Library/Application Support/JetBrains` on macOS, `%APPDATA%\JetBrains` and `%LOCALAPPDATA%\JetBrains` on Windows, and `~/.config/JetBrains` and `~/.local/share/JetBrains` on Linux.
- **Desktop access (1.1.0):** Agent mode asks once for computer access in a native dialog (Allow access / Not now). The dialog names all four areas: the AiCoded Browser tabs, terminal, project files and computer controls (open apps and links, text-only screenshot summaries, click, type, keys and scroll). After Allow, the answer is saved in `permissions.json` in the app's userData folder and stays on across restarts until the person presses **Remove access** under **Desktop access** in the sidebar. There are no per-command or per-action prompts while access is on.
  - **Browser tabs:** a separate **AiCoded Browser** window with up to 12 tabs. Agent mode can list tabs, search the web, open links, read page text and links, switch, close, click, go back, go forward and reload. The person can also use the same tabs by hand (address bar, new tab, close tab). Closing the window hides it and keeps the tabs. This controls the built-in AiCoded Browser, not a separate Chrome, Edge or Firefox profile.
  - **Terminal:** runs commands for up to 5 minutes each, streams output live into the chat, remembers recent commands, and starts in the project folder once one is chosen. A pure `cd` command moves only the terminal folder. Pressing Stop kills a running command. Unsafe commands (sudo, disk formatting, recursive deletes of root, piping downloads into a shell, encoded PowerShell, fork bombs) are refused.
  - **Project files:** file tools stay off until a project folder is explicitly chosen in Desktop access; they never default to the home folder and `cd` never moves them. They list, read, replace exact text (`replaceLocal`, best for large files) and write whole files (`writeLocal`, never silently cut short) inside that folder, creating folders as needed. Path escape and symlinks outside the folder are blocked, and `.git`, `node_modules` and `.env*` are off limits. Edits go straight to disk, so VS Code or Cursor shows them at once (close unsaved editor tabs first).
  - **Computer use:** open an app or link, take a text screenshot summary, click, type, press a key and scroll. Screen pixels never cross the bridge; open links must be http(s).
- Computer access is enforced in the main process for every call; the page cannot bypass it. Removing access also stops running terminal commands, and Stop cancels pending browser loads.
- **No step limit:** Agent mode keeps working in rounds until the task is done, it stops asking for tools, the planner fails, or the person presses Stop. Steps, browser work, edits and terminal output update live in the chat.

## Run it

```sh
cd desktop
npm install
npm start
```

## Build installers

```sh
npm run dist:win     # Windows: NSIS installer + portable zip
npm run dist:mac     # macOS: dmg + zip for arm64 and x64
npm run dist:linux   # Linux: AppImage + deb + tar.gz
```

Output goes to `desktop/dist/`.

## Tests

```sh
node scripts/desktop-core-test.cjs       # from the repo root
node scripts/desktop-browser-test.cjs    # mocked Electron, no display needed
```

These cover command blocking, browser action validation, URLs/search, project path confinement, protected files, listing and read/replace/write helpers, the JetBrains IDE discovery and plugin copy helpers, and the browser tab controller.

## Release

The workflow `.github/workflows/desktop.yml` builds all three platforms on native runners.

- **Actions → Desktop app → Run workflow** with a version such as `1.2.0` builds the installers and publishes a GitHub Release tagged `desktop-v1.2.0`.
- Leave the version empty to build (and keep) the installers as workflow artifacts only.
- Pushing a tag `desktop-v1.2.0` does the same.

The current builds are unsigned. On first run:

- **Windows**: SmartScreen → More info → Run anyway.
- **macOS**: right-click the app → Open, or System Settings → Privacy & Security → Open Anyway.
- **Linux**: AppImage needs `libfuse2` on some distributions; use the `.deb` or `.tar.gz` instead.

To sign future builds, add repository secrets: `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` for macOS and `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD` for Windows. The workflow passes them to electron-builder.

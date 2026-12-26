# AiCoded Desktop

Desktop app for [AiCoded](https://aicoded.co.uk) for Windows, macOS and Linux.
It is an [Electron](https://www.electronjs.org) shell that loads
https://aicoded.co.uk, so it updates at the same time as the website: there is
no second copy of the app code to keep in sync.

## What you get

- The full AiCoded app in its own window.
- Links to other sites open in your normal browser.
- **Desktop terminal (Agent mode)**: in the desktop app, Agent mode can ask to
  run a terminal command on your computer. The app shows the command first and
  runs it only after you press **Run once** or **Always allow this command**.
  Unsafe commands (for example `sudo`, disk formatting, `rm -rf /`, or piping a
  download straight into a shell) are refused. In the web app this tool is off.
- **Pick your folder**: sidebar, **Desktop terminal**, lets you choose the
  working folder for terminal commands. The folder and shell are remembered
  across restarts. Commands run in that folder for up to 5 minutes (output up
  to 12,000 characters goes back into the chat). `cd <folder>` in a command
  moves the folder for later commands. You can go back to your home folder, see
  recent commands, and clear the list of always-allowed commands at any time.
- Exact commands you mark **Always allow** skip the dialog until you close the
  app. Any other command still asks first.

## Download

Open the **Actions** tab on GitHub, pick the newest **Build desktop apps** run
and download the installer for your system: `aicoded-windows` (.exe),
`aicoded-macos` (.dmg) or `aicoded-linux` (.AppImage).

The builds are not code-signed yet, so Windows SmartScreen or macOS Gatekeeper
may ask you to confirm before the first open.

## Updates

Normal updates need no download. The app loads the live website, so changes on
aicoded.co.uk appear when the app reloads. Only a change to the native shell
(app icon, name, terminal bridge) needs a new build.

## Build locally

Needs Node 22.

```bash
npm install
npm start        # run the app
npm run dist     # make an installer in dist/
```

Set `AICODED_URL=http://localhost:5173` to point the app at a local dev server.
Set `AICODED_SHELL` to use a different shell (for example `/bin/bash` on macOS).

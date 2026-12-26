# AiCoded Desktop

Desktop app for [AiCoded](https://aicoded.co.uk) for Windows, macOS and Linux.
It is an [Electron](https://www.electronjs.org) shell that loads
https://aicoded.co.uk, so it updates at the same time as the website: there is
no second copy of the app code to keep in sync.

## What you get

- The full AiCoded app in its own window.
- Links to other sites open in your normal browser.
- **Agent mode terminal command**: in the desktop app, Agent mode can ask to run
  one short terminal command on your computer, for example `ls` or
  `node --version`. The app shows the command in a dialog first and runs it only
  after you press **Run command**. Output (up to 60 seconds) goes back into the
  chat. Unsafe commands such as `sudo`, disk formatting or `rm -rf /` are
  refused. In the web app this tool is off.

## Download

Open the **Actions** tab on GitHub, pick the newest **Build desktop apps** run
and download the installer for your system: `aicoded-windows` (.exe),
`aicoded-macos` (.dmg) or `aicoded-linux` (.AppImage).

The builds are not code-signed yet, so Windows SmartScreen or macOS Gatekeeper
may ask you to confirm before the first open.

## Updates

Normal updates need no download. The app loads the live website, so changes on
aicoded.co.uk appear when the app reloads. Only a change to the native shell
(app icon, name, command bridge) needs a new build.

## Build locally

Needs Node 22.

```bash
npm install
npm start        # run the app
npm run dist     # make an installer in dist/
```

Set `AICODED_URL=http://localhost:5173` to point the app at a local dev server.

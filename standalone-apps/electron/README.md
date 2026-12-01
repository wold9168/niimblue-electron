## NiimBlue Electron standalone app

Unlike the Tauri build, this shell ships its own Chromium, so Web Bluetooth and Web Serial work on Linux out of the box.

Install dependencies

```bash
cd ../..
npm ci
cd standalone-apps/electron
npm ci
```

Build niimblue static files

```bash
npm run build-www
```

Run the app

```bash
npm start
```

Or build release artifacts (AppImage, rpm, deb) into `out/`:

```bash
npm run dist
```

Dev mode: run `npm run dev` in the repo root, then `NIIMBLUE_DEV=1 npm start` here.

Linux: the shell enables Web Bluetooth via the `enable-experimental-web-platform-features` switch, BlueZ >= 5.41 is required. For serial access add udev rules or add yourself to the `dialout` group.

Releases are built by the `build-electron-app.yml` workflow on tag push.

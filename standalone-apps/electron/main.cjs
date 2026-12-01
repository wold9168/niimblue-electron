const { app, BrowserWindow, dialog, ipcMain, protocol, shell } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const APP_SCHEME = "niimblue";
const APP_ORIGIN = `${APP_SCHEME}://app`;
const WWW_DIR = path.join(__dirname, "www");
const DEV_SERVER_URL = process.env.NIIMBLUE_DEV_URL || "http://localhost:5173";
// Chooser modal geometry: header + scrollable list + cancel button
const CHOOSER_WIDTH = 440;
const CHOOSER_HEIGHT = 420;

// Chromium serves ES modules only with a proper MIME type, so every served
// extension has to be mapped explicitly
const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".webmanifest": "application/manifest+json",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=utf-8",
	".map": "application/json",
};

// Permissions the UI legitimately needs; everything else is denied
const GRANTED_PERMISSIONS = new Set(["bluetooth", "serial", "clipboard-sanitized-write"]);

let mainWindow = null;
let chooserWindow = null;
let pendingBluetooth = null; // { devices, callback } while a Web Bluetooth chooser is open
let pendingSerial = null; // { devices, callback } while a Web Serial chooser is open

// Web Bluetooth ships hidden behind a flag on Linux Chromium builds
if (process.platform === "linux") {
	app.commandLine.appendSwitch("enable-experimental-web-platform-features");
}

protocol.registerSchemesAsPrivileged([
	{
		scheme: APP_SCHEME,
		privileges: { standard: true, secure: true, supportFetchAPI: true },
	},
]);

const isTrustedOrigin = (value) => {
	if (!value) return false;
	return (
		value.startsWith(`${APP_SCHEME}://`) ||
		value.startsWith("http://localhost") ||
		value.startsWith("http://127.0.0.1")
	);
};

/** Resolve a niimblue:// URL to a file inside www/, guarding against path traversal */
function resolveAppFile(url) {
	let pathname;
	try {
		pathname = decodeURIComponent(new URL(url).pathname);
	} catch {
		return null;
	}
	const relative = pathname.replace(/^\/+/, "") || "index.html";
	const resolved = path.resolve(WWW_DIR, relative);
	if (!resolved.startsWith(WWW_DIR + path.sep)) return null;
	return fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : null;
}

/**
 * Serve the static build over the custom scheme.
 * file:// cannot be used because Chromium blocks ES modules on it.
 */
function handleAppRequest(request) {
	const filePath = resolveAppFile(request.url);
	if (filePath === null) {
		return new Response("Not found", { status: 404 });
	}
	const contentType = MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
	return new Response(fs.readFileSync(filePath), { headers: { "content-type": contentType } });
}

/** Forward Web Bluetooth / Web Serial device pickers to a native chooser modal */
function wireDeviceRequests(win) {
	const ses = win.webContents.session;

	win.webContents.on("select-bluetooth-device", (event, devices, callback) => {
		event.preventDefault();
		pendingBluetooth = { devices, callback };
		showChooser();
	});

	ses.on("select-serial-port", (event, portList, _webContents, callback) => {
		event.preventDefault();
		pendingSerial = { devices: portList, callback };
		showChooser();
	});

	// These fire only while a select-serial-port callback is pending
	ses.on("serial-port-added", (_event, port) => {
		if (pendingSerial !== null && !pendingSerial.devices.some((d) => d.portId === port.portId)) {
			pendingSerial.devices.push(port);
			sendChooserDevices();
		}
	});

	ses.on("serial-port-removed", (_event, port) => {
		if (pendingSerial !== null) {
			pendingSerial.devices = pendingSerial.devices.filter((d) => d.portId !== port.portId);
			sendChooserDevices();
		}
	});

	ses.setPermissionRequestHandler((_webContents, permission, callback, details) => {
		callback(GRANTED_PERMISSIONS.has(permission) && isTrustedOrigin(details.requestingUrl));
	});

	ses.setPermissionCheckHandler((_webContents, permission, requestingOrigin) => {
		return GRANTED_PERMISSIONS.has(permission) && isTrustedOrigin(requestingOrigin);
	});
}

const chooserItems = () => {
	if (pendingBluetooth !== null) {
		return {
			kind: "bluetooth",
			items: pendingBluetooth.devices.map((d) => ({
				id: d.deviceId,
				name: d.deviceName || "(unnamed device)",
			})),
		};
	}
	if (pendingSerial !== null) {
		return {
			kind: "serial",
			items: pendingSerial.devices.map((d) => ({
				id: d.portId,
				name: d.displayName || d.portName || d.portId,
			})),
		};
	}
	return { kind: "bluetooth", items: [] };
};

/** Open (or update) the device chooser modal */
function showChooser() {
	if (chooserWindow === null || chooserWindow.isDestroyed()) {
		chooserWindow = new BrowserWindow({
			width: CHOOSER_WIDTH,
			height: CHOOSER_HEIGHT,
			parent: mainWindow,
			modal: true,
			resizable: false,
			minimizable: false,
			maximizable: false,
			show: false,
			autoHideMenuBar: true,
			webPreferences: {
				preload: path.join(__dirname, "preload.cjs"),
				contextIsolation: true,
				sandbox: true,
			},
		});
		chooserWindow.setMenuBarVisibility(false);
		chooserWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(chooserHtml())}`);
		chooserWindow.once("ready-to-show", () => {
			chooserWindow.show();
			// Send only after the preload attached its listeners, or the first list would be lost
			sendChooserDevices();
		});
		chooserWindow.on("closed", () => {
			chooserWindow = null;
			// Closing the dialog without a choice cancels the pending request
			if (pendingBluetooth !== null || pendingSerial !== null) {
				resolvePending("");
			}
		});
	} else {
		sendChooserDevices();
	}
}

function sendChooserDevices() {
	if (chooserWindow !== null && !chooserWindow.isDestroyed()) {
		const { kind, items } = chooserItems();
		chooserWindow.webContents.send("niimblue:devices", kind, items);
	}
}

/** Apply the user choice and close the chooser; an empty id cancels the request */
function resolvePending(deviceId) {
	if (pendingBluetooth !== null) {
		pendingBluetooth.callback(deviceId);
		pendingBluetooth = null;
	}
	if (pendingSerial !== null) {
		pendingSerial.callback(deviceId);
		pendingSerial = null;
	}
	if (chooserWindow !== null && !chooserWindow.isDestroyed()) {
		chooserWindow.destroy();
	}
	chooserWindow = null;
}

/** Keep navigation inside the app and push external links to the system browser */
function guardNavigation(contents) {
	contents.setWindowOpenHandler(({ url }) => {
		if (/^https?:/i.test(url)) shell.openExternal(url);
		return { action: "deny" };
	});
	contents.on("will-navigate", (event, url) => {
		if (isTrustedOrigin(url)) return;
		event.preventDefault();
		if (/^https?:/i.test(url)) shell.openExternal(url);
	});
}

function createMainWindow() {
	mainWindow = new BrowserWindow({
		width: 1280,
		height: 800,
		minWidth: 960,
		minHeight: 640,
		title: "NiimBlue",
		autoHideMenuBar: true,
		webPreferences: {
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});
	mainWindow.setMenuBarVisibility(false);
	wireDeviceRequests(mainWindow);

	if (process.env.NIIMBLUE_DEV) {
		mainWindow.loadURL(DEV_SERVER_URL);
	} else {
		mainWindow.loadURL(`${APP_ORIGIN}/index.html`);
	}

	mainWindow.on("closed", () => {
		mainWindow = null;
	});
}

/** Inline dark-themed UI for the device chooser modal */
function chooserHtml() {
	return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  :root { color-scheme: dark; }
  body { margin: 0; padding: 14px; background: #17171a; color: #e6e6e9; font: 14px/1.4 system-ui, sans-serif; user-select: none; }
  h3 { margin: 0 0 10px; font-size: 15px; font-weight: 600; }
  ul { list-style: none; margin: 0; padding: 0; max-height: 290px; overflow-y: auto; border: 1px solid #2c2c31; border-radius: 8px; }
  li { padding: 9px 12px; cursor: pointer; border-bottom: 1px solid #232328; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  li:last-child { border-bottom: none; }
  li:hover { background: #26262c; }
  .empty { padding: 12px; opacity: 0.55; cursor: default; }
  footer { margin-top: 12px; display: flex; justify-content: flex-end; }
  button { padding: 7px 16px; border: 1px solid #3a3a41; border-radius: 8px; background: transparent; color: #e6e6e9; cursor: pointer; }
  button:hover { background: #26262c; }
</style>
</head>
<body>
<h3 id="title">Select device</h3>
<ul id="list"><li class="empty">Scanning…</li></ul>
<footer><button id="cancel">Cancel</button></footer>
<script>
  const list = document.getElementById("list");
  const title = document.getElementById("title");

  window.deviceChooser.onDevices((kind, items) => {
    title.textContent = kind === "serial" ? "Select serial port" : "Select Bluetooth device";
    list.innerHTML = "";
    if (items.length === 0) {
      const li = document.createElement("li");
      li.className = "empty";
      li.textContent = "No devices found yet…";
      list.appendChild(li);
      return;
    }
    for (const item of items) {
      const li = document.createElement("li");
      li.textContent = item.name;
      li.addEventListener("click", () => window.deviceChooser.choose(item.id));
      list.appendChild(li);
    }
  });

  document.getElementById("cancel").addEventListener("click", () => window.deviceChooser.cancel());
</script>
</body>
</html>`;
}

ipcMain.on("niimblue:choose", (_event, deviceId) => {
	resolvePending(typeof deviceId === "string" ? deviceId : "");
});

ipcMain.on("niimblue:cancel", () => {
	resolvePending("");
});

app.on("web-contents-created", (_event, contents) => {
	guardNavigation(contents);
});

app.whenReady().then(() => {
	if (!process.env.NIIMBLUE_DEV && !fs.existsSync(path.join(WWW_DIR, "index.html"))) {
		dialog.showErrorBox(
			"niimblue build is missing",
			`Static build not found at:\n${WWW_DIR}\n\nRun "pnpm run build-www" (or "npm run build-www") inside standalone-apps/electron first.`
		);
		app.quit();
		return;
	}

	protocol.handle(APP_SCHEME, handleAppRequest);
	createMainWindow();

	app.on("activate", () => {
		if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") app.quit();
});

const { contextBridge, ipcRenderer } = require("electron");

// Bridge used only by the device chooser modal window
contextBridge.exposeInMainWorld("deviceChooser", {
	onDevices: (handler) => {
		ipcRenderer.on("niimblue:devices", (_event, kind, items) => handler(kind, items));
	},
	choose: (deviceId) => ipcRenderer.send("niimblue:choose", deviceId),
	cancel: () => ipcRenderer.send("niimblue:cancel"),
});

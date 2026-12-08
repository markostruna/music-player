const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('afterhoursDesktop', {
  showTrackNotification: (track) => ipcRenderer.invoke('afterhours:track-started', track),
});

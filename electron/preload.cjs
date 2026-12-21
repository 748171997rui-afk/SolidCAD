const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('cadApi', {
  isElectron: true,
  openDxf: () => ipcRenderer.invoke('cad:open-dxf'),
  saveDxf: (payload) => ipcRenderer.invoke('cad:save-dxf', payload),
  saveDxfAs: (payload) => ipcRenderer.invoke('cad:save-dxf-as', payload),
  setTitle: (title) => ipcRenderer.invoke('cad:set-title', title),
  onMenuAction: (cb) => {
    const handler = (_e, action) => cb(action);
    ipcRenderer.on('cad:menu-action', handler);
    return () => ipcRenderer.removeListener('cad:menu-action', handler);
  },
  onOpenedFile: (cb) => {
    const handler = (_e, data) => cb(data);
    ipcRenderer.on('cad:opened-file', handler);
    return () => ipcRenderer.removeListener('cad:opened-file', handler);
  },
});

const { app, BrowserWindow, dialog, ipcMain, Menu } = require('electron');
const path = require('path');
const fs = require('fs');

let mainWindow = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 680,
    title: 'SolidCAD — 参数化二维草图与 DXF 制图',
    backgroundColor: '#1e222a',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const isDev = !app.isPackaged && process.env.NODE_ENV !== 'production';
  const distIndex = path.join(__dirname, '../dist/index.html');

  if (isDev && process.env.VITE_DEV_SERVER !== '0') {
    mainWindow.loadURL('http://localhost:5173').catch(() => {
      if (fs.existsSync(distIndex)) {
        mainWindow.loadFile(distIndex);
      }
    });
  } else {
    mainWindow.loadFile(distIndex);
  }

  buildMenu();

  mainWindow.webContents.on('did-finish-load', () => {
    const dxfArg = process.argv.find((a) => typeof a === 'string' && a.toLowerCase().endsWith('.dxf') && fs.existsSync(a));
    if (dxfArg) {
      try {
        const content = fs.readFileSync(dxfArg, 'utf8');
        mainWindow.webContents.send('cad:opened-file', { filePath: dxfArg, content });
      } catch {
        // ignore startup open errors
      }
    }
  });
}

function sendMenuAction(action) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('cad:menu-action', action);
  }
}

function buildMenu() {
  const template = [
    {
      label: '文件(&F)',
      submenu: [
        { label: '新建图纸', accelerator: 'CmdOrCtrl+N', click: () => sendMenuAction('file:new') },
        { label: '打开 DXF...', accelerator: 'CmdOrCtrl+O', click: () => sendMenuAction('file:open') },
        { type: 'separator' },
        { label: '保存', accelerator: 'CmdOrCtrl+S', click: () => sendMenuAction('file:save') },
        { label: '另存为 DXF...', accelerator: 'CmdOrCtrl+Shift+S', click: () => sendMenuAction('file:save-as') },
        { type: 'separator' },
        { label: '退出', accelerator: 'Alt+F4', role: 'quit' },
      ],
    },
    {
      label: '编辑(&E)',
      submenu: [
        { label: '撤销', accelerator: 'CmdOrCtrl+Z', click: () => sendMenuAction('edit:undo') },
        { label: '重做', accelerator: 'CmdOrCtrl+Y', click: () => sendMenuAction('edit:redo') },
        { type: 'separator' },
        { label: '全选', accelerator: 'CmdOrCtrl+A', click: () => sendMenuAction('edit:select-all') },
        { label: '删除选中', accelerator: 'Delete', click: () => sendMenuAction('edit:delete') },
      ],
    },
    {
      label: '视图(&V)',
      submenu: [
        { label: '缩放至全图', accelerator: 'F', click: () => sendMenuAction('view:fit') },
        { label: '显示/隐藏网格', click: () => sendMenuAction('view:toggle-grid') },
        { label: '显示/隐藏几何约束图标', click: () => sendMenuAction('view:toggle-relations') },
        { type: 'separator' },
        { label: '开发者工具', accelerator: 'F12', role: 'toggleDevTools' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

ipcMain.handle('cad:open-dxf', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '打开 CAD 图纸 (DXF)',
    filters: [
      { name: 'AutoCAD DXF 图纸 (*.dxf)', extensions: ['dxf'] },
      { name: '所有文件 (*.*)', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  const filePath = res.filePaths[0];
  const content = fs.readFileSync(filePath, 'utf8');
  return { filePath, content };
});

ipcMain.handle('cad:save-dxf', async (_event, { filePath, content }) => {
  let targetPath = filePath;
  if (!targetPath) {
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '保存为 CAD 图纸 (DXF)',
      defaultPath: '未命名图纸.dxf',
      filters: [{ name: 'AutoCAD DXF 图纸 (*.dxf)', extensions: ['dxf'] }],
    });
    if (res.canceled || !res.filePath) return null;
    targetPath = res.filePath;
  }
  fs.writeFileSync(targetPath, content, 'utf8');
  return { filePath: targetPath };
});

ipcMain.handle('cad:save-dxf-as', async (_event, { defaultName, content }) => {
  const res = await dialog.showSaveDialog(mainWindow, {
    title: '另存为 CAD 图纸 (DXF)',
    defaultPath: defaultName || '未命名图纸.dxf',
    filters: [{ name: 'AutoCAD DXF 图纸 (*.dxf)', extensions: ['dxf'] }],
  });
  if (res.canceled || !res.filePath) return null;
  fs.writeFileSync(res.filePath, content, 'utf8');
  return { filePath: res.filePath };
});

ipcMain.handle('cad:set-title', (_event, title) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle(title);
  }
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

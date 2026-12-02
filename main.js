'use strict';

const { app, BrowserWindow, ipcMain, shell, dialog, net, nativeTheme, session, Tray, Menu, nativeImage, Notification } = require('electron');
const path = require('path');
const { fileURLToPath } = require('url');

/* ───── 보안: 앱 화면(renderer 폴더)에서 온 요청만 받는다 ───── */
// 한글·공백이 들어간 경로(예: 사용자 폴더 이름이 한글)에서도 맞게, URL이 아니라 실제 경로로 비교한다
const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
const RENDERER_DIR = norm(path.join(__dirname, 'renderer') + path.sep);
function isTrustedSender(e) {
  try {
    const url = e && e.senderFrame && e.senderFrame.url;
    if (typeof url !== 'string' || !url.startsWith('file:')) return false;
    return norm(fileURLToPath(url)).startsWith(RENDERER_DIR);
  } catch {
    return false;
  }
}
// 이후 등록되는 모든 IPC 핸들러에 발신자 검사를 씌운다
const rawHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, fn) => rawHandle(channel, (e, ...args) => {
  if (!isTrustedSender(e)) throw new Error('허용되지 않은 요청이에요.');
  return fn(e, ...args);
});
const fs = require('fs/promises');
const { SOURCE_URL, normalize } = require('./src/data');
const mineStore = require('./src/mine-store');
const papers = require('./src/papers');

const BUNDLED = path.join(__dirname, 'data', 'allconf.snapshot.yml');
const cacheDir = () => path.join(app.getPath('userData'), 'cache');
const cacheFile = () => path.join(cacheDir(), 'allconf.yml');
const metaFile = () => path.join(cacheDir(), 'meta.json');

const THEME = {
  light: { color: '#f4f5fa', symbolColor: '#3b3f4f' },
  dark: { color: '#0e1016', symbolColor: '#d6d9e4' },
};

let win;
const IS_MAC = process.platform === 'darwin';
const RELEASES_URL = 'https://github.com/ha-seungwon/conf-calendar/releases/latest';

// 스크린샷 점검 모드는 실제 사용자 설정을 건드리지 않도록 별도 폴더 사용
if (process.env.CONFCAL_SHOT && !app.isPackaged) {
  app.setPath('userData', path.resolve(process.env.CONFCAL_SHOT, 'userdata'));
  // 다른 창에 가려져도 화면을 계속 그려야 스크린샷이 최신 상태로 찍힌다
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
}

/* ───── 백그라운드 실행 설정 (트레이·자동 실행) ───── */
const settingsFile = () => path.join(app.getPath('userData'), 'settings.json');
let settings = { tray: true, autostart: false, trayHintShown: false };
let tray = null;
let quitting = false;
const START_HIDDEN = process.argv.includes('--hidden'); // 컴퓨터 켤 때 자동 실행된 경우

async function loadSettings() {
  try { settings = { ...settings, ...JSON.parse(await fs.readFile(settingsFile(), 'utf8')) }; } catch { /* 처음 실행 */ }
}
const saveSettings = () => fs.writeFile(settingsFile(), JSON.stringify(settings, null, 2), 'utf8').catch(() => {});

function showWindow() {
  if (!win || win.isDestroyed()) { createWindow(true); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function applyAutostart(changed = false) {
  if (!app.isPackaged) return; // 개발 실행은 등록하지 않음
  if (!settings.autostart && !changed) return; // 켠 적 없으면 건드리지 않음
  try {
    app.setLoginItemSettings({ openAtLogin: !!settings.autostart, openAsHidden: true, args: ['--hidden'] });
  } catch { /* 일부 맥 환경에서 권한 없음 */ }
}

function updateTray() {
  if (settings.tray && !tray) {
    const icon = nativeImage.createFromPath(path.join(__dirname, 'build', 'icon.png')).resize({ width: IS_MAC ? 18 : 16, quality: 'best' });
    tray = new Tray(icon);
    tray.setToolTip('학회 캘린더');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '학회 캘린더 열기', click: showWindow },
      { type: 'separator' },
      { label: '완전히 종료', click: () => { quitting = true; app.quit(); } },
    ]));
    tray.on('click', showWindow);
  } else if (!settings.tray && tray) {
    tray.destroy();
    tray = null;
  }
}

function isHttpUrl(u) {
  try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; }
}

function createWindow(forceShow = false) {
  const dark = nativeTheme.shouldUseDarkColors;
  win = new BrowserWindow({
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    title: '학회 캘린더',
    backgroundColor: dark ? THEME.dark.color : THEME.light.color,
    titleBarStyle: 'hidden',
    ...(IS_MAC
      ? { trafficLightPosition: { x: 18, y: 18 } } // 맥: 왼쪽 위 신호등 버튼
      : { titleBarOverlay: { ...(dark ? THEME.dark : THEME.light), height: 52 } }),
    icon: path.join(__dirname, 'build', 'icon.png'),
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged, // 배포판에서는 개발자 도구를 열 수 없게
      webviewTag: false,
    },
  });
  if (!IS_MAC) win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => { if (forceShow || !START_HIDDEN) win.show(); });

  // 창을 닫으면 트레이로 숨겨서 마감 알림을 계속 받는다
  win.on('close', (e) => {
    if (!settings.tray || quitting) return;
    e.preventDefault();
    win.hide();
    if (!settings.trayHintShown && Notification.isSupported()) {
      new Notification({
        title: '학회 캘린더가 계속 실행 중이에요',
        body: `마감 알림을 받을 수 있게 ${IS_MAC ? '메뉴 막대' : '작업 표시줄 오른쪽(시계 옆)'}에 있어요. 완전히 끄려면 아이콘을 오른쪽 클릭 → 완전히 종료`,
      }).show();
      settings.trayHintShown = true;
      saveSettings();
    }
  });

  if (process.env.CONFCAL_SHOT && !app.isPackaged) {
    win.webContents.once('did-finish-load', () => require('./test/shots')(win, process.env.CONFCAL_SHOT));
  }

  // 외부 링크는 기본 브라우저로
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url !== win.webContents.getURL()) {
      e.preventDefault();
      if (isHttpUrl(url)) shell.openExternal(url);
    }
  });
}

async function readCache() {
  try {
    const [text, meta] = await Promise.all([
      fs.readFile(cacheFile(), 'utf8'),
      fs.readFile(metaFile(), 'utf8').then(JSON.parse).catch(() => ({})),
    ]);
    return { conferences: normalize(text), fetchedAt: meta.fetchedAt || null, source: 'cache' };
  } catch {
    const text = await fs.readFile(BUNDLED, 'utf8');
    return { conferences: normalize(text), fetchedAt: null, source: 'bundled' };
  }
}

async function refreshFromWeb() {
  const res = await net.fetch(SOURCE_URL, { signal: AbortSignal.timeout(20000), cache: 'no-store' });
  if (!res.ok) throw new Error(`서버 응답 ${res.status}`);
  const text = await res.text();
  const conferences = normalize(text); // 깨진 데이터면 여기서 예외 → 캐시 유지
  const fetchedAt = Date.now();
  await fs.mkdir(cacheDir(), { recursive: true });
  await fs.writeFile(cacheFile(), text, 'utf8');
  await fs.writeFile(metaFile(), JSON.stringify({ fetchedAt, source: SOURCE_URL }), 'utf8');
  return { conferences, fetchedAt, source: 'web' };
}

ipcMain.handle('data:load', () => readCache());
ipcMain.handle('data:refresh', () => refreshFromWeb());

/* ───── 자동 업데이트: GitHub Releases 의 최신 버전을 받아서 재시작 시 설치 ───── */
let updateState = { status: 'idle' };
let checkNow = null; // 설치된 앱에서만 채워짐
ipcMain.handle('update:check', () => (checkNow ? checkNow() : { status: 'dev', current: app.getVersion() }));
function sendUpdate(next) {
  updateState = { ...updateState, ...next };
  if (win && !win.isDestroyed()) win.webContents.send('update:status', updateState);
}

function setupAutoUpdate() {
  if (!app.isPackaged) return; // 개발 실행(npm start)에서는 끔
  let autoUpdater;
  try { ({ autoUpdater } = require('electron-updater')); } catch { return; }
  // 맥은 애플 개발자 서명이 없으면 자동 설치가 안 돼서, 새 버전을 알려 주고 다운로드 페이지를 연다
  autoUpdater.autoDownload = !IS_MAC;
  autoUpdater.autoInstallOnAppQuit = !IS_MAC;
  autoUpdater.on('update-available', (i) => sendUpdate(IS_MAC
    ? { status: 'manual', version: i.version, url: RELEASES_URL }
    : { status: 'downloading', version: i.version, percent: 0 }));
  autoUpdater.on('download-progress', (p) => sendUpdate({ status: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (i) => sendUpdate({ status: 'ready', version: i.version }));
  autoUpdater.on('update-not-available', () => sendUpdate({ status: 'latest' }));
  autoUpdater.on('error', (err) => sendUpdate({ status: 'error', message: String((err && err.message) || err).slice(0, 200) }));
  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 5000);
  setInterval(check, 6 * 3600000);
  ipcMain.handle('update:install', () => {
    if (IS_MAC) return shell.openExternal(RELEASES_URL);
    return autoUpdater.quitAndInstall(false, true);
  });
  checkNow = async () => {
    sendUpdate({ status: 'checking' });
    try {
      const r = await autoUpdater.checkForUpdates();
      if (r && r.isUpdateAvailable === false) sendUpdate({ status: 'latest' });
    } catch (err) {
      sendUpdate({ status: 'error', message: String((err && err.message) || err).slice(0, 200) });
    }
    return { ...updateState, current: app.getVersion() };
  };
}

ipcMain.handle('update:state', () => ({ ...updateState, current: app.getVersion(), packaged: app.isPackaged }));

ipcMain.handle('file:save-ics', async (_e, { defaultName, content }) => {
  const { canceled, filePath } = await dialog.showSaveDialog(win, {
    title: '캘린더 파일(.ics) 저장',
    defaultPath: path.join(app.getPath('downloads'), String(defaultName || 'conferences.ics').replace(/[\\/:*?"<>|]/g, '_')),
    filters: [{ name: 'iCalendar', extensions: ['ics'] }],
  });
  if (canceled || !filePath) return { saved: false };
  await fs.writeFile(filePath, String(content), 'utf8');
  return { saved: true, filePath };
});

ipcMain.handle('file:reveal', (_e, filePath) => {
  if (typeof filePath === 'string') shell.showItemInFolder(filePath);
});

ipcMain.handle('link:open', (_e, url) => {
  if (isHttpUrl(url)) return shell.openExternal(url);
  return undefined;
});

ipcMain.handle('settings:get', () => ({ tray: !!settings.tray, autostart: !!settings.autostart, packaged: app.isPackaged, mac: IS_MAC }));
ipcMain.handle('settings:set', async (_e, next) => {
  if (next && typeof next.tray === 'boolean') settings.tray = next.tray;
  if (next && typeof next.autostart === 'boolean') settings.autostart = next.autostart;
  await saveSettings();
  updateTray();
  applyAutostart(next && typeof next.autostart === 'boolean');
  return { tray: settings.tray, autostart: settings.autostart, packaged: app.isPackaged, mac: IS_MAC };
});
ipcMain.handle('win:show', () => showWindow());
ipcMain.handle('tray:tip', (_e, text) => { if (tray) tray.setToolTip(String(text || '학회 캘린더').slice(0, 120)); });

ipcMain.handle('theme:set', (_e, mode) => {
  nativeTheme.themeSource = ['light', 'dark'].includes(mode) ? mode : 'system';
  const dark = nativeTheme.shouldUseDarkColors;
  if (win && process.platform !== 'darwin') {
    try { win.setTitleBarOverlay(dark ? THEME.dark : THEME.light); } catch { /* 일부 플랫폼 미지원 */ }
  }
  return dark;
});

// 새 창·webview·다른 페이지로 이동은 전부 막는다
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-attach-webview', (ev) => ev.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    if (isHttpUrl(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
});

// 이미 실행 중이면(트레이에 있으면) 새로 띄우지 않고 그 창을 보여 준다
if (app.isPackaged && !app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', () => showWindow());
app.on('before-quit', () => { quitting = true; });

app.whenReady().then(async () => {
  await loadSettings();
  // 작업 표시줄 아이콘은 이 ID로 묶인다. 개발 실행(electron.exe)이 같은 ID를 쓰면 Windows가
  // Electron 기본 아이콘을 이 ID에 캐시해 버리므로, 개발용은 다른 ID를 쓴다.
  app.setAppUserModelId(app.isPackaged ? 'local.conf-calendar' : 'local.conf-calendar.dev');
  // 카메라·마이크·위치 등 권한은 거절하고, 마감 알림(notifications)만 허용
  const allow = new Set(['notifications']);
  session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(allow.has(perm)));
  session.defaultSession.setPermissionCheckHandler((_wc, perm) => allow.has(perm));
  createWindow();
  mineStore.setup(() => win);
  papers.setup(() => win);
  setupAutoUpdate();
  updateTray();
  applyAutostart();
  app.on('activate', () => showWindow());
});

app.on('window-all-closed', () => { if (!IS_MAC && !settings.tray) app.quit(); });

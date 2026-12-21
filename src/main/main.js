'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  net,
  safeStorage,
  screen,
  session,
  shell,
} = require('electron');
const { loadPanelConfig } = require('./config');
const { createLocalIfoodService } = require('./ifood-bootstrap');
const { ERROR_MESSAGES: IFOOD_ERROR_MESSAGES } = require('./ifood-service');
const {
  MIN_WIDTH,
  MIN_HEIGHT,
  loadWindowState,
  saveWindowState,
} = require('./window-state');

const APP_NAME = 'Appetito';
const CONFIG_FILE = 'config.json';
const WINDOW_STATE_FILE = 'window-state.json';
const STATUS_PAGE = path.join(__dirname, '..', 'renderer', 'status.html');
const IFOOD_STATUS_PAGE = path.join(__dirname, '..', 'renderer', 'ifood-status.html');
const PRELOAD_PATH = path.join(__dirname, '..', 'preload', 'preload.js');
const ICON_PATH = path.join(__dirname, '..', '..', 'assets', 'icon.png');
const RETRY_DELAYS_MS = [2000, 4000, 8000, 16000, 30000, 60000];
const PROBE_TIMEOUT_MS = 8000;
const BOUNDS_SAVE_DEBOUNCE_MS = 400;

app.setName(APP_NAME);

let mainWindow = null;
let panelConfig = null;
let configPath = '';
let windowStatePath = '';
let isShowingStatus = true;
let retryTimer = null;
let retryAttempt = 0;
let boundsSaveTimer = null;
let ifoodWindow = null;
let ifoodService = null;

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    focusMainWindow();
  });

  app.whenReady().then(() => {
    configPath = path.join(app.getPath('userData'), CONFIG_FILE);
    windowStatePath = path.join(app.getPath('userData'), WINDOW_STATE_FILE);
    configurePermissions(session.defaultSession);
    registerIpcHandlers();
    buildMenu();
    createMainWindow();
    connectToPanel();
    startIfoodService();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
      connectToPanel();
    } else {
      focusMainWindow();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', () => {
    if (ifoodService) ifoodService.stop();
    clearRetryTimer();
    if (boundsSaveTimer) {
      clearTimeout(boundsSaveTimer);
      boundsSaveTimer = null;
    }
    persistWindowState();
  });
}

function configurePermissions(ses) {
  // Nenhuma permissao de navegador e necessaria para exibir o painel:
  // camera, microfone, geolocalizacao, notificacoes e demais pedidos sao negados.
  ses.setPermissionRequestHandler((_webContents, _permission, callback) => {
    callback(false);
  });
  ses.setPermissionCheckHandler(() => false);
  if (typeof ses.setDevicePermissionHandler === 'function') {
    ses.setDevicePermissionHandler(() => false);
  }
}

function registerIpcHandlers() {
  ipcMain.handle('app:get-version', () => app.getVersion());
  ipcMain.on('app:retry-connection', (event) => {
    if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
      return;
    }
    // O botao de nova tentativa so existe na tela local de status.
    const senderUrl =
      (event.senderFrame && typeof event.senderFrame.url === 'string' && event.senderFrame.url) ||
      event.sender.getURL();
    if (!senderUrl.startsWith('file://')) return;
    connectToPanel();
  });
  registerIfoodIpcHandlers();
}

// iFood distribuído local (OC-08B): polling/ações rodam no processo
// principal; a tela local de status é a única origem aceita no IPC.
function readLocalConfigData() {
  try {
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function startIfoodService() {
  try {
    const { service } = createLocalIfoodService({
      userDataDir: app.getPath('userData'),
      safeStorage,
      env: process.env,
      configData: readLocalConfigData(),
    });
    ifoodService = service;
    ifoodService.start();
  } catch {
    // A integração iFood nunca impede o painel de abrir.
    ifoodService = null;
  }
}

function isIfoodStatusSender(event) {
  if (!ifoodWindow || ifoodWindow.isDestroyed()) return false;
  if (event.sender !== ifoodWindow.webContents) return false;
  const senderUrl =
    (event.senderFrame && typeof event.senderFrame.url === 'string' && event.senderFrame.url) ||
    event.sender.getURL();
  return senderUrl.startsWith('file://') && senderUrl.includes('ifood-status.html');
}

function ifoodResult(promise) {
  return Promise.resolve(promise)
    .then((value) => ({ ok: true, ...(value || {}) }))
    .catch((error) => ({
      ok: false,
      code: (error && error.code) || 'ifood_error',
      message:
        (error && IFOOD_ERROR_MESSAGES[error.code]) ||
        (error && error.message && !String(error.message).includes('_')
          ? error.message
          : 'Não foi possível concluir a operação do iFood. Verifique a conexão e tente de novo.'),
    }));
}

function registerIfoodIpcHandlers() {
  const guard = (event) => isIfoodStatusSender(event) && ifoodService;
  ipcMain.handle('ifood:get-status', (event) => {
    if (!guard(event)) return null;
    return ifoodService.getStatus();
  });
  ipcMain.handle('ifood:start-authorization', (event) => {
    if (!guard(event)) return { ok: false, message: 'Solicitação não autorizada.' };
    return ifoodResult(ifoodService.startAuthorization());
  });
  ipcMain.handle('ifood:complete-authorization', (event, code) => {
    if (!guard(event)) return { ok: false, message: 'Solicitação não autorizada.' };
    return ifoodResult(ifoodService.completeAuthorization(code));
  });
  ipcMain.handle('ifood:save-credentials', (event, clientId, clientSecret) => {
    if (!guard(event)) return { ok: false, message: 'Solicitação não autorizada.' };
    return ifoodResult(
      Promise.resolve().then(() => ifoodService.setAppCredentials(clientId, clientSecret)),
    );
  });
  ipcMain.handle('ifood:save-nucleo-token', (event, token) => {
    if (!guard(event)) return { ok: false, message: 'Solicitação não autorizada.' };
    return ifoodResult(
      Promise.resolve().then(() => {
        ifoodService.setNucleoToken(token);
        return ifoodService.refreshContext();
      }),
    );
  });
  ipcMain.handle('ifood:cancellation-reasons', (event, orderId) => {
    if (!guard(event)) return { ok: false, message: 'Solicitação não autorizada.' };
    return ifoodService
      .cancellationReasons(orderId)
      .then((reasons) => ({ ok: true, reasons }))
      .catch((error) => ({ ok: false, code: error.code, message: error.message }));
  });
  ipcMain.handle('ifood:perform-action', (event, action, orderId, reasonCode) => {
    if (!guard(event)) return { ok: false, message: 'Solicitação não autorizada.' };
    return ifoodResult(ifoodService.performAction(action, orderId, { reasonCode }));
  });
}

function openIfoodStatusWindow() {
  if (ifoodWindow && !ifoodWindow.isDestroyed()) {
    ifoodWindow.show();
    ifoodWindow.focus();
    return;
  }
  ifoodWindow = new BrowserWindow({
    width: 720,
    height: 860,
    minWidth: 520,
    minHeight: 560,
    title: 'iFood — Appetito',
    icon: ICON_PATH,
    backgroundColor: '#f6f3ee',
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      spellcheck: false,
    },
  });
  ifoodWindow.setMenuBarVisibility(false);
  ifoodWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalHttpUrl(url);
    return { action: 'deny' };
  });
  ifoodWindow.webContents.on('will-navigate', (event, url) => {
    if (!String(url).startsWith('file://')) {
      event.preventDefault();
      openExternalHttpUrl(url);
    }
  });
  ifoodWindow.on('closed', () => {
    ifoodWindow = null;
  });
  ifoodWindow.loadFile(IFOOD_STATUS_PAGE).catch(() => {});
}

function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [];

  if (isMac) {
    template.push({
      label: APP_NAME,
      submenu: [
        { role: 'about', label: 'Sobre o Appetito' },
        { type: 'separator' },
        { label: 'Sair', accelerator: 'Cmd+Q', click: () => app.quit() },
      ],
    });
    template.push({
      label: 'Editar',
      submenu: [
        { role: 'undo', label: 'Desfazer' },
        { role: 'redo', label: 'Refazer' },
        { type: 'separator' },
        { role: 'cut', label: 'Recortar' },
        { role: 'copy', label: 'Copiar' },
        { role: 'paste', label: 'Colar' },
        { role: 'selectAll', label: 'Selecionar tudo' },
      ],
    });
  } else {
    template.push({
      label: 'Arquivo',
      submenu: [
        { label: 'Sair', accelerator: 'Ctrl+Q', click: () => app.quit() },
      ],
    });
  }

  template.push({
    label: 'Integrações',
    submenu: [
      {
        label: 'iFood (status e autorização)',
        click: () => openIfoodStatusWindow(),
      },
    ],
  });

  template.push({
    label: 'Visualizar',
    submenu: [
      { label: 'Recarregar', accelerator: 'CmdOrCtrl+R', click: () => reloadCurrent() },
      {
        label: 'Tela cheia',
        accelerator: isMac ? 'Ctrl+Cmd+F' : 'F11',
        click: () => toggleFullScreen(),
      },
    ],
  });

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createMainWindow() {
  const displays = screen.getAllDisplays().map((display) => display.workArea);
  const saved = loadWindowState(windowStatePath, displays);

  mainWindow = new BrowserWindow({
    ...(saved.x !== undefined ? { x: saved.x, y: saved.y } : {}),
    width: saved.width,
    height: saved.height,
    minWidth: MIN_WIDTH,
    minHeight: MIN_HEIGHT,
    title: APP_NAME,
    icon: ICON_PATH,
    show: false,
    backgroundColor: '#f6f3ee',
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      spellcheck: false,
    },
  });

  if (saved.isMaximized) mainWindow.maximize();

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });

  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(APP_NAME);
  });

  const webContents = mainWindow.webContents;
  webContents.on('will-navigate', handleWillNavigate);
  webContents.on('will-redirect', handleWillNavigate);
  webContents.on('will-attach-webview', (event) => event.preventDefault());
  webContents.setWindowOpenHandler(handleWindowOpen);

  webContents.on('did-fail-load', (_event, errorCode, _errorDescription, _validatedURL, isMainFrame) => {
    if (isMainFrame === false) return;
    // -3 = ERR_ABORTED (navegacao cancelada ou redirecionada); nao e falha de rede.
    if (errorCode === -3) return;
    if (isShowingStatus) return;
    handlePanelFailure();
  });

  webContents.on('did-navigate', (_event, url, httpResponseCode) => {
    if (typeof url !== 'string' || url.startsWith('file:')) return;
    if (httpResponseCode >= 500 && isAllowedPanelUrl(url)) {
      handlePanelFailure();
    }
  });

  mainWindow.on('resize', scheduleWindowStateSave);
  mainWindow.on('move', scheduleWindowStateSave);
  mainWindow.on('maximize', scheduleWindowStateSave);
  mainWindow.on('unmaximize', scheduleWindowStateSave);
  mainWindow.on('close', () => {
    if (boundsSaveTimer) {
      clearTimeout(boundsSaveTimer);
      boundsSaveTimer = null;
    }
    persistWindowState();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function extractNavigationUrl(detailsOrUrl, maybeUrl) {
  if (typeof detailsOrUrl === 'string') return detailsOrUrl;
  if (detailsOrUrl && typeof detailsOrUrl === 'object' && typeof detailsOrUrl.url === 'string') {
    return detailsOrUrl.url;
  }
  return typeof maybeUrl === 'string' ? maybeUrl : '';
}

function handleWillNavigate(event, detailsOrUrl, maybeUrl) {
  if (detailsOrUrl && typeof detailsOrUrl === 'object' && detailsOrUrl.isMainFrame === false) {
    return;
  }
  const url = extractNavigationUrl(detailsOrUrl, maybeUrl);
  if (!url) return;
  if (isAllowedPanelUrl(url)) return;
  event.preventDefault();
  openExternalHttpUrl(url);
}

function handleWindowOpen({ url }) {
  if (isAllowedPanelUrl(url)) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      clearRetryTimer();
      isShowingStatus = false;
      mainWindow.loadURL(url).catch(() => {});
    }
  } else {
    openExternalHttpUrl(url);
  }
  return { action: 'deny' };
}

function isAllowedPanelUrl(rawUrl) {
  if (!panelConfig || !panelConfig.ok) return false;
  try {
    const target = new URL(rawUrl);
    const protocolAllowed = target.protocol === 'http:' || target.protocol === 'https:';
    return protocolAllowed && target.origin === panelConfig.origin;
  } catch {
    return false;
  }
}

function openExternalHttpUrl(rawUrl) {
  try {
    const target = new URL(rawUrl);
    if (target.protocol !== 'http:' && target.protocol !== 'https:') return;
    shell.openExternal(target.toString()).catch(() => {});
  } catch {
    // URL invalida ou protocolo nao permitido: ignora silenciosamente.
  }
}

function showStatusPage(kind, extra = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  isShowingStatus = true;
  const query = { kind };
  if (kind === 'config') {
    query.configPath = extra.configPath || configPath;
    query.reason = extra.reason || 'missing_config';
  }

  mainWindow.loadFile(STATUS_PAGE, { query }).catch(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    const message =
      kind === 'config'
        ? `Configuracao necessaria: crie ${configPath} com {"panelUrl": "https://..."}`
        : 'Sem conexao com o painel. Verifique a internet e tente novamente.';
    const html = `<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>${APP_NAME}</title><body style="font-family:sans-serif;padding:32px"><h1>${APP_NAME}</h1><p>${escapeHtml(message)}</p></body></html>`;
    mainWindow
      .loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
      .catch(() => {});
  });
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function connectToPanel() {
  clearRetryTimer();
  retryAttempt = 0;
  panelConfig = loadPanelConfig({
    isPackaged: app.isPackaged,
    env: process.env,
    configPath,
  });
  if (!panelConfig.ok) {
    showStatusPage('config', { configPath, reason: panelConfig.reason });
    return;
  }
  loadPanel();
}

function loadPanel() {
  if (!panelConfig || !panelConfig.ok || !mainWindow || mainWindow.isDestroyed()) return;
  clearRetryTimer();
  isShowingStatus = false;
  mainWindow.loadURL(panelConfig.panelUrl).catch(() => {
    if (!isShowingStatus) handlePanelFailure();
  });
}

function handlePanelFailure() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isShowingStatus) return;
  showStatusPage('offline');
  scheduleRetry();
}

function clearRetryTimer() {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function scheduleRetry() {
  clearRetryTimer();
  const delay = RETRY_DELAYS_MS[Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)];
  retryAttempt += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    attemptAutoReconnect();
  }, delay);
}

async function attemptAutoReconnect() {
  if (
    !panelConfig ||
    !panelConfig.ok ||
    !isShowingStatus ||
    !mainWindow ||
    mainWindow.isDestroyed()
  ) {
    return;
  }
  const reachable = await probePanel(panelConfig.panelUrl);
  if (!mainWindow || mainWindow.isDestroyed() || !isShowingStatus) return;
  if (reachable) {
    retryAttempt = 0;
    loadPanel();
  } else {
    scheduleRetry();
  }
}

async function probePanel(url) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await net.fetch(url, {
      method: 'GET',
      signal: controller.signal,
    });
    return response.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

function reloadCurrent() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isShowingStatus) {
    connectToPanel();
    return;
  }
  mainWindow.webContents.reload();
}

function toggleFullScreen() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.setFullScreen(!mainWindow.isFullScreen());
}

function scheduleWindowStateSave() {
  if (boundsSaveTimer) clearTimeout(boundsSaveTimer);
  boundsSaveTimer = setTimeout(() => {
    boundsSaveTimer = null;
    persistWindowState();
  }, BOUNDS_SAVE_DEBOUNCE_MS);
}

function persistWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getNormalBounds();
  const isMaximized = mainWindow.isMaximized();
  saveWindowState(windowStatePath, {
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    isMaximized,
  });
}


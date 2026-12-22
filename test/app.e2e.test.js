'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { _electron: electron } = require('playwright-core');
const electronPath = require('electron');

const pkg = require('../package.json');

const APP_ROOT = path.resolve(__dirname, '..');

const PANEL_HTML = `<!doctype html>
<html lang="pt-BR">
  <head>
    <meta charset="utf-8" />
    <title>Painel Appetito (mock)</title>
  </head>
  <body>
    <h1 id="panel-title">Painel Appetito</h1>
    <p id="login-state">Deslogado</p>
    <button id="login-button" type="button">Entrar</button>
    <script>
      const state = document.getElementById('login-state');
      function render() {
        const logged = document.cookie
          .split(';')
          .some((part) => part.trim() === 'appetito_sessao=ativa');
        state.textContent = logged ? 'Logado' : 'Deslogado';
      }
      document.getElementById('login-button').addEventListener('click', () => {
        document.cookie = 'appetito_sessao=ativa; path=/; SameSite=Lax';
        render();
      });
      render();
    </script>
  </body>
</html>`;

/**
 * Node executa hooks t.after em ordem de registro; para garantir que o app
 * feche antes de apagar o userData e o servidor, acumulamos as limpezas em um
 * unico hook e rodamos em ordem reversa (LIFO).
 */
function createHarness(t) {
  const cleanups = [];
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch {
        // Limpeza nao pode mascarar o resultado do teste.
      }
    }
  });
  return {
    defer(cleanup) {
      cleanups.push(cleanup);
    },
  };
}

function makeTempUserData(h) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appetito-desktop-e2e-'));
  h.defer(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listen(handler, port = 0) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

async function getClosedPort() {
  const server = await listen(() => {});
  const { port } = server.address();
  await closeServer(server);
  return port;
}

function createPanelServer() {
  const state = { requests: [] };
  const handler = (req, res) => {
    state.requests.push(req.url);
    if (req.url.startsWith('/painel')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(PANEL_HTML);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('nao encontrado');
  };
  return { handler, state };
}

async function startPanel(h) {
  const panel = createPanelServer();
  const server = await listen(panel.handler);
  h.defer(() => closeServer(server));
  return { ...panel, server, port: server.address().port };
}

async function launchApp(h, userData, envOverrides = {}) {
  const env = { ...process.env };
  delete env.APPETITO_PANEL_URL;
  for (const [key, value] of Object.entries(envOverrides)) env[key] = value;

  const app = await electron.launch({
    args: ['.', `--user-data-dir=${userData}`],
    cwd: APP_ROOT,
    env,
    timeout: 30000,
  });

  h.defer(async () => {
    try {
      await app.close();
    } catch {
      // Aplicativo ja fechado pelo proprio teste.
    }
  });

  return app;
}

function waitForStatus(page, kind, timeout = 15000) {
  return page.waitForURL(
    (url) =>
      url.protocol === 'file:' &&
      url.pathname.endsWith('/status.html') &&
      url.searchParams.get('kind') === kind,
    { timeout },
  );
}

test('abre o painel configurado por env, aplica seguranca e recarrega mantendo a sessao', { timeout: 60000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const panel = await startPanel(h);
  const panelUrl = `http://127.0.0.1:${panel.port}/painel`;

  const app = await launchApp(h, userData, { APPETITO_PANEL_URL: panelUrl });
  const page = await app.firstWindow({ timeout: 15000 });
  await page.waitForSelector('#panel-title', { timeout: 15000 });

  assert.equal(page.url(), panelUrl);
  assert.equal(await page.locator('#panel-title').innerText(), 'Painel Appetito');
  assert.equal(await page.locator('#login-state').innerText(), 'Deslogado');

  const winInfo = await app.evaluate(({ BrowserWindow, Menu }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const labels = [];
    const walk = (items) =>
      items.forEach((item) => {
        if (item.label) labels.push(item.label);
        if (item.submenu) walk(item.submenu.items);
      });
    walk(Menu.getApplicationMenu().items);
    return {
      title: win.getTitle(),
      count: BrowserWindow.getAllWindows().length,
      labels,
      menuVisible: Menu.getApplicationMenu().items.length > 0,
    };
  });
  assert.equal(winInfo.title, 'Appetito');
  assert.equal(winInfo.count, 1);
  assert.equal(winInfo.menuVisible, true);
  for (const label of ['Recarregar', 'Tela cheia', 'Sair']) {
    assert.ok(winInfo.labels.includes(label), `menu deveria conter "${label}"`);
  }

  const prefs = await app.evaluate(({ BrowserWindow }) => {
    const wc = BrowserWindow.getAllWindows()[0].webContents;
    return wc.getLastWebPreferences();
  });
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.nodeIntegrationInSubFrames, false);
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.nodeIntegrationInWorker, false);

  const rendererSecurity = await page.evaluate(async () => ({
    requireType: typeof window.require,
    processType: typeof window.process,
    moduleType: typeof window.module,
    apiKeys: Object.keys(window.appetitoDesktop).sort(),
    frozen: Object.isFrozen(window.appetitoDesktop),
    version: await window.appetitoDesktop.getAppVersion(),
  }));
  assert.equal(rendererSecurity.requireType, 'undefined');
  assert.equal(rendererSecurity.processType, 'undefined');
  assert.equal(rendererSecurity.moduleType, 'undefined');
  // OC-08B: metodos ifood* existem no preload, mas o processo principal so
  // aceita chamadas vindas da pagina local ifood-status.html.
  assert.deepEqual(rendererSecurity.apiKeys, [
    'getAppVersion',
    'ifoodCancellationReasons',
    'ifoodCompleteAuthorization',
    'ifoodGetStatus',
    'ifoodPerformAction',
    'ifoodSaveCredentials',
    'ifoodSaveNucleoToken',
    'ifoodStartAuthorization',
    'retryConnection',
  ]);
  assert.equal(rendererSecurity.frozen, true);
  assert.equal(rendererSecurity.version, pkg.version);

  // Login simulado no painel local (cookie de sessao) e recarga pelo menu.
  await page.click('#login-button');
  assert.equal(await page.locator('#login-state').innerText(), 'Logado');
  assert.match(await page.evaluate(() => document.cookie), /appetito_sessao=ativa/);
  await page.evaluate(() => {
    window.__marcaDaPagina = 'antes-do-reload';
  });
  const requestsBefore = panel.state.requests.length;

  await app.evaluate(({ Menu }) => {
    let reloadItem = null;
    const walk = (items) =>
      items.forEach((item) => {
        if (item.label === 'Recarregar') reloadItem = item;
        if (item.submenu) walk(item.submenu.items);
      });
    walk(Menu.getApplicationMenu().items);
    reloadItem.click();
  });

  await page.waitForFunction(() => window.__marcaDaPagina === undefined, null, { timeout: 10000 });
  await page.waitForSelector('#panel-title', { timeout: 10000 });
  assert.ok(panel.state.requests.length > requestsBefore, 'recarregar deveria requisitar o painel de novo');
  assert.equal(await page.locator('#login-state').innerText(), 'Logado');
  assert.match(await page.evaluate(() => document.cookie), /appetito_sessao=ativa/);
});

test('restringe navegacao a origem do painel, abre link externo fora e nega permissoes', { timeout: 60000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const panel = await startPanel(h);
  const panelUrl = `http://127.0.0.1:${panel.port}/painel`;

  const app = await launchApp(h, userData, { APPETITO_PANEL_URL: panelUrl });
  const page = await app.firstWindow({ timeout: 15000 });
  await page.waitForSelector('#panel-title', { timeout: 15000 });

  const stubOk = await app.evaluate(({ shell }) => {
    const original = shell.openExternal;
    globalThis.__openedExternal = [];
    shell.openExternal = async (url) => {
      globalThis.__openedExternal.push(url);
    };
    return shell.openExternal !== original;
  });
  assert.equal(stubOk, true, 'teste precisa interceptar shell.openExternal');

  const externalUrl = `http://localhost:${panel.port}/externo`;
  await page.evaluate((url) => {
    setTimeout(() => {
      window.location.href = url;
    }, 0);
  }, externalUrl);
  await page.waitForTimeout(800);
  assert.equal(page.url(), panelUrl, 'navegacao para outra origem nao pode acontecer na janela');
  assert.deepEqual(await app.evaluate(() => globalThis.__openedExternal), [new URL(externalUrl).toString()]);
  assert.equal(panel.state.requests.some((req) => req.startsWith('/externo')), false);

  // window.open externo tambem abre fora e nao cria janela.
  await page.evaluate((url) => {
    window.open(url, '_blank');
  }, externalUrl);
  await page.waitForTimeout(500);
  assert.equal((await app.windows()).length, 1);
  assert.equal(panel.state.requests.some((req) => req.startsWith('/externo')), false);

  // Protocolo diferente de http/https nao abre no navegador do sistema.
  const openedBeforeFile = await app.evaluate(() => globalThis.__openedExternal.length);
  await page.evaluate(() => {
    setTimeout(() => {
      window.location.href = 'file:///C:/Windows/win.ini';
    }, 0);
  });
  await page.waitForTimeout(600);
  assert.equal(page.url(), panelUrl);
  assert.equal(await app.evaluate(() => globalThis.__openedExternal.length), openedBeforeFile);

  // window.open para a mesma origem carrega na propria janela, sem criar outra.
  await page.evaluate(() => {
    window.open('/painel?via=popup', '_blank');
  });
  await page.waitForURL(`${panelUrl}?via=popup`, { timeout: 10000 });
  await page.waitForSelector('#panel-title');
  assert.equal((await app.windows()).length, 1);

  const permissions = await page.evaluate(async () => {
    const result = {};
    for (const name of ['notifications', 'geolocation', 'camera', 'microphone']) {
      result[name] = (await navigator.permissions.query({ name })).state;
    }
    return result;
  });
  for (const name of ['notifications', 'geolocation', 'camera', 'microphone']) {
    assert.equal(permissions[name], 'denied', `permissao ${name} deveria estar negada`);
  }
});

test('URL invalida mostra tela de configuracao com caminho e motivo, sem abrir o painel', { timeout: 60000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const app = await launchApp(h, userData, {
    APPETITO_PANEL_URL: 'http://painel.exemplo.com.br',
  });
  const page = await app.firstWindow({ timeout: 15000 });
  await waitForStatus(page, 'config');

  await page.waitForFunction(
    () => document.getElementById('status-title').textContent === 'Configuração necessária',
    null,
    { timeout: 10000 },
  );
  assert.equal(page.url().startsWith('file:'), true);
  assert.equal(await page.locator('#config-help').isVisible(), true);
  assert.equal(await page.locator('#config-path').innerText(), path.join(userData, 'config.json'));
  assert.match(await page.locator('#status-reason').innerText(), /Use https/);
  assert.equal((await page.locator('body').innerText()).trim().length > 0, true);
});

test('sem APPETITO_PANEL_URL e sem config.json mostra configuracao necessaria', { timeout: 60000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const app = await launchApp(h, userData, { APPETITO_PANEL_URL: '' });
  const page = await app.firstWindow({ timeout: 15000 });
  await waitForStatus(page, 'config');

  await page.waitForFunction(
    () => document.getElementById('status-title').textContent === 'Configuração necessária',
    null,
    { timeout: 10000 },
  );
  assert.equal(await page.locator('#config-help').isVisible(), true);
  assert.equal(await page.locator('#config-path').innerText(), path.join(userData, 'config.json'));
  assert.equal(await page.locator('#status-reason').innerText(), 'Arquivo de configuração não encontrado.');
});

test('config.json local valido abre o painel quando nao ha variavel de ambiente', { timeout: 60000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const panel = await startPanel(h);
  const panelUrl = `http://127.0.0.1:${panel.port}/painel`;
  fs.writeFileSync(path.join(userData, 'config.json'), JSON.stringify({ panelUrl }), 'utf8');

  const app = await launchApp(h, userData);
  const page = await app.firstWindow({ timeout: 15000 });
  await page.waitForSelector('#panel-title', { timeout: 15000 });

  assert.equal(page.url(), panelUrl);
  assert.equal(panel.state.requests[0], '/painel');
});

test('painel fora do ar mostra tela de nova tentativa e reconecta sozinho quando volta', { timeout: 60000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const port = await getClosedPort();
  const panelUrl = `http://127.0.0.1:${port}/painel`;

  const app = await launchApp(h, userData, { APPETITO_PANEL_URL: panelUrl });
  const page = await app.firstWindow({ timeout: 15000 });
  await waitForStatus(page, 'offline');

  await page.waitForFunction(
    () => document.getElementById('status-title').textContent === 'Sem conexão com o painel',
    null,
    { timeout: 10000 },
  );
  assert.equal(await page.locator('#retry-button').isVisible(), true);
  assert.equal(await page.locator('#config-help').isVisible(), false);
  assert.match(await page.locator('#status-message').innerText(), /Vamos tentar novamente automaticamente/);
  assert.equal(page.url().startsWith('file:'), true);

  const panel = createPanelServer();
  const server = await listen(panel.handler, port);
  h.defer(() => closeServer(server));

  await page.waitForURL(panelUrl, { timeout: 12000 });
  await page.waitForSelector('#panel-title', { timeout: 10000 });
  assert.equal(panel.state.requests.includes('/painel'), true);
});

test('botao Tentar novamente recarrega o painel quando o servidor volta', { timeout: 60000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const port = await getClosedPort();
  const panelUrl = `http://127.0.0.1:${port}/painel`;

  const app = await launchApp(h, userData, { APPETITO_PANEL_URL: panelUrl });
  const page = await app.firstWindow({ timeout: 15000 });
  await waitForStatus(page, 'offline');
  await page.waitForFunction(
    () => document.getElementById('status-title').textContent === 'Sem conexão com o painel',
    null,
    { timeout: 10000 },
  );

  const panel = createPanelServer();
  const server = await listen(panel.handler, port);
  h.defer(() => closeServer(server));

  await page.click('#retry-button');
  await page.waitForURL(panelUrl, { timeout: 10000 });
  await page.waitForSelector('#panel-title', { timeout: 10000 });
  assert.equal(panel.state.requests.includes('/painel'), true);
});

test('instancia unica: segunda abertura encerra e notifica a janela existente', { timeout: 60000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const panel = await startPanel(h);
  const panelUrl = `http://127.0.0.1:${panel.port}/painel`;

  const app = await launchApp(h, userData, { APPETITO_PANEL_URL: panelUrl });
  const page = await app.firstWindow({ timeout: 15000 });
  await page.waitForSelector('#panel-title', { timeout: 15000 });

  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    globalThis.__segundaInstancia = 0;
    electronApp.on('second-instance', () => {
      globalThis.__segundaInstancia += 1;
    });
    BrowserWindow.getAllWindows()[0].minimize();
  });

  const env = { ...process.env, APPETITO_PANEL_URL: panelUrl };
  const second = spawn(electronPath, ['.', `--user-data-dir=${userData}`], {
    cwd: APP_ROOT,
    env,
    stdio: 'ignore',
  });

  const exit = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      second.kill();
      reject(new Error('segunda instancia nao encerrou a tempo'));
    }, 15000);
    second.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    second.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });

  assert.equal(exit.code, 0);

  let notifications = 0;
  for (let attempt = 0; attempt < 50 && notifications < 1; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    notifications = await app.evaluate(() => globalThis.__segundaInstancia || 0);
  }
  assert.ok(notifications >= 1, 'primeira instancia deveria receber second-instance');

  let restored = false;
  for (let attempt = 0; attempt < 30 && !restored; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    restored = await app.evaluate(({ BrowserWindow }) => {
      const win = BrowserWindow.getAllWindows()[0];
      return Boolean(win && !win.isMinimized() && win.isVisible());
    });
  }
  assert.equal(restored, true, 'janela existente deveria ser restaurada/focada');
  assert.equal((await app.windows()).length, 1);
});

test('lembra tamanho e posicao da janela entre aberturas', { timeout: 90000 }, async (t) => {
  const h = createHarness(t);
  const userData = makeTempUserData(h);
  const panel = await startPanel(h);
  const panelUrl = `http://127.0.0.1:${panel.port}/painel`;

  const app = await launchApp(h, userData, { APPETITO_PANEL_URL: panelUrl });
  const page = await app.firstWindow({ timeout: 15000 });
  await page.waitForSelector('#panel-title', { timeout: 15000 });

  const chosen = await app.evaluate(({ BrowserWindow, screen }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const area = screen.getPrimaryDisplay().workArea;
    // Escolhe um retangulo que caiba na area util do monitor de teste.
    const bounds = {
      x: area.x + 40,
      y: area.y + 20,
      width: Math.min(1100, Math.max(1024, area.width - 80)),
      height: 700,
    };
    win.unmaximize();
    win.setBounds(bounds);
    return bounds;
  });
  await new Promise((resolve) => setTimeout(resolve, 900));
  await app.close();

  const stateFile = path.join(userData, 'window-state.json');
  assert.equal(fs.existsSync(stateFile), true);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.width, chosen.width);
  assert.equal(saved.height, chosen.height);
  assert.equal(typeof saved.x, 'number');
  assert.equal(typeof saved.y, 'number');

  const app2 = await launchApp(h, userData, { APPETITO_PANEL_URL: panelUrl });
  const page2 = await app2.firstWindow({ timeout: 15000 });
  await page2.waitForSelector('#panel-title', { timeout: 15000 });

  const restored = await app2.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    return { bounds: win.getNormalBounds(), maximized: win.isMaximized() };
  });
  assert.equal(restored.maximized, false);
  assert.equal(restored.bounds.width, saved.width);
  assert.equal(restored.bounds.height, saved.height);
  assert.ok(Math.abs(restored.bounds.x - saved.x) <= 1, `x restaurado ${restored.bounds.x} != ${saved.x}`);
  assert.ok(Math.abs(restored.bounds.y - saved.y) <= 1, `y restaurado ${restored.bounds.y} != ${saved.y}`);
});

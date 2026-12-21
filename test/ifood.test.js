'use strict';

// Testes mockados do iFood distribuído local (OC-08B): nenhuma rede real,
// nenhuma credencial real. Valores abaixo são fictícios de teste.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createVault } = require('../src/main/ifood-vault');
const { createIfoodClient } = require('../src/main/ifood-client');
const { createSyncQueue } = require('../src/main/ifood-queue');
const { createIfoodService, createStateStore } = require('../src/main/ifood-service');

const CLIENT_SECRET = 'segredo-ficticio-de-teste';
const ACCESS_TOKEN = 'access-token-ficticio';
const REFRESH_TOKEN = 'refresh-token-ficticio';

function fakeSafeStorage() {
  // Reversível, mas o texto gravado não contém o valor original.
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) =>
      Buffer.from([...Buffer.from(plain, 'utf8')].map((b) => b ^ 0x5a)),
    decryptString: (buffer) =>
      Buffer.from([...buffer].map((b) => b ^ 0x5a)).toString('utf8'),
  };
}

function jsonResponse(status, data) {
  return {
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  };
}

function makeHarness({ orderMode = 'local', nucleoOnline = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appetito-ifood-'));
  const vault = createVault({
    filePath: path.join(dir, 'vault.json'),
    safeStorage: fakeSafeStorage(),
  });
  vault.save('ifood-app-credentials', { clientId: 'client-id-ficticio', clientSecret: CLIENT_SECRET });
  vault.save('nucleo-access-token', { accessToken: 'token-nucleo-ficticio' });

  const calls = [];
  const state = {
    orderMode,
    nucleoOnline,
    events: [],
    refreshStatus: 200,
    syncPosts: [],
  };

  async function fetchImpl(url, options = {}) {
    const method = options.method || 'GET';
    calls.push({ url, method, body: options.body || null, headers: options.headers || {} });

    if (url.includes('/authentication/v1.0/oauth/userCode')) {
      return jsonResponse(200, {
        userCode: 'ABCD-EFGH',
        authorizationCodeVerifier: 'verificador-ficticio',
        verificationUrl: 'https://portal.ifood.com.br/apps/code',
        verificationUrlComplete: 'https://portal.ifood.com.br/apps/code?c=ABCD-EFGH',
        expiresIn: 600,
      });
    }
    if (url.includes('/authentication/v1.0/oauth/token')) {
      const fields = new URLSearchParams(options.body);
      if (fields.get('grantType') === 'refresh_token' && state.refreshStatus !== 200) {
        return jsonResponse(state.refreshStatus, { error: { code: 'Unauthorized' } });
      }
      return jsonResponse(200, {
        accessToken: ACCESS_TOKEN,
        refreshToken: REFRESH_TOKEN,
        type: 'bearer',
        expiresIn: 21600,
      });
    }
    if (url.includes('/order/v1.0/orders:polling')) {
      return jsonResponse(200, state.events);
    }
    if (url.includes('/order/v1.0/orders:acknowledgment')) {
      return jsonResponse(202, {});
    }
    if (url.includes('/cancellationReasons')) {
      return jsonResponse(200, [
        { code: '501', description: 'Motivo oficial fictício' },
        { code: '502', description: 'Outro motivo oficial fictício' },
      ]);
    }
    if (/\/order\/v1\.0\/orders\/[^/]+$/.test(url) && method === 'GET') {
      return jsonResponse(200, {
        id: 'pedido-1',
        merchant: { id: 'loja-1' },
        delivery: { deliveredBy: 'MERCHANT' },
        total: { value: 50 },
      });
    }
    if (url.includes('/order/v1.0/orders/')) {
      return jsonResponse(202, {});
    }
    if (url.includes('/internal/ifood/local/context')) {
      if (!state.nucleoOnline) throw new Error('network down');
      return jsonResponse(200, { merchant_id: 'loja-1', order_mode: state.orderMode });
    }
    if (url.includes('/internal/ifood/local/')) {
      if (!state.nucleoOnline) throw new Error('network down');
      state.syncPosts.push({ url, body: JSON.parse(options.body) });
      return jsonResponse(200, { status: 'processed' });
    }
    throw new Error(`URL inesperada no mock: ${url}`);
  }

  const client = createIfoodClient({
    fetchImpl,
    vault,
    getCredentials: () => vault.load('ifood-app-credentials') || {},
    sleep: async () => {},
  });
  const queue = createSyncQueue({ filePath: path.join(dir, 'queue.json') });
  const service = createIfoodService({
    client,
    queue,
    vault,
    fetchImpl,
    apiUrl: 'https://nucleo.exemplo.com.br',
    merchantIdHint: 'loja-1',
    stateStore: createStateStore(path.join(dir, 'state.json')),
  });
  return { dir, vault, client, queue, service, calls, state };
}

async function authorize(harness) {
  const started = await harness.service.startAuthorization();
  await harness.service.completeAuthorization('authorization-code-ficticio');
  return started;
}

test('autorização distribuída completa: userCode, troca e tokens só no cofre', async () => {
  const h = makeHarness();
  const started = await authorize(h);
  assert.equal(started.userCode, 'ABCD-EFGH');
  assert.match(started.verificationUrlComplete, /portal\.ifood/);
  assert.equal(h.client.isAuthorized(), true);

  const tokenCall = h.calls.find((c) => c.url.includes('/oauth/token'));
  const fields = new URLSearchParams(tokenCall.body);
  assert.equal(fields.get('grantType'), 'authorization_code');
  assert.equal(fields.get('authorizationCodeVerifier'), 'verificador-ficticio');

  // Token/segredo nunca em arquivo comum: o cofre gravado não os contém.
  const vaultFile = fs.readFileSync(path.join(h.dir, 'vault.json'), 'utf8');
  assert.ok(!vaultFile.includes(ACCESS_TOKEN));
  assert.ok(!vaultFile.includes(REFRESH_TOKEN));
  assert.ok(!vaultFile.includes(CLIENT_SECRET));
  assert.ok(!vaultFile.includes('verificador-ficticio'));
});

test('refresh expirado pede reautorização sem travar', async () => {
  const h = makeHarness();
  await authorize(h);
  // Força expiração do access token e refresh inválido no iFood.
  const tokens = h.vault.load('ifood-tokens');
  h.vault.save('ifood-tokens', { ...tokens, expiresAt: Date.now() - 1000 });
  h.state.refreshStatus = 401;

  await assert.rejects(() => h.client.ensureAccessToken(), /reauthorization_required/);
  assert.equal(h.client.isAuthorized(), false);
  const status = h.service.getStatus();
  assert.equal(status.needsReauthorization, true);
});

test('refresh antes de expirar renova o access token', async () => {
  const h = makeHarness();
  await authorize(h);
  const tokens = h.vault.load('ifood-tokens');
  h.vault.save('ifood-tokens', { ...tokens, expiresAt: Date.now() + 60 * 1000 });
  const token = await h.client.ensureAccessToken();
  assert.equal(token, ACCESS_TOKEN);
  const refreshCall = h.calls.filter((c) => c.url.includes('/oauth/token')).at(-1);
  assert.equal(new URLSearchParams(refreshCall.body).get('grantType'), 'refresh_token');
});

test('evento repetido não duplica pedido nem sincronização, mas dá ack', async () => {
  const h = makeHarness();
  await authorize(h);
  await h.service.refreshContext();
  h.state.events = [
    { id: 'evt-1', code: 'PLC', orderId: 'pedido-1', merchantId: 'loja-1' },
  ];
  const first = await h.service.pollOnce();
  const second = await h.service.pollOnce();
  assert.equal(first.acknowledged, 1);
  assert.equal(second.acknowledged, 1);
  assert.equal(h.queue.size(), 1);
  const orderFetches = h.calls.filter(
    (c) => c.method === 'GET' && /\/orders\/pedido-1$/.test(c.url),
  );
  assert.equal(orderFetches.length, 1);
  const acks = h.calls.filter((c) => c.url.includes('acknowledgment'));
  assert.equal(acks.length, 2);
});

test('modo centralizado: app local não comanda ação nenhuma', async () => {
  const h = makeHarness({ orderMode: 'centralized' });
  await authorize(h);
  await h.service.refreshContext();
  await assert.rejects(
    () => h.service.performAction('confirm', 'pedido-1'),
    (error) => error.code === 'mode_conflict' && error.status === 409,
  );
  const actionCalls = h.calls.filter((c) => c.url.includes('/confirm'));
  assert.equal(actionCalls.length, 0);
});

test('modo local comanda sem o núcleo confirmar junto; repetir é idempotente', async () => {
  const h = makeHarness({ orderMode: 'local' });
  await authorize(h);
  await h.service.refreshContext();
  h.state.events = [
    { id: 'evt-1', code: 'PLC', orderId: 'pedido-1', merchantId: 'loja-1' },
  ];
  await h.service.pollOnce();

  const result = await h.service.performAction('confirm', 'pedido-1');
  assert.equal(result.status, 'confirm_requested');
  const again = await h.service.performAction('confirm', 'pedido-1');
  assert.equal(again.status, 'already_done');
  const confirmCalls = h.calls.filter((c) => c.url.includes('/confirm'));
  assert.equal(confirmCalls.length, 1);
  // A ação sobe para o núcleo como registro, pela fila (não é o núcleo
  // confirmando no iFood).
  const queued = h.queue.listAll().filter((item) => item.kind === 'action');
  assert.equal(queued.length, 1);
});

test('cancelar exige motivo oficial (422) e aceita motivo válido', async () => {
  const h = makeHarness({ orderMode: 'local' });
  await authorize(h);
  await h.service.refreshContext();
  await assert.rejects(
    () => h.service.performAction('cancel', 'pedido-1', { reasonCode: '999' }),
    (error) => error.code === 'invalid_cancellation_reason' && error.status === 422,
  );
  const result = await h.service.performAction('cancel', 'pedido-1', { reasonCode: '501' });
  assert.equal(result.status, 'cancel_requested');
});

test('fila offline guarda e sincroniza depois, sem duplicar', async () => {
  const h = makeHarness({ orderMode: 'local', nucleoOnline: false });
  await authorize(h);
  // Contexto já conhecido de antes (merchant/modo persistidos seriam lidos
  // do estado; aqui o refresh falha e o modo segue desconhecido, mas o
  // polling/registro local continua).
  h.state.events = [
    { id: 'evt-9', code: 'PLC', orderId: 'pedido-1', merchantId: 'loja-1' },
  ];
  await h.service.pollOnce();
  assert.equal(h.queue.size(), 1);
  const offlineFlush = await h.service.flushSync();
  assert.equal(offlineFlush.pending, 1);
  assert.equal(h.service.getStatus().offline, true);

  // Internet volta: item vencido é enviado uma única vez.
  h.state.nucleoOnline = true;
  const item = h.queue.listAll()[0];
  const queueFile = path.join(h.dir, 'queue.json');
  const data = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
  data.items[0].nextAttemptAt = 0;
  fs.writeFileSync(queueFile, JSON.stringify(data));
  assert.equal(item.key, 'event:evt-9');
  const onlineFlush = await h.service.flushSync();
  assert.equal(onlineFlush.sent, 1);
  assert.equal(h.queue.size(), 0);
  assert.equal(h.state.syncPosts.length, 1);
  assert.equal(h.state.syncPosts[0].body.event_id, 'evt-9');
  // Nenhum token viajou para o núcleo.
  assert.ok(!JSON.stringify(h.state.syncPosts).includes(ACCESS_TOKEN));
});

test('fila nunca persiste campos de segredo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appetito-ifood-queue-'));
  const queue = createSyncQueue({ filePath: path.join(dir, 'queue.json') });
  queue.enqueue({
    key: 'event:x',
    kind: 'event',
    payload: { event_id: 'x', accessToken: ACCESS_TOKEN, nested: { clientSecret: CLIENT_SECRET } },
  });
  const raw = fs.readFileSync(path.join(dir, 'queue.json'), 'utf8');
  assert.ok(!raw.includes(ACCESS_TOKEN));
  assert.ok(!raw.includes(CLIENT_SECRET));
});

test('cofre recusa gravar sem criptografia do sistema', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appetito-ifood-vault-'));
  const vault = createVault({
    filePath: path.join(dir, 'vault.json'),
    safeStorage: { isEncryptionAvailable: () => false },
  });
  assert.throws(
    () => vault.save('ifood-tokens', { accessToken: ACCESS_TOKEN }),
    (error) => error.code === 'vault_unavailable',
  );
  assert.equal(fs.existsSync(path.join(dir, 'vault.json')), false);
});

// OC-15: testes do resolver condicional de assinatura.
// Sem secrets reais: valores dummy so exercitam a decisao, nunca assinam.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolverAssinatura } = require('../scripts/assinatura-config');
const assinarWindows = require('../scripts/assinatura-windows');

test('sem secrets: tres plataformas geram build nao assinado com aviso, sem erro', () => {
  for (const plataforma of ['win', 'mac', 'linux']) {
    const r = resolverAssinatura({ PLATAFORMA: plataforma });
    assert.equal(r.assinar, false, plataforma);
    assert.equal(r.notarizar, false, plataforma);
    assert.deepEqual(r.erros, [], plataforma);
    assert.ok(r.avisos.length > 0, plataforma);
    assert.equal(r.envBuilder.CSC_IDENTITY_AUTO_DISCOVERY, 'false', plataforma);
  }
});

test('mac completo: assina com hardened runtime e notariza', () => {
  const r = resolverAssinatura({
    PLATAFORMA: 'mac',
    MAC_CSC_LINK: 'dummy-p12-base64',
    MAC_CSC_KEY_PASSWORD: 'dummy',
    APPLE_API_KEY_P8_BASE64: 'dummy',
    APPLE_API_KEY_ID: 'DUMMYID123',
    APPLE_API_ISSUER: 'dummy-issuer',
  });
  assert.equal(r.assinar, true);
  assert.equal(r.notarizar, true);
  assert.deepEqual(r.erros, []);
  assert.ok(r.builderArgs.includes('-c.mac.hardenedRuntime=true'));
  assert.ok(r.builderArgs.includes('-c.mac.notarize=true'));
  assert.equal(r.envBuilder.CSC_LINK, 'dummy-p12-base64');
});

test('mac so com certificado: assina sem notarizar e avisa', () => {
  const r = resolverAssinatura({
    PLATAFORMA: 'mac', MAC_CSC_LINK: 'dummy', MAC_CSC_KEY_PASSWORD: 'dummy',
  });
  assert.equal(r.assinar, true);
  assert.equal(r.notarizar, false);
  assert.ok(!r.builderArgs.includes('-c.mac.notarize=true'));
  assert.ok(r.avisos.some((a) => a.includes('SEM notarizacao')));
});

test('mac parcial ou notarizacao sem certificado: erro explicito', () => {
  assert.ok(resolverAssinatura({ PLATAFORMA: 'mac', MAC_CSC_LINK: 'dummy' }).erros.length > 0);
  assert.ok(resolverAssinatura({
    PLATAFORMA: 'mac',
    APPLE_API_KEY_P8_BASE64: 'dummy', APPLE_API_KEY_ID: 'x', APPLE_API_ISSUER: 'y',
  }).erros.length > 0);
  assert.ok(resolverAssinatura({
    PLATAFORMA: 'mac', MAC_CSC_LINK: 'dummy', MAC_CSC_KEY_PASSWORD: 'dummy',
    APPLE_API_KEY_ID: 'x',
  }).erros.length > 0);
});

test('windows via HSM (WIN_SIGN_COMMAND): usa o gancho', () => {
  const r = resolverAssinatura({ PLATAFORMA: 'win', WIN_SIGN_COMMAND: 'signtool sign {file}' });
  assert.equal(r.assinar, true);
  assert.ok(r.builderArgs.includes('-c.win.sign=scripts/assinatura-windows.js'));
});

test('windows via .p12: propaga CSC_LINK/CSC_KEY_PASSWORD', () => {
  const r = resolverAssinatura({
    PLATAFORMA: 'win', WIN_CSC_LINK: 'dummy', WIN_CSC_KEY_PASSWORD: 'dummy',
  });
  assert.equal(r.assinar, true);
  assert.equal(r.envBuilder.CSC_LINK, 'dummy');
});

test('windows ambiguo ou parcial: erro explicito', () => {
  assert.ok(resolverAssinatura({
    PLATAFORMA: 'win', WIN_SIGN_COMMAND: 'x {file}', WIN_CSC_LINK: 'dummy',
  }).erros.length > 0);
  assert.ok(resolverAssinatura({ PLATAFORMA: 'win', WIN_CSC_LINK: 'dummy' }).erros.length > 0);
});

test('plataforma invalida: erro', () => {
  assert.ok(resolverAssinatura({ PLATAFORMA: 'solaris' }).erros.length > 0);
});

test('gancho windows executa o modelo substituindo {file} (dummy, sem certificado)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appetito-assinatura-'));
  const arquivo = path.join(dir, 'instalador.exe');
  fs.writeFileSync(arquivo, 'dummy');
  process.env.WIN_SIGN_COMMAND =
    'node -e "require(\'fs\').writeFileSync(process.argv[1] + \'.assinado\', \'ok\')" {file}';
  try {
    await assinarWindows({ path: arquivo });
    assert.equal(fs.readFileSync(`${arquivo}.assinado`, 'utf8'), 'ok');
  } finally {
    delete process.env.WIN_SIGN_COMMAND;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('gancho windows sem WIN_SIGN_COMMAND falha alto', async () => {
  delete process.env.WIN_SIGN_COMMAND;
  await assert.rejects(() => assinarWindows({ path: 'x.exe' }), /WIN_SIGN_COMMAND ausente/);
});

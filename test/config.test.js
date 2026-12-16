'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { validatePanelUrl, loadPanelConfig, ENV_PANEL_URL } = require('../src/main/config');

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appetito-config-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJson(dir, name, value) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
  return file;
}

test('validatePanelUrl aceita https e remove o hash da URL', () => {
  const result = validatePanelUrl('  https://painel.appetito.com.br/login?loja=1#secao  ');
  assert.equal(result.ok, true);
  assert.equal(result.panelUrl, 'https://painel.appetito.com.br/login?loja=1');
  assert.equal(result.origin, 'https://painel.appetito.com.br');
});

test('validatePanelUrl aceita http somente em loopback', () => {
  for (const url of [
    'http://localhost:3000',
    'http://127.0.0.1:8003/painel',
    'http://[::1]:3000/painel',
    'http://app.localhost:3000',
  ]) {
    const result = validatePanelUrl(url);
    assert.equal(result.ok, true, `deveria aceitar ${url}`);
  }

  for (const url of [
    'http://painel.appetito.com.br',
    'http://192.168.0.10:3000',
    'http://10.0.0.5',
  ]) {
    const result = validatePanelUrl(url);
    assert.equal(result.ok, false, `deveria recusar ${url}`);
    assert.equal(result.reason, 'insecure_http');
  }
});

test('validatePanelUrl recusa credenciais embutidas na URL', () => {
  for (const url of [
    'https://usuario:senha@painel.appetito.com.br',
    'https://usuario@painel.appetito.com.br',
  ]) {
    const result = validatePanelUrl(url);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'credentials_not_allowed');
  }
});

test('validatePanelUrl recusa protocolos diferentes de http/https', () => {
  for (const url of [
    'file:///C:/Windows/win.ini',
    'ftp://painel.appetito.com.br',
    'javascript:alert(1)',
    'data:text/html,oi',
  ]) {
    const result = validatePanelUrl(url);
    assert.equal(result.ok, false, `deveria recusar ${url}`);
    assert.equal(result.reason, 'unsupported_protocol');
  }
});

test('validatePanelUrl recusa valor ausente ou invalido', () => {
  for (const value of [undefined, null, '', '   ', 123, {}]) {
    const result = validatePanelUrl(value);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'missing_panel_url');
  }
  for (const value of ['nao é uma url', 'http://', 'https://', 'painel.local']) {
    const result = validatePanelUrl(value);
    assert.equal(result.ok, false, `deveria recusar ${value}`);
    assert.equal(result.reason, 'invalid_url');
  }
});

test('loadPanelConfig em desenvolvimento usa APPETITO_PANEL_URL quando valida', (t) => {
  const dir = makeTempDir(t);
  const configPath = path.join(dir, 'config.json');
  writeJson(dir, 'config.json', { panelUrl: 'https://arquivo.example.com' });

  const result = loadPanelConfig({
    isPackaged: false,
    env: { [ENV_PANEL_URL]: 'https://env.example.com/painel' },
    configPath,
  });

  assert.equal(result.ok, true);
  assert.equal(result.source, 'env');
  assert.equal(result.origin, 'https://env.example.com');
  assert.equal(result.panelUrl, 'https://env.example.com/painel');
  assert.equal(result.configPath, configPath);
  assert.equal(result.envVar, ENV_PANEL_URL);
});

test('loadPanelConfig em desenvolvimento nao cai para o arquivo se a env for invalida', (t) => {
  const dir = makeTempDir(t);
  const configPath = writeJson(dir, 'config.json', { panelUrl: 'https://arquivo.example.com' });

  const result = loadPanelConfig({
    isPackaged: false,
    env: { [ENV_PANEL_URL]: 'http://env.example.com' },
    configPath,
  });

  assert.equal(result.ok, false);
  assert.equal(result.source, 'env');
  assert.equal(result.reason, 'insecure_http');
  assert.equal(result.configPath, configPath);
});

test('loadPanelConfig le o config.json quando a env esta vazia ou ausente', (t) => {
  const dir = makeTempDir(t);
  const configPath = writeJson(dir, 'config.json', { panelUrl: 'http://127.0.0.1:3000/painel' });

  for (const env of [{}, { [ENV_PANEL_URL]: '   ' }]) {
    const result = loadPanelConfig({ isPackaged: false, env, configPath });
    assert.equal(result.ok, true);
    assert.equal(result.source, 'file');
    assert.equal(result.panelUrl, 'http://127.0.0.1:3000/painel');
    assert.equal(result.origin, 'http://127.0.0.1:3000');
  }
});

test('loadPanelConfig retorna missing_config quando o arquivo nao existe', (t) => {
  const dir = makeTempDir(t);
  const configPath = path.join(dir, 'nao-existe.json');

  const result = loadPanelConfig({ isPackaged: false, env: {}, configPath });
  assert.equal(result.ok, false);
  assert.equal(result.source, 'file');
  assert.equal(result.reason, 'missing_config');
});

test('loadPanelConfig retorna invalid_config para JSON invalido ou formato errado', (t) => {
  const dir = makeTempDir(t);

  for (const [index, content] of [
    '{ isso nao e json',
    '[]',
    '"texto"',
    'null',
    '42',
  ].entries()) {
    const configPath = writeJson(dir, `invalido-${index}.json`, content);
    const result = loadPanelConfig({ isPackaged: false, env: {}, configPath });
    assert.equal(result.ok, false, `conteudo: ${content}`);
    assert.equal(result.reason, 'invalid_config');
  }
});

test('loadPanelConfig retorna missing_panel_url quando o JSON nao tem panelUrl', (t) => {
  const dir = makeTempDir(t);
  const configPath = writeJson(dir, 'config.json', { outraChave: 'https://x.example.com' });

  const result = loadPanelConfig({ isPackaged: false, env: {}, configPath });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing_panel_url');
});

test('loadPanelConfig valida o panelUrl lido do arquivo', (t) => {
  const dir = makeTempDir(t);
  const configPath = writeJson(dir, 'config.json', { panelUrl: 'http://arquivo.example.com' });

  const result = loadPanelConfig({ isPackaged: false, env: {}, configPath });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'insecure_http');
});

test('loadPanelConfig retorna config_unreadable quando o caminho nao pode ser lido', (t) => {
  const dir = makeTempDir(t);
  // Um diretorio no lugar do arquivo gera erro de leitura diferente de ENOENT.
  const configPath = path.join(dir, 'config-como-diretorio.json');
  fs.mkdirSync(configPath);

  const result = loadPanelConfig({ isPackaged: false, env: {}, configPath });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'config_unreadable');
});

test('loadPanelConfig em producao ignora a env e le somente o config.json', (t) => {
  const dir = makeTempDir(t);
  const configPath = path.join(dir, 'config.json');

  const semArquivo = loadPanelConfig({
    isPackaged: true,
    env: { [ENV_PANEL_URL]: 'https://env.example.com' },
    configPath,
  });
  assert.equal(semArquivo.ok, false);
  assert.equal(semArquivo.source, 'file');
  assert.equal(semArquivo.reason, 'missing_config');

  writeJson(dir, 'config.json', { panelUrl: 'https://arquivo.example.com' });
  const comArquivo = loadPanelConfig({
    isPackaged: true,
    env: { [ENV_PANEL_URL]: 'https://env.example.com' },
    configPath,
  });
  assert.equal(comArquivo.ok, true);
  assert.equal(comArquivo.source, 'file');
  assert.equal(comArquivo.origin, 'https://arquivo.example.com');
});

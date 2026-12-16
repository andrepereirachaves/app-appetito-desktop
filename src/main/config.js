'use strict';

const fs = require('node:fs');

const ENV_PANEL_URL = 'APPETITO_PANEL_URL';
const CONFIG_KEY = 'panelUrl';
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  return LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
}

function validatePanelUrl(rawValue) {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    return { ok: false, reason: 'missing_panel_url' };
  }

  let parsed;
  try {
    parsed = new URL(rawValue.trim());
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: 'unsupported_protocol' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'credentials_not_allowed' };
  }
  if (!parsed.hostname) {
    return { ok: false, reason: 'invalid_url' };
  }
  // Em producao o painel precisa ser HTTPS; HTTP so e aceito em loopback
  // (desenvolvimento local). Nenhuma URL e embutida no codigo.
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    return { ok: false, reason: 'insecure_http' };
  }

  parsed.hash = '';
  return {
    ok: true,
    panelUrl: parsed.toString(),
    origin: parsed.origin,
  };
}

/**
 * Carrega a URL do painel:
 * - desenvolvimento (!isPackaged): APPETITO_PANEL_URL tem prioridade; se
 *   ausente, le o config.json local;
 * - producao (isPackaged): le somente o config.json local (env e ignorada).
 */
function loadPanelConfig({ isPackaged, env = {}, configPath }) {
  const base = { configPath, envVar: ENV_PANEL_URL };
  const envValue = typeof env[ENV_PANEL_URL] === 'string' ? env[ENV_PANEL_URL].trim() : '';

  if (!isPackaged && envValue) {
    const validation = validatePanelUrl(envValue);
    if (!validation.ok) {
      return { ok: false, ...base, source: 'env', reason: validation.reason };
    }
    return { ...validation, ...base, source: 'env' };
  }

  let fileContent;
  try {
    fileContent = fs.readFileSync(configPath, 'utf8');
  } catch (error) {
    const reason = error && error.code === 'ENOENT' ? 'missing_config' : 'config_unreadable';
    return { ok: false, ...base, source: 'file', reason };
  }

  let data;
  try {
    data = JSON.parse(fileContent);
  } catch {
    return { ok: false, ...base, source: 'file', reason: 'invalid_config' };
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, ...base, source: 'file', reason: 'invalid_config' };
  }
  if (!Object.prototype.hasOwnProperty.call(data, CONFIG_KEY)) {
    return { ok: false, ...base, source: 'file', reason: 'missing_panel_url' };
  }

  const validation = validatePanelUrl(data[CONFIG_KEY]);
  if (!validation.ok) {
    return { ok: false, ...base, source: 'file', reason: validation.reason };
  }
  return { ...validation, ...base, source: 'file' };
}

module.exports = {
  ENV_PANEL_URL,
  CONFIG_KEY,
  validatePanelUrl,
  loadPanelConfig,
};

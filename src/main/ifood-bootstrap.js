'use strict';

const path = require('node:path');
const { createVault } = require('./ifood-vault');
const { createIfoodClient } = require('./ifood-client');
const { createSyncQueue } = require('./ifood-queue');
const { createIfoodService, createStateStore } = require('./ifood-service');

/**
 * Montagem do serviço iFood distribuído a partir da configuração local.
 *
 * Nomes de configuração (sem valores no repositório):
 * - APPETITO_API_URL / config.json "apiUrl": URL do núcleo (https; http só
 *   em loopback para desenvolvimento). Nunca é URL do Supabase.
 * - IFOOD_MERCHANT_ID / config.json "ifoodMerchantId": id da loja iFood
 *   (não é segredo; usado até o núcleo expor o contexto local).
 * - IFOOD_DISTRIBUTED_CLIENT_ID e IFOOD_DISTRIBUTED_CLIENT_SECRET: credenciais
 *   do aplicativo distribuído. Se presentes no ambiente (provisionamento),
 *   são importadas para o cofre do sistema e lidas de lá depois. O caminho
 *   preferido é cadastrar pela tela local de status, direto no cofre.
 * Tokens do iFood e do núcleo nunca vêm de arquivo comum nem do ambiente:
 * só do cofre (safeStorage).
 */

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function validateApiUrl(rawValue) {
  if (typeof rawValue !== 'string' || rawValue.trim() === '') return '';
  let parsed;
  try {
    parsed = new URL(rawValue.trim());
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
  if (parsed.username || parsed.password) return '';
  const host = parsed.hostname.toLowerCase();
  const loopback = LOOPBACK_HOSTS.has(host) || host.endsWith('.localhost');
  if (parsed.protocol === 'http:' && !loopback) return '';
  return parsed.toString().replace(/\/+$/, '');
}

function createLocalIfoodService({
  userDataDir,
  safeStorage,
  env = {},
  configData = {},
  fetchImpl = (...args) => fetch(...args),
}) {
  const vault = createVault({
    filePath: path.join(userDataDir, 'ifood-vault.json'),
    safeStorage,
  });

  const envClientId = String(env.IFOOD_DISTRIBUTED_CLIENT_ID || '').trim();
  const envClientSecret = String(env.IFOOD_DISTRIBUTED_CLIENT_SECRET || '').trim();
  if (envClientId && envClientSecret && vault.encryptionAvailable()) {
    try {
      vault.save('ifood-app-credentials', {
        clientId: envClientId,
        clientSecret: envClientSecret,
      });
    } catch {
      // Cofre indisponível: o serviço reporta o erro na tela de status.
    }
  }

  const apiUrl = validateApiUrl(env.APPETITO_API_URL || configData.apiUrl || '');
  const merchantIdHint = String(env.IFOOD_MERCHANT_ID || configData.ifoodMerchantId || '').trim();

  const client = createIfoodClient({
    fetchImpl,
    vault,
    getCredentials: () => vault.load('ifood-app-credentials') || {},
  });
  const queue = createSyncQueue({
    filePath: path.join(userDataDir, 'ifood-sync-queue.json'),
  });
  const service = createIfoodService({
    client,
    queue,
    vault,
    fetchImpl,
    apiUrl,
    merchantIdHint,
    stateStore: createStateStore(path.join(userDataDir, 'ifood-state.json')),
  });
  return { service, vault, apiUrl };
}

module.exports = { createLocalIfoodService, validateApiUrl };

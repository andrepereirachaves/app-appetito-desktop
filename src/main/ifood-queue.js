'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SECRET_KEY_PATTERN = /token|secret|password|authorization/i;

/** Remove qualquer campo que pareça segredo antes de persistir na fila. */
function stripSecrets(value) {
  if (Array.isArray(value)) return value.map(stripSecrets);
  if (value && typeof value === 'object') {
    const clean = {};
    for (const [key, entry] of Object.entries(value)) {
      if (SECRET_KEY_PATTERN.test(key)) continue;
      clean[key] = stripSecrets(entry);
    }
    return clean;
  }
  return value;
}

/**
 * Fila local persistente de sincronização com o núcleo (OC-08B).
 *
 * Cada item tem uma chave de idempotência estável (evento ou ação do pedido
 * iFood); enfileirar a mesma chave duas vezes não duplica. Itens só saem da
 * fila quando o núcleo confirma o recebimento. A fila nunca guarda tokens
 * nem segredos (ver stripSecrets).
 */
function createSyncQueue({ filePath, now = () => Date.now() }) {
  if (!filePath) throw new Error('queue_file_path_required');

  function readItems() {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && Array.isArray(parsed.items)) return parsed.items;
    } catch {
      // Ausente ou ilegível: começa vazia.
    }
    return [];
  }

  function writeItems(items) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, items }), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  return {
    enqueue({ key, kind, payload }) {
      const items = readItems();
      const existing = items.find((item) => item.key === key);
      if (existing) return { item: existing, duplicate: true };
      const item = {
        key,
        kind,
        payload: stripSecrets(payload),
        attempts: 0,
        createdAt: new Date(now()).toISOString(),
        nextAttemptAt: 0,
      };
      items.push(item);
      writeItems(items);
      return { item, duplicate: false };
    },

    listDue() {
      const current = now();
      return readItems().filter((item) => (item.nextAttemptAt || 0) <= current);
    },

    listAll() {
      return readItems();
    },

    size() {
      return readItems().length;
    },

    remove(key) {
      writeItems(readItems().filter((item) => item.key !== key));
    },

    markFailed(key, delayMs) {
      const items = readItems();
      const item = items.find((entry) => entry.key === key);
      if (!item) return;
      item.attempts = (item.attempts || 0) + 1;
      item.nextAttemptAt = now() + Math.max(0, delayMs || 0);
      writeItems(items);
    },
  };
}

module.exports = { createSyncQueue, stripSecrets };

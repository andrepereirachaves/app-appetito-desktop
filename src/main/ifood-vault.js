'use strict';

const fs = require('node:fs');
const path = require('node:path');

/**
 * Cofre local de segredos da integração iFood distribuída (OC-08B).
 *
 * Os valores (tokens do iFood, client secret do aplicativo distribuído e
 * token de acesso ao núcleo) só são gravados cifrados pelo cofre do sistema
 * operacional via safeStorage do Electron. Se a criptografia do sistema não
 * estiver disponível, a gravação é recusada: nunca há fallback para arquivo
 * comum em texto puro.
 */
function createVault({ filePath, safeStorage }) {
  if (!filePath) throw new Error('vault_file_path_required');
  if (!safeStorage) throw new Error('vault_safe_storage_required');

  function readEntries() {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        return parsed.entries;
      }
    } catch {
      // Arquivo ausente ou ilegível: cofre vazio, sem vazar conteúdo.
    }
    return {};
  }

  function writeEntries(entries) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  }

  function encryptionAvailable() {
    try {
      return Boolean(safeStorage.isEncryptionAvailable());
    } catch {
      return false;
    }
  }

  return {
    encryptionAvailable,

    save(name, value) {
      if (!encryptionAvailable()) {
        const error = new Error('Cofre do sistema indisponível nesta máquina.');
        error.code = 'vault_unavailable';
        throw error;
      }
      const ciphertext = safeStorage.encryptString(JSON.stringify(value));
      const entries = readEntries();
      entries[name] = Buffer.from(ciphertext).toString('base64');
      writeEntries(entries);
    },

    load(name) {
      const entries = readEntries();
      const encoded = entries[name];
      if (typeof encoded !== 'string' || encoded === '') return null;
      if (!encryptionAvailable()) return null;
      try {
        const plain = safeStorage.decryptString(Buffer.from(encoded, 'base64'));
        return JSON.parse(plain);
      } catch {
        return null;
      }
    },

    clear(name) {
      const entries = readEntries();
      if (Object.prototype.hasOwnProperty.call(entries, name)) {
        delete entries[name];
        writeEntries(entries);
      }
    },

    has(name) {
      const entries = readEntries();
      return typeof entries[name] === 'string' && entries[name] !== '';
    },
  };
}

module.exports = { createVault };

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const api = Object.freeze({
  getAppVersion: () => ipcRenderer.invoke('app:get-version'),
  retryConnection: () => ipcRenderer.send('app:retry-connection'),
});

// API minima e tipada (ver src/types/appetito-desktop.d.ts).
// Nao expoe fs, path, child_process, shell, ipcRenderer generico nem segredos.
contextBridge.exposeInMainWorld('appetitoDesktop', api);

const STATUS_TEXT = {
  offline: {
    title: 'Sem conexão com o painel',
    message:
      'Não foi possível acessar o painel do Appetito. Verifique a internet do restaurante ou se o painel está no ar. Vamos tentar novamente automaticamente.',
  },
  config: {
    title: 'Configuração necessária',
    message:
      'O Appetito ainda não está configurado para abrir o painel. Ajuste a configuração abaixo e tente novamente.',
  },
};

const REASON_TEXT = {
  missing_config: 'Arquivo de configuração não encontrado.',
  config_unreadable: 'Não foi possível ler o arquivo de configuração.',
  invalid_config: 'O arquivo de configuração não contém um JSON válido.',
  missing_panel_url: 'O campo panelUrl não foi informado.',
  invalid_url: 'A URL do painel não é válida.',
  unsupported_protocol: 'Use uma URL com protocolo http ou https.',
  credentials_not_allowed: 'Remova usuário e senha da URL do painel.',
  insecure_http: 'Use https. HTTP só é permitido para localhost/127.0.0.1.',
};

function setupStatusPage() {
  if (window.location.protocol !== 'file:') return;
  const params = new URLSearchParams(window.location.search);
  const kind = params.get('kind');
  const texts = STATUS_TEXT[kind];
  if (!texts) return;

  const title = document.getElementById('status-title');
  const message = document.getElementById('status-message');
  const reason = document.getElementById('status-reason');
  const configHelp = document.getElementById('config-help');
  const configPath = document.getElementById('config-path');
  if (title) title.textContent = texts.title;
  if (message) message.textContent = texts.message;

  if (kind === 'config') {
    if (configHelp) configHelp.hidden = false;
    if (configPath) configPath.textContent = params.get('configPath') || '';
    if (reason) reason.textContent = REASON_TEXT[params.get('reason')] || 'Configuração inválida.';
  } else {
    if (configHelp) configHelp.hidden = true;
    if (reason) reason.textContent = '';
  }

  const retryButton = document.getElementById('retry-button');
  if (retryButton) {
    retryButton.addEventListener('click', () => {
      retryButton.disabled = true;
      retryButton.textContent = 'Tentando novamente...';
      api.retryConnection();
    });
  }

  const versionEl = document.getElementById('app-version');
  if (versionEl) {
    api
      .getAppVersion()
      .then((version) => {
        versionEl.textContent = `Versão ${version}`;
      })
      .catch(() => {});
  }
}

window.addEventListener('DOMContentLoaded', setupStatusPage);

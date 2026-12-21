'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const api = Object.freeze({
  getAppVersion: () => ipcRenderer.invoke('app:get-version'),
  retryConnection: () => ipcRenderer.send('app:retry-connection'),
  // iFood distribuído local (OC-08B): só a página local de status usa;
  // o processo principal recusa chamadas de qualquer outra origem.
  ifoodGetStatus: () => ipcRenderer.invoke('ifood:get-status'),
  ifoodStartAuthorization: () => ipcRenderer.invoke('ifood:start-authorization'),
  ifoodCompleteAuthorization: (code) => ipcRenderer.invoke('ifood:complete-authorization', code),
  ifoodSaveCredentials: (clientId, clientSecret) =>
    ipcRenderer.invoke('ifood:save-credentials', clientId, clientSecret),
  ifoodSaveNucleoToken: (token) => ipcRenderer.invoke('ifood:save-nucleo-token', token),
  ifoodCancellationReasons: (orderId) =>
    ipcRenderer.invoke('ifood:cancellation-reasons', orderId),
  ifoodPerformAction: (action, orderId, reasonCode) =>
    ipcRenderer.invoke('ifood:perform-action', action, orderId, reasonCode),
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

function setupIfoodPage() {
  if (window.location.protocol !== 'file:') return;
  const merchantEl = document.getElementById('ifood-merchant');
  if (!merchantEl) return;
  const byId = (id) => document.getElementById(id);

  async function refreshStatus() {
    try {
      const status = await api.ifoodGetStatus();
      if (!status) return;
      merchantEl.textContent = status.merchantId || 'Não vinculada';
      byId('ifood-mode').textContent = status.orderModeLabel || '—';
      byId('ifood-authorized').textContent = status.authorized
        ? 'Autorizada'
        : 'Reautorização necessária';
      byId('ifood-last-event').textContent = status.lastEventAt
        ? new Date(status.lastEventAt).toLocaleString('pt-BR')
        : 'Nenhum evento ainda';
      byId('ifood-queue').textContent =
        status.queuePending === 0
          ? 'Vazia (tudo sincronizado)'
          : `${status.queuePending} item(ns) aguardando o núcleo`;
      byId('ifood-connection').textContent = status.offline
        ? 'Offline (operando localmente)'
        : 'Online';
      byId('ifood-last-error').textContent = status.lastError || '';
    } catch {
      byId('ifood-last-error').textContent = 'Não foi possível ler o status do iFood.';
    }
  }

  byId('ifood-refresh').addEventListener('click', refreshStatus);

  byId('ifood-start-auth').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const message = byId('ifood-auth-message');
    button.disabled = true;
    message.textContent = '';
    try {
      const result = await api.ifoodStartAuthorization();
      if (!result || !result.ok) throw new Error(result && result.message);
      byId('ifood-user-code').textContent = result.userCode;
      byId('ifood-verification-url').textContent = result.verificationUrlComplete
        ? `Portal do Parceiro: ${result.verificationUrlComplete}`
        : '';
      byId('ifood-user-code-box').hidden = false;
    } catch (error) {
      message.textContent = error.message || 'Não foi possível gerar o código.';
      message.className = 'error';
    } finally {
      button.disabled = false;
    }
  });

  byId('ifood-complete-auth').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const message = byId('ifood-auth-message');
    button.disabled = true;
    try {
      const result = await api.ifoodCompleteAuthorization(byId('ifood-auth-code').value);
      if (!result || !result.ok) throw new Error(result && result.message);
      byId('ifood-auth-code').value = '';
      byId('ifood-user-code-box').hidden = true;
      message.textContent = 'Loja autorizada com sucesso.';
      message.className = 'ok';
      await refreshStatus();
    } catch (error) {
      message.textContent = error.message || 'Não foi possível concluir a autorização.';
      message.className = 'error';
    } finally {
      button.disabled = false;
    }
  });

  byId('ifood-save-credentials').addEventListener('click', async () => {
    const message = byId('ifood-credentials-message');
    const result = await api.ifoodSaveCredentials(
      byId('ifood-client-id').value,
      byId('ifood-client-secret').value,
    );
    byId('ifood-client-secret').value = '';
    message.textContent =
      result && result.ok
        ? 'Credenciais salvas no cofre do sistema.'
        : (result && result.message) || 'Não foi possível salvar.';
    message.className = result && result.ok ? 'ok' : 'error';
  });

  byId('ifood-save-nucleo-token').addEventListener('click', async () => {
    const message = byId('ifood-credentials-message');
    const result = await api.ifoodSaveNucleoToken(byId('ifood-nucleo-token').value);
    byId('ifood-nucleo-token').value = '';
    message.textContent =
      result && result.ok
        ? 'Token do núcleo salvo no cofre do sistema.'
        : (result && result.message) || 'Não foi possível salvar.';
    message.className = result && result.ok ? 'ok' : 'error';
    await refreshStatus();
  });

  const actionSelect = byId('ifood-action');
  actionSelect.addEventListener('change', () => {
    byId('ifood-reason-box').hidden = actionSelect.value !== 'cancel';
  });

  byId('ifood-load-reasons').addEventListener('click', async () => {
    const message = byId('ifood-action-message');
    const result = await api.ifoodCancellationReasons(byId('ifood-order-id').value);
    const select = byId('ifood-reason');
    select.replaceChildren();
    if (!result || !result.ok) {
      message.textContent = (result && result.message) || 'Não foi possível carregar os motivos.';
      message.className = 'error';
      return;
    }
    for (const reason of result.reasons) {
      const option = document.createElement('option');
      option.value = String(reason.code || reason.id || '');
      option.textContent = reason.description || option.value;
      select.appendChild(option);
    }
  });

  byId('ifood-run-action').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    const message = byId('ifood-action-message');
    button.disabled = true;
    try {
      const result = await api.ifoodPerformAction(
        actionSelect.value,
        byId('ifood-order-id').value,
        byId('ifood-reason').value,
      );
      if (!result || !result.ok) throw new Error(result && result.message);
      message.textContent =
        result.status === 'already_done' ? 'Ação já realizada antes.' : 'Ação enviada ao iFood.';
      message.className = 'ok';
      await refreshStatus();
    } catch (error) {
      message.textContent = error.message || 'Não foi possível executar a ação.';
      message.className = 'error';
    } finally {
      button.disabled = false;
    }
  });

  void refreshStatus();
}

window.addEventListener('DOMContentLoaded', () => {
  setupStatusPage();
  setupIfoodPage();
});

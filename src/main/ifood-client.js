'use strict';

/**
 * Cliente do aplicativo iFood DISTRIBUÍDO rodando localmente (OC-08B).
 *
 * Fluxo oficial de autorização distribuída (developer.ifood.com.br):
 * userCode -> responsável autoriza no Portal do Parceiro -> authorizationCode
 * -> access token + refresh token -> renovação antes de expirar.
 *
 * Tokens e o código verificador vivem só no cofre do sistema (ifood-vault);
 * clientId/clientSecret vêm da configuração local segura (cofre), nunca do
 * código. Erros nunca incluem corpo de resposta nem credenciais.
 */

const BASE_URL = 'https://merchant-api.ifood.com.br';
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

class IfoodError extends Error {
  constructor(code, status) {
    super(code);
    this.name = 'IfoodError';
    this.code = code;
    if (status) this.status = status;
  }
}

function createIfoodClient({
  fetchImpl,
  vault,
  getCredentials,
  baseUrl = BASE_URL,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  if (typeof fetchImpl !== 'function') throw new Error('ifood_fetch_required');
  if (!vault) throw new Error('ifood_vault_required');
  if (typeof getCredentials !== 'function') throw new Error('ifood_credentials_required');

  function credentials() {
    const creds = getCredentials() || {};
    const clientId = String(creds.clientId || '').trim();
    const clientSecret = String(creds.clientSecret || '').trim();
    if (!clientId || !clientSecret) throw new IfoodError('credentials_unavailable');
    return { clientId, clientSecret };
  }

  async function postForm(pathname, fields) {
    let response;
    try {
      response = await fetchImpl(`${baseUrl}${pathname}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(fields).toString(),
      });
    } catch {
      throw new IfoodError('provider_unavailable');
    }
    if (response.status >= 400) {
      throw new IfoodError(`provider_http_${response.status}`, response.status);
    }
    try {
      return await response.json();
    } catch {
      throw new IfoodError('provider_invalid_response');
    }
  }

  function saveTokens(data) {
    const accessToken = String(data.accessToken || '');
    const expiresIn = Number(data.expiresIn || 21600);
    if (!accessToken || !Number.isFinite(expiresIn) || expiresIn <= 0) {
      throw new IfoodError('provider_invalid_response');
    }
    const previous = vault.load('ifood-tokens') || {};
    vault.save('ifood-tokens', {
      accessToken,
      refreshToken: String(data.refreshToken || previous.refreshToken || ''),
      expiresAt: now() + expiresIn * 1000,
    });
  }

  async function requestUserCode() {
    const { clientId } = credentials();
    const data = await postForm('/authentication/v1.0/oauth/userCode', { clientId });
    const userCode = String(data.userCode || '');
    const verifier = String(data.authorizationCodeVerifier || '');
    if (!userCode || !verifier) throw new IfoodError('provider_invalid_response');
    // O verificador é segredo do fluxo: fica só no cofre, nunca é exibido.
    vault.save('ifood-pending-auth', {
      verifier,
      expiresAt: now() + Number(data.expiresIn || 600) * 1000,
    });
    return {
      userCode,
      verificationUrl: String(data.verificationUrl || ''),
      verificationUrlComplete: String(data.verificationUrlComplete || ''),
      expiresIn: Number(data.expiresIn || 600),
    };
  }

  async function exchangeAuthorizationCode(authorizationCode) {
    const code = String(authorizationCode || '').trim();
    if (!code) throw new IfoodError('authorization_code_missing');
    const pending = vault.load('ifood-pending-auth');
    if (!pending || !pending.verifier) throw new IfoodError('authorization_not_started');
    const { clientId, clientSecret } = credentials();
    const data = await postForm('/authentication/v1.0/oauth/token', {
      grantType: 'authorization_code',
      clientId,
      clientSecret,
      authorizationCode: code,
      authorizationCodeVerifier: pending.verifier,
    });
    saveTokens(data);
    vault.clear('ifood-pending-auth');
    return { authorized: true };
  }

  async function refreshTokens() {
    const tokens = vault.load('ifood-tokens');
    if (!tokens || !tokens.refreshToken) {
      vault.clear('ifood-tokens');
      throw new IfoodError('reauthorization_required');
    }
    const { clientId, clientSecret } = credentials();
    let data;
    try {
      data = await postForm('/authentication/v1.0/oauth/token', {
        grantType: 'refresh_token',
        clientId,
        clientSecret,
        refreshToken: tokens.refreshToken,
      });
    } catch (error) {
      if (error instanceof IfoodError && (error.status === 400 || error.status === 401)) {
        // Refresh inválido/revogado: pede reautorização, sem travar o app.
        vault.clear('ifood-tokens');
        throw new IfoodError('reauthorization_required');
      }
      throw error;
    }
    saveTokens(data);
    return vault.load('ifood-tokens').accessToken;
  }

  async function ensureAccessToken({ forceRefresh = false } = {}) {
    const tokens = vault.load('ifood-tokens');
    if (!tokens || !tokens.accessToken) throw new IfoodError('reauthorization_required');
    if (!forceRefresh && now() < Number(tokens.expiresAt || 0) - TOKEN_REFRESH_MARGIN_MS) {
      return tokens.accessToken;
    }
    return refreshTokens();
  }

  function isAuthorized() {
    const tokens = vault.load('ifood-tokens');
    return Boolean(tokens && tokens.accessToken);
  }

  async function api(method, pathname, { body, headers = {} } = {}, retryAuth = true) {
    const token = await ensureAccessToken();
    let response;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        response = await fetchImpl(`${baseUrl}${pathname}`, {
          method,
          headers: {
            Authorization: `Bearer ${token}`,
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...headers,
          },
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        });
      } catch {
        throw new IfoodError('provider_unavailable');
      }
      if (response.status === 429 || response.status >= 500) {
        if (attempt < 2) {
          await sleep(Math.min(8000, 500 * 2 ** attempt));
          continue;
        }
        throw new IfoodError(
          response.status === 429 ? 'rate_limited' : `provider_http_${response.status}`,
          response.status,
        );
      }
      break;
    }
    if (response.status === 401 && retryAuth) {
      await ensureAccessToken({ forceRefresh: true });
      return api(method, pathname, { body, headers }, false);
    }
    if (response.status >= 400) {
      throw new IfoodError(`provider_http_${response.status}`, response.status);
    }
    if (response.status === 204) return null;
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new IfoodError('provider_invalid_response');
    }
  }

  return {
    requestUserCode,
    exchangeAuthorizationCode,
    ensureAccessToken,
    isAuthorized,
    async pollEvents(merchantId) {
      const result = await api('GET', '/order/v1.0/orders:polling', {
        headers: { 'x-polling-merchants': String(merchantId) },
      });
      if (Array.isArray(result)) return result;
      return (result && result.events) || [];
    },
    async acknowledge(eventIds) {
      if (!eventIds.length) return;
      await api('POST', '/order/v1.0/orders:acknowledgment', {
        body: { acknowledgedEventIds: eventIds },
      });
    },
    getOrder(orderId) {
      return api('GET', `/order/v1.0/orders/${encodeURIComponent(orderId)}`);
    },
    async confirm(orderId) {
      await api('POST', `/order/v1.0/orders/${encodeURIComponent(orderId)}/confirm`);
    },
    async cancellationReasons(orderId) {
      const result = await api(
        'GET',
        `/order/v1.0/orders/${encodeURIComponent(orderId)}/cancellationReasons`,
      );
      if (Array.isArray(result)) return result;
      return (result && result.reasons) || [];
    },
    async cancel(orderId, reasonCode) {
      await api('POST', `/order/v1.0/orders/${encodeURIComponent(orderId)}/requestCancellation`, {
        body: { reason: reasonCode },
      });
    },
    async readyToPickup(orderId) {
      await api('POST', `/order/v1.0/orders/${encodeURIComponent(orderId)}/readyToPickup`);
    },
    async dispatch(orderId) {
      await api('POST', `/order/v1.0/orders/${encodeURIComponent(orderId)}/dispatch`, {
        body: { deliveredBy: 'MERCHANT' },
      });
    },
  };
}

module.exports = { createIfoodClient, IfoodError, BASE_URL, TOKEN_REFRESH_MARGIN_MS };

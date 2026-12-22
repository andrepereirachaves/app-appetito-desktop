'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { IfoodError } = require('./ifood-client');

/**
 * Serviço local do iFood distribuído (OC-08B), compartilhado entre desktop
 * e totem. Roda no processo principal do Electron, na máquina do restaurante.
 *
 * Regras:
 * - Nunca conecta direto no Supabase: sincroniza somente com o núcleo
 *   (app-appetito-backend) pela API dele.
 * - Anti-duplicação: por loja, só um consumidor comanda as ações do pedido
 *   iFood por vez. O modo (centralized/local) vem do núcleo; em modo
 *   centralizado este app só recebe/registra/mostra, sem confirmar/cancelar.
 *   Sem modo conhecido, o padrão seguro é não comandar ação nenhuma.
 * - Polling a cada 30s com acknowledgment (máquina local não tem webhook).
 * - Evento repetido não duplica pedido nem ação (ids vistos + fila
 *   idempotente). Ação repetida não chama o iFood de novo (livro local).
 * - Tokens nunca saem da máquina: não vão para a fila, para o núcleo nem
 *   para a tela de status.
 *
 * Contrato de sincronização com o núcleo (ainda NÃO existe no backend na
 * data desta tarefa; ver README — a fila segura os itens até ele existir):
 * - GET  /internal/ifood/local/context
 *     -> { merchant_id, order_mode } do restaurante autenticado.
 * - POST /internal/ifood/local/events
 *     { event_id, event_type, merchant_id, external_order_id, event, order? }
 *     idempotente por event_id -> { status: "processed" | "duplicate" }.
 * - POST /internal/ifood/local/orders/{external_order_id}/actions/{action}
 *     { reason_code? } registra a ação já executada localmente, idempotente
 *     por (restaurante, pedido, ação); 409 se o modo não for local.
 * Enquanto o contrato não existe, o modo é lido de GET /internal/ifood/status
 * (que já existe, mas não devolve merchant_id) e o merchant_id vem da
 * configuração local não secreta.
 */

const POLL_INTERVAL_MS = 30 * 1000;
const MAX_SEEN_EVENT_IDS = 500;
const ACTIONS = ['confirm', 'cancel', 'ready', 'dispatch'];

// Mesmos estados do núcleo (router.py, OC-08): ação já concluída e origens
// permitidas por ação. Conflito de modo/estado = 409; motivo inválido = 422.
const COMPLETED_FOR_ACTION = {
  confirm: ['preparing', 'confirmed'],
  cancel: ['cancelled', 'canceled'],
  ready: ['ready', 'ready_to_pickup'],
  dispatch: ['dispatched', 'delivered'],
};
const ALLOWED_FROM = {
  confirm: ['', 'new', 'pending', 'placed'],
  cancel: ['', 'new', 'pending', 'placed', 'preparing', 'confirmed'],
  ready: ['', 'preparing', 'confirmed'],
  dispatch: ['ready', 'ready_to_pickup'],
};
const STATUS_BY_EVENT = {
  CAN: 'cancelled',
  CANCELLED: 'cancelled',
  CON: 'completed',
  CONCLUDED: 'completed',
  CFM: 'preparing',
  CONFIRMED: 'preparing',
  RTP: 'ready',
  READY_TO_PICKUP: 'ready',
  SPE: 'ready',
  DSP: 'dispatched',
  DISPATCHED: 'dispatched',
};
const STATUS_AFTER_ACTION = {
  confirm: 'preparing',
  cancel: 'cancelled',
  ready: 'ready',
  dispatch: 'dispatched',
};

const ERROR_MESSAGES = {
  reauthorization_required:
    'A autorização do iFood expirou ou foi revogada. Reautorize a loja para continuar.',
  credentials_unavailable:
    'Credenciais do aplicativo iFood distribuído não configuradas nesta máquina.',
  provider_unavailable: 'Sem conexão com o iFood no momento. Tentaremos de novo.',
  rate_limited: 'O iFood pediu para aguardar um pouco. Tentaremos de novo.',
  vault_unavailable: 'Cofre do sistema indisponível nesta máquina.',
  mode_conflict:
    'Esta loja está em modo centralizado: quem comanda os pedidos iFood é o núcleo, não este aplicativo.',
  state_conflict: 'O estado atual do pedido não permite esta ação.',
  invalid_cancellation_reason: 'Motivo de cancelamento inválido. Escolha um motivo oficial.',
  dispatch_own_delivery_only: 'Despachar só vale para entrega própria da loja.',
  sync_contract_missing:
    'O núcleo ainda não tem o endpoint de sincronização local; os itens ficam na fila.',
  offline: 'Sem internet: operando localmente e guardando a sincronização na fila.',
};

function serviceError(code, status) {
  const error = new Error(ERROR_MESSAGES[code] || code);
  error.code = code;
  if (status) error.status = status;
  return error;
}

function eventId(event) {
  return String((event && event.id) || '').trim();
}
function eventType(event) {
  return String((event && (event.fullCode || event.code)) || 'unknown').slice(0, 120);
}
function eventOrderId(event) {
  return String(
    (event && (event.orderId || (event.metadata && event.metadata.orderId))) || '',
  ).trim();
}
function eventMerchantId(event) {
  return String(
    (event && (event.merchantId || (event.metadata && event.metadata.merchantId))) || '',
  ).trim();
}

function createStateStore(filePath) {
  return {
    load() {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object') return parsed;
      } catch {
        // Sem estado salvo ainda.
      }
      return {};
    },
    save(state) {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmpPath = `${filePath}.tmp-${process.pid}`;
      fs.writeFileSync(tmpPath, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
    },
  };
}

function createIfoodService({
  client,
  queue,
  vault,
  fetchImpl,
  apiUrl = '',
  merchantIdHint = '',
  stateStore,
  now = () => Date.now(),
  setIntervalImpl = setInterval,
  clearIntervalImpl = clearInterval,
}) {
  const saved = stateStore ? stateStore.load() : {};
  const state = {
    merchantId: saved.merchantId || merchantIdHint || '',
    orderMode: saved.orderMode || null, // 'centralized' | 'local' | null (desconhecido)
    lastEventAt: saved.lastEventAt || null,
    lastError: saved.lastError || null,
    seenEventIds: Array.isArray(saved.seenEventIds) ? saved.seenEventIds : [],
    orderStates: saved.orderStates || {},
    orderDeliveryBy: saved.orderDeliveryBy || {},
    actionLedger: saved.actionLedger || {},
    offline: false,
    contractMissing: false,
  };
  let timer = null;
  let polling = false;

  function persist() {
    if (!stateStore) return;
    stateStore.save({
      merchantId: state.merchantId,
      orderMode: state.orderMode,
      lastEventAt: state.lastEventAt,
      lastError: state.lastError,
      seenEventIds: state.seenEventIds.slice(-MAX_SEEN_EVENT_IDS),
      orderStates: state.orderStates,
      orderDeliveryBy: state.orderDeliveryBy,
      actionLedger: state.actionLedger,
    });
  }

  function setLastError(code) {
    state.lastError = code ? ERROR_MESSAGES[code] || 'Erro na integração com o iFood.' : null;
    persist();
  }

  function nucleoToken() {
    const entry = vault.load('nucleo-access-token');
    return entry && entry.accessToken ? String(entry.accessToken) : '';
  }

  async function nucleoRequest(method, pathname, body) {
    if (!apiUrl) throw serviceError('offline');
    let response;
    try {
      response = await fetchImpl(`${apiUrl.replace(/\/+$/, '')}${pathname}`, {
        method,
        headers: {
          ...(nucleoToken() ? { Authorization: `Bearer ${nucleoToken()}` } : {}),
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw serviceError('offline');
    }
    return response;
  }

  /** Atualiza loja/modo a partir do núcleo. Falha de rede mantém o último conhecido. */
  async function refreshContext() {
    if (!apiUrl) return getStatus();
    try {
      const response = await nucleoRequest('GET', '/internal/ifood/local/context');
      if (response.status === 200) {
        const data = await response.json();
        if (data.merchant_id) state.merchantId = String(data.merchant_id);
        if (data.order_mode === 'centralized' || data.order_mode === 'local') {
          state.orderMode = data.order_mode;
        }
        state.contractMissing = false;
        state.offline = false;
        persist();
        return getStatus();
      }
      if (response.status === 404) {
        // Contrato local ainda não existe no núcleo: usa o status atual
        // (só o modo) e o merchant_id da configuração local.
        state.contractMissing = true;
        const fallback = await nucleoRequest('GET', '/internal/ifood/status');
        if (fallback.status === 200) {
          const data = await fallback.json();
          if (data.order_mode === 'centralized' || data.order_mode === 'local') {
            state.orderMode = data.order_mode;
          }
          state.offline = false;
          persist();
        }
        return getStatus();
      }
      return getStatus();
    } catch {
      state.offline = true;
      persist();
      return getStatus();
    }
  }

  async function processEvent(event) {
    const id = eventId(event);
    const type = eventType(event);
    const externalOrderId = eventOrderId(event);
    const merchant = eventMerchantId(event) || state.merchantId;
    let order = null;
    if (['PLC', 'PLACED', 'ORDER_PLACED'].includes(type.toUpperCase()) && externalOrderId) {
      order = await client.getOrder(externalOrderId);
      const orderMerchant = String(
        (order && order.merchant && order.merchant.id) || (order && order.merchantId) || '',
      );
      if (orderMerchant && merchant && orderMerchant !== merchant) {
        throw new IfoodError('merchant_mismatch');
      }
      if (!state.orderStates[externalOrderId]) state.orderStates[externalOrderId] = 'new';
      const deliveredBy = String(
        (order && order.delivery && order.delivery.deliveredBy) ||
          (order && order.deliveredBy) ||
          '',
      ).toUpperCase();
      if (deliveredBy) state.orderDeliveryBy[externalOrderId] = deliveredBy;
    } else if (externalOrderId) {
      const mapped = STATUS_BY_EVENT[type.toUpperCase()];
      if (mapped) state.orderStates[externalOrderId] = mapped;
    }
    queue.enqueue({
      key: `event:${id}`,
      kind: 'event',
      payload: {
        event_id: id,
        event_type: type,
        merchant_id: merchant,
        external_order_id: externalOrderId || null,
        event,
        ...(order ? { order } : {}),
      },
    });
    state.lastEventAt = new Date(now()).toISOString();
  }

  /** Um ciclo de polling: busca, registra localmente e só então dá ack. */
  async function pollOnce() {
    if (polling) return { skipped: true };
    polling = true;
    try {
      if (!state.merchantId) {
        await refreshContext();
        if (!state.merchantId) return { events: 0, waitingMerchant: true };
      }
      if (!client.isAuthorized()) {
        setLastError('reauthorization_required');
        return { events: 0, needsReauthorization: true };
      }
      const events = await client.pollEvents(state.merchantId);
      const acknowledged = [];
      for (const event of events) {
        const id = eventId(event);
        if (!id) continue;
        if (state.seenEventIds.includes(id)) {
          acknowledged.push(id); // Repetido: ack de novo, sem duplicar efeito.
          continue;
        }
        try {
          await processEvent(event);
        } catch {
          // Não marca como visto nem dá ack: o iFood reentrega no próximo ciclo.
          continue;
        }
        state.seenEventIds.push(id);
        acknowledged.push(id);
      }
      persist();
      if (acknowledged.length) await client.acknowledge(acknowledged);
      state.offline = false;
      setLastError(null);
      return { events: events.length, acknowledged: acknowledged.length };
    } catch (error) {
      if (error instanceof IfoodError && error.code === 'reauthorization_required') {
        setLastError('reauthorization_required');
        return { events: 0, needsReauthorization: true };
      }
      if (error instanceof IfoodError && error.code === 'provider_unavailable') {
        state.offline = true;
      }
      setLastError(error && error.code ? error.code : 'provider_unavailable');
      return { events: 0, error: error && error.code ? error.code : 'unknown' };
    } finally {
      polling = false;
    }
  }

  /**
   * Comanda uma ação do pedido no iFood — somente em modo local.
   * Em modo centralizado (ou desconhecido) recusa sem chamar o iFood.
   */
  async function performAction(action, externalOrderId, { reasonCode } = {}) {
    if (!ACTIONS.includes(action)) throw serviceError('state_conflict', 409);
    const orderId = String(externalOrderId || '').trim();
    if (!orderId) throw serviceError('state_conflict', 409);
    if (state.orderMode !== 'local') throw serviceError('mode_conflict', 409);

    const ledgerKey = `${orderId}:${action}`;
    if (state.actionLedger[ledgerKey] === 'sent') return { status: 'already_done' };

    const current = String(state.orderStates[orderId] || '').toLowerCase();
    if (COMPLETED_FOR_ACTION[action].includes(current)) return { status: 'already_done' };
    if (!ALLOWED_FROM[action].includes(current)) throw serviceError('state_conflict', 409);

    let officialReason = null;
    if (action === 'cancel') {
      const reasons = await client.cancellationReasons(orderId);
      const allowed = new Set(reasons.map((r) => String(r.code || r.id || '')));
      officialReason = String(reasonCode || '');
      if (!officialReason || !allowed.has(officialReason)) {
        throw serviceError('invalid_cancellation_reason', 422);
      }
    }
    if (action === 'dispatch') {
      const deliveredBy = state.orderDeliveryBy[orderId];
      if (deliveredBy && deliveredBy !== 'MERCHANT') {
        throw serviceError('dispatch_own_delivery_only', 409);
      }
    }

    state.actionLedger[ledgerKey] = 'requesting';
    persist();
    try {
      if (action === 'confirm') {
        await client.getOrder(orderId); // iFood exige a consulta de detalhe antes.
        await client.confirm(orderId);
      } else if (action === 'cancel') {
        await client.cancel(orderId, officialReason);
      } else if (action === 'ready') {
        await client.readyToPickup(orderId);
      } else {
        await client.dispatch(orderId);
      }
    } catch (error) {
      delete state.actionLedger[ledgerKey];
      persist();
      if (error instanceof IfoodError && error.code === 'reauthorization_required') {
        setLastError('reauthorization_required');
      }
      throw error;
    }
    state.actionLedger[ledgerKey] = 'sent';
    state.orderStates[orderId] = STATUS_AFTER_ACTION[action];
    persist();
    queue.enqueue({
      key: `action:${orderId}:${action}`,
      kind: 'action',
      payload: {
        external_order_id: orderId,
        action,
        ...(action === 'cancel' ? { reason_code: officialReason } : {}),
      },
    });
    return { status: `${action}_requested` };
  }

  async function cancellationReasons(externalOrderId) {
    if (state.orderMode !== 'local') throw serviceError('mode_conflict', 409);
    return client.cancellationReasons(String(externalOrderId || '').trim());
  }

  /** Envia a fila ao núcleo; sem internet/contrato, os itens permanecem. */
  async function flushSync() {
    const due = queue.listDue();
    let sent = 0;
    for (const item of due) {
      const pathname =
        item.kind === 'action'
          ? `/internal/ifood/local/orders/${encodeURIComponent(item.payload.external_order_id)}/actions/${item.payload.action}`
          : '/internal/ifood/local/events';
      const body =
        item.kind === 'action'
          ? { ...(item.payload.reason_code ? { reason_code: item.payload.reason_code } : {}) }
          : item.payload;
      let response;
      try {
        response = await nucleoRequest('POST', pathname, body);
      } catch {
        state.offline = true;
        queue.markFailed(item.key, backoffMs(item.attempts));
        break; // Sem rede: não adianta tentar os próximos agora.
      }
      if (response.status >= 200 && response.status < 300) {
        queue.remove(item.key);
        sent += 1;
        state.offline = false;
        state.contractMissing = false;
      } else if (response.status === 409) {
        // Núcleo já registrou (idempotência) ou modo mudou: não reenviar.
        queue.remove(item.key);
        sent += 1;
      } else if (response.status === 404) {
        state.contractMissing = true;
        setLastError('sync_contract_missing');
        queue.markFailed(item.key, backoffMs(item.attempts));
      } else {
        queue.markFailed(item.key, backoffMs(item.attempts));
      }
    }
    persist();
    return { sent, pending: queue.size() };
  }

  function backoffMs(attempts) {
    return Math.min(5 * 60 * 1000, 5000 * 2 ** Math.min(attempts || 0, 6));
  }

  function getStatus() {
    const authorized = client.isAuthorized();
    return {
      merchantId: state.merchantId || null,
      orderMode: state.orderMode,
      orderModeLabel:
        state.orderMode === 'local'
          ? 'Local (este aplicativo comanda)'
          : state.orderMode === 'centralized'
            ? 'Centralizado (o núcleo comanda)'
            : 'Desconhecido (aguardando o núcleo)',
      authorized,
      needsReauthorization: !authorized,
      lastEventAt: state.lastEventAt,
      lastError: state.lastError,
      queuePending: queue.size(),
      offline: state.offline,
      contractMissing: state.contractMissing,
      orders: Object.entries(state.orderStates).map(([externalOrderId, status]) => ({
        externalOrderId,
        status,
      })),
    };
  }

  async function tick() {
    await refreshContext();
    await pollOnce();
    await flushSync();
  }

  return {
    refreshContext,
    pollOnce,
    performAction,
    cancellationReasons,
    flushSync,
    getStatus,
    startAuthorization: () => client.requestUserCode(),
    async completeAuthorization(code) {
      const result = await client.exchangeAuthorizationCode(code);
      setLastError(null);
      return result;
    },
    setAppCredentials(clientId, clientSecret) {
      vault.save('ifood-app-credentials', {
        clientId: String(clientId || '').trim(),
        clientSecret: String(clientSecret || '').trim(),
      });
    },
    setNucleoToken(accessToken) {
      vault.save('nucleo-access-token', { accessToken: String(accessToken || '').trim() });
    },
    start() {
      if (timer) return;
      void tick().catch(() => {});
      timer = setIntervalImpl(() => {
        void tick().catch(() => {});
      }, POLL_INTERVAL_MS);
      if (timer && typeof timer.unref === 'function') timer.unref();
    },
    stop() {
      if (timer) clearIntervalImpl(timer);
      timer = null;
    },
  };
}

module.exports = {
  createIfoodService,
  createStateStore,
  POLL_INTERVAL_MS,
  ACTIONS,
  ERROR_MESSAGES,
};

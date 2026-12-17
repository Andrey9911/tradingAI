import crypto from 'crypto';
import WebSocket from 'ws';
import { RestClientV5 } from 'bybit-api';

const MAINNET_WS_URL = 'wss://stream.bybit.com/v5/private';
const TESTNET_WS_URL = 'wss://stream-testnet.bybit.com/v5/private';
const RECONNECT_DELAYS_MS = [3000, 5000, 10000, 20000, 30000];

function positionKey(position) {
  return `${position.symbol}_${Number(position.positionIdx || 0)}`;
}

function positionSnapshot(position) {
  return {
    size: Number.parseFloat(position.size || '0') || 0,
    stopLoss: position.stopLoss || '',
    side: position.side || '',
    entryPrice: position.avgPrice || position.entryPrice || '',
    symbol: position.symbol,
    positionIdx: Number(position.positionIdx || 0),
  };
}

export class BybitPositionWatcher {
  constructor({
    apiKey = process.env.APIKEY,
    apiSecret = process.env.APISECRET,
    testnet = process.env.BYBIT_TESTNET === 'true',
    onOpen,
    onClose,
    onUpdate,
    onConnected,
    onError,
    restClient,
    WebSocketImpl = WebSocket,
  } = {}) {
    if (!apiKey || !apiSecret) {
      throw new Error('Задайте BYBIT_API_KEY и BYBIT_API_SECRET для мониторинга позиций');
    }

    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.wsUrl = testnet ? TESTNET_WS_URL : MAINNET_WS_URL;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onUpdate = onUpdate;
    this.onConnected = onConnected;
    this.onError = onError;
    this.WebSocketImpl = WebSocketImpl;
    this.restClient = restClient || new RestClientV5({
      key: apiKey,
      secret: apiSecret,
      testnet,
      recv_window: 10000,
      enable_time_sync: true,
    });

    this.positions = new Map();
    this.ws = null;
    this.pingTimer = null;
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    this.running = false;
    this.connecting = false;
  }

  seedPositions(initialList = []) {
    this.positions.clear();
    for (const position of initialList) {
      const snapshot = positionSnapshot(position);
      if (snapshot.size > 0) this.positions.set(positionKey(position), snapshot);
    }
  }

  async syncPositions() {
    const response = await this.restClient.getPositionInfo({
      category: 'linear',
      settleCoin: 'USDT',
    });
    if (response.retCode !== 0) {
      throw new Error(response.retMsg || 'Не удалось загрузить открытые позиции Bybit');
    }
    this.seedPositions(response.result?.list || []);
    return this.positions.size;
  }

  async connect() {
    this.running = true;
    await this.#connectOnce();
  }

  stop() {
    this.running = false;
    this.connecting = false;
    this.#stopPing();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.ws;
    this.ws = null;
    if (socket && socket.readyState !== this.WebSocketImpl.CLOSED) socket.close();
  }

  async getFinalClosedPnl(symbol) {
    const response = await this.restClient.getClosedPnL({
      category: 'linear',
      symbol,
      limit: 1,
    });
    if (response.retCode !== 0) {
      throw new Error(response.retMsg || 'Не удалось получить финальный PnL');
    }
    return response.result?.list?.[0] || null;
  }

  async handlePositionEvent(position) {
    const key = positionKey(position);
    const previous = this.positions.get(key) || { size: 0, stopLoss: '' };
    const current = positionSnapshot(position);

    if (previous.size === 0 && current.size > 0) {
      this.positions.set(key, current);
      await this.onOpen?.(position, current);
      return 'OPEN';
    }
    if (previous.size > 0 && current.size === 0) {
      this.positions.delete(key);
      await this.onClose?.(position, previous);
      return 'CLOSE';
    }
    if (current.size > 0 && (current.size !== previous.size || current.stopLoss !== previous.stopLoss)) {
      this.positions.set(key, current);
      const event = current.size > previous.size
        ? 'ADD'
        : current.size < previous.size
          ? 'PARTIAL_CLOSE'
          : 'SL_UPDATED';
      await this.onUpdate?.(position, previous, event);
      return event;
    }
    return null;
  }

  async #connectOnce() {
    if (!this.running || this.connecting) return;
    this.connecting = true;
    try {
      await this.syncPositions();
      if (!this.running) return;
      this.#openSocket();
    } catch (error) {
      this.#reportError(error);
      this.#scheduleReconnect();
    } finally {
      this.connecting = false;
    }
  }

  #openSocket() {
    const socket = new this.WebSocketImpl(this.wsUrl);
    this.ws = socket;

    socket.on('open', () => {
      const expires = Date.now() + 10000;
      const signature = crypto
        .createHmac('sha256', this.apiSecret)
        .update(`GET/realtime${expires}`)
        .digest('hex');
      socket.send(JSON.stringify({ op: 'auth', args: [this.apiKey, expires, signature] }));
      this.#startPing();
    });

    socket.on('message', raw => void this.#handleMessage(raw));
    socket.on('close', () => {
      this.#stopPing();
      if (this.ws === socket) this.ws = null;
      this.#scheduleReconnect();
    });
    socket.on('error', error => {
      this.#reportError(error);
      socket.close();
    });
  }

  async #handleMessage(raw) {
    try {
      const message = JSON.parse(raw.toString());
      if (message.op === 'auth') {
        if (!message.success) {
          this.ws?.close();
          throw new Error(`Bybit WS auth: ${message.ret_msg || 'ошибка авторизации'}`);
        }
        this.ws?.send(JSON.stringify({ op: 'subscribe', args: ['position'] }));
        this.reconnectAttempt = 0;
        await this.onConnected?.(this.positions.size);
        return;
      }
      if (message.topic === 'position' && Array.isArray(message.data)) {
        for (const position of message.data) await this.handlePositionEvent(position);
      }
    } catch (error) {
      this.#reportError(error);
    }
  }

  #startPing() {
    this.#stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === this.WebSocketImpl.OPEN) {
        this.ws.send(JSON.stringify({ op: 'ping' }));
      }
    }, 20000);
  }

  #stopPing() {
    clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  #scheduleReconnect() {
    if (!this.running || this.reconnectTimer) return;
    const index = Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1);
    const delay = RECONNECT_DELAYS_MS[index];
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.#connectOnce();
    }, delay);
  }

  #reportError(error) {
    console.error('[BybitPositionWatcher]', error.message);
    void this.onError?.(error);
  }
}


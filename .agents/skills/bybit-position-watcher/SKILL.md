---
name: bybit-position-watcher
description: Подключение к Bybit V5 Private WebSocket, отслеживание открытия, изменения и закрытия позиций в реальном времени, а также безопасная обработка реконнектов и начального состояния. Использовать при разработке модулей мониторинга сделок, уведомлений в Telegram и автологирования позиций в БД.
---

# Bybit V5 Position Watcher

Навык описывает стандартную архитектуру для перехвата событий открытия, модификации и закрытия фьючерсных позиций на Bybit через Private WebSocket API V5.

## 1. Архитектурные правила

1. Протокол: Всегда использовать wss://stream.bybit.com/v5/private (или wss://stream-testnet.bybit.com/v5/private для тестнета). Не использовать polling через REST для детекта сделок.
2. Топик: Подписываться на топик position для детекта открытия/закрытия. Дополнительно можно слушать execution (для точных комиссий и цен частичного исполнения) или order (для лимитных ордеров).
3. Инициализация состояния (обязательно): Перед запуском WebSocket выполнять один REST-запрос GET /v5/position/list?category=linear&settleCoin=USDT и заполнять локальный кэш (Map). Без этого после перезапуска сервера любое обновление уже открытой позиции (например, списание фандинга) будет ошибочно принято за открытие новой сделки.
4. Безопасность:
   - Использовать API-ключи только с правами Read-Only (Contract - Orders & Positions).
   - Ключи читать строго из process.env.BYBIT_API_KEY и process.env.BYBIT_API_SECRET.
   - Никогда не логировать API_SECRET и полную подпись.

## 2. Машина состояний (Детект событий)

Ключ позиции в кэше формируется строго как ${symbol}_${positionIdx} (учитывает Hedge Mode, где positionIdx равен 1 для Long и 2 для Short, или 0 для One-Way Mode).

Сравниваем prevSize (из кэша) и currSize = parseFloat(pos.size) (из WS):

| Условие | Событие | Действие |
| :--- | :--- | :--- |
| prevSize === 0 && currSize > 0 | OPEN | Сделка открыта. Проверить наличие stopLoss и отправить уведомление / записать в БД. |
| prevSize > 0 && currSize === 0 | CLOSE | Сделка полностью закрыта. Запросить финальный PnL через /v5/position/closed-pnl (limit=1) и зафиксировать результат. |
| prevSize > 0 && currSize > prevSize | ADD | Добор позиции (усреднение / пирамидинг). |
| prevSize > 0 && currSize < prevSize && currSize > 0 | PARTIAL_CLOSE | Частичная фиксация позиции. |
| prevSize === currSize && prevSL !== currSL | SL_UPDATED | Изменен или добавлен стоп-лосс. |

## 3. Авторизация и поддержка соединения

- Подпись WS (HMAC-SHA256):
  - expires = Date.now() + 10000
  - payload = "GET/realtime" + expires
  - signature = crypto.createHmac('sha256', API_SECRET).update(payload).digest('hex')
- Heartbeat (Ping/Pong): Отправлять {"op": "ping"} каждые 20 секунд. При отсутствии активности Bybit разрывает соединение через 30–60 секунд.
- Реконнект: При событиях close или error очищать pingInterval и запускать переподключение с задержкой (exponential backoff: 3s → 5s → 10s, макс. 30s). После реконнекта повторно синхронизировать кэш через REST.

## 4. Базовый шаблон реализации (Node.js ES6 .mjs)

```javascript
import WebSocket from 'ws';
import crypto from 'crypto';

const WS_URL = 'wss://[stream.bybit.com/v5/private](https://stream.bybit.com/v5/private)';

export class BybitPositionWatcher {
  constructor({ apiKey, apiSecret, onOpen, onClose, onUpdate }) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
    this.onOpen = onOpen;
    this.onClose = onClose;
    this.onUpdate = onUpdate;

    this.ws = null;
    this.pingTimer = null;
    this.positions = new Map(); // key: `${symbol}_${positionIdx}` -> { size, stopLoss, side, entryPrice }
  }

  /**
   * Вызвать перед connect(), передав массив текущих позиций из REST GET /v5/position/list*/
  seedPositions(initialList = []) {
    this.positions.clear();
    for (const pos of initialList) {
      const size = parseFloat(pos.size || '0');
      if (size > 0) {
        const key = ${pos.symbol}_${pos.positionIdx};
        this.positions.set(key, {
          size,
          stopLoss: pos.stopLoss || '',
          side: pos.side,
          entryPrice: pos.avgPrice || pos.entryPrice,
        });
      }
    }
  }

  connect() {
    this.ws = new WebSocket(WS_URL);

    this.ws.on('open', () => {
      this._authenticate();
      this._startPing();
    });

    this.ws.on('message', async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());

        if (msg.op === 'auth' && msg.success) {
          this.ws.send(JSON.stringify({ op: 'subscribe', args: ['position'] }));
          return;
        }

        if (msg.topic === 'position' && Array.isArray(msg.data)) {
          for (const pos of msg.data) {
            await this._handlePositionEvent(pos);
          }
        }
      } catch (err) {
        console.error('[BybitWS] Parse error:', err.message);
      }
    });

    this.ws.on('close', () => {
      this._stopPing();
      setTimeout(() => this.connect(), 5000);
    });

    this.ws.on('error', (err) => {
      console.error('[BybitWS] Socket error:', err.message);
      this.ws.close();
    });
  }

  _authenticate() {
    const expires = Date.now() + 10000;
    const signature = crypto
      .createHmac('sha256', this.apiSecret)
      .update(GET/realtime${expires})
      .digest('hex');

    this.ws.send(JSON.stringify({
      op: 'auth',
      args: [this.apiKey, expires, signature],
    }));
  }

  _startPing() {
    this._stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ op: 'ping' }));
      }
    }, 20000);
  }

  _stopPing() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  async _handlePositionEvent(pos) {
    const key = ${pos.symbol}_${pos.positionIdx};
    const prev = this.positions.get(key) || { size: 0, stopLoss: '' };
    const currSize = parseFloat(pos.size || '0');
    const currSL = pos.stopLoss || '';

    // 1. Открытие новой сделки
    if (prev.size === 0 && currSize > 0) {
      this.positions.set(key, {
        size: currSize,
        stopLoss: currSL,
        side: pos.side,
        entryPrice: pos.entryPrice,
      });
      await this.onOpen?.(pos);
      return;
    }

    // 2. Полное закрытие сделки
    if (prev.size > 0 && currSize === 0) {
      this.positions.delete(key);
      await this.onClose?.(pos, prev);
      return;
    }

    // 3. Изменение объема или стоп-лосса
    if (currSize > 0 && (currSize !== prev.size || currSL !== prev.stopLoss)) {
      this.positions.set(key, {
        size: currSize,
        stopLoss: currSL,
        side: pos.side,
        entryPrice: pos.entryPrice,
      });
      await this.onUpdate?.(pos, prev);
    }
  }
}
```
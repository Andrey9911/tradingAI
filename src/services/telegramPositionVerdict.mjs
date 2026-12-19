function timed(task, ms) {
  const control = new AbortController();
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      control.abort();
      reject(new Error('Telegram status timeout'));
    }, ms);
  });
  return Promise.race([Promise.resolve().then(() => task(control.signal)), deadline])
    .finally(() => clearTimeout(timer));
}

const retryAfter = error => {
  const seconds = Number(error?.parameters?.retry_after);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 0;
};

export function makeTelegramPositionVerdict(api, chatId, {
  everyMs = 4000, requestMs = 4000, maxBackoffMs = 30000, now = Date.now,
} = {}) {
  const send = text => timed(signal => api.sendMessage(chatId, text, {}, signal), requestMs);
  const edit = (id, text) => timed(signal => api.editMessageText(chatId, id, text, {}, signal), requestMs);

  return async ({ symbol, side, run }) => {
    const label = `${symbol} ${side}`;
    const started = now();
    const progress = () => `⏳ ${label}: загрузка вердикта… ${Math.floor((now() - started) / 1000)} с`;
    let message, timer, pendingEdit, stopped = false, retryAt = 0, lastText;
    const tick = () => {
      if (stopped || !message) return;
      timer = setTimeout(() => {
        if (stopped) return;
        const text = progress();
        if (text === lastText) { tick(); return; }
        pendingEdit = edit(message.message_id, text)
          .then(() => { lastText = text; })
          .catch(error => { retryAt = now() + retryAfter(error); })
          .finally(tick);
      }, Math.max(everyMs, retryAt - now()));
    };

    // Start the verdict immediately; a failed placeholder cannot block analysis.
    const output = Promise.resolve().then(run).catch(() => 'Вердикт недоступен. Предупреждение остаётся в силе.');
    lastText = progress();
    try {
      message = await send(lastText);
      if (message?.message_id == null) message = null;
      tick();
    } catch (error) { retryAt = now() + retryAfter(error); }

    const result = await output;
    stopped = true;
    clearTimeout(timer);
    await pendingEdit; // no progress edit may overwrite the finished verdict
    const final = `${label}: ${result}`;
    const backoff = retryAt - now();
    if (backoff > maxBackoffMs) throw new Error('Telegram rate limit exceeds verdict retry window');
    if (backoff > 0) await new Promise(resolve => setTimeout(resolve, backoff));
    if (message) {
      try {
        await edit(message.message_id, final);
        return;
      } catch (error) {
        const backoff = retryAfter(error);
        if (backoff) {
          // Bound waiting on rate limits, and do not send a second message into the same limit.
          if (backoff > maxBackoffMs) throw error;
          await new Promise(resolve => setTimeout(resolve, backoff));
          await edit(message.message_id, final);
          return;
        }
      }
    }
    await send(final);
  };
}

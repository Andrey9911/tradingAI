import { Composer, InlineKeyboard } from 'grammy';
import { getTokenDiscoveryFilters } from '../services/tokenDiscoveryService.mjs';
import { saveUserSettingsFromSession } from '../db/userSettingsService.mjs';
import { readVisionModels, changeVisionModels, saveVisionModels } from '../services/modelRouting/modelStore.mjs';
import { RESEARCH_TELEGRAM_CHANNELS, setResearchTelegramChannels } from '../services/telegramScraperService.mjs';
import {
  addWatchedChannel,
  addResolvedWatchedChannel,
  findWatchedChannelCandidates,
  listWatchedChannels,
  removeWatchedChannel,
} from '../services/watchedChannelService.mjs';

export const settingsComposer = new Composer();

const DEFAULT_SIGNAL_SETTINGS = {
  sellSpreadPct: parseFloat(process.env.SIGNAL_SELL_SPREAD_PCT || '5'),
  maxEntryChg24Pct: parseFloat(process.env.SIGNAL_MAX_ENTRY_CHG24_PCT || '15'),
  holdSkipUsd: parseFloat(process.env.SIGNAL_HOLD_SKIP_USD || '10'),
};

function getSignalSettings(ctx) {
  if (!ctx.session) ctx.session = {};
  if (!ctx.session.signalSettings) ctx.session.signalSettings = { ...DEFAULT_SIGNAL_SETTINGS };

  ctx.session.isDisableFiltr ??= true;
  // Подмешиваем значения из env, если ключей не хватает.
  ctx.session.signalSettings.sellSpreadPct ??= DEFAULT_SIGNAL_SETTINGS.sellSpreadPct;
  ctx.session.signalSettings.maxEntryChg24Pct ??= DEFAULT_SIGNAL_SETTINGS.maxEntryChg24Pct;
  ctx.session.signalSettings.holdSkipUsd ??= DEFAULT_SIGNAL_SETTINGS.holdSkipUsd;

  return ctx.session.signalSettings;
}

const TOKEN_FILTER_LABELS = {
  liquidityUsd: 'Ликвидность',
  holders: 'Холдеры',
  volume24h: 'Объём 24ч',
  ageMinutes: 'Возраст',
};

function parseNumber(input) {
  // Позволяем ввод вида: "15", "15.5", "+15%", "15,2"
  const normalized = String(input).replace(',', '.').trim();
  const cleaned = normalized.replace(/[^0-9.+-]/g, '');
  const num = parseFloat(cleaned);
  return Number.isFinite(num) ? num : NaN;
}

function buildModelsKeyboard(models, freeRouterEnabled) {
  const keyboard = new InlineKeyboard().text(`${freeRouterEnabled ? '☑️' : '⬜'} openrouter/free первым`, 'settings_models_router').row().text('➕ Добавить', 'settings_models_add').row();
  models.forEach((model, index) => {
    keyboard.text(model, `settings_model_${index}`).row();
  });
  return keyboard.text('◀️ Назад', 'settings_models_back');
}

async function showModelsMenu(ctx, edit = false) {
  try {
    const { activeModels, freeRouterEnabled } = await readVisionModels();
    ctx.session.openRouterMenuModels = activeModels;
    const options = { reply_markup: buildModelsKeyboard(activeModels, freeRouterEnabled) };
    const text = activeModels.length
      ? '🤖 Модели OpenRouter\n\nЭтот список общий с расширением.'
      : '🤖 Модели OpenRouter\n\nСписок сохранённых моделей пуст.';
    if (edit && ctx.callbackQuery?.message) await ctx.editMessageText(text,options);
    else await ctx.reply(text,options);
  } catch {
    await ctx.reply('Не удалось прочитать общий список моделей OpenRouter.');
  }
}

function buildChannelsKeyboard(channels) {
  const keyboard = new InlineKeyboard().text('➕ Добавить канал', 'settings_channels_add').row();
  channels.forEach(channel => {
    keyboard.text(`🗑 ${channel.handle}`, `settings_channel_remove_${channel.channelId}`).row();
  });
  return keyboard.text('◀️ Назад', 'settings_channels_back');
}

export async function showChannelsMenu(ctx, edit = false) {
  const watchedChannels = await listWatchedChannels();
  setResearchTelegramChannels(watchedChannels);
  const channels = watchedChannels.length
    ? watchedChannels.map(channel =>
      `• <b>${channel.title}</b>\n  <code>${channel.handle}</code> · ID: <code>${channel.channelId}</code>`).join('\n')
    : 'Список каналов пуст.';
  const options = { parse_mode: 'HTML', reply_markup: buildChannelsKeyboard(watchedChannels) };
  const text = `<b>📡 Просматриваемые Telegram-каналы</b>\n\n${channels}`;
  if (edit && ctx.callbackQuery?.message) await ctx.editMessageText(text, options);
  else await ctx.reply(text, options);
}

export async function showSettingsMenu(ctx) {
  const s = getSignalSettings(ctx);
  const t = getTokenDiscoveryFilters(ctx); // для краткости назовем t

  const keyboard = new InlineKeyboard()
    .text(`📈 Спред продажи > ${s.sellSpreadPct}%`, 'settings_edit_sellSpreadPct')
    .text(`📉 Вход: 24ч рост < +${s.maxEntryChg24Pct}%`, 'settings_edit_maxEntryChg24Pct')
    .row()
    .text(`💧 Liq: $${t.liquidityUsd[0]}-$${t.liquidityUsd[1]}`, 'settings_edit_token_liquidityUsd')
    .text(`👥 Hold: ${t.holders[0]}-${t.holders[1]}`, 'settings_edit_token_holders')
    .row()
    .text(`📊 Vol: $${t.volume24h[0]}-$${t.volume24h[1]}`, 'settings_edit_token_volume24h')
    .text(`⏱ Age: ${t.ageMinutes[0]}-${t.ageMinutes[1]}m`, 'settings_edit_token_ageMinutes')
    .row()
    .text(`Фильтры ${ctx.session.isDisableFiltr ? 'отключены' : 'включены'}`, 'settings_disable_filters')
    .text('🤖 Модели', 'settings_models')
    .row()
    .text(`📡 Каналы (${RESEARCH_TELEGRAM_CHANNELS.length})`, 'settings_channels')
    .row()
    .text('◀️ Назад в меню', 'settings_back_main');

  const text = `<b>⚙️ Настройки сигналов</b>\n\n` +
    `1) Продажа: спред больше <b>${s.sellSpreadPct}%</b>\n` +
    `2) Вход: 24ч рост меньше <b>+${s.maxEntryChg24Pct}%</b>\n\n` +
    `<b>Web3 token discovery</b>\n` +
    `• Ликвидность: <b>${t.liquidityUsd[0]} — ${t.liquidityUsd[1]} USD</b>\n` +
    `• Холдеры: <b>${t.holders[0]} — ${t.holders[1]} чел.</b>\n` +
    `• Объем 24ч: <b>${t.volume24h[0]} — ${t.volume24h[1]} USD</b>\n` +
    `• Возраст: <b>${t.ageMinutes[0]} — ${t.ageMinutes[1]} мин.</b>\n\n` +
    `Выберите параметр для изменения.`;

  await ctx.reply(text, { parse_mode: 'HTML', reply_markup: keyboard });
}

settingsComposer.callbackQuery('settings_models_router', async ctx => {
  await ctx.answerCallbackQuery().catch(()=>{});
  try { const saved=await readVisionModels(); await saveVisionModels(undefined,!saved.freeRouterEnabled); await showModelsMenu(ctx,true); }
  catch (error) { await ctx.reply(error.message); }
});

settingsComposer.callbackQuery('settings_models', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  await showModelsMenu(ctx);
});

settingsComposer.callbackQuery('settings_channels', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => {});
  await showChannelsMenu(ctx);
});

settingsComposer.callbackQuery('settings_channels_add', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => {});
  ctx.session.settingsStep = 'researchChannelAdd';
  await ctx.reply('Введите название канала, например <code>биржевой спекулянт</code>. Также можно отправить <code>@username</code> или ссылку t.me.', { parse_mode: 'HTML' });
});

settingsComposer.callbackQuery(/^settings_channel_pick_(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => {});
  try {
    const index = Number(ctx.match[1]);
    const candidate = ctx.session?.channelSearchCandidates?.[index];
    if (!candidate) return ctx.reply('❌ Результаты поиска устарели. Нажмите «Добавить канал» ещё раз.');
    const { channel, added } = await addResolvedWatchedChannel(candidate);
    ctx.session.channelSearchCandidates = null;
    ctx.session.settingsStep = null;
    const watchedChannels = await listWatchedChannels();
    setResearchTelegramChannels(watchedChannels);
    await ctx.reply(added ? `✅ Канал «${channel.title}» добавлен.` : `ℹ️ Канал «${channel.title}» уже добавлен.`);
    return showChannelsMenu(ctx);
  } catch (error) {
    console.error('Failed to select watched Telegram channel:', error);
    return ctx.reply(`❌ Не удалось добавить выбранный канал: ${error.message}`);
  }
});

settingsComposer.callbackQuery(/^settings_channel_remove_(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => {});
  await removeWatchedChannel(ctx.match[1]);
  await showChannelsMenu(ctx, true);
});

settingsComposer.callbackQuery('settings_channels_back', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => {});
  await showSettingsMenu(ctx);
});

settingsComposer.callbackQuery(/^settings_model_(\d+)$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => {});
  const index = Number(ctx.match[1]);
  const model = ctx.session.openRouterMenuModels?.[index];
  if (!model) return showModelsMenu(ctx,true);
  ctx.session.openRouterDeleteModel = model;
  const keyboard = new InlineKeyboard()
    .text('🗑 Удалить', 'settings_model_delete_selected')
    .text('◀️ Назад', 'settings_model_back');
  await ctx.editMessageText(`Модель: ${model}`,{reply_markup:keyboard});
});

settingsComposer.callbackQuery('settings_model_delete_selected', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => {});
  const model=ctx.session.openRouterDeleteModel;
  ctx.session.openRouterDeleteModel=null;
  if (!model) return showModelsMenu(ctx,true);
  try {
    await changeVisionModels(items=>items.filter(id=>id!==model));
    await showModelsMenu(ctx,true);
  } catch (error) {
    await ctx.reply(error.message);
  }
});

settingsComposer.callbackQuery('settings_models_back', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  await ctx.editMessageText('Возвращаемся в настройки…').catch(() => { });
  await showSettingsMenu(ctx);
});

settingsComposer.callbackQuery('settings_model_back', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  await showModelsMenu(ctx, true);
});

settingsComposer.callbackQuery('settings_models_add', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  ctx.session.settingsStep = 'openrouterModelsAdd';
  await ctx.reply('Введите одну или несколько моделей через пробел.');
});

// --- Кнопки меню настроек ---
settingsComposer.callbackQuery(/^settings_edit_token_(.+)$/, async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  const field = ctx.match[1];

  if (!TOKEN_FILTER_LABELS[field]) { // Если у тебя есть этот объект с названиями
    await ctx.reply('Неизвестный фильтр.');
    return;
  }

  ctx.session.settingsStep = `tokenDiscovery.${field}`;
  await ctx.reply(`Измените фильтр "${TOKEN_FILTER_LABELS[field]}".\n\nВведите диапазон <b>через дефис</b> (например: <code>100-150000</code>).`, { parse_mode: 'HTML' });
});

settingsComposer.callbackQuery('settings_disable_filters', async (ctx) => {
  let toggleFilter = !ctx.session.isDisableFiltr;
  if (toggleFilter) {
    await ctx.answerCallbackQuery('Фильтры включены').catch(() => { });
    ctx.session.isDisableFiltr = true;
  } else {
    await ctx.answerCallbackQuery('Фильтры отключены').catch(() => { });
    ctx.session.isDisableFiltr = false;
  }
  
  await saveUserSettingsFromSession(ctx);

  await ctx.reply(`Фильтры ${ctx.session.isDisableFiltr ? 'отключены' : 'включены'}.`, { parse_mode: 'HTML' });
});

settingsComposer.callbackQuery('settings_back_main', async (ctx) => {
  await ctx.answerCallbackQuery().catch(() => { });
  const { mainMenuComposer } = await import('./mainMenu.mjs');
  await mainMenuComposer.command('start', ctx);
});

// --- Ввод чисел пользователем ---
settingsComposer.on('message:text', async (ctx, next) => {
  const step = ctx.session?.settingsStep;
  if (!step) return next();

  const text = ctx.message.text.trim();

  if (step === 'openrouterModelsAdd') {
    const models = text.split(/\s+/).filter(Boolean);
    try {
      await changeVisionModels(items=>[...new Set([...items,...models])]);
      ctx.session.settingsStep=null;
      return showModelsMenu(ctx);
    } catch (error) {
      return ctx.reply(`Модели не сохранены: ${error.message}`);
    }
  }

  if (step === 'researchChannelAdd') {
    try {
      await ctx.reply('🔎 Ищу канал среди доступных MTProto-диалогов…');
      let result;
      if (/^(?:@|https?:\/\/(?:www\.)?t\.me\/)/i.test(text)) {
        result = await addWatchedChannel(text);
      } else {
        const candidates = await findWatchedChannelCandidates(text);
        if (!candidates.length) {
          return ctx.reply('❌ Канал не найден. Проверьте, что аккаунт MTProto подписан на него, и попробуйте другое название.');
        }
        const exact = candidates.filter(candidate => candidate.exact);
        if (exact.length === 1) result = await addResolvedWatchedChannel(exact[0]);
        else if (candidates.length === 1) result = await addResolvedWatchedChannel(candidates[0]);
        else {
          ctx.session.channelSearchCandidates = candidates;
          const keyboard = new InlineKeyboard();
          candidates.forEach((candidate, index) => {
            const suffix = candidate.username ? ` @${candidate.username}` : '';
            keyboard.text(`${candidate.title}${suffix}`, `settings_channel_pick_${index}`).row();
          });
          return ctx.reply('Найдено несколько каналов. Выберите нужный:', { reply_markup: keyboard });
        }
      }
      const { channel, added } = result;
      ctx.session.settingsStep = null;
      const watchedChannels = await listWatchedChannels();
      setResearchTelegramChannels(watchedChannels);
      await ctx.reply(
        added
          ? `✅ Канал ${channel.handle} добавлен. ID: <code>${channel.channelId}</code>`
          : `ℹ️ Канал ${channel.handle} уже есть в списке.`,
        { parse_mode: 'HTML' },
      );
      return showChannelsMenu(ctx);
    } catch (error) {
      console.error('Failed to add watched Telegram channel:', error);
      return ctx.reply(`❌ Не удалось добавить канал: ${error.message}`);
    }
  }

  // --- ЛОГИКА ДЛЯ ДИАПАЗОНОВ (Web3 Filters) ---
  if (step.startsWith('tokenDiscovery.')) {
    const field = step.split('.')[1];
    const parts = text.split('-');

    if (parts.length !== 2) {
      return ctx.reply('❌ Неверный формат. Введите два числа через дефис, например: 10000-150000');
    }

    const min = parseFloat(parts[0].trim());
    const max = parseFloat(parts[1].trim());

    if (!Number.isFinite(min) || !Number.isFinite(max)) {
      return ctx.reply('❌ Это не числа. Попробуйте еще раз (например: 100-5000).');
    }

    if (min >= max || min < 0) {
      return ctx.reply('❌ Ошибка: первое число должно быть меньше второго, и они не могут быть отрицательными.');
    }

    // Сохраняем массив
    const tokenFilters = getTokenDiscoveryFilters(ctx);
    tokenFilters[field] = [min, max];

    await saveUserSettingsFromSession(ctx);

    ctx.session.settingsStep = null;
    await ctx.reply(`✅ Диапазон успешно обновлен: <b>${min} — ${max}</b>`, { parse_mode: 'HTML' });

    // Возвращаем меню (вызови функцию показа меню)
    return showSettingsMenu(ctx);
  }

  // --- ЛОГИКА ДЛЯ ПРОЦЕНТОВ (Спред и Рост) ---
  const value = parseFloat(text); // или твоя функция parseNumber(text)

  if (!Number.isFinite(value)) {
    return ctx.reply('❌ Это не число. Введите, например: 5 или 15.5');
  }

  // Ограничиваем разумными пределами ТОЛЬКО для процентов
  if (value < 0 || value > 100) {
    return ctx.reply('❌ Процент должен быть от 0 до 100. Попробуйте снова.');
  }

  const s = getSignalSettings(ctx);
  s[step] = value; // step тут равен 'sellSpreadPct' или 'maxEntryChg24Pct'

  await saveUserSettingsFromSession(ctx);

  ctx.session.settingsStep = null;
  await ctx.reply(`✅ Значение обновлено: <b>${value}%</b>`, { parse_mode: 'HTML' });
  return showSettingsMenu(ctx);
});

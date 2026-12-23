const $ = (id) => document.getElementById(id);
let active = [];
let found = [];
let savedModels = [];
const send = (type, extra = {}) => chrome.runtime.sendMessage({ type, ...extra });
function status(message, error = false) { $('status').textContent = message; $('status').classList.toggle('error', error); }
function modelRow(model, buttonText, action, className = 'secondary') {
  const row = document.createElement('div'); row.className = 'model';
  const details = document.createElement('div');
  const name = document.createElement('strong'); name.textContent = model.name || model.id;
  const id = document.createElement('code'); id.textContent = model.id;
  const context = document.createElement('small'); context.textContent = `Контекст: ${Number(model.contextLength).toLocaleString('ru-RU')} токенов · вход/выход/изображение/запрос: 0`;
  details.append(name, id, context);
  const button = document.createElement('button'); button.className = className; button.textContent = buttonText; button.addEventListener('click', action);
  row.append(details, button); return row;
}
function render() {
  $('active').replaceChildren(...active.map((id) => modelRow(savedModels.find((model) => model.id === id) || found.find((model) => model.id === id) || { id }, 'Удалить', () => save(active.filter((item) => item !== id)), 'danger')));
  if (!active.length) $('active').textContent = 'Список пуст. Выполните поиск и сохраните модели.';
  $('found').replaceChildren(...found.map((model) => modelRow(model, active.includes(model.id) ? 'Добавлена' : 'Добавить', () => save([...active, model.id]))));
  $('found').querySelectorAll('button').forEach((button, index) => { button.disabled = active.includes(found[index].id) || active.length >= 5; });
  const foundIds = new Set(found.map((model) => model.id));
  $('changes').textContent = found.length ? `Новые: ${found.filter((model) => !active.includes(model.id)).length} · Остались: ${active.filter((id) => foundIds.has(id)).length} · Исчезли: ${active.filter((id) => !foundIds.has(id)).length}` : '';
  $('replace').disabled = !found.length;
}
async function load() {
  const result = await send('GET_MODELS');
  if (!result.ok) return status(result.error, true);
  $('freeRouterEnabled').checked = result.data.freeRouterEnabled !== false;
  active = result.data.activeModels; savedModels = result.data.models || [];
  $('updated').textContent = result.data.lastUpdatedAt ? `Обновлено: ${new Date(result.data.lastUpdatedAt).toLocaleString('ru-RU')}` : 'Ещё не обновлялось';
  render();
}
async function save(ids) {
  if (!ids.length) return status('Нужна хотя бы одна рабочая модель.', true);
  if (ids.length > 5) return status('Можно сохранить не более пяти моделей.', true);
  status('Проверяю каталог и сохраняю…');
  const result = await send('SAVE_MODELS', { activeModels: ids });
  if (!result.ok) return status(result.error, true);
  active = result.data.activeModels; savedModels = result.data.models;
  $('updated').textContent = `Обновлено: ${new Date(result.data.lastUpdatedAt).toLocaleString('ru-RU')}`;
  status('Список сохранён. Следующий анализ использует новые модели.'); render();
}
$('search').addEventListener('click', async () => {
  $('search').disabled = true; status('Ищу подходящие модели…');
  try {
    const result = await send('SEARCH_MODELS');
    if (!result.ok) return status(result.error, true);
    found = result.data.models; render(); status(`Найдено ${found.length} моделей. Проверено ${new Date(result.data.checkedAt).toLocaleString('ru-RU')}.`);
  } finally { $('search').disabled = false; }
});
$('replace').addEventListener('click', () => save(found.map((model) => model.id)));
$('freeRouterEnabled').addEventListener('change', async () => {
  const checkbox = $('freeRouterEnabled'); checkbox.disabled = true;
  try { const result = await send('SAVE_MODELS', {freeRouterEnabled:checkbox.checked});
    if (!result.ok) {checkbox.checked = !checkbox.checked; status(result.error,true);} else status('Настройка роутера сохранена.');
  } catch (error) {checkbox.checked = !checkbox.checked; status(error.message,true);}
  finally {checkbox.disabled = false;}
});
load();

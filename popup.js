const $ = id => document.getElementById(id);
let files = [];

// ================== ВАЛИДАЦИЯ DATASOURCE ID ==================

function isValidConn() {
  const v = $('conn').value.trim();
  if (!v) return false;
  const n = Number(v);
  return Number.isFinite(n) && Number.isInteger(n) && n > 0;
}

function refreshRunState() {
  const ok = files.length > 0 && isValidConn();
  $('run').disabled = !ok;
  $('conn').classList.toggle('invalid', !isValidConn() && $('conn').value.trim() !== '');
  const hint = $('connHint');
  if (!hint) return;
  if (!isValidConn()) {
    hint.textContent = $('conn').value.trim() === ''
      ? 'обязательное поле'
      : 'укажите целое положительное число';
    hint.classList.toggle('error', $('conn').value.trim() !== '');
  } else {
    hint.textContent = 'обязательное поле';
    hint.classList.remove('error');
  }
}

$('conn').addEventListener('input', refreshRunState);

// ================== ОБЩАЯ ОБРАБОТКА СПИСКА ФАЙЛОВ ==================

function setFiles(newFiles) {
  files = newFiles || [];
  $('files').textContent = files.length
    ? `Загружено SQL: ${files.length}`
    : 'SQL-файлы не найдены';
  $('log').textContent = '';
  refreshRunState();
}

// ================== DRAG-AND-DROP ==================

const drop = $('drop');

['dragenter', 'dragover'].forEach(ev =>
  drop.addEventListener(ev, e => {
    e.preventDefault();
    e.stopPropagation();
    drop.classList.add('over');
  })
);

['dragleave', 'dragend'].forEach(ev =>
  drop.addEventListener(ev, e => {
    e.preventDefault();
    e.stopPropagation();
    drop.classList.remove('over');
  })
);

drop.addEventListener('drop', async e => {
  e.preventDefault();
  e.stopPropagation();
  drop.classList.remove('over');

  files = [];
  $('log').textContent = 'Читаю файлы…';

  const items = Array.from(e.dataTransfer.items || []);
  const entries = items
    .map(it => it.webkitGetAsEntry && it.webkitGetAsEntry())
    .filter(Boolean);

  if (!entries.length) {
    for (const f of Array.from(e.dataTransfer.files || [])) {
      if (/\.sql$/i.test(f.name)) {
        files.push({ name: f.name, sql: await f.text() });
      }
    }
  } else {
    for (const entry of entries) {
      await walk(entry);
    }
  }

  setFiles(files);
});

async function walk(entry, prefix = '') {
  if (!entry) return;
  if (entry.isFile) {
    if (/\.sql$/i.test(entry.name)) {
      const file = await new Promise((res, rej) => entry.file(res, rej));
      files.push({ name: prefix + entry.name, sql: await file.text() });
    }
    return;
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    while (true) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) break;
      for (const child of batch) await walk(child, prefix + entry.name + '/');
    }
  }
}

// ================== КНОПКИ ВЫБОРА ЧЕРЕЗ СИСТЕМНЫЙ ДИАЛОГ ==================

$('pickFiles').addEventListener('click',  () => $('filesInput').click());

async function handlePickedFiles(input) {
  const list = Array.from(input.files || []);
  const out = [];
  for (const f of list) {
    if (!/\.sql$/i.test(f.name)) continue;
    const rel = f.webkitRelativePath || f.name;
    try {
      out.push({ name: rel, sql: await f.text() });
    } catch (e) {
      console.warn('Не удалось прочитать', rel, e);
    }
  }
  input.value = '';
  setFiles(out);
}

$('folderInput').addEventListener('change', e => handlePickedFiles(e.target));
$('filesInput').addEventListener('change',  e => handlePickedFiles(e.target));

// ================== СТАТУС АВТОРИЗАЦИИ ==================

function renderAuth(resp) {
  if (!resp) {
    $('auth').textContent = 'Нет связи с расширением';
    $('auth').style.color = '#c00';
    return;
  }
  if (resp.ok) {
    $('auth').textContent = resp.username
      ? `Залогинен`
      : 'Залогинен';
    $('auth').style.color = '#080';
    return;
  }
  switch (resp.reason) {
    case 'NO_ACTIVE_TAB':
      $('auth').textContent = 'Нет активной вкладки';
      break;
    case 'CS_UNREACHABLE':
      $('auth').textContent = 'Content script не отвечает — обновите вкладку PIX BI';
      break;
    case 'NOT_PIX_BI':
    case 'TOKEN_MISSING':
      $('auth').textContent = 'Откройте активную вкладку PIX BI и войдите';
      break;
    case 'TOKEN_EXPIRED':
      $('auth').textContent = 'Сессия истекла. Обновите страницу BI.';
      break;
    default:
      $('auth').textContent = 'Нет активной сессии';
  }
  $('auth').style.color = '#c00';
}

function refreshAuth() {
  chrome.runtime.sendMessage({ type: 'CHECK_AUTH' }, resp => {
    if (chrome.runtime.lastError) return renderAuth(null);
    renderAuth(resp);
  });
}

// ================== ОТРИСОВКА ПРОГРЕССА ИМПОРТА ==================

function renderResults(results) {
  $('log').textContent = results.map(r => {
    const parts = [];
    parts.push(r.ok ? '✓' : '✗');
    parts.push(r.file);
    if (r.skipped) parts.push('(skip)');
    if (r.created) parts.push('· new');
    if (r.id) parts.push(`→ id ${r.id}`);
    if (r.fieldsCount != null) parts.push(`· ${r.fieldsCount} fields`);
    if (r.error) parts.push(`— ${r.error}`);
    return parts.join(' ');
  }).join('\n');
  $('log').scrollTop = $('log').scrollHeight;
}

// ================== СЛУШАТЕЛЬ СООБЩЕНИЙ ОТ BACKGROUND ==================

chrome.runtime.onMessage.addListener(msg => {
  if (msg.type === 'PROGRESS') {
    $('progress').textContent = `${msg.done} / ${msg.total}`;
    renderResults(msg.results);
  }
  if (msg.type === 'BATCH_DONE') {
    refreshRunState();
    $('progress').textContent += ' · готово';
  }
  if (msg.type === 'BATCH_ERROR') {
    const hints = {
      TOKEN_EXPIRED: 'Сессия истекла — обновите страницу BI',
      TOKEN_MISSING: 'Не найден токен. Откройте BI и войдите',
      NO_ACTIVE_TAB: 'Нет активной вкладки',
      NOT_PIX_BI: 'Активная вкладка — не PIX BI',
      CS_UNREACHABLE: 'Content script не отвечает — обновите вкладку PIX BI',
    };
    $('log').textContent += '\n⚠ ' + (hints[msg.error] || msg.error);
    refreshRunState();
  }
    if (msg.type === 'DOWNLOAD_STATE_UPDATE') {
    updateDownloadUI(msg.state);
  }
});


// ================== ЗАПУСК BATCH ==================

$('run').addEventListener('click', () => {
  if (!files.length) return;

  if (!isValidConn()) {
    $('log').textContent = '⚠ Укажите корректный ID подключения — целое положительное число.';
    $('conn').classList.add('invalid');
    $('conn').focus();
    return;
  }

  $('run').disabled = true;
  $('log').textContent = '';
  $('progress').textContent = `0 / ${files.length}`;

  chrome.runtime.sendMessage({
    type: 'START_BATCH',
    files,
    connectionId: Number($('conn').value),
    description: $('desc').value || '',
    overwrite: $('overwrite').checked,
    startTransfer: $('start').checked,
  }, resp => {
    if (chrome.runtime.lastError) {
      $('log').textContent = 'Ошибка связи: ' + chrome.runtime.lastError.message;
      refreshRunState();
      return;
    }
    if (resp?.error) {
      $('log').textContent = 'Ошибка запуска: ' + resp.error;
      refreshRunState();
    }
  });
});

// ================== СЕКЦИЯ «ВЫДЕЛЕНИЕ НА СТРАНИЦЕ» ==================

let selectedDatasets = [];       // [{id, name}]
let unknownRows = [];            // строки, которые не удалось сопоставить
let selLoading = false;
let pollTimer = null;

function tlog(line) {
  const el = $('tablesLog');
  el.textContent += (el.textContent ? '\n' : '') + line;
  el.scrollTop = el.scrollHeight;
}

function clearTlog() { $('tablesLog').textContent = ''; }

function renderSelection() {
  const count = selectedDatasets.length;
  $('selCount').textContent = String(count);

  $('downloadSql').disabled  = count === 0;
  $('downloadExcel').disabled = count === 0;
  $('downloadSchedule').disabled = count === 0;

  const host = $('selList');
  host.innerHTML = '';

  if (window.__lastSelHookTimeout) {
    const d = document.createElement('div');
    d.style.cssText = 'color:#c60;padding:6px;font-size:11px';
    d.textContent =
      '⚠ Не удалось связаться с PIX BI. Откройте вкладку PIX BI в этой ' +
      'же вкладке браузера и обновите её (F5).';
    host.appendChild(d);
  } else if (unknownRows.length) {
    const d = document.createElement('div');
    d.style.cssText = 'color:#c60;padding:6px;font-size:11px';
    d.textContent =
      `⚠ ${unknownRows.length} отмеченных чекбоксов имеют неизвестный формат. ` +
      `Если это не «выбрать все» — пришлите HTML строки.`;
    host.appendChild(d);
  }

  for (const t of selectedDatasets) {
    const row = document.createElement('div');
    row.className = 'table-row';
    row.title = `${t.name} (id ${t.id})`;

    const name = document.createElement('span');
    name.className = 'tname';
    name.textContent = t.name || `dataset_${t.id}`;

    const id = document.createElement('span');
    id.className = 'tid';
    id.textContent = `#${t.id}`;

    row.appendChild(name);
    row.appendChild(id);
    host.appendChild(row);
  }

  if (unknownRows.length) {
    const d = document.createElement('div');
    d.style.cssText = 'color:#c60;padding:6px;font-size:11px';
    d.textContent =
      `⚠ ${unknownRows.length} отмеченных чекбоксов PIX BI имеют неизвестный формат ` +
      `(нет data-testid). Обновите страницу и попробуйте снова.`;
    host.appendChild(d);
  }
}

function refreshSelection() {
  if (selLoading) return Promise.resolve();
  selLoading = true;

  return new Promise(resolve => {
    chrome.runtime.sendMessage({ type: 'GET_SELECTION' }, resp => {
      selLoading = false;
      if (chrome.runtime.lastError) {
        // Content script недоступен — тихо показываем 0
        selectedDatasets = [];
        unknownRows = [];
        renderSelection();
        return resolve();
      }
      if (!resp?.ok) {
        selectedDatasets = [];
        unknownRows = [];
        renderSelection();
        return resolve();
      }
      selectedDatasets = resp.selected || [];
      unknownRows = resp.unknown || [];
      window.__lastSelHookTimeout = !!resp.hookTimeout;
      renderSelection();
      resolve();
    });
  });
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(refreshSelection, 1500);
}
function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
}

// ---- кнопки выгрузки ----

function updateDownloadUI(state) {
  if (!state) return;

  const el = $('tablesLog');
  el.textContent = (state.logs || []).join('\n');
  el.scrollTop = el.scrollHeight;

  if (!state.active) {
    // Ничего не выполняется — восстанавливаем нормальные подписи и статус
    // доступности в зависимости от того, есть ли выбранные датасеты.
    const hasSel = selectedDatasets.length > 0;
    $('downloadSql').textContent = '⬇ SQL выбранных';
    $('downloadExcel').textContent = '⬇ Excel выбранных';
    $('downloadSchedule').textContent = '⬇ Расписание';
    $('downloadSql').disabled = !hasSel;
    $('downloadExcel').disabled = !hasSel;
    return;
  }

  // Что-то выполняется — блокируем обе кнопки (нельзя запустить
  // параллельно вторую выгрузку), но спиннер показываем только
  // на той, которая реально работает.
  $('downloadSql').disabled = true;
  $('downloadExcel').disabled = true;

  if (state.type === 'sql') {
    $('downloadSql').textContent = `⏳ SQL (${state.done}/${state.total})`;
    $('downloadExcel').textContent = '⬇ Excel выбранных';
  } else if (state.type === 'excel') {
    $('downloadSql').textContent = '⬇ SQL выбранных';
    $('downloadExcel').textContent = `⏳ Excel (${state.done}/${state.total})`;
   } else if (state.type === 'schedule') {
    $('downloadSql').textContent = '⬇ SQL выбранных';
    $('downloadExcel').textContent = '⬇ Excel выбранных';
    $('downloadSchedule').textContent = `⏳ Расписание (${state.done}/${state.total})`;
  }
}

$('downloadSql').addEventListener('click', () => {
  const ids = selectedDatasets.map(x => x.id);
  if (!ids.length) return;

  chrome.runtime.sendMessage({ type: 'DOWNLOAD_SQL', datasetIds: ids }, resp => {
    if (chrome.runtime.lastError) return;
    if (!resp?.ok) console.error('Ошибка:', resp?.error);
  });
});

$('downloadExcel').addEventListener('click', () => {
  const ids = selectedDatasets.map(x => x.id);
  if (!ids.length) return;
  if (ids.length > 5 && !confirm(
    `Выбрано ${ids.length} таблиц. Данные читаются напрямую из ClickHouse — это может занять время и память. Продолжить?`
  )) return;

  chrome.runtime.sendMessage({ type: 'DOWNLOAD_EXCEL', datasetIds: ids }, resp => {
    if (chrome.runtime.lastError) return;
    if (!resp?.ok) console.error('Ошибка:', resp?.error);
  });

  if (msg.type === 'DOWNLOAD_SCHEDULE') {
    (async () => {
      if (downloadState.active) { sendResponse({ ok: false, error: 'Уже выполняется другая выгрузка' }); return; }
      const c = await cfg();
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
      const ids = msg.datasetIds || [];

      updateDownloadState({ active: true, type: 'schedule', total: ids.length, done: 0, logs: [`Собираю расписание для ${ids.length} таблиц…`] });

      const rows = [];
      const meta = [
        { name: 'ID датасета', type: 'String' },
        { name: 'Название', type: 'String' },
        { name: 'Статус', type: 'String' },
        { name: 'Данные расписания', type: 'String' }
      ];

      try {
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i];
          let name = 'dataset_' + id;
          try {
            const ds = await getDatasetDetails(c, id, tab.id);
            name = ds?.name || name;

            // Запрашиваем крон
            const path = c.endpoints.getCron.path.replace('{id}', id);
            const cronResp = await api(c, { method: 'GET', path }, tab.id);

            // PIX может возвращать разные структуры (массив или объект). Приводим к строке.
            const cronData = JSON.stringify(unwrap(cronResp), null, 2);

            rows.push([String(id), name, 'Настроено', cronData]);
            logDownload(`✓ ${name} → расписание получено`);
          } catch (e) {
            rows.push([String(id), name, 'Ошибка / Нет', String(e.message || e)]);
            logDownload(`· ${name} → расписание отсутствует или ошибка`);
          }
          updateDownloadState({ done: i + 1 });
        }

        // Формируем и скачиваем Excel
        const xlsxU8 = await buildXlsx(meta, rows, 'Schedules');
        const blob = new Blob([xlsxU8], {
          type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        });
        await downloadBlobViaOffscreen(blob, 'PIX_BI_Schedules.xlsx');

        logDownload(`Готово. Скачан общий файл расписания.`);
      } finally {
        updateDownloadState({ active: false });
        sendResponse({ ok: true });
      }
    })().catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }
});

$('downloadSchedule').addEventListener('click', () => {
  const ids = selectedDatasets.map(x => x.id);
  if (!ids.length) return;

  chrome.runtime.sendMessage({ type: 'DOWNLOAD_SCHEDULE', datasetIds: ids }, resp => {
    if (chrome.runtime.lastError) return;
    if (!resp?.ok) console.error('Ошибка:', resp?.error);
  });
});

$('clearLogBtn').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'CLEAR_DOWNLOAD_STATE' }, () => {
    $('tablesLog').textContent = '';
  });
});

// ================== INIT ==================

document.addEventListener('DOMContentLoaded', () => {
  refreshAuth();
  refreshRunState();

  // Секция «выделение на странице» — стартуем опрос
  renderSelection();
  refreshSelection();
  startPolling();

  // Восстанавливаем лог выгрузки при открытии попапа
  chrome.runtime.sendMessage({ type: 'GET_DOWNLOAD_STATE' }, resp => {
    if (resp?.state) updateDownloadUI(resp.state);
  });

  chrome.runtime.sendMessage({ type: 'GET_LAST' }, resp => {
    if (!resp) return;
    if (resp.results?.length) renderResults(resp.results);
    if (resp.progress?.total) {
      $('progress').textContent = `${resp.progress.done} / ${resp.progress.total}`;
    }
    if (resp.running) {
      $('run').disabled = true;
      $('progress').textContent += ' · выполняется';
    }
  });

  setInterval(refreshAuth, 5000);
});
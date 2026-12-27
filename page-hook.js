// page-hook.js — работает в MAIN-мире страницы (world: "MAIN" в manifest.json).
//
// Задачи:
//   1. Перехватывает ответы /api/v0/datasets, чтобы знать {id, name}.
//   2. По запросу из content.js отдаёт выбранные датасеты.
//
// Выбор накапливается по страницам пагинации: id запоминаются по событиям
// change на чекбоксах, а не перечитываются из DOM при каждом запросе.
(() => {
  // ---- защита от двойной инъекции ----
  if (window.__pixbi_hook_installed) return;
  window.__pixbi_hook_installed = true;

  // ================== ХРАНИЛИЩЕ ДАТАСЕТОВ ==================
  const datasets = [];          // [{id, name}]
  const seenIds = new Set();

  function addDatasets(items) {
    if (!Array.isArray(items)) return;
    for (const it of items) {
      if (it && it.id != null && !seenIds.has(it.id)) {
        seenIds.add(it.id);
        datasets.push({ id: it.id, name: String(it.name || '') });
      }
    }
  }

  // ================== ВЫБРАННЫЕ ДАТАСЕТЫ (сквозь страницы) ==================
  // Set<number> — id отмеченных датасетов. Переживает переключение страниц,
  // пока открыта вкладка. Очищается при F5.
  const selectedIds = new Set();

  const ROW_TID_RE = /^table-row-item-checkbox-(\d+)$/;

  function idFromTestid(tid) {
    const m = ROW_TID_RE.exec(tid || '');
    return m ? Number(m[1]) : null;
  }

  function allVisibleRowIds(onlyChecked) {
    const nodes = document.querySelectorAll(
      'input[type="checkbox"][data-testid^="table-row-item-checkbox-"]'
    );
    const out = [];
    for (const n of nodes) {
      if (onlyChecked === true && !n.checked) continue;
      if (onlyChecked === false && n.checked) continue;
      const id = idFromTestid(n.getAttribute('data-testid'));
      if (id != null) out.push(id);
    }
    return out;
  }

  // Один обработчик на все чекбоксы страницы, в фазе перехвата.
  // React 17+ слушает события на root-контейнере, поэтому наш
  // document-level listener в фазе перехвата срабатывает ДО того,
  // как React увидит событие. Для строкового чекбокса это неважно:
  // мы читаем `t.checked` — а он уже отражает новое состояние в DOM.
  document.addEventListener('change', (e) => {
    const t = e.target;
    if (!t || t.tagName !== 'INPUT' || t.type !== 'checkbox') return;
    const tid = (t.getAttribute && t.getAttribute('data-testid')) || '';
    const id = idFromTestid(tid);

    // ---- обычный строковый чекбокс ----
    if (id != null) {
      if (t.checked) selectedIds.add(id);
      else           selectedIds.delete(id);
      return;
    }

    // ---- не строковый чекбокс = «выбрать все» в шапке ----
    // Ждём следующий тик: React успеет отрендерить строки, и тогда
    // состояние их input'ов в DOM совпадёт с состоянием PIX-модели.
    setTimeout(() => {
      if (t.checked) {
        for (const vid of allVisibleRowIds(true))  selectedIds.add(vid);
      } else {
        for (const vid of allVisibleRowIds(false)) selectedIds.delete(vid);
      }
    }, 0);
  }, true);

  // ================== ПЕРЕХВАТ fetch ==================
  const origFetch = window.fetch;
  window.fetch = function (...args) {
    const p = origFetch.apply(this, args);
    try {
      const url = typeof args[0] === 'string'
        ? args[0]
        : (args[0] && args[0].url) || '';
      if (url.includes('/api/v0/datasets')) {
        p.then(res => {
          try {
            res.clone().json()
              .then(d => addDatasets(d && d.data))
              .catch(() => {});
          } catch {}
        }).catch(() => {});
      }
    } catch {}
    return p;
  };

  // ================== ПЕРЕХВАТ XHR ==================
  const XHR = window.XMLHttpRequest;
  if (XHR && XHR.prototype) {
    const origOpen = XHR.prototype.open;
    const origSend = XHR.prototype.send;
    XHR.prototype.open = function (m, u, ...rest) {
      this.__pixbi_url = u;
      return origOpen.call(this, m, u, ...rest);
    };
    XHR.prototype.send = function (...args) {
      this.addEventListener('load', () => {
        try {
          const u = this.__pixbi_url || '';
          if (u.includes('/api/v0/datasets') && this.status === 200) {
            const data = JSON.parse(this.responseText);
            addDatasets(data && data.data);
          }
        } catch {}
      });
      return origSend.apply(this, args);
    };
  }

  // ================== ВСПОМОГАТЕЛЬНОЕ ==================
  function nameForId(id) {
    const d = datasets.find(x => x.id === id);
    return d ? d.name : '';
  }

  // Резервный матчинг по имени — на случай, если PIX BI сменит разметку
  // и data-testid чекбоксов пропадёт.
  function findRowAncestor(el) {
    let node = el;
    for (let i = 0; i < 30 && node; i++) {
      if (node.tagName === 'TR') return node;
      const role = node.getAttribute && node.getAttribute('role');
      if (role === 'row') return node;
      if (node.hasAttribute && (
            node.hasAttribute('data-row') ||
            node.hasAttribute('data-row-key') ||
            (node.hasAttribute('data-testid') &&
             /row/i.test(node.getAttribute('data-testid')))
          )) return node;
      node = node.parentElement;
    }
    return null;
  }

  function gatherRowText(row) {
    const parts = [];
    if (!row) return parts;
    const add = (s) => { if (s) parts.push(String(s)); };

    try { add(row.innerText); }   catch {}
    try { add(row.textContent); } catch {}

    const nodes = row.querySelectorAll ? row.querySelectorAll('*') : [];
    for (const n of nodes) {
      if (!n.getAttribute) continue;
      add(n.getAttribute('title'));
      add(n.getAttribute('aria-label'));
      add(n.getAttribute('data-name'));
      add(n.getAttribute('data-label'));
      if (n.tagName === 'A') add(n.getAttribute('href'));
    }
    if (row.getAttribute) {
      add(row.getAttribute('title'));
      add(row.getAttribute('aria-label'));
      add(row.getAttribute('data-name'));
    }
    return parts.filter(Boolean);
  }

  // ================== ЧТЕНИЕ ВЫДЕЛЕНИЯ ==================
  function readSelection() {
    // --- аддитивная синхронизация из DOM ---
    // Если пользователь успел что-то отметить до установки hook'а
    // (или PIX программно выставил checked), добираем эти id.
    for (const n of document.querySelectorAll(
      'input[type="checkbox"][data-testid^="table-row-item-checkbox-"]:checked'
    )) {
      const id = idFromTestid(n.getAttribute('data-testid'));
      if (id != null) selectedIds.add(id);
    }

    const result = {
      selected: [],
      unknown: [],
      total: selectedIds.size,
      debug: { datasets: datasets.length, selectedIds: selectedIds.size },
    };

    for (const id of selectedIds) {
      result.selected.push({ id, name: nameForId(id) || `dataset_${id}` });
    }

    // На случай смены разметки: подсветим «странные» отмеченные чекбоксы.
    for (const cb of document.querySelectorAll('input[type="checkbox"]:checked')) {
      const tid = (cb.getAttribute && cb.getAttribute('data-testid')) || '';
      if (idFromTestid(tid) != null) continue;

      // не строковый и не «выбрать все» — попробуем резервный матчинг по имени
      const row = findRowAncestor(cb);
      if (!row) {
        result.unknown.push({ reason: 'no-testid-and-no-row', testid: tid });
        continue;
      }
      const haystack = gatherRowText(row).join(' \u0001 ');
      let best = null;
      for (const d of datasets) {
        if (!d.name) continue;
        if (haystack.includes(d.name)) {
          if (!best || d.name.length > best.name.length) best = d;
        }
      }
      if (best) {
        if (!selectedIds.has(best.id)) {
          selectedIds.add(best.id);
          result.selected.push({ id: best.id, name: best.name });
          result.total = selectedIds.size;
        }
      } else {
        result.unknown.push({ reason: 'no-name-match', testid: tid });
      }
    }

    return result;
  }

  // ================== МОСТ С CONTENT SCRIPT ==================
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const id = e.data && e.data.__pixbi_req;
    if (!id) return;

    let payload;
    try {
      payload = readSelection();
    } catch (err) {
      payload = {
        selected: [],
        unknown: [{ reason: String(err) }],
        total: 0,
      };
    }
    window.postMessage({ __pixbi_resp: id, payload }, '*');
  });

  // ================== ОТЛАДКА (из DevTools на странице) ==================
  window.__pixbi_debug = {
    get datasets()   { return datasets.slice(); },
    get selectedIds() { return Array.from(selectedIds); },
    readSelection,
    clear() { selectedIds.clear(); },
    grepNames() {
      return datasets.map(d => `${d.id}\t${d.name}`).join('\n');
    },
  };
})();
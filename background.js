// ================== КОНФИГ ==================
let CFG = null;
async function cfg() {
  if (CFG) return CFG;
  CFG = await (await fetch(chrome.runtime.getURL('config.json'))).json();
  return CFG;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ================== КОНТЕКСТ ВКЛАДКИ BI ==================
let ctxCache = null;
const CTX_TTL_MS = 15_000;

async function getPageSelection(tabId) {
  const resp = await new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, { type: 'GET_SELECTION' }, r => {
      if (chrome.runtime.lastError) {
        return reject(new Error('CS_UNREACHABLE: ' + chrome.runtime.lastError.message));
      }
      resolve(r);
    });
  });
  if (!resp || !resp.ok) throw new Error(resp?.error || 'GET_SELECTION failed');
  return resp;
}

async function biContext() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
  if (!/^https?:\/\//.test(tab.url || '')) throw new Error('NOT_PIX_BI');
  return biContextFor(tab.id);
}

async function biContextFor(tabId) {
  if (ctxCache && ctxCache.tabId === tabId && Date.now() - ctxCache.ts < CTX_TTL_MS) {
    return ctxCache;
  }
  const tab = await chrome.tabs.get(tabId);
  if (!tab?.url) throw new Error('NO_ACTIVE_TAB');
  const origin = new URL(tab.url).origin;

  const resp = await new Promise((resolve, reject) => {
    chrome.tabs.sendMessage(tabId, { type: 'GET_TOKEN' }, r => {
      if (chrome.runtime.lastError) {
        return reject(new Error('CS_UNREACHABLE: ' + chrome.runtime.lastError.message));
      }
      resolve(r);
    });
  });

  if (!resp) throw new Error('NOT_PIX_BI');
  if (!resp.token) throw new Error('TOKEN_MISSING');
  if (!resp.ok) throw new Error('TOKEN_EXPIRED');

  ctxCache = { tabId, origin, token: resp.token, username: resp.username, ts: Date.now() };
  return ctxCache;
}

function invalidateCtx() { ctxCache = null; }

// ================== API ==================

async function api(c, { method, path, body }, tabId) {
  const m = (method || 'GET').toUpperCase();
  const ctx = tabId ? await biContextFor(tabId) : await biContext();
  const url = ctx.origin + c.apiPrefix + path;

  const headers = {
    'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + ctx.token,
    'pix-request-counter': '1',
    'x-request-id': crypto.randomUUID(),
  };

  const hasBody = body !== undefined && m !== 'GET' && m !== 'HEAD';

  let res;
  try {
      res = await fetch(url, {
        method: m,
        headers,
        credentials: 'include',
        body: hasBody ? JSON.stringify(body) : undefined,
      });
    } catch (netErr) {
      throw new Error(
        `FETCH_FAILED ${m} ${url} — ${netErr && netErr.message || netErr}. ` +
        `Проверьте: (1) PIX BI открыт в этой вкладке? (2) Не блокирует ли сеть/прокси запрос?`
      );
    }

  if (res.status === 401) { invalidateCtx(); throw new Error('TOKEN_EXPIRED'); }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`${m} ${url} → ${res.status} ${t.slice(0, 300)}`);
  }
  const ct = res.headers.get('content-type') || '';
  return ct.includes('application/json') ? res.json() : res.text();
}

// ================== УТИЛИТЫ ==================

function unwrap(resp) {
  if (resp == null || typeof resp !== 'object') return resp;
  if (resp.data && typeof resp.data === 'object' && 'value' in resp.data) return resp.data.value;
  if (resp.data !== undefined && resp.success !== undefined) return resp.data;
  return resp;
}
function pickId(resp) {
  const u = unwrap(resp);
  return u?.id ?? u?.dataSetId ?? u?.dataSetID ?? null;
}
function extractItems(resp) {
  const u = unwrap(resp);
  if (Array.isArray(u)) return u;
  return u?.items || u?.data || u?.rows || u?.result || [];
}

// ================== КЭШ СПИСКА ДАТАСЕТОВ ==================
let datasetsCache = null;
let datasetsCacheTabId = null;
function invalidateDatasetsCache() { datasetsCache = null; datasetsCacheTabId = null; }

async function getAllDatasets(c, tabId) {
  if (!datasetsCache || datasetsCacheTabId !== tabId) {
    datasetsCache = await listDatasets(c, tabId);
    datasetsCacheTabId = tabId;
  }
  return datasetsCache;
}
async function findDatasetByName(c, name, tabId) {
  const items = await getAllDatasets(c, tabId);
  return items.find(x => x.name === name) || null;
}

// ================== СПИСКИ ==================

async function listDatasets(c, tabId) {
  const pageSize = c.defaultPageSize || 100;
  const all = [];
  let pageNumber = 1;
  const MAX_PAGES = 200;

  while (pageNumber <= MAX_PAGES) {
    const resp = await api(c, {
      method: c.endpoints.listDatasets.method,
      path: c.endpoints.listDatasets.path,
      body: { pageNumber, pageSize, searchText: '', filters: {}, sort: [] },
    }, tabId);

    const u = unwrap(resp);
    const items = extractItems(resp);
    const totalCount = Number(u?.totalCount ?? items.length) || 0;

    all.push(...items);

    if (!items.length) break;
    if (items.length < pageSize) break;
    if (totalCount && all.length >= totalCount) break;
    pageNumber++;
  }
  return all;
}

async function listBackgroundProcesses(c, tabId) {
  const resp = await api(c, {
    method: c.endpoints.backgroundProcesses.method,
    path: c.endpoints.backgroundProcesses.path,
    body: { pageNumber: 1, pageSize: 200, searchText: '', sort: [{ dateTimeStart: 'DESC' }], filters: {} },
  }, tabId);
  return extractItems(resp);
}

// ================== UPSERT ==================

async function upsertDatasetFromSql(c, {
  name, description, datasourceId, sql, startTransfer, overwrite,
}, tabId) {
  const existing = await findDatasetByName(c, name, tabId);
  if (existing && !overwrite) return { id: existing.id, skipped: true, fields: [] };

  let id;
  if (existing) id = existing.id;
  else {
    const created = await api(c, {
      method: c.endpoints.createDataset.method,
      path: c.endpoints.createDataset.path,
      body: { fields: [], datasourceId, name, description: description || '', params: {}, transformations: [] },
    }, tabId);
    id = pickId(created);
    if (!id) throw new Error('no id in create response: ' + JSON.stringify(created).slice(0, 300));
    if (datasetsCache && datasetsCacheTabId === tabId) {
      datasetsCache.push({ id, name, description: description || '' });
    }
  }

  const checked = await api(c, {
    method: c.endpoints.checkSql.method,
    path: c.endpoints.checkSql.path,
    body: { dataSetId: id, datasource_id: datasourceId, query_string: sql, transformations: [] },
  }, tabId);
  const checkedPayload = unwrap(checked);
  const fields = checkedPayload?.fields ?? checkedPayload?.data?.fields ?? [];

  const saved = await api(c, {
    method: c.endpoints.saveDataset.method,
    path: c.endpoints.saveDataset.path.replace('{id}', id),
    body: {
      fields, transformations: [], datasourceId, name,
      description: description || '',
      params: { QueryString: sql },
      etlTransferStart: !!startTransfer,
    },
  }, tabId);
  if (saved && typeof saved === 'object' && saved.success === false) {
    throw new Error('saveDataset failed: ' + JSON.stringify(saved).slice(0, 300));
  }
  return { id, fields, created: !existing };
}

// ================== ПРОВЕРКА СТАТУСА ETL ==================

async function enrichResultsWithProcesses(c, pending, results, tabId) {
  if (!pending.length) return;
  let items;
  try { items = await listBackgroundProcesses(c, tabId); }
  catch (e) {
    for (const p of pending) {
      const r = results.find(x => x.ok && x.id === p.id);
      if (r) r.process = { error: 'listBackgroundProcesses failed: ' + String(e) };
    }
    return;
  }
  for (const p of pending) {
    const proc = items.find(x =>
      x.dataSetId === p.id || x.datasetId === p.id ||
      (x.entityId === p.id && (x.entityType || '').toLowerCase().includes('dataset')));
    const r = results.find(x => x.ok && x.id === p.id);
    if (!r) continue;
    if (proc) r.process = { state: proc.state || proc.status, error: proc.errorMessage || proc.message };
    else r.process = { error: 'process not found' };
  }
}

// ================== СОСТОЯНИЕ BATCH ==================
let running = false;
let lastResults = [];
let lastProgress = { done: 0, total: 0 };
function broadcast(msg) { try { chrome.runtime.sendMessage(msg); } catch {} }

let downloadState = {
  active: false,
  type: '',      // 'sql', 'excel' или 'schedule'
  total: 0,
  done: 0,
  logs: []
};

function updateDownloadState(patch) {
  Object.assign(downloadState, patch);
  broadcast({ type: 'DOWNLOAD_STATE_UPDATE', state: downloadState });
}

function logDownload(line) {
  downloadState.logs.push(line);
  broadcast({ type: 'DOWNLOAD_STATE_UPDATE', state: downloadState });
}

// ================== ДЕТАЛИ ДАТАСЕТА / ИСТОЧНИКА ==================

async function getDatasetDetails(c, id, tabId) {
  return api(c, {
    method: c.endpoints.getDataset.method,
    path: c.endpoints.getDataset.path.replace('{id}', id),
  }, tabId);
}
async function getDataSourceDetails(c, id, tabId) {
  return api(c, {
    method: c.endpoints.getDataSource.method,
    path: c.endpoints.getDataSource.path.replace('{id}', id),
  }, tabId);
}

let internalChCache = { tabId: null, id: null };

async function resolveInternalChDatasource(c, tabId) {
  if (internalChCache.tabId === tabId && internalChCache.id) {
    return internalChCache.id;
  }
  if (c.internalClickHouseDatasourceId) {
    try {
      const info = await getDataSourceDetails(c, c.internalClickHouseDatasourceId, tabId);
      if (Number(info?.dataSourceType) === 2) {
        internalChCache = { tabId, id: c.internalClickHouseDatasourceId };
        return internalChCache.id;
      }
    } catch { }
  }

  const items = await getAllDatasets(c, tabId);
  const chIds = [...new Set(
    items.filter(x => Number(x.dataSourceTypeId) === 2 && x.datasourceId).map(x => x.datasourceId)
  )];

  for (const id of chIds) {
    try {
      const info = await getDataSourceDetails(c, id, tabId);
      if (Number(info?.dataSourceType) !== 2) continue;
      const name = (info.name || '').toLowerCase();
      const db = (info.params?.Database || '').toLowerCase();
      const dwh = (info.params?.DwhSchemeName || info.params?.DwhScheme || '').toLowerCase();
      if (name.includes('внутренн') || name.includes('internal') || db.includes('pixbidatasets') || dwh.includes('pixbidatasets')) {
        internalChCache = { tabId, id };
        return id;
      }
    } catch { }
  }

  if (chIds.length > 0) {
    internalChCache = { tabId, id: chIds[0] };
    return chIds[0];
  }

  throw new Error('Не удалось найти внутренний ClickHouse-источник.');
}

// ================== ВНУТРЕННИЙ SQL ДЛЯ ДАТАСЕТА ==================

function buildInnerSql(c, ds) {
  const raw = ds?.params?.QueryString;
  if (typeof raw === 'string' && raw.trim()) {
    let s = raw.trim();
    s = s.replace(/;+\s*$/, '');
    return s;
  }
  const schema = ds?.params?.SchemaName || c.internalClickHouseSchema || 'PixBiDataSets';
  const table  = `dataset_${ds.id}`;
  return `SELECT * FROM "${schema}"."${table}"`;
}

// ================== ПРЯМОЙ CLICKHOUSE ==================

async function queryClickHouseDirect(dsInfo, sql) {
  const p = dsInfo.params || {};
  if (!p.Host || !p.Port) throw new Error('в источнике нет Host/Port');
  const secure = String(p.Port) === '8443';
  const proto = secure ? 'https' : 'http';
  const qs = new URLSearchParams();
  if (p.Database) qs.set('database', p.Database);
  qs.set('user', p.UserId || 'default');
  if (p.Password) qs.set('password', p.Password);
  qs.set('default_format', 'JSONCompact');

  const url = `${proto}://${p.Host}:${p.Port}/?${qs}`;
  const ctrl = new AbortController();
  const to = setTimeout(() => ctrl.abort(), 10 * 60 * 1000);
  let res;
  try {
    res = await fetch(url, { method: 'POST', body: sql, signal: ctrl.signal });
  } catch (e) {
    throw new Error(`не удалось подключиться к ${proto}://${p.Host}:${p.Port} (${e.message}).`);
  } finally {
    clearTimeout(to);
  }
  if (!res.ok) {
    const t = await res.text().catch(() => '');
    throw new Error(`CH HTTP ${res.status}: ${t.slice(0, 300)}`);
  }
  return res.json();
}

// ================== ФОЛБЭК ЧЕРЕЗ PIX ==================

function dataSourceTypeName(id) {
  switch (Number(id)) {
    case 1: return 'PostgreSQL';
    case 2: return 'ClickHouse';
    case 3: return 'Microsoft SQL Server';
    case 4: return 'Excel';
    case 5: return 'CSV';
    default: return 'тип#' + id;
  }
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function safeDecode(x) {
  if (x == null) return '';
  const s = String(x);
  if (s === '') return '';
  if (!B64_RE.test(s) || s.length % 4 !== 0) return s;
  try { return b64ToUtf8(s); } catch { return s; }
}

function buildClickHouseDumpSql(fields, innerSql) {
  const parts = fields.map((_, i) => {
    const idx = i + 1;
    return `toJSONString(groupArray(ifNull(toString(tupleElement(__t, ${idx})), ''))) AS _c${idx}`;
  });
  return `SELECT\n  ${parts.join(',\n  ')}\nFROM (\n  SELECT tuple(*) AS __t\n  FROM (\n${innerSql}\n  )\n)`;
}

function buildMssqlDumpSql(fields, innerSql) {
  return `SELECT (
  SELECT * FROM (
${innerSql}
  ) AS _src FOR JSON PATH
) AS __json`;
}

function buildPostgresDumpSql(fields, innerSql) {
  const parts = fields.map((f, i) => {
    const raw = String(f.column ?? f.alias ?? '');
    const col = '"' + raw.replace(/"/g, '""') + '"';
    return `string_agg(coalesce(encode(convert_to(${col}::text, 'UTF8'), 'base64'), ''), '|') AS _c${i + 1}`;
  });
  return `SELECT\n  ${parts.join(',\n  ')}\nFROM (\n${innerSql}\n) AS _t`;
}

async function fetchAllRowsViaPix(c, datasetId, tabId, preloadedDs) {
  const ds = preloadedDs || await getDatasetDetails(c, datasetId, tabId);
  const fields = Array.isArray(ds?.fields) ? ds.fields : [];
  if (!fields.length) throw new Error('в датасете нет полей для сборки дампа');

  const hasUserSql = typeof ds?.params?.QueryString === 'string' && ds.params.QueryString.trim().length > 0;

  let dsId;
  if (hasUserSql) {
    dsId = ds.data_source_id;
  } else if (Number(ds.dataSourceTypeId) === 2 && ds.datasourceId) {
    dsId = ds.datasourceId;
  } else {
    dsId = await resolveInternalChDatasource(c, tabId);
  }
  if (!dsId) throw new Error('не задан datasource для выгрузки');

  const dsInfo = await getDataSourceDetails(c, dsId, tabId);
  const typeId = Number(dsInfo?.dataSourceType);
  const typeName = dataSourceTypeName(typeId);

  const innerSql = buildInnerSql(c, ds).replace(/;+\s*$/, '');

  let sql;
  let mssqlJson = false;
  switch (typeId) {
    case 2: sql = buildClickHouseDumpSql(fields, innerSql); break;
    case 1: sql = buildPostgresDumpSql(fields, innerSql);   break;
    case 3: sql = buildMssqlDumpSql(fields, innerSql); mssqlJson = true; break;
    default:
      throw new Error(`Фолбэк не поддерживает источник «${typeName}» (dataSourceType=${typeId}).`);
  }

  const resp = await api(c, {
    method: c.endpoints.checkSql.method,
    path: c.endpoints.checkSql.path,
    body: { dataSetId: datasetId, datasource_id: dsId, query_string: sql, transformations: [] },
  }, tabId);

  const u = unwrap(resp);
  const errors = u?.errors || u?.data?.errors;
  if (Array.isArray(errors) && errors.length) {
    throw new Error('PIX вернул ошибку SQL: ' + JSON.stringify(errors).slice(0, 500));
  }
  const result = u?.data?.result ?? u?.result ?? [];
  const row0 = result[0] || {};

  if (mssqlJson) {
    const raw = row0.__json;
    if (!raw) return { meta: fields.map(f => ({ name: f.alias || f.column })), rows: [], via: 'fallback:' + typeName };
    const arr = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const rows = (Array.isArray(arr) ? arr : []).map(obj => fields.map(f => obj[f.alias || f.column] == null ? '' : String(obj[f.alias || f.column])));
    return { meta: fields.map(f => ({ name: f.alias || f.column })), rows, via: 'fallback:' + typeName };
  }

  const colArrays = fields.map((_, i) => {
    const raw = row0[`_c${i + 1}`];
    if (raw == null) return [];
    if (Array.isArray(raw)) return raw.map(v => v == null ? '' : String(v));
    const s = String(raw);
    if (s === '' || s === '[]') return [];
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) ? arr.map(v => v == null ? '' : String(v)) : [];
    } catch { return [s]; }
  });
  const rowCount = colArrays.length ? colArrays[0].length : 0;
  const rows = [];
  for (let r = 0; r < rowCount; r++) {
    rows.push(colArrays.map(a => a[r] ?? ''));
  }

  return { meta: fields.map(f => ({ name: f.alias || f.column })), rows, via: 'fallback:' + typeName };
}

function b64ToUtf8(s) {
  const bin = atob(s);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(u8);
}

// ================== XLSX ==================

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC32_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
async function deflateRaw(u8) {
  const cs = new CompressionStream('deflate-raw');
  const writer = cs.writable.getWriter();
  writer.write(u8);
  writer.close();
  const chunks = [];
  const reader = cs.readable.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.length; }
  return out;
}

async function zipDeflate(files) {
  const enc = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const f of files) {
    const nameBytes = enc.encode(f.name);
    const orig = f.data;
    const crc = crc32(orig);
    let data = orig, method = 0;
    if (orig.length > 1024) {
      try { data = await deflateRaw(orig); method = 8; } catch {}
    }
    const sizeComp = data.length;
    const sizeOrig = orig.length;

    const local = new Uint8Array(30 + nameBytes.length);
    const ldv = new DataView(local.buffer);
    ldv.setUint32(0, 0x04034b50, true);
    ldv.setUint16(4, 20, true);
    ldv.setUint16(6, 0x0800, true);
    ldv.setUint16(8, method, true);
    ldv.setUint16(10, 0, true);
    ldv.setUint16(12, 0, true);
    ldv.setUint32(14, crc, true);
    ldv.setUint32(18, sizeComp, true);
    ldv.setUint32(22, sizeOrig, true);
    ldv.setUint16(26, nameBytes.length, true);
    ldv.setUint16(28, 0, true);
    local.set(nameBytes, 30);
    chunks.push(local, data);

    const cd = new Uint8Array(46 + nameBytes.length);
    const cdv = new DataView(cd.buffer);
    cdv.setUint32(0, 0x02014b50, true);
    cdv.setUint16(4, 20, true);
    cdv.setUint16(6, 20, true);
    cdv.setUint16(8, 0x0800, true);
    cdv.setUint16(10, method, true);
    cdv.setUint16(12, 0, true);
    cdv.setUint16(14, 0, true);
    cdv.setUint32(16, crc, true);
    cdv.setUint32(20, sizeComp, true);
    cdv.setUint32(24, sizeOrig, true);
    cdv.setUint16(28, nameBytes.length, true);
    cdv.setUint16(30, 0, true);
    cdv.setUint16(32, 0, true);
    cdv.setUint16(34, 0, true);
    cdv.setUint16(36, 0, true);
    cdv.setUint32(38, 0, true);
    cdv.setUint32(42, offset, true);
    cd.set(nameBytes, 46);
    central.push(cd);
    offset += local.length + data.length;
  }
  const cdSize = central.reduce((s, x) => s + x.length, 0);
  const eocd = new Uint8Array(22);
  const edv = new DataView(eocd.buffer);
  edv.setUint32(0, 0x06054b50, true);
  edv.setUint16(4, 0, true);
  edv.setUint16(6, 0, true);
  edv.setUint16(8, files.length, true);
  edv.setUint16(10, files.length, true);
  edv.setUint32(12, cdSize, true);
  edv.setUint32(16, offset, true);
  edv.setUint16(20, 0, true);
  const all = [...chunks, ...central, eocd];
  const total = all.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of all) { out.set(c, pos); pos += c.length; }
  return out;
}
function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');
}
function colName(n) {
  let s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}
function xlsxSheetName(raw) {
  let s = String(raw || 'Sheet1').replace(/[\\/?*\[\]:]+/g, '_');
  if (s.length > 31) s = s.slice(0, 31);
  return s || 'Sheet1';
}
function buildSheetXml(meta, rows) {
  const widths = meta.map((m, i) => {
    let maxLen = String(m.name || '').length;
    const lim = Math.min(rows.length, 200);
    for (let r = 0; r < lim; r++) {
      const s = rows[r][i];
      if (s != null) { const l = String(s).length; if (l > maxLen) maxLen = l; }
    }
    return Math.min(60, Math.max(8, maxLen + 2));
  });
  const colsXml = widths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('');
  const headerCells = meta.map((m, i) =>
    `<c r="${colName(i + 1)}1" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(m.name || '')}</t></is></c>`
  ).join('');
  const headerRow = `<row r="1">${headerCells}</row>`;
  const bodyRows = rows.map((row, ri) => {
    const r = ri + 2;
    const cells = row.map((v, ci) => {
      if (v === null || v === undefined || v === '') return '';
      const ref = `${colName(ci + 1)}${r}`;
      if (typeof v === 'number' && Number.isFinite(v)) return `<c r="${ref}"><v>${v}</v></c>`;
      if (typeof v === 'string' && /^-?\d+(\.\d+)?$/.test(v) && v.length < 16) return `<c r="${ref}"><v>${v}</v></c>`;
      const txt = xmlEsc(String(v).slice(0, 32000));
      return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${txt}</t></is></c>`;
    }).join('');
    return `<row r="${r}">${cells}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><cols>${colsXml}</cols><sheetData>${headerRow}${bodyRows}</sheetData></worksheet>`;
}
function buildXlsx(meta, rows, sheetName) {
  const enc = new TextEncoder();
  const u = s => enc.encode(s);
  const safe = xlsxSheetName(sheetName);
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`;
  const workbook = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="${xmlEsc(safe)}" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const wbRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  const sheet = buildSheetXml(meta, rows);
  return zipDeflate([
    { name: '[Content_Types].xml', data: u(contentTypes) },
    { name: '_rels/.rels', data: u(rootRels) },
    { name: 'xl/workbook.xml', data: u(workbook) },
    { name: 'xl/_rels/workbook.xml.rels', data: u(wbRels) },
    { name: 'xl/worksheets/sheet1.xml', data: u(sheet) },
  ]);
}

// ================== СКАЧИВАНИЕ ЧЕРЕЗ OFFSCREEN + DOWNLOADS ==================

let ensureOffscreenPromise = null;

async function ensureOffscreen() {
  if (ensureOffscreenPromise) return ensureOffscreenPromise;
  ensureOffscreenPromise = (async () => {
    try {
      if (chrome.offscreen.hasDocument && await chrome.offscreen.hasDocument()) return;
    } catch {}
    try {
      await chrome.offscreen.createDocument({
        url: 'offscreen.html',
        reasons: ['BLOBS'],
        justification: 'Create blob URLs for large file downloads',
      });
    } catch (e) {
      if (!String(e).includes('single offscreen')) throw e;
    }
  })().finally(() => { ensureOffscreenPromise = null; });
  return ensureOffscreenPromise;
}

function sendOffscreen(msg) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ ...msg, target: 'offscreen' }, r => {
      if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
      resolve(r);
    });
  });
}

function u8ToBase64(u8) {
  const CHUNK = 0x8000;
  let bin = '';
  for (let i = 0; i < u8.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + CHUNK, u8.length)));
  }
  return btoa(bin);
}

function chromeDownload(url, filename) {
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, saveAs: false },
      (downloadId) => {
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        resolve(downloadId);
      }
    );
  });
}

async function downloadBlobViaOffscreen(blob, filename) {
  await ensureOffscreen();
  const u8 = new Uint8Array(await blob.arrayBuffer());
  const id = crypto.randomUUID();
  const CHUNK = 3 * 1024 * 1024;

  const init = await sendOffscreen({
    type: 'INIT_DOWNLOAD', id, size: u8.length, mime: blob.type || 'application/octet-stream',
  });
  if (!init?.ok) throw new Error('offscreen init: ' + (init?.error || 'unknown'));

  for (let i = 0; i < u8.length; i += CHUNK) {
    const b64 = u8ToBase64(u8.subarray(i, Math.min(i + CHUNK, u8.length)));
    const r = await sendOffscreen({ type: 'CHUNK_B64', id, b64 });
    if (!r?.ok) throw new Error('offscreen chunk: ' + (r?.error || 'unknown'));
  }

  const fin = await sendOffscreen({ type: 'FINALIZE', id });
  if (!fin?.ok) throw new Error('offscreen finalize: ' + (fin?.error || 'unknown'));

  await chromeDownload(fin.url, filename);

  setTimeout(() => { sendOffscreen({ type: 'REVOKE', url: fin.url }).catch(() => {}); }, 120_000);
}

function safeFilename(s) {
  return String(s).replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 200) || 'file';
}

// ================== ОБРАБОТЧИК СООБЩЕНИЙ ==================

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || msg.target === 'offscreen') return;

  if (msg.type === 'CHECK_AUTH') {
    (async () => {
      try {
        invalidateCtx();
        const ctx = await biContext();
        sendResponse({ ok: true, username: ctx.username });
      } catch (e) {
        const m = String(e);
        let reason = 'UNKNOWN';
        if (m.includes('NO_ACTIVE_TAB'))       reason = 'NO_ACTIVE_TAB';
        else if (m.includes('CS_UNREACHABLE')) reason = 'CS_UNREACHABLE';
        else if (m.includes('NOT_PIX_BI'))     reason = 'NOT_PIX_BI';
        else if (m.includes('TOKEN_MISSING'))  reason = 'TOKEN_MISSING';
        else if (m.includes('TOKEN_EXPIRED'))  reason = 'TOKEN_EXPIRED';
        sendResponse({ ok: false, reason, detail: m });
      }
    })();
    return true;
  }

  if (msg.type === 'GET_LAST') {
    sendResponse({ running, results: lastResults, progress: lastProgress });
    return true;
  }

  if (msg.type === 'GET_DOWNLOAD_STATE') {
    sendResponse({ state: downloadState });
    return true;
  }

  if (msg.type === 'CLEAR_DOWNLOAD_STATE') {
    if (!downloadState.active) {
      downloadState.logs = [];
      sendResponse({ ok: true });
    }
    return true;
  }

  if (msg.type === 'LIST_DATASETS') {
    (async () => {
      try {
        const c = await cfg();
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
        const items = await getAllDatasets(c, tab.id);
        sendResponse({
          ok: true,
          items: items.map(x => ({
            id: x.id, name: x.name,
            dataSourceType: x.dataSourceType,
            dataSourceTypeId: x.dataSourceTypeId,
          })),
        });
      } catch (e) { sendResponse({ ok: false, error: String(e) }); }
    })();
    return true;
  }

  if (msg.type === 'GET_SELECTION') {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
        const sel = await getPageSelection(tab.id);
        sendResponse({
          ok: true,
          selected: sel.selected || [],
          unknown: sel.unknown || [],
          hookTimeout: !!sel.hookTimeout,
          total: sel.total || 0,
        });
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
    })();
    return true;
  }

  if (msg.type === 'DOWNLOAD_SQL') {
    (async () => {
      if (downloadState.active) { sendResponse({ ok: false, error: 'Уже выполняется другая выгрузка' }); return; }
      const c = await cfg();
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
      const ids = msg.datasetIds || [];
      const results = [];

      updateDownloadState({ active: true, type: 'sql', total: ids.length, done: 0, logs: [`Выгружаю SQL для ${ids.length} таблиц…`] });

      try {
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i];
          try {
            const ds = await getDatasetDetails(c, id, tab.id);
            const sql = ds?.params?.QueryString;
            const name = ds?.name || ('dataset_' + id);

            if (sql && sql.trim()) {
              const blob = new Blob([sql.trim() + '\n'], { type: 'text/plain;charset=utf-8' });
              await downloadBlobViaOffscreen(blob, safeFilename(name) + '.sql');
              results.push({ id, name, ok: true, hasSql: true });
              logDownload(`✓ ${name} → SQL скачан`);
            } else {
              results.push({ id, name, ok: true, hasSql: false });
              logDownload(`· ${name} → SQL отсутствует`);
            }
          } catch (e) {
            results.push({ id, ok: false, error: String(e) });
            logDownload(`✗ ${name || ('dataset_' + id)} → ${e.message || e}`);
          }
          updateDownloadState({ done: i + 1 });
        }
        logDownload(`Готово. Успешно: ${results.filter(r => r.ok).length} из ${ids.length}`);
      } finally {
        updateDownloadState({ active: false });
        sendResponse({ ok: true, results });
      }
    })().catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg.type === 'DOWNLOAD_EXCEL') {
    (async () => {
      if (downloadState.active) { sendResponse({ ok: false, error: 'Уже выполняется другая выгрузка' }); return; }
      const c = await cfg();
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
      const ids = msg.datasetIds || [];
      const results = [];

      updateDownloadState({ active: true, type: 'excel', total: ids.length, done: 0, logs: [`Выгружаю все данные для ${ids.length} таблиц (Excel)…`] });

      try {
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i];
          let name = 'dataset_' + id;
          try {
            const ds = await getDatasetDetails(c, id, tab.id);
            name = ds?.name || name;

            const fb = await fetchAllRowsViaPix(c, id, tab.id, ds);

            const xlsxU8 = await buildXlsx(fb.meta, fb.rows, name);
            const blob = new Blob([xlsxU8], {
              type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
            });
            await downloadBlobViaOffscreen(blob, safeFilename(name) + '.xlsx');
            results.push({ id, name, ok: true, rows: fb.rows.length, via: fb.via });
            logDownload(`✓ ${name} → ${fb.rows.length} строк, Excel скачан [${fb.via}]`);
          } catch (e) {
            results.push({ id, name, ok: false, error: String(e) });
            logDownload(`✗ ${name} → ${e.message || e}`);
          }
          updateDownloadState({ done: i + 1 });
        }
        logDownload(`Готово. Успешно: ${results.filter(r => r.ok).length} из ${ids.length}`);
      } finally {
        updateDownloadState({ active: false });
        sendResponse({ ok: true, results });
      }
    })().catch(e => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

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

            const path = c.endpoints.getCron.path.replace('{id}', id);
            const cronResp = await api(c, { method: 'GET', path }, tab.id);

            const cronData = JSON.stringify(unwrap(cronResp), null, 2);

            rows.push([String(id), name, 'Настроено', cronData]);
            logDownload(`✓ ${name} → расписание получено`);
          } catch (e) {
            rows.push([String(id), name, 'Ошибка / Нет', String(e.message || e)]);
            logDownload(`· ${name} → расписание отсутствует или ошибка`);
          }
          updateDownloadState({ done: i + 1 });
        }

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

  if (msg.type !== 'START_BATCH') return;

  if (running) { sendResponse({ error: 'already-running' }); return true; }

  (async () => {
    running = true;
    lastResults = [];
    lastProgress = { done: 0, total: msg.files.length };

    let batchTabId = null;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('NO_ACTIVE_TAB');
      const ctx = await biContextFor(tab.id);
      batchTabId = ctx.tabId;
    } catch (e) {
      running = false;
      const m = String(e);
      broadcast({ type: 'BATCH_ERROR', error: m });
      sendResponse({ error: m });
      return;
    }

    const c = await cfg();
    const files = msg.files;
    const total = files.length;

    invalidateDatasetsCache();
    const etlPending = [];

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const name = f.name.split('/').pop().replace(/\.sql$/i, '');

      try {
        const r = await upsertDatasetFromSql(c, {
          name,
          description: msg.description || '',
          datasourceId: msg.connectionId,
          sql: f.sql,
          startTransfer: !!msg.startTransfer,
          overwrite: !!msg.overwrite,
        }, batchTabId);

        if (msg.startTransfer && !r.skipped) etlPending.push({ file: f.name, id: r.id });

        lastResults.push({
          file: f.name, ok: true, id: r.id,
          fieldsCount: r.fields ? r.fields.length : undefined,
          skipped: !!r.skipped, created: !!r.created,
        });
      } catch (e) {
        const m = String(e);
        lastResults.push({ file: f.name, ok: false, error: m });
        if (m === 'TOKEN_EXPIRED' || m === 'TOKEN_MISSING') {
          invalidateCtx();
          broadcast({ type: 'BATCH_ERROR', error: m });
          break;
        }
        if (m === 'NO_ACTIVE_TAB') {
          broadcast({ type: 'BATCH_ERROR', error: m });
          break;
        }
      }

      lastProgress = { done: i + 1, total };
      broadcast({ type: 'PROGRESS', done: i + 1, total, results: lastResults });
      await sleep(c.rateLimitMs ?? 250);
    }

    await enrichResultsWithProcesses(c, etlPending, lastResults, batchTabId);

    running = false;
    broadcast({ type: 'PROGRESS', done: lastProgress.done, total, results: lastResults });
    broadcast({ type: 'BATCH_DONE', results: lastResults });
    sendResponse({ results: lastResults });
  })();

  return true;
});
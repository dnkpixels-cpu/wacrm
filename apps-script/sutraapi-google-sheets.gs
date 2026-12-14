/**
 * SutraAPI Google Sheets connector.
 *
 * Connect flow:
 * 1. Deploy this bound script as a Web App (execute as you; access: anyone).
 * 2. Paste the /exec URL into SutraAPI > Google Sheets CRM.
 * 3. SutraAPI verifies the endpoint and discovers the tab headers.
 * 4. Copy the returned Connection ID and Secret into the constants below.
 * 5. Save, update the Web App deployment to a new version, then run installFiveMinuteSync().
 *
 * The connector never clears or rewrites the sheet. It updates only CRM-managed cells
 * and the three hidden _sutra_* tracking columns. Keep a "phone" column in row 1.
 */
const SUTRA_API_URL = 'https://app.sutraapi.com';
const CONNECTION_ID = 'PASTE_CONNECTION_ID';
const SHEET_SECRET = 'PASTE_SECRET';
const SHEET_NAME = ''; // blank uses the active tab

const MAX_IMPORT_ROWS_PER_RUN = 2000;
const API_BATCH_SIZE = 500;
const MAX_EXPORT_PAGES_PER_RUN = 20;
const TECH_HEADERS = ['_sutra_row_id', '_sutra_sync_state', '_sutra_sync_status'];

function doGet() {
  const sheet = getSheet_();
  const lastColumn = Math.max(sheet.getLastColumn(), 1);
  const headers = sheet.getRange(1, 1, 1, lastColumn).getDisplayValues()[0]
    .map(function (value) { return String(value || '').trim(); })
    .filter(function (value) { return value !== ''; });
  return json_({
    ok: true,
    service: 'SutraAPI Sheets Connector',
    version: 2,
    spreadsheetName: SpreadsheetApp.getActiveSpreadsheet().getName(),
    sheetName: sheet.getName(),
    headers: headers
  });
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('SutraAPI')
    .addItem('Sync now', 'runSyncNow')
    .addItem('Refresh from SutraAPI', 'refreshFromCrm_')
    .addSeparator()
    .addItem('Install five-minute sync', 'installFiveMinuteSync')
    .addToUi();
}

function installFiveMinuteSync() {
  if (CONNECTION_ID.indexOf('PASTE_') === 0 || SHEET_SECRET.indexOf('PASTE_') === 0) {
    throw new Error('Add the Connection ID and Secret to this script before installing sync.');
  }
  ScriptApp.getProjectTriggers()
    .filter(function (trigger) { return trigger.getHandlerFunction() === 'scheduledSync'; })
    .forEach(function (trigger) { ScriptApp.deleteTrigger(trigger); });
  ScriptApp.newTrigger('scheduledSync').timeBased().everyMinutes(5).create();
}

function scheduledSync() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return { ok: false, error: 'A sync is already running.' };
  try {
    const inbound = syncSheetToCrm_();
    const outbound = refreshFromCrm_();
    return { ok: inbound.ok && outbound.ok, inbound: inbound, outbound: outbound };
  } finally {
    lock.releaseLock();
  }
}

function runSyncNow() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) throw new Error('A sync is already running.');
  try {
    const inbound = syncSheetToCrm_();
    const outbound = refreshFromCrm_();
    SpreadsheetApp.getActiveSpreadsheet().toast(
      'Imported ' + inbound.rowsSynced + ' row(s); updated ' + outbound.rowsUpdated + ' row(s).',
      'SutraAPI sync',
      8
    );
    return { inbound: inbound, outbound: outbound };
  } finally {
    lock.releaseLock();
  }
}

function syncSheetToCrm_() {
  validateConfiguration_();
  const sheet = getSheet_();
  const columns = ensureTechnicalColumns_(sheet);
  const range = sheet.getDataRange();
  const values = range.getDisplayValues();
  const formulas = range.getFormulas();
  const headers = values[0].map(function (v) { return String(v || '').trim(); });
  const headerMap = makeHeaderMap_(headers);
  const phoneColumn = headerMap.phone;
  if (!phoneColumn) throw new Error('Add a column named "phone" in the first row.');

  const lastRow = values.length;
  if (lastRow < 2) return { ok: true, rowsRead: 0, rowsSynced: 0, pendingRows: 0 };
  const props = PropertiesService.getScriptProperties();
  let cursor = Number(props.getProperty('SUTRA_IMPORT_ROW_CURSOR') || 2);
  if (!Number.isSafeInteger(cursor) || cursor < 2 || cursor > lastRow) cursor = 2;

  const phoneCounts = {};
  for (let row = 1; row < values.length; row++) {
    const phone = normalizePhone_(values[row][phoneColumn - 1]);
    if (phone) phoneCounts[phone] = (phoneCounts[phone] || 0) + 1;
  }

  const selected = [];
  const scanned = [];
  for (let offset = 0; offset < lastRow - 1 && selected.length < MAX_IMPORT_ROWS_PER_RUN; offset++) {
    const sheetRow = 2 + ((cursor - 2 + offset) % (lastRow - 1));
    const rowValues = values[sheetRow - 1];
    if (!rowValues.some(function (v) { return String(v || '').trim() !== ''; })) continue;
    const rowObject = rowToObject_(headers, rowValues);
    const formulaRow = formulas[sheetRow - 1] || [];
    if (formulaRow[phoneColumn - 1]) {
      writeCell_(sheet, sheetRow, columns._sutra_sync_status, 'ERROR: phone must be a fixed value, not a formula.');
      continue;
    }
    // Formula cells are sheet-owned: do not import their calculated values into CRM.
    headers.forEach(function (header, index) {
      if (header && formulaRow[index]) delete rowObject[header];
    });
    const rowId = String(rowObject._sutra_row_id || '').trim();
    const phone = normalizePhone_(rowValues[phoneColumn - 1]);
    if (!rowId && !phone) continue;
    if (phone && phoneCounts[phone] > 1) {
      writeCell_(sheet, sheetRow, columns._sutra_sync_status, 'DUPLICATE: this phone appears more than once in this sheet.');
      continue;
    }
    const base = parseState_(rowObject._sutra_sync_state);
    if (rowId && base && !sheetRowChanged_(headers, rowValues, base, formulaRow)) continue;
    if (!hasPhoneForCreate_(rowObject, rowId, phone)) {
      writeCell_(sheet, sheetRow, columns._sutra_sync_status, 'ERROR: add a valid phone number with country code.');
      continue;
    }
    selected.push({ sheetRow: sheetRow, row: rowObject });
    scanned.push(sheetRow);
  }

  if (selected.length === 0) {
    props.setProperty('SUTRA_IMPORT_ROW_CURSOR', '2');
    return { ok: true, rowsRead: lastRow - 1, rowsSynced: 0, pendingRows: 0 };
  }

  let rowsSynced = 0;
  let conflicts = 0;
  let errors = 0;
  for (let start = 0; start < selected.length; start += API_BATCH_SIZE) {
    const batch = selected.slice(start, start + API_BATCH_SIZE);
    const response = UrlFetchApp.fetch(SUTRA_API_URL + '/api/google-sheets/connections', {
      method: 'put',
      contentType: 'application/json',
      headers: { 'x-sutra-sheet-secret': SHEET_SECRET },
      payload: JSON.stringify({
        connection_id: CONNECTION_ID,
        rows: batch.map(function (item) { return item.row; })
      }),
      muteHttpExceptions: true
    });
    if (response.getResponseCode() < 200 || response.getResponseCode() >= 300) {
      errors += batch.length;
      batch.forEach(function (item) {
        writeCell_(sheet, item.sheetRow, columns._sutra_sync_status, 'ERROR: SutraAPI returned HTTP ' + response.getResponseCode() + '.');
      });
      continue;
    }
    const result = JSON.parse(response.getContentText() || '{}');
    (result.results || []).forEach(function (item) {
      const source = batch[item.row_index];
      if (!source) return;
      if (item.status === 'synced') {
        const state = item.merged || parseState_(item.sync_state) || {};
        const map = ensureSnapshotHeaders_(sheet, state, headerMap);
        writeSnapshotToRow_(sheet, source.sheetRow, state, map, formulas[source.sheetRow - 1] || []);
        writeCell_(sheet, source.sheetRow, columns._sutra_row_id, item.contact_id || '');
        writeCell_(sheet, source.sheetRow, columns._sutra_sync_state, item.sync_state || JSON.stringify(state));
        writeCell_(sheet, source.sheetRow, columns._sutra_sync_status, '');
        rowsSynced++;
      } else if (item.status === 'conflict') {
        writeCell_(sheet, source.sheetRow, columns._sutra_sync_status,
          'CONFLICT: ' + (item.conflicts || []).join(', ') + '. Make both sides match to resolve.');
        conflicts++;
      } else {
        writeCell_(sheet, source.sheetRow, columns._sutra_sync_status,
          'ERROR: ' + (item.error || 'This row could not be synced.'));
        errors++;
      }
    });
  }

  const lastSelected = selected[selected.length - 1].sheetRow;
  props.setProperty('SUTRA_IMPORT_ROW_CURSOR', String(lastSelected >= lastRow ? 2 : lastSelected + 1));
  return {
    ok: errors === 0 && conflicts === 0,
    rowsRead: lastRow - 1,
    rowsSynced: rowsSynced,
    conflicts: conflicts,
    errors: errors,
    pendingRows: Math.max(0, selected.length - rowsSynced - conflicts - errors)
  };
}

function refreshFromCrm_() {
  validateConfiguration_();
  const sheet = getSheet_();
  const columns = ensureTechnicalColumns_(sheet);
  let values = sheet.getDataRange().getDisplayValues();
  let headers = values[0].map(function (v) { return String(v || '').trim(); });
  let headerMap = makeHeaderMap_(headers);
  const props = PropertiesService.getScriptProperties();
  const cursor = props.getProperty('SUTRA_LAST_CRM_SYNC_AT') || '';
  const startedAt = new Date().toISOString();
  let page = Number(props.getProperty('SUTRA_EXPORT_PAGE') || 0);
  if (!Number.isSafeInteger(page) || page < 0) page = 0;

  const rowById = {};
  for (let row = 1; row < values.length; row++) {
    const id = String(values[row][columns._sutra_row_id - 1] || '').trim();
    if (id) rowById[id] = row + 1;
  }

  let rowsUpdated = 0;
  let conflicts = 0;
  let pagesProcessed = 0;
  let hasMore = false;
  while (pagesProcessed < MAX_EXPORT_PAGES_PER_RUN) {
    const query = '?connection_id=' + encodeURIComponent(CONNECTION_ID) +
      '&page=' + page + (cursor ? '&since=' + encodeURIComponent(cursor) : '');
    const response = UrlFetchApp.fetch(SUTRA_API_URL + '/api/google-sheets/export' + query, {
      headers: { 'x-sutra-sheet-secret': SHEET_SECRET },
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) {
      throw new Error('SutraAPI export failed (HTTP ' + response.getResponseCode() + '): ' + response.getContentText());
    }
    const result = JSON.parse(response.getContentText() || '{}');
    const rows = result.rows || [];
    rows.forEach(function (crmRow) {
      const contactId = String(crmRow._sutra_row_id || '');
      const targetRow = rowById[contactId];
      if (!targetRow) return;
      const base = parseState_(values[targetRow - 1][columns._sutra_sync_state - 1]) || {};
      const crmSnapshot = {};
      Object.keys(crmRow).forEach(function (key) {
        if (key.indexOf('_sutra_') !== 0) crmSnapshot[key] = String(crmRow[key] == null ? '' : crmRow[key]);
      });
      const rowRange = sheet.getRange(targetRow, 1, 1, sheet.getLastColumn());
      const rowValues = rowRange.getDisplayValues()[0];
      const formulaRow = rowRange.getFormulas()[0];
      const updates = {};
      const nextBase = Object.assign({}, base);
      const rowConflicts = [];
      let pendingSheetEdit = false;

      Object.keys(crmSnapshot).forEach(function (key) {
        const column = ensureHeaderColumn_(sheet, key, headerMap);
        const currentValue = String(rowValues[column - 1] == null ? '' : rowValues[column - 1]).trim();
        const baseValue = getCaseInsensitive_(base, key);
        const crmValue = crmSnapshot[key];
        // Formula cells remain owned by the spreadsheet. Advance their baseline,
        // but never write into the formula cell or treat its calculated result as an edit.
        if (formulaRow[column - 1]) {
          nextBase[key] = crmValue;
          return;
        }
        const sheetChanged = currentValue !== baseValue;
        const crmChanged = crmValue !== baseValue;

        if (sheetChanged && crmChanged && currentValue !== crmValue) {
          rowConflicts.push(key);
          return;
        }
        if (sheetChanged && !crmChanged) {
          pendingSheetEdit = true;
          return;
        }
        updates[key] = crmValue;
        nextBase[key] = crmValue;
      });

      Object.keys(updates).forEach(function (key) {
        const column = ensureHeaderColumn_(sheet, key, headerMap);
        writeCell_(sheet, targetRow, column, updates[key]);
      });
      if (rowConflicts.length) {
        writeCell_(sheet, targetRow, columns._sutra_sync_status,
          'CONFLICT: ' + rowConflicts.join(', ') + '. Match the sheet and CRM values to resolve.');
        conflicts++;
      } else {
        writeCell_(sheet, targetRow, columns._sutra_sync_state, JSON.stringify(nextBase));
        writeCell_(sheet, targetRow, columns._sutra_sync_status, pendingSheetEdit ? 'SHEET EDIT PENDING: will upload on next sync.' : '');
      }
      if (Object.keys(updates).length) rowsUpdated++;
    });

    pagesProcessed++;
    hasMore = result.has_more === true;
    if (!hasMore) break;
    page++;
  }

  if (hasMore) {
    props.setProperty('SUTRA_EXPORT_PAGE', String(page + 1));
  } else {
    props.setProperty('SUTRA_EXPORT_PAGE', '0');
    props.setProperty('SUTRA_LAST_CRM_SYNC_AT', startedAt);
  }
  return { ok: conflicts === 0, rowsUpdated: rowsUpdated, conflicts: conflicts, hasMore: hasMore };
}

function ensureTechnicalColumns_(sheet) {
  const headerRow = Math.max(sheet.getLastColumn(), 1);
  let headers = sheet.getRange(1, 1, 1, headerRow).getDisplayValues()[0]
    .map(function (v) { return String(v || '').trim(); });
  const map = makeHeaderMap_(headers);
  TECH_HEADERS.forEach(function (name) {
    if (!map[normalizeHeader_(name)]) {
      const col = Math.max(sheet.getLastColumn(), 0) + 1;
      if (col > sheet.getMaxColumns()) sheet.insertColumnAfter(sheet.getMaxColumns());
      sheet.getRange(1, col).setValue(name);
      map[normalizeHeader_(name)] = col;
      try { if (name === '_sutra_sync_status') sheet.showColumns(col); else sheet.hideColumns(col); } catch (error) { /* harmless if already visible or hidden */ }
    }
  });
  try { sheet.showColumns(map._sutra_sync_status); } catch (error) { /* status column should remain visible */ }
  return {
    _sutra_row_id: map._sutra_row_id,
    _sutra_sync_state: map._sutra_sync_state,
    _sutra_sync_status: map._sutra_sync_status
  };
}

function ensureSnapshotHeaders_(sheet, snapshot, headerMap) {
  Object.keys(snapshot).forEach(function (key) {
    if (key.indexOf('_sutra_') !== 0) ensureHeaderColumn_(sheet, key, headerMap);
  });
  return headerMap;
}

function ensureHeaderColumn_(sheet, name, headerMap) {
  const key = normalizeHeader_(name);
  if (headerMap[key]) return headerMap[key];
  let col = Math.max(sheet.getLastColumn(), 0) + 1;
  if (col > sheet.getMaxColumns()) sheet.insertColumnAfter(sheet.getMaxColumns());
  sheet.getRange(1, col).setValue(name);
  headerMap[key] = col;
  return col;
}

function makeHeaderMap_(headers) {
  const map = {};
  headers.forEach(function (name, index) {
    const key = normalizeHeader_(name);
    if (key) map[key] = index + 1;
  });
  return map;
}

function normalizeHeader_(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function rowToObject_(headers, values) {
  const row = {};
  headers.forEach(function (header, index) {
    if (header) row[header] = values[index];
  });
  return row;
}

function getCaseInsensitive_(object, key) {
  const wanted = normalizeHeader_(key);
  const found = Object.keys(object || {}).find(function (item) { return normalizeHeader_(item) === wanted; });
  return found ? String(object[found] == null ? '' : object[found]).trim() : '';
}

function parseState_(value) {
  if (!value) return null;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (error) {
    return null;
  }
}

function sheetRowChanged_(headers, values, base, formulaRow) {
  for (let index = 0; index < headers.length; index++) {
    const header = headers[index];
    if (!header || normalizeHeader_(header).indexOf('_sutra_') === 0 || formulaRow[index]) continue;
    const current = String(values[index] == null ? '' : values[index]).trim();
    const previous = getCaseInsensitive_(base, header);
    if (current !== previous) return true;
  }
  return false;
}

function hasPhoneForCreate_(row, rowId, normalizedPhone) {
  return Boolean(rowId || (/^[1-9]\d{6,14}$/.test(normalizedPhone)));
}

function normalizePhone_(value) {
  return String(value || '').replace(/\D/g, '');
}

function writeSnapshotToRow_(sheet, row, snapshot, headerMap, formulaRow) {
  Object.keys(snapshot).forEach(function (key) {
    const column = ensureHeaderColumn_(sheet, key, headerMap);
    if (formulaRow && formulaRow[column - 1]) return;
    writeCell_(sheet, row, column, snapshot[key] == null ? '' : snapshot[key]);
  });
}

function writeCell_(sheet, row, column, value) {
  if (!column) return;
  sheet.getRange(row, column).setValue(value == null ? '' : value);
}

function validateConfiguration_() {
  if (!SUTRA_API_URL || !/^https:\/\//.test(SUTRA_API_URL)) throw new Error('Set SUTRA_API_URL first.');
  if (CONNECTION_ID.indexOf('PASTE_') === 0 || SHEET_SECRET.indexOf('PASTE_') === 0) {
    throw new Error('Add the Connection ID and Secret to this script first.');
  }
}

function getSheet_() {
  const spreadsheet = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = SHEET_NAME ? spreadsheet.getSheetByName(SHEET_NAME) : spreadsheet.getActiveSheet();
  if (!sheet) throw new Error('Sheet not found. Check SHEET_NAME in the script.');
  return sheet;
}

function json_(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}

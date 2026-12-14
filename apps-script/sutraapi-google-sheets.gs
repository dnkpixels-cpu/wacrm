/**
 * SutraAPI Google Sheets Connector
 * 1. Open Extensions > Apps Script in the spreadsheet.
 * 2. Replace the editor contents with this file.
 * 3. Set SUTRA_API_URL and CONNECTION_ID after creating a connection in SutraAPI.
 * 4. Deploy > New deployment > Web app; execute as you, access as anyone.
 * 5. Paste the deployment URL into SutraAPI and copy the generated secret into SHEET_SECRET below.
 *
 * Headers required: phone. Recommended: name, email, company.
 * Every other header becomes a shared SutraAPI custom field.
 */
const SUTRA_API_URL = 'https://app.sutraapi.com';
const CONNECTION_ID = 'PASTE_CONNECTION_ID';
const SHEET_SECRET = 'PASTE_SECRET';
const SHEET_NAME = ''; // blank = active sheet

function doGet() {
  return json_({ ok: true, service: 'SutraAPI Sheets Connector', version: 1 });
}
function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    if (body.action === 'scheduledSync') {
      if (body.connection_id !== CONNECTION_ID || body.secret !== SHEET_SECRET) return json_({ ok: false, error: 'Unauthorized' });
      const inbound = syncSheetToCrm_();
      const outbound = refreshFromCrm_();
      return json_({ ok: inbound.ok && outbound.ok, inbound: inbound, outbound: outbound });
    }
    if (body.action === 'sync') return json_(syncSheetToCrm_());
    if (body.action === 'refresh') return json_(refreshFromCrm_());
    return json_({ ok: false, error: 'Unknown action' });
  } catch (err) { return json_({ ok: false, error: String(err) }); }
}
function syncSheetToCrm_() {
  const sheet = getSheet_(), values = sheet.getDataRange().getDisplayValues();
  if (values.length < 2) return { ok: true, rows_read: 0, rows_written: 0 };
  const headers = values[0].map(h => String(h).trim());
  if (!headers.some(h => h.toLowerCase() === 'phone')) throw new Error('Add a column named phone.');
  const rows = values.slice(1).filter(r => r.some(v => v !== '')).map(r => {
    const obj = {}; headers.forEach((h,i) => { if (h) obj[h] = r[i]; }); return obj;
  });
  let total = 0, errors = [];
  for (let i = 0; i < rows.length; i += 500) {
    const response = UrlFetchApp.fetch(SUTRA_API_URL + '/api/google-sheets/connections', {
      method: 'put', contentType: 'application/json',
      headers: { 'x-sutra-sheet-secret': SHEET_SECRET },
      payload: JSON.stringify({ connection_id: CONNECTION_ID, rows: rows.slice(i, i + 500) }),
      muteHttpExceptions: true
    });
    const result = JSON.parse(response.getContentText());
    if (!result.ok && !result.rows_written) errors = errors.concat(result.errors || [result.error]);
    total += result.rows_written || 0;
  }
  return { ok: errors.length === 0, rows_read: rows.length, rows_written: total, errors: errors.slice(0,10) };
}
function refreshFromCrm_() {
  const sheet = getSheet_(), output = [];
  for (let page = 0; ; page++) {
    const response = UrlFetchApp.fetch(SUTRA_API_URL + '/api/google-sheets/export?connection_id=' + encodeURIComponent(CONNECTION_ID) + '&page=' + page, {
      headers: { 'x-sutra-sheet-secret': SHEET_SECRET }, muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) throw new Error('SutraAPI export failed: ' + response.getContentText());
    const result = JSON.parse(response.getContentText());
    output.push.apply(output, result.rows || []);
    if (!result.has_more) break;
  }
  if (!output.length) return { ok: true, rows_written: 0 };
  const headers = Array.from(output.reduce((set,row) => { Object.keys(row).forEach(k => set.add(k)); return set; }, new Set()));
  const matrix = [headers].concat(output.map(row => headers.map(h => row[h] == null ? '' : row[h])));
  sheet.clearContents();
  sheet.getRange(1,1,matrix.length,headers.length).setValues(matrix);
  return { ok: true, rows_written: output.length };
}
function installFiveMinuteSync() {
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'scheduledSync').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('scheduledSync').timeBased().everyMinutes(5).create();
}
function scheduledSync() {
  syncSheetToCrm_();
  refreshFromCrm_();
}
function runSyncNow() {
  const inbound = syncSheetToCrm_();
  const outbound = refreshFromCrm_();
  return { inbound: inbound, outbound: outbound };
}
function getSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = SHEET_NAME ? ss.getSheetByName(SHEET_NAME) : ss.getActiveSheet();
  if (!sheet) throw new Error('Sheet not found.');
  return sheet;
}
function json_(data) {
  return ContentService.createTextOutput(JSON.stringify(data)).setMimeType(ContentService.MimeType.JSON);
}

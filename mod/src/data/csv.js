// Minimal RFC-4180 CSV reader: quoted fields, "" escapes, CRLF, BOM, and `#` comment lines.
export function parseCsv(text) {
  if (typeof text !== 'string') return [];
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = '', quoted = false, atLineStart = true, comment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (comment) { if (ch === '\n') { comment = false; atLineStart = true; } continue; }
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (atLineStart && ch === '#') { comment = true; continue; }
    atLineStart = false;
    if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\r') { /* ignore */ }
    else if (ch === '\n') { row.push(field); pushRow(rows, row); row = []; field = ''; atLineStart = true; }
    else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); pushRow(rows, row); }
  if (!rows.length) return [];
  const header = rows[0].map(h => h.trim());
  return rows.slice(1).map(cells => {
    const obj = {};
    header.forEach((key, i) => { if (key) obj[key] = (cells[i] ?? '').trim(); });
    return obj;
  });
}

function pushRow(rows, row) {
  if (row.length === 1 && row[0].trim() === '') return;  // blank line
  rows.push(row);
}

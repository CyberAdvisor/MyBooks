/**
 * csv.js
 * CSV import for book records. Format is designed from scratch (not matched
 * to any external tool's export schema). There is no CSV export: Backup is
 * the way to take a library out.
 *
 * Columns (any order and case; title is required, the rest optional):
 * title,author,status,synopsis,source,category,series,seriesNumber,rating,notes,finished
 * - "status": one of My Books' statuses; old names map (To Read becomes
 *   Next Up; Waiting and Shelved become Unread); blank or unknown becomes Unread.
 * - "source" holds a single value (e.g. "Kindle"). An old-style
 *   semicolon-separated cell keeps only its first value.
 * - "finished": the date the book was finished, YYYY-MM-DD; anything else is
 *   left blank. A Read book without one keeps Finished blank.
 * - Fields containing commas, quotes, or newlines are double-quote wrapped (RFC 4180).
 */

const inNode = typeof module !== 'undefined' && module.exports;
const csvLogic = inNode ? require('./logic.js') : window.logic;
const csvRecords = inNode ? require('./records.js') : window.records;

const CSV_COLUMNS = [
  'title', 'author', 'status', 'synopsis', 'source',
  'category', 'series', 'seriesNumber', 'rating', 'notes', 'finished',
];

/** Why a CSV file can't be imported (no title column, or no books in it). */
class CsvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CsvError';
  }
}

/**
 * Parses CSV text into rows of field strings (RFC 4180): quoted fields keep
 * their commas, doubled quotes and line breaks; lines end with \r\n, \n or
 * \r. A byte-order mark at the start (Excel adds one) is dropped. Rows with
 * nothing in them are left out.
 */
function parseCsv(text) {
  const s = String(text || '').replace(/^\ufeff/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  const endRow = () => {
    row.push(field);
    if (row.some((f) => f.trim() !== '')) rows.push(row);
    row = [];
    field = '';
  };
  for (let i = 0; i < s.length; i++) {
    const char = s[i];
    if (inQuotes) {
      if (char === '"') {
        if (s[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
      } else {
        field += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\r' || char === '\n') {
      if (char === '\r' && s[i + 1] === '\n') i++;
      endRow();
    } else {
      field += char;
    }
  }
  if (field !== '' || row.length) endRow();
  return rows;
}

/** One CSV line's fields (parseCsv for a single line). */
function parseCsvLine(line) {
  return parseCsv(line)[0] || [''];
}

const NOT_OUR_FORMAT = `This file isn’t in a format My Books can import. Its first line must name the columns, including title: ${CSV_COLUMNS.join(', ')}. A file from another app needs its columns renamed to these first. Settings › CSV format and example shows how, with an example file.`;

/**
 * Converts CSV text into book objects. The first row names the columns, in
 * any order and any case; title is required. Rows with neither a title nor
 * an author are skipped. Throws a CsvError when the file has no title
 * column or no books.
 */
function csvToBooks(csvText) {
  const rows = parseCsv(csvText);
  if (rows.length === 0) throw new CsvError('This file is empty: it has no books to import.');
  const known = new Map(CSV_COLUMNS.map((c) => [c.toLowerCase(), c]));
  const header = rows[0].map((h) => known.get(h.trim().toLowerCase()) || h.trim());
  if (!header.includes('title')) throw new CsvError(NOT_OUR_FORMAT);
  const books = [];

  for (let i = 1; i < rows.length; i++) {
    const values = rows[i];
    const record = {};
    header.forEach((col, idx) => {
      record[col] = values[idx] !== undefined ? values[idx] : '';
    });
    if (!String(record.title || '').trim() && !String(record.author || '').trim()) continue;

    books.push({
      title: record.title || '',
      author: record.author || '',
      status: csvLogic.normalizeStatus(record.status) || 'Unread',
      synopsis: csvLogic.cleanSynopsis(record.synopsis || ''),
      source: record.source ? record.source.split(';')[0].trim() : '',
      category: record.category || '',
      series: record.series || '',
      seriesNumber: record.seriesNumber ? Number(record.seriesNumber) || record.seriesNumber : null,
      rating: /^[1-5]$/.test(String(record.rating || '').trim()) ? Number(record.rating) : null,
      notes: record.notes || '',
      finished: csvRecords.isValidDate(String(record.finished || '').trim()) ? record.finished.trim() : '',
    });
  }
  if (books.length === 0) throw new CsvError('This file has column names but no books under them.');

  return books;
}

const csvExports = { CSV_COLUMNS, CsvError, parseCsv, parseCsvLine, csvToBooks };

if (typeof module !== 'undefined' && module.exports) {
  module.exports = csvExports;
} else if (typeof window !== 'undefined') {
  window.csv = csvExports;
}

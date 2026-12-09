/**
 * csv.js
 * CSV import for book records. Format is designed from scratch (not matched
 * to any external tool's export schema). There is no CSV export: Backup is
 * the way to take a library out.
 *
 * Columns (any order, all optional but title/author are expected):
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

/**
 * Parses a single CSV line into an array of field strings, honoring quoted
 * fields (including embedded commas and escaped double-quotes).
 */
function parseCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i++; // skip the escaped quote
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ',') {
      fields.push(current);
      current = '';
    } else {
      current += char;
    }
  }
  fields.push(current);
  return fields;
}

/**
 * Parses a full CSV string (header + rows) into an array of book-shaped
 * objects, following the column rules at the top of this file. Unknown or
 * missing columns are tolerated.
 */
function csvToBooks(csvText) {
  const lines = csvText.split(/\r\n|\n|\r/).filter((line) => line.trim() !== '');
  if (lines.length === 0) return [];

  const header = parseCsvLine(lines[0]).map((h) => h.trim());
  const books = [];

  for (let i = 1; i < lines.length; i++) {
    const values = parseCsvLine(lines[i]);
    const record = {};
    header.forEach((col, idx) => {
      record[col] = values[idx] !== undefined ? values[idx] : '';
    });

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

  return books;
}

const csvExports = { CSV_COLUMNS, parseCsvLine, csvToBooks };

if (typeof module !== 'undefined' && module.exports) {
  module.exports = csvExports;
} else if (typeof window !== 'undefined') {
  window.csv = csvExports;
}

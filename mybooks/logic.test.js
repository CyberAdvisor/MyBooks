/**
 * logic.test.js
 * Plain Node unit tests for the pure, DOM/fetch-free modules: logic.js,
 * records.js, epubs.js (its page clean-up needs a DOM: app.test.js), csv.js, rating.js, sync.js (with Node's Web Crypto), the service worker's rules (sw.js), and the parsing/selection functions in api.js (the
 * functions in api.js that hit the network are exercised separately, as
 * part of the user flows in app.test.js, with fetch mocked out).
 *
 * Run with: node logic.test.js
 * No dependencies required - these modules only touch plain JS objects.
 */
const assert = require('assert');
const logic = require('./js/logic.js');
const csv = require('./js/csv.js');
const rating = require('./js/rating.js');
const api = require('./js/api.js');
const records = require('./js/records.js');
const epubs = require('./js/epubs.js');
const sw = require('./sw.js');
const sync = require('./js/sync.js');

let pass = 0, fail = 0;
function test(label, fn) {
  try {
    fn();
    pass++;
    console.log('PASS -', label);
  } catch (e) {
    fail++;
    console.log('FAIL -', label);
    console.log('      ', e.message);
  }
}

// Tests of async rules run one after another, after the plain ones.
let chain = Promise.resolve();
function testAsync(label, fn) {
  chain = chain.then(() => fn()).then(() => { pass++; console.log('PASS -', label); },
    (e) => { fail++; console.log('FAIL -', label); console.log('      ', e.message); });
}

testAsync('EPUB preflight accepts the reader fixture and rejects excessive or invalid declared sizes', async () => {
  const { buildEpub } = require('../e2e/epub-fixture');
  await epubs.checkArchive(new Blob([buildEpub()]));
  await assert.rejects(epubs.checkEntriesSize([{ uncompressedSize: -1 }]), /Invalid EPUB/);
  await assert.rejects(epubs.checkEntriesSize([{ uncompressedSize: 129 * 1024 ** 2 }]), /too large/);
  await assert.rejects(epubs.checkEntriesSize(Array(9).fill({ uncompressedSize: 128 * 1024 ** 2 })), /too large/);
  await assert.rejects(epubs.checkEntriesSize(Array(20001).fill({ uncompressedSize: 1 })), /too large/);
});

test('support builds a draft with an allowlist of diagnostics and no user library data', () => {
  const support = require('./js/support');
  const info = { version: 'v2.5.0', online: true, syncStatus: 'On', token: 'secret_token', title: 'Private Book', log: 'raw error' };
  const fields = { name: 'Alex', email: 'alex@example.com', type: 'Problem', details: 'Line 1 & ? #\nLine 2 😁' };
  for (const type of ['Question', 'Problem', 'Suggestion']) {
    const url = new URL(support.prepare({ ...fields, type }, info).url);
    assert.strictEqual(url.pathname, 'cyberadvisor@icloud.com');
    assert.strictEqual(url.searchParams.get('subject'), 'My Books ' + type);
    const body = url.searchParams.get('body');
    assert.ok(body.includes('Line 1 & ? #\r\nLine 2 😁'));
    assert.match(body, /My Books v2.5.0/);
    assert.doesNotMatch(body, /secret_token|Private Book|raw error/);
  }
  assert.strictEqual(support.prepare({ ...fields, type: 'Other' }, info).field, 'Type');
  assert.strictEqual(support.prepare({ ...fields, details: 'a'.repeat(2001) }, info).field, 'Details');
  assert.ok(support.prepare({ ...fields, details: 'a'.repeat(2000) }, info).url);
});

// ---------- logic.js ----------

test('filterBooks: empty query returns everything unchanged', () => {
  const books = [{ title: 'A' }, { title: 'B' }];
  assert.deepStrictEqual(logic.filterBooks(books, ''), books);
  assert.deepStrictEqual(logic.filterBooks(books, '   '), books);
});

test('filterBooks: matches title, author, series, category, source, synopsis, or notes, case-insensitively', () => {
  const books = [
    { title: 'Dune', author: 'Frank Herbert', series: 'Arrakis Saga', category: 'Science Fiction', source: 'Kindle', synopsis: 'A desert planet epic.', notes: 'Reread often.' },
    { title: 'Emma', author: 'Jane Austen', category: 'Fiction', source: 'Library', synopsis: 'A meddling matchmaker.', notes: 'Loaned to a friend.' },
  ];
  assert.strictEqual(logic.filterBooks(books, 'dune').length, 1);
  assert.strictEqual(logic.filterBooks(books, 'AUSTEN').length, 1);
  assert.strictEqual(logic.filterBooks(books, 'fiction').length, 2); // substring match on both categories
  assert.strictEqual(logic.filterBooks(books, 'kindle').length, 1);
  assert.strictEqual(logic.filterBooks(books, 'matchmaker').length, 1);
  assert.strictEqual(logic.filterBooks(books, 'loaned').length, 1);
  assert.strictEqual(logic.filterBooks(books, 'arrakis').length, 1);
  assert.strictEqual(logic.filterBooks(books, 'nonexistent').length, 0);
});

test('filterBooks: field:value searches one field; none finds it empty; epub: and status: work; unknown fields stay text', () => {
  const books = [
    { title: 'Dune', author: 'Frank Herbert', status: 'Reading', source: 'Kindle', synopsis: 'Bought on Kobo.', epubHash: 'h1' },
    { title: 'Emma', author: 'Jane Austen', status: 'Unread', source: '', synopsis: 'Kindle edition.' },
    { title: 'Big Planet', author: 'Jack Vance', status: 'Unread', source: 'Public Library', notes: 'Vance: re: colon' },
  ];
  const titles = (q, where) => logic.filterBooks(books, q, where).map((b) => b.title);
  assert.deepStrictEqual(titles('kindle'), ['Dune', 'Emma'], 'a plain word searches every field');
  assert.deepStrictEqual(titles('source:kindle'), ['Dune'], 'source: searches only the source');
  assert.deepStrictEqual(titles('SOURCE:KINDLE'), ['Dune']);
  assert.deepStrictEqual(titles('source:none'), ['Emma']);
  assert.deepStrictEqual(titles('source:"public library"'), ['Big Planet']);
  assert.deepStrictEqual(titles('status:unread author:vance'), ['Big Planet'], 'filters combine');
  assert.deepStrictEqual(titles('vance status:unread'), ['Big Planet'], 'text and filters combine');
  assert.deepStrictEqual(titles('jane austen'), ['Emma'], 'the rest is still one phrase');
  assert.deepStrictEqual(titles('re: colon'), ['Big Planet'], 'an unknown field stays text');
  assert.deepStrictEqual(titles('epub:none'), ['Emma', 'Big Planet']);
  assert.deepStrictEqual(titles('epub:linked'), ['Dune']);
  const where = (b) => (b.title === 'Dune' ? 'here' : 'none');
  assert.deepStrictEqual(titles('epub:here', where), ['Dune']);
  assert.deepStrictEqual(titles('epub:away', where), []);
  assert.deepStrictEqual(logic.parseFindQuery('vance source:"public library" foo:bar'), { text: 'vance foo:bar', filters: [{ field: 'source', value: 'public library' }] });
});

test('groupBooksByStatus: includes every status even with zero books, sorted by rating descending then title', () => {
  const books = [
    { title: 'Zebra', status: 'Reading', rating: 3 },
    { title: 'Apple', status: 'Reading', rating: 5 },
    { title: 'Mango', status: 'Reading', rating: 3 },
    { title: 'Kiwi', status: 'Reading', rating: null },
  ];
  const grouped = logic.groupBooksByStatus(books);
  assert.deepStrictEqual(grouped.map((g) => g.status), logic.STATUS_ORDER);
  const reading = grouped.find((g) => g.status === 'Reading');
  // Apple (5) first, then Mango/Zebra tied at 3 (alphabetical), unrated Kiwi last.
  assert.deepStrictEqual(reading.books.map((b) => b.title), ['Apple', 'Mango', 'Zebra', 'Kiwi']);
  assert.strictEqual(grouped.find((g) => g.status === 'Wanted').books.length, 0);
});

test('groupBooksByStatus: Read is sorted by Finished, latest first, ties by rating then title, no date last', () => {
  const books = [
    { title: 'Undated High', status: 'Read', rating: 5, finished: '' },
    { title: 'Old', status: 'Read', rating: 5, finished: '2024-03-01' },
    { title: 'Newest', status: 'Read', rating: 1, finished: '2026-12-01' },
    { title: 'Same Day B', status: 'Read', rating: 4, finished: '2025-06-10' },
    { title: 'Same Day A', status: 'Read', rating: 4, finished: '2025-06-10' },
    { title: 'Same Day Top', status: 'Read', rating: 5, finished: '2025-06-10' },
    { title: 'Undated Low', status: 'Read', rating: null },
  ];
  const read = logic.groupBooksByStatus(books).find((g) => g.status === 'Read');
  assert.deepStrictEqual(read.books.map((b) => b.title),
    ['Newest', 'Same Day Top', 'Same Day A', 'Same Day B', 'Old', 'Undated High', 'Undated Low']);
});

test('groupBooksByStatus: an unrecognized status falls back to "Unread"', () => {
  const grouped = logic.groupBooksByStatus([{ title: 'X', status: 'Not A Real Status' }]);
  assert.strictEqual(grouped.find((g) => g.status === 'Unread').books.length, 1);
});

test('normalizeStatus: current names in any case, old names mapped, blank is Unread, anything else null', () => {
  assert.strictEqual(logic.normalizeStatus('next up'), 'Next Up');
  assert.strictEqual(logic.normalizeStatus('Reading'), 'Reading');
  assert.strictEqual(logic.normalizeStatus('To Read'), 'Next Up');
  assert.strictEqual(logic.normalizeStatus('waiting'), 'Unread');
  assert.strictEqual(logic.normalizeStatus('Shelved'), 'Unread');
  assert.strictEqual(logic.normalizeStatus(' '), 'Unread');
  assert.strictEqual(logic.normalizeStatus(undefined), 'Unread');
  assert.strictEqual(logic.normalizeStatus('Done'), null);
});

test('buildAuthorsIndex: groups by first letter, excludes blank authors, counts correctly', () => {
  const books = [
    { author: 'Isaac Asimov' }, { author: 'Isaac Asimov' },
    { author: 'Ann Leckie' }, { author: '' }, { author: '  ' },
  ];
  const groups = logic.buildAuthorsIndex(books);
  assert.deepStrictEqual(groups.map((g) => g.letter), ['A', 'I']);
  assert.deepStrictEqual(groups.find((g) => g.letter === 'A').authors, [{ name: 'Ann Leckie', count: 1 }]);
  assert.deepStrictEqual(groups.find((g) => g.letter === 'I').authors, [{ name: 'Isaac Asimov', count: 2 }]);
});

test('buildCategoriesIndex: built from the books, alphabetical, Uncategorized last and only when some book has none', () => {
  const books = [
    { title: 'B1', category: 'Science Fiction' }, { title: 'B2', category: 'Fiction' }, { title: 'B3', category: 'Fiction' },
    { title: 'B4', category: '' }, { title: 'B5' },
  ];
  const index = logic.buildCategoriesIndex(books);
  assert.deepStrictEqual(index, [
    { name: 'Fiction', count: 2 }, { name: 'Science Fiction', count: 1 }, { name: 'Uncategorized', count: 2 },
  ]);
  assert.deepStrictEqual(logic.buildCategoriesIndex([{ category: 'Fiction' }]).map((c) => c.name), ['Fiction']);
});

test('buildValueList: values the books use plus the seeds (at 0), alphabetical, blanks left out', () => {
  const books = [{ source: 'Kindle' }, { source: 'Paper' }, { source: 'Kindle' }, { source: '' }];
  assert.deepStrictEqual(logic.buildValueList(books, 'source', ['Library', 'Kindle']), [
    { name: 'Kindle', count: 2 }, { name: 'Library', count: 0 }, { name: 'Paper', count: 1 },
  ]);
});

test('canonicalValue: an existing value matching case-insensitively wins, else the trimmed input', () => {
  assert.strictEqual(logic.canonicalValue(['Kindle', 'Paper'], ' kindle '), 'Kindle');
  assert.strictEqual(logic.canonicalValue(['Kindle'], ' Print '), 'Print');
  assert.strictEqual(logic.canonicalValue(['Kindle'], null), '');
});

test('buildSeriesIndex: groups by first letter, excludes blank series, counts correctly', () => {
  const books = [
    { series: 'The Culture', author: 'Iain M. Banks' }, { series: 'The Culture', author: 'Iain M. Banks' },
    { series: 'Dune', author: 'Frank Herbert' }, { series: '' }, {},
  ];
  const groups = logic.buildSeriesIndex(books);
  assert.deepStrictEqual(groups.map((g) => g.letter), ['D', 'T']);
  assert.deepStrictEqual(groups.find((g) => g.letter === 'D').series, [{ name: 'Dune', count: 1, author: 'Frank Herbert' }]);
  assert.deepStrictEqual(groups.find((g) => g.letter === 'T').series, [{ name: 'The Culture', count: 2, author: 'Iain M. Banks' }]);
});

test('buildSeriesIndex: author is the most common author for that series; blank when none of its books have one', () => {
  const books = [
    { series: 'Mixed', author: 'Real Author' },
    { series: 'Mixed', author: 'Real Author' },
    { series: 'Mixed', author: 'Ghostwriter' },
    { series: 'No Author Set' },
  ];
  const groups = logic.buildSeriesIndex(books);
  const flat = groups.flatMap((g) => g.series);
  assert.strictEqual(flat.find((s) => s.name === 'Mixed').author, 'Real Author', 'more books credit Real Author, so that wins over Ghostwriter');
  assert.strictEqual(flat.find((s) => s.name === 'No Author Set').author, '');
});

test('booksBySeries: exact trimmed match, sorted by series number (numbered before unnumbered), then title', () => {
  const books = [
    { title: 'Children of Dune', series: 'Dune', seriesNumber: 3 },
    { title: 'Dune', series: 'Dune', seriesNumber: 1 },
    { title: 'Dune Messiah', series: 'Dune', seriesNumber: 2 },
    { title: 'A Dune Companion', series: 'Dune', seriesNumber: null },
    { title: 'Other Series Book', series: 'Foundation', seriesNumber: 1 },
  ];
  const result = logic.booksBySeries(books, 'Dune');
  assert.deepStrictEqual(result.map((b) => b.title), ['Dune', 'Dune Messiah', 'Children of Dune', 'A Dune Companion']);
});

test('booksByAuthor: exact trimmed match, sorted by title', () => {
  const books = [
    { title: 'Zebra', author: 'Ann Leckie' },
    { title: 'Apple', author: ' Ann Leckie ' },
    { title: 'Other', author: 'Someone Else' },
  ];
  const result = logic.booksByAuthor(books, 'Ann Leckie');
  assert.deepStrictEqual(result.map((b) => b.title), ['Apple', 'Zebra']);
});

test('booksByCategory: normal category is an exact match', () => {
  const books = [{ title: 'A', category: 'Fiction' }, { title: 'B', category: 'Non-Fiction' }];
  assert.deepStrictEqual(logic.booksByCategory(books, 'Fiction').map((b) => b.title), ['A']);
});

test('booksByCategory: "Uncategorized" is a virtual bucket, not a literal string match', () => {
  const books = [
    { title: 'Zebra', category: '' },
    { title: 'Apple' }, // no category key at all
    { title: 'Has one', category: 'Fiction' },
  ];
  const result = logic.booksByCategory(books, 'Uncategorized');
  assert.deepStrictEqual(result.map((b) => b.title), ['Apple', 'Zebra']);
});

test('STATUS_ORDER: Reading, Next Up, Unread, Read, Wanted', () => {
  assert.deepStrictEqual(logic.STATUS_ORDER, ['Reading', 'Next Up', 'Unread', 'Read', 'Wanted']);
});

test('cleanSynopsis: tags become line breaks or go, entities are decoded, run-together sentences get a space, a lone & stays', () => {
  assert.strictEqual(logic.cleanSynopsis('Ciphers&mdash;algorithms!&#160;You&rsquo;ll learn Vigen&egrave;re&#x2019;s cipher.<br>Next line'),
    'Ciphers—algorithms! You’ll learn Vigenère’s cipher.\nNext line');
  assert.strictEqual(logic.cleanSynopsis('<p>One.</p><p>Two</p><ul><li>a</li><li>b</li></ul>'), 'One.\n\nTwo\n\n- a\n\n- b');
  assert.strictEqual(logic.cleanSynopsis('Bitcoin.Each program works!Really. U.S. Army'), 'Bitcoin. Each program works! Really. U.S. Army');
  assert.strictEqual(logic.cleanSynopsis('Good Habits & Break Bad Ones &unknown;'), 'Good Habits & Break Bad Ones &unknown;');
  assert.strictEqual(logic.cleanSynopsis('  plain   text  '), 'plain text');
  assert.strictEqual(logic.cleanSynopsis(null), '');
});

test('csvToBooks: a synopsis with HTML comes in as plain text', () => {
  const books = csv.csvToBooks('title,author,synopsis\nT,A,"It&rsquo;s <b>bold</b>.Next"');
  assert.strictEqual(books[0].synopsis, 'It’s bold. Next');
});

test('sw: evict only the oldest linked covers above the cache limit', () => {
  const keys = Array.from({ length: 502 }, (_, index) => index);
  assert.deepStrictEqual(sw.excessCovers(keys), [0, 1]);
  assert.deepStrictEqual(sw.excessCovers(keys.slice(2)), []);
});

// ---------- csv.js ----------

test('csv: source keeps one value (a legacy semicolon cell keeps its first), numbers parse', () => {
  const [book] = csv.csvToBooks('title,author,source,seriesNumber,rating\nEmma,Jane Austen,Kindle;Personal,2,5');
  assert.strictEqual(book.source, 'Kindle');
  assert.strictEqual(book.seriesNumber, 2);
  assert.strictEqual(book.rating, 5);
});

test('csv: quoted fields keep their commas and doubled quotes', () => {
  const [book] = csv.csvToBooks('title,author\n"Thinking, Fast and Slow","Daniel ""The Nobel Laureate"" Kahneman"');
  assert.strictEqual(book.title, 'Thinking, Fast and Slow');
  assert.strictEqual(book.author, 'Daniel "The Nobel Laureate" Kahneman');
});

test('csv: a quoted value keeps its line breaks; Excel\'s byte-order mark and column names in any case are read', () => {
  const books = csv.csvToBooks('\ufeffTitle,AUTHOR,Notes,SeriesNumber\r\nEmma,Jane Austen,"Line one\r\nline two",2\r\n\r\nDune,Frank Herbert,,');
  assert.deepStrictEqual(books.map((b) => [b.title, b.author, b.notes, b.seriesNumber]), [['Emma', 'Jane Austen', 'Line one\r\nline two', 2], ['Dune', 'Frank Herbert', '', null]]);
});

test('csv: a file without a title column, or without books, is refused with what to do; empty rows are skipped', () => {
  assert.throws(() => csv.csvToBooks('Book Name,Writer\nEmma,Jane Austen'), (e) => e instanceof csv.CsvError && /isn’t in a format My Books can import.*CSV format and example/.test(e.message));
  assert.throws(() => csv.csvToBooks(''), /empty/);
  assert.throws(() => csv.csvToBooks('title,author\n,\n'), /no books/);
  assert.strictEqual(csv.csvToBooks('title,author\nEmma,Jane Austen\n,\n').length, 1);
});

test('csv: missing optional columns default sensibly (blank status is Unread)', () => {
  const [book] = csv.csvToBooks('title,author\nEmma,Jane Austen');
  assert.strictEqual(book.status, 'Unread');
  assert.strictEqual(book.source, '');
  assert.strictEqual(book.seriesNumber, null);
  assert.strictEqual(book.rating, null);
  assert.strictEqual(book.finished, '');
});

test('csv: old status names map, a finished column is read, a bad date or rating is left blank', () => {
  const books = csv.csvToBooks('title,status,finished,rating\nA,To Read,,\nB,Waiting,,\nC,Shelved,,\nD,Read,2026-11-30,4\nE,Read,2026-02-31,9\nF,Done,,');
  assert.deepStrictEqual(books.map((b) => b.status), ['Next Up', 'Unread', 'Unread', 'Read', 'Read', 'Unread']);
  assert.strictEqual(books[3].finished, '2026-11-30');
  assert.strictEqual(books[4].finished, '', 'Feb 31 is not a date');
  assert.strictEqual(books[4].rating, null, '9 is not 1 to 5');
});

// ---------- records.js ----------

const NOW = '2026-12-07T18:00:00.000Z';
const v2Book = (over) => Object.assign({
  uid: 'u1', title: 'Dune', author: 'Frank Herbert', status: 'Read', synopsis: '', source: 'Kindle', category: '',
  series: '', seriesNumber: null, rating: null, notes: '', coverUrl: '', finished: '', modifiedAt: '2026-12-01T00:00:00.000Z',
}, over);
const v2File = (books, deleted) => JSON.stringify({ format: 'mybooks-backup', version: 2, exportedAt: NOW, books, deleted: deleted || [] });
let uidCounter = 0;
const makeUid = () => `new-${++uidCounter}`;

test('records: migrateV1Record maps the status, cuts an array source, adds uid, change time and Finished', () => {
  const out = records.migrateV1Record({ id: 3, title: 'T', status: 'To Read', source: ['Kobo', 'Paper'], rating: 4 }, NOW, 'uid-1');
  assert.deepStrictEqual(out, { id: 3, title: 'T', status: 'Next Up', source: 'Kobo', rating: 4, uid: 'uid-1', modifiedAt: NOW, finished: '' });
  assert.strictEqual(records.migrateV1Record({ status: 'Shelved' }, NOW, 'x').status, 'Unread');
  assert.strictEqual(records.migrateV1Record({ status: 'Waiting' }, NOW, 'x').status, 'Unread');
  assert.strictEqual(records.migrateV1Record({ status: 'Wanted' }, NOW, 'x').status, 'Wanted');
});

test('records: applyChanges sets Finished to today when Status becomes Read, keeps it when Status leaves Read', () => {
  const book = { id: 1, uid: 'u', status: 'Reading', finished: '', modifiedAt: 'old' };
  const read = records.applyChanges(book, { status: 'Read' }, NOW, '2026-12-07');
  assert.strictEqual(read.finished, '2026-12-07');
  assert.strictEqual(read.modifiedAt, NOW);
  assert.strictEqual(records.applyChanges(read, { status: 'Reading' }, NOW, '2026-12-08').finished, '2026-12-07');
  assert.strictEqual(records.applyChanges(book, { status: 'Read', finished: '2026-11-30' }, NOW, '2026-12-07').finished, '2026-11-30');
  assert.strictEqual(records.applyChanges(read, { status: 'Read', notes: 'x' }, NOW, '2026-12-09').finished, '2026-12-07', 'already Read: unchanged');
});

test('records: buildBackup holds live books (no device id) and deletions, marked with format and version', () => {
  const backup = records.buildBackup([
    Object.assign({ id: 7 }, v2Book()),
    { id: 8, uid: 'gone', deleted: true, deletedAt: NOW, modifiedAt: NOW },
  ], NOW);
  assert.strictEqual(backup.format, 'mybooks-backup');
  assert.strictEqual(backup.version, 3);
  assert.strictEqual(backup.books.length, 1);
  assert.strictEqual(backup.books[0].id, undefined);
  assert.strictEqual(backup.books[0].uid, 'u1');
  assert.deepStrictEqual(backup.deleted, [{ uid: 'gone', deletedAt: NOW, modifiedAt: NOW }]);
  assert.strictEqual(records.backupFileName(new Date(2026, 11, 7)), 'mybooks-backup-2026-12-07.json');
});

test('records: parseBackup reads a version-2 file and a version-1 bare array (old statuses mapped)', () => {
  const v2 = records.parseBackup(v2File([v2Book()]));
  assert.strictEqual(v2.version, 2);
  assert.strictEqual(v2.books[0].modifiedAt, Date.parse('2026-12-01T00:00:00.000Z'));
  const v1 = records.parseBackup(JSON.stringify([{ id: 1, title: 'Dune', author: 'Frank Herbert', status: 'To Read', source: ['Kobo'], rating: '4' }]));
  assert.strictEqual(v1.version, 1);
  assert.deepStrictEqual([v1.books[0].status, v1.books[0].source, v1.books[0].rating, v1.books[0].modifiedAt], ['Next Up', 'Kobo', 4, 0]);
});

test('records: parseBackup refuses a bad field, naming the book and the field', () => {
  const refused = (text, pattern) => assert.throws(() => records.parseBackup(text), (e) => e instanceof records.BackupError && pattern.test(e.message));
  refused(v2File([v2Book(), v2Book({ uid: 'u2', status: 'Done' })]), /^Book 2, “Dune”: Status “Done” isn't one of My Books' statuses\.$/);
  refused(v2File([v2Book({ rating: 7 })]), /Rating/);
  refused(v2File([v2Book({ coverUrl: 'javascript:alert(1)' })]), /Cover/);
  refused(v2File([v2Book({ finished: '2026-02-30' })]), /Finished/);
  refused(v2File([v2Book({ uid: '' })]), /id is missing/);
  refused(v2File([v2Book(), v2Book()]), /used twice/);
  refused(v2File([v2Book({ modifiedAt: 'soon' })]), /change time/);
  refused(JSON.stringify({ format: 'mybooks-backup', version: 4, books: [] }), /newer version/);
  refused('not json', /isn't a My Books backup/);
  refused(JSON.stringify({ hello: 1 }), /isn't a My Books backup/);
  refused(JSON.stringify([{ title: 'X', status: 'Done' }]), /Status “Done”/);
});

test('records: mergeBackup adds, updates (newer wins), leaves unchanged, and counts each', () => {
  const local = [
    Object.assign({ id: 1 }, v2Book({ uid: 'a', title: 'Same', modifiedAt: '2026-12-01T00:00:00.000Z' })),
    Object.assign({ id: 2 }, v2Book({ uid: 'b', title: 'Older here', notes: 'old', modifiedAt: '2026-11-01T00:00:00.000Z' })),
    Object.assign({ id: 3 }, v2Book({ uid: 'c', title: 'Newer here', notes: 'new', modifiedAt: '2026-12-05T00:00:00.000Z' })),
  ];
  const parsed = records.parseBackup(v2File([
    v2Book({ uid: 'a', title: 'Same', modifiedAt: '2026-12-03T00:00:00.000Z' }),
    v2Book({ uid: 'b', title: 'Older here', notes: 'from file', modifiedAt: '2026-12-02T00:00:00.000Z' }),
    v2Book({ uid: 'c', title: 'Newer here', notes: 'stale', modifiedAt: '2026-12-02T00:00:00.000Z' }),
    v2Book({ uid: 'd', title: 'Only in file' }),
  ]));
  const { puts, counts } = records.mergeBackup(local, parsed, NOW, makeUid);
  assert.deepStrictEqual(counts, { added: 1, updated: 1, removed: 0, unchanged: 2 });
  const updated = puts.find((r) => r.uid === 'b');
  assert.strictEqual(updated.id, 2, 'keeps the device id');
  assert.strictEqual(updated.notes, 'from file');
  assert.ok(puts.find((r) => r.uid === 'd' && r.id === undefined), 'a new book gets a new id from the database');
});

test('records: mergeBackup: a deletion beats an edit, either way round', () => {
  const local = [
    Object.assign({ id: 1 }, v2Book({ uid: 'kept-here', modifiedAt: '2026-12-06T00:00:00.000Z' })),
    { id: 2, uid: 'deleted-here', deleted: true, deletedAt: '2026-11-01T00:00:00.000Z', modifiedAt: '2026-11-01T00:00:00.000Z' },
  ];
  const parsed = records.parseBackup(v2File(
    [v2Book({ uid: 'deleted-here', title: 'Edited later elsewhere', modifiedAt: '2026-12-06T00:00:00.000Z' })],
    [{ uid: 'kept-here', deletedAt: '2026-12-01T00:00:00.000Z', modifiedAt: '2026-12-01T00:00:00.000Z' }],
  ));
  const { puts, counts } = records.mergeBackup(local, parsed, NOW, makeUid);
  assert.deepStrictEqual(counts, { added: 0, updated: 0, removed: 1, unchanged: 1 });
  assert.deepStrictEqual(puts, [{ id: 1, uid: 'kept-here', deleted: true, deletedAt: '2026-12-01T00:00:00.000Z', modifiedAt: '2026-12-01T00:00:00.000Z' }]);
});

test('records: mergeBackup: a future time counts as now; a version-1 book matches by title+author and never overwrites', () => {
  const local = [Object.assign({ id: 1 }, v2Book({ uid: 'a', notes: 'mine', modifiedAt: '2026-12-01T00:00:00.000Z' }))];
  const future = records.mergeBackup(local, records.parseBackup(v2File([v2Book({ uid: 'a', notes: 'future', modifiedAt: '2099-01-01T00:00:00.000Z' })])), NOW, makeUid);
  assert.strictEqual(future.puts[0].modifiedAt, NOW);
  const v1 = records.mergeBackup(local, records.parseBackup(JSON.stringify([
    { title: ' dune ', author: 'FRANK HERBERT', status: 'To Read', notes: 'from v1' },
    { title: 'Emma', author: 'Jane Austen', status: 'Shelved' },
  ])), NOW, makeUid);
  assert.deepStrictEqual(v1.counts, { added: 1, updated: 0, removed: 0, unchanged: 1 });
  assert.strictEqual(v1.puts[0].title, 'Emma');
  assert.strictEqual(v1.puts[0].status, 'Unread');
});

test('records: mergeBackup matches a book with another uid by title+author, so copies from two devices do not double up', () => {
  const local = [Object.assign({ id: 1 }, v2Book({ uid: 'phone', modifiedAt: '2026-12-01T00:00:00.000Z' }))];
  const parsed = records.parseBackup(v2File([v2Book({ uid: 'mac', rating: 5, modifiedAt: '2026-12-02T00:00:00.000Z' })]));
  const { puts, counts } = records.mergeBackup(local, parsed, NOW, makeUid);
  assert.deepStrictEqual(counts, { added: 0, updated: 1, removed: 0, unchanged: 0 });
  assert.deepStrictEqual([puts[0].id, puts[0].uid, puts[0].rating], [1, 'mac', 5]);
});

test('records: mergeBackup: the same book under two uids settles on the smaller one, whichever side is newer', () => {
  const local = [Object.assign({ id: 1 }, v2Book({ uid: 'b-phone', notes: 'newer here', modifiedAt: '2026-12-05T00:00:00.000Z' }))];
  const older = records.mergeBackup(local, records.parseBackup(v2File([v2Book({ uid: 'a-mac', modifiedAt: '2026-12-01T00:00:00.000Z' })])), NOW, makeUid);
  assert.deepStrictEqual(older.counts, { added: 0, updated: 0, removed: 0, unchanged: 1 });
  assert.deepStrictEqual([older.puts[0].id, older.puts[0].uid, older.puts[0].notes], [1, 'a-mac', 'newer here'], 'the content stays, the uid becomes the smaller');
  const keep = records.mergeBackup([Object.assign({ id: 1 }, v2Book({ uid: 'a-mac' }))], records.parseBackup(v2File([v2Book({ uid: 'b-phone' })])), NOW, makeUid);
  assert.deepStrictEqual(keep.puts, [], 'already the smaller uid: nothing to store');
});

test('records: mergeBackup: two changes at the same time settle on the same one on both sides', () => {
  const t = '2026-12-04T00:00:00.000Z';
  const a = v2Book({ uid: 'x', notes: 'from A', modifiedAt: t });
  const b = v2Book({ uid: 'x', notes: 'from B', modifiedAt: t });
  const onA = records.mergeBackup([Object.assign({ id: 1 }, a)], records.parseBackup(v2File([b])), NOW, makeUid);
  const onB = records.mergeBackup([Object.assign({ id: 1 }, b)], records.parseBackup(v2File([a])), NOW, makeUid);
  const notesA = onA.puts.length ? onA.puts[0].notes : a.notes;
  const notesB = onB.puts.length ? onB.puts[0].notes : b.notes;
  assert.strictEqual(notesA, notesB);
});

test('records: mergeBackup: the same content keeps the later change time; a book deleted on both sides keeps the later deletion', () => {
  const local = [
    Object.assign({ id: 1 }, v2Book({ uid: 's', modifiedAt: '2026-12-01T00:00:00.000Z' })),
    { id: 2, uid: 'gone', deleted: true, deletedAt: '2026-12-01T00:00:00.000Z', modifiedAt: '2026-12-01T00:00:00.000Z' },
  ];
  const parsed = records.parseBackup(v2File([v2Book({ uid: 's', modifiedAt: '2026-12-03T00:00:00.000Z' })],
    [{ uid: 'gone', deletedAt: '2026-12-02T00:00:00.000Z', modifiedAt: '2026-12-02T00:00:00.000Z' }]));
  const { puts, counts } = records.mergeBackup(local, parsed, NOW, makeUid);
  assert.deepStrictEqual(counts, { added: 0, updated: 0, removed: 0, unchanged: 1 });
  assert.strictEqual(puts.find((r) => r.uid === 's').modifiedAt, '2026-12-03T00:00:00.000Z');
  assert.deepStrictEqual(puts.find((r) => r.uid === 'gone'), { id: 2, uid: 'gone', deleted: true, deletedAt: '2026-12-02T00:00:00.000Z', modifiedAt: '2026-12-02T00:00:00.000Z' });
});

// Field-by-field merge (v1.10.16): each field keeps its own change time.
const F1 = '2026-12-01T00:00:00.000Z';
const F2 = '2026-12-02T00:00:00.000Z';
const F3 = '2026-12-03T00:00:00.000Z';
const allAt = (t) => Object.fromEntries(records.FIELD_GROUPS.map((g) => [g, t]));
const v3File = (books, deleted) => JSON.stringify({ format: 'mybooks-backup', version: 3, exportedAt: NOW, books, deleted: deleted || [] });

test('records: field times: a new book stamps every field; an edit stamps only what changed (Finished too on Mark Read)', () => {
  const added = records.stampNewBook(v2Book({ status: 'Reading' }), F1, 'u');
  assert.deepStrictEqual(added.fieldTimes, allAt(F1));
  const read = records.applyChanges(added, { status: 'Read', notes: '' }, F2, '2026-12-02');
  assert.deepStrictEqual([read.fieldTimes.status, read.fieldTimes.finished, read.fieldTimes.notes, read.fieldTimes.title], [F2, F2, F1, F1]);
  assert.strictEqual(read.modifiedAt, F2, 'the latest field time');
  const linked = records.applyChanges(read, { epubName: 'a.epub', epubSize: 9, epubHash: 'f'.repeat(64) }, F3, '2026-12-03');
  assert.deepStrictEqual([linked.fieldTimes.epub, linked.fieldTimes.status], [F3, F2]);
  const same = records.applyChanges(linked, { notes: '' }, '2026-12-09T00:00:00.000Z', '2026-12-09');
  assert.strictEqual(same.modifiedAt, F3, 'nothing changed: no new time');
  const old = { id: 1, uid: 'o', title: 'Old', status: 'Unread', modifiedAt: F1 };
  assert.deepStrictEqual(records.fieldTimesOf(old), allAt(F1), 'stored before field times: every field at its change time');
});

test('records: mergeBackup takes each field from the side that changed it last, so edits to different fields both survive', () => {
  const base = records.stampNewBook(v2Book({ uid: 'd', status: 'Unread' }), F1, 'd');
  const phone = Object.assign({ id: 1 }, records.applyChanges(base, { status: 'Next Up' }, F2, '2026-12-02'));
  const mac = records.applyChanges(base, { epubName: 'dune.epub', epubSize: 9, epubHash: 'f'.repeat(64) }, F3, '2026-12-03');
  const onPhone = records.mergeBackup([phone], records.parseBackup(v3File([mac])), NOW, makeUid);
  assert.deepStrictEqual(onPhone.counts, { added: 0, updated: 1, removed: 0, unchanged: 0 });
  const p = onPhone.puts[0];
  assert.deepStrictEqual([p.status, p.epubName, p.fieldTimes.status, p.fieldTimes.epub, p.modifiedAt], ['Next Up', 'dune.epub', F2, F3, F3]);
  const onMac = records.mergeBackup([Object.assign({ id: 5 }, mac)], records.parseBackup(v3File([phone])), NOW, makeUid);
  const m = onMac.puts[0];
  assert.deepStrictEqual([records.contentOf(m), m.fieldTimes, m.modifiedAt], [records.contentOf(p), p.fieldTimes, p.modifiedAt], 'both devices end the same');
  // The same field: the later change wins.
  const later = records.applyChanges(base, { status: 'Read' }, F3, '2026-12-03');
  assert.strictEqual(records.mergeBackup([phone], records.parseBackup(v3File([later])), NOW, makeUid).puts[0].status, 'Read');
  assert.strictEqual(records.mergeBackup([Object.assign({ id: 2 }, later)], records.parseBackup(v3File([phone])), NOW, makeUid).puts.length, 0);
});

test('records: mergeBackup: a file without field times counts each field at its change time; a v1.6 book never wins a field', () => {
  const local = Object.assign({ id: 1 }, records.applyChanges(records.stampNewBook(v2Book({ uid: 'd', notes: '' }), F1, 'd'), { notes: 'mine' }, F3, '2026-12-03'));
  const fromV2 = records.mergeBackup([local], records.parseBackup(v2File([v2Book({ uid: 'd', status: 'Wanted', notes: 'theirs', modifiedAt: F2 })])), NOW, makeUid);
  assert.deepStrictEqual([fromV2.puts[0].status, fromV2.puts[0].notes], ['Wanted', 'mine'], 'a version-2 book: every field at F2');
  const fromV1 = records.mergeBackup([local], records.parseBackup(JSON.stringify([{ title: 'Dune', author: 'Frank Herbert', status: 'Wanted', notes: 'old' }])), NOW, makeUid);
  assert.strictEqual(fromV1.puts.length, 0);
});

test('records: a version-3 backup carries field times and is checked; a bad one names the book', () => {
  const book = records.stampNewBook(v2Book({ uid: 'z' }), F1, 'z');
  const backup = records.buildBackup([Object.assign({ id: 1 }, book), { id: 2, uid: 'old', title: 'Old', status: 'Unread', modifiedAt: F2 }], NOW);
  assert.deepStrictEqual(backup.books[0].fieldTimes, allAt(F1));
  assert.deepStrictEqual(backup.books[1].fieldTimes, allAt(F2));
  const parsed = records.parseBackup(JSON.stringify(backup));
  assert.strictEqual(parsed.books[0].fieldTimes.status, Date.parse(F1));
  const refused = (text, pattern) => assert.throws(() => records.parseBackup(text), (e) => e instanceof records.BackupError && pattern.test(e.message));
  refused(v3File([Object.assign(v2Book(), { fieldTimes: Object.assign(allAt(F1), { status: 'soon' }) })]), /^Book 1, “Dune”: its change time for status “soon” isn't a date and time\.$/);
  refused(v3File([Object.assign(v2Book(), { fieldTimes: Object.assign(allAt(F1), { colour: F1 }) })]), /Book 1, “Dune”: .*colour/);
  refused(v3File([Object.assign(v2Book(), { fieldTimes: 'x' })]), /Book 1, “Dune”: its change times are missing/);
});

// ---------- sync.js ----------

const syncLibrary = [
  Object.assign({ id: 1 }, v2Book({ uid: 'u1', title: 'Dune', author: 'Frank Herbert', rating: 5 })),
  { id: 2, uid: 'u2', deleted: true, deletedAt: '2026-12-02T00:00:00.000Z', modifiedAt: '2026-12-02T00:00:00.000Z' },
];

testAsync('sync: the file round trip: encrypted with the passphrase\'s key, opened and checked; the library key matches', async () => {
  const salt = sync.newSalt();
  const key = await sync.deriveKey('correct horse battery', salt);
  const content = sync.buildContent(syncLibrary, NOW);
  const text = await sync.seal(content, key, salt);
  const env = JSON.parse(text);
  assert.deepStrictEqual([env.format, env.v, env.kdf.iterations], ['mybooks-sync', 1, 600000]);
  assert.ok(!text.includes('Dune'), 'nothing readable in the gist');
  assert.deepStrictEqual(Array.from(sync.readEnvelope(text).salt), Array.from(salt));
  const opened = await sync.openFile(text, key);
  assert.strictEqual(opened.parsed.books[0].title, 'Dune');
  assert.strictEqual(opened.parsed.deleted[0].uid, 'u2');
  assert.strictEqual(opened.key, sync.libraryKey(content.books, content.deleted));
  assert.notStrictEqual(JSON.parse(await sync.seal(content, key, salt)).iv, env.iv, 'a fresh IV for every write');
});

testAsync('sync: a wrong passphrase or a changed file doesn\'t open; a newer file is refused; a bad field names the book', async () => {
  const salt = sync.newSalt();
  const key = await sync.deriveKey('correct horse battery', salt);
  const text = await sync.seal(sync.buildContent(syncLibrary, NOW), key, salt);
  const kind = async (p) => { try { await p; return 'opened'; } catch (e) { return e.kind; } };
  assert.strictEqual(await kind(sync.openFile(text, await sync.deriveKey('wrong passphrase', salt))), 'locked');
  const env = JSON.parse(text);
  const data = sync.fromBase64(env.data); data[5] ^= 1;
  assert.strictEqual(await kind(sync.openFile(JSON.stringify(Object.assign({}, env, { data: sync.toBase64(data) })), key)), 'locked');
  assert.strictEqual(await kind(sync.openFile(JSON.stringify(Object.assign({}, env, { v: 2 })), key)), 'newer');
  assert.strictEqual(await kind(sync.openFile('{"hello":1}', key)), 'bad');
  assert.throws(() => sync.parseContent({ version: 4, books: [], deleted: [], positions: [] }), (e) => e.kind === 'newer');
  assert.throws(() => sync.parseContent({ version: 1, books: [v2Book({ uid: 'q', title: 'Dune', rating: 7 })], deleted: [] }),
    (e) => e.kind === 'bad' && /Book 1, “Dune”: Rating “7”/.test(e.message));
});

test('sync: libraryKey ignores order and sees any change', () => {
  const c = sync.buildContent(syncLibrary, NOW);
  assert.strictEqual(sync.libraryKey(c.books, c.deleted), sync.libraryKey(c.books.slice().reverse(), c.deleted.slice().reverse()));
  const edited = c.books.map((b) => Object.assign({}, b, { notes: 'x' }));
  assert.notStrictEqual(sync.libraryKey(c.books, c.deleted), sync.libraryKey(edited, c.deleted));
});

// Reading positions (Milestone 3, piece 2).
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);
const linked = (hash) => ({ epubName: 'book.epub', epubSize: 1000, epubHash: hash });
const positionLibrary = [
  Object.assign({ id: 1 }, v2Book(Object.assign({ uid: 'u1', title: 'Dune' }, linked(HASH_A)))),
  { id: 2, uid: 'u2', deleted: true, deletedAt: '2026-12-02T00:00:00.000Z', modifiedAt: '2026-12-02T00:00:00.000Z' },
  Object.assign({ id: 3 }, v2Book(Object.assign({ uid: 'u3', title: 'Emma', author: 'Jane Austen' }, linked(HASH_A)))),
  Object.assign({ id: 4 }, v2Book(Object.assign({ uid: 'u4', title: 'Hyperion', author: 'Dan Simmons' }, linked(HASH_B)))),
];
const T1 = '2026-12-06T10:00:00.000Z';
const T2 = '2026-12-06T11:00:00.000Z';
const position = (over) => Object.assign({ uid: 'u1', hash: HASH_A, cfi: 'epubcfi(/6/8!/4/2)', fraction: 0.5, chapter: 'Ch 4', at: T2 }, over);

testAsync('sync: reading positions travel in the file (version 2); a version 1 file has none; a bad position names the book', async () => {
  const copies = [
    { bookId: 1, hash: HASH_A, hasFile: true, cfi: 'epubcfi(/6/4!/4/2)', fraction: 0.42, chapter: 'Ch 3', positionAt: T1 },
    { bookId: 2, hash: HASH_A, hasFile: true, cfi: 'epubcfi(/6/4)', fraction: 0.1, chapter: '', positionAt: T1 }, // its book is deleted
    { bookId: 3, hash: HASH_A, hasFile: true, cfi: '', fraction: null, chapter: '', positionAt: '' }, // never read here
    { bookId: 4, hash: HASH_A, hasFile: true, cfi: 'epubcfi(/6/2)', fraction: 0.2, chapter: '', positionAt: T1 }, // another file than the book's
  ];
  const content = sync.buildContent(positionLibrary, NOW, copies);
  assert.strictEqual(content.version, 3);
  assert.deepStrictEqual(content.positions, [{ uid: 'u1', hash: HASH_A, cfi: 'epubcfi(/6/4!/4/2)', fraction: 0.42, chapter: 'Ch 3', at: T1 }]);
  const salt = sync.newSalt();
  const key = await sync.deriveKey('correct horse battery', salt);
  const opened = await sync.openFile(await sync.seal(content, key, salt), key);
  assert.deepStrictEqual(opened.parsed.positions, content.positions);
  assert.strictEqual(opened.key, sync.libraryKey(content.books, content.deleted, content.positions));
  assert.notStrictEqual(opened.key, sync.libraryKey(content.books, content.deleted, [position()]), 'a moved position changes the key');

  assert.deepStrictEqual(sync.parseContent({ version: 1, books: content.books, deleted: [] }).parsed.positions, []);
  const refused = (positions) => {
    try { sync.parseContent({ version: 2, books: content.books, deleted: [], positions }); } catch (e) { return e.kind === 'bad' ? e.message : e.kind; }
    return 'opened';
  };
  assert.match(refused(undefined), /reading positions are missing/);
  assert.match(refused([position({ cfi: 'javascript:alert(1)' })]), /reading position of “Dune”: its place in the book isn't valid/);
  assert.match(refused([position({ fraction: 1.5 })]), /“Dune”: its progress/);
  assert.match(refused([position({ hash: 'nope' })]), /“Dune”: its EPUB fingerprint/);
  assert.match(refused([position({ at: 'yesterday' })]), /“Dune”: its time/);
  assert.match(refused([position({ chapter: 7 })]), /“Dune”: its chapter/);
  assert.match(refused([position({ uid: 'gone' })]), /Reading position 1: its book isn't in the file/);
  assert.match(refused([position(), position()]), /“Dune”: its book has two/);
  assert.strictEqual(refused([position()]), 'opened');
});

test('sync: mergePositions: the further place wins (the later one at the end of the book), only for the same file; a book without a copy gets one without its file', () => {
  const copies = [
    { bookId: 1, hash: HASH_A, hasFile: true, cfi: 'epubcfi(/6/4!/4/2)', fraction: 0.42, chapter: 'Ch 3', positionAt: T1 },
    { bookId: 4, hash: HASH_A, hasFile: true, cfi: '', fraction: null, chapter: '', positionAt: '' },
  ];
  const merge = (positions) => sync.mergePositions(copies, positionLibrary, positions, NOW);
  assert.deepStrictEqual(merge([position()]), [{
    bookId: 1, name: 'book.epub', size: 1000, hash: HASH_A, cfi: 'epubcfi(/6/8!/4/2)', fraction: 0.5, chapter: 'Ch 4', positionAt: T2,
  }], 'further and later: taken');
  assert.strictEqual(merge([position({ at: '2026-12-06T09:00:00.000Z' })]).length, 1, 'further but earlier: taken');
  assert.deepStrictEqual(merge([position({ fraction: 0.3 })]), [], 'behind, though later (a page turned before sync arrived): kept');
  assert.strictEqual(merge([position({ fraction: 0.42, at: T1, cfi: 'epubcfi(/6/9)' })]).length, 1, 'same progress and time: the larger place wins on every device');
  assert.deepStrictEqual(merge([position({ fraction: 0.42, at: T1, cfi: 'epubcfi(/6/2)' })]), [], 'same progress and time, smaller place: kept');
  assert.strictEqual(merge([position({ fraction: 0.42 })]).length, 1, 'same progress: the later one');
  assert.strictEqual(merge([position({ fraction: null })]).length, 1, 'no progress: the later one');
  assert.strictEqual(merge([position({ at: '2030-01-01T00:00:00.000Z' })])[0].positionAt, NOW, 'a future time counts as now');
  assert.deepStrictEqual(merge([position({ uid: 'u3' })]), [{
    bookId: 3, name: 'book.epub', size: 1000, hash: HASH_A, cfi: 'epubcfi(/6/8!/4/2)', fraction: 0.5, chapter: 'Ch 4', positionAt: T2,
  }], 'no copy here: a record without the file');
  assert.deepStrictEqual(merge([position({ uid: 'u4', hash: HASH_B })]), [], 'the copy here is another file');
  assert.deepStrictEqual(merge([position({ uid: 'u3', hash: HASH_B })]), [], 'the book links another file');
  assert.deepStrictEqual(merge([position({ uid: 'u2' })]), [], 'a deleted book');
  assert.ok(epubs.positionWins({ cfi: 'epubcfi(/2)', positionAt: T1 }, null));
  assert.ok(!epubs.positionWins({ cfi: '', positionAt: T2 }, { cfi: 'epubcfi(/2)', positionAt: T1 }), 'no place never wins');
  const end = { cfi: 'epubcfi(/6/90)', fraction: 0.995, positionAt: T1 };
  assert.ok(epubs.positionWins({ cfi: 'epubcfi(/6/4)', fraction: 0.02, positionAt: T2 }, end), 'starting over after the end: the later place wins');
  assert.ok(!epubs.positionWins({ cfi: 'epubcfi(/6/4)', fraction: 0.02, positionAt: T1 }, Object.assign({}, end, { positionAt: T2 })), 'the end, read later, stays');
  assert.ok(epubs.positionWins(Object.assign({}, end, { positionAt: T2 }), { cfi: 'epubcfi(/6/4)', fraction: 0.5, positionAt: T1 }), 'reaching the end later wins');
});

test('sync: cleanToken takes the token out of whatever was pasted', () => {
  assert.strictEqual(sync.cleanToken('- ghp_AbC123xyz'), 'ghp_AbC123xyz', 'a list dash from Notes');
  assert.strictEqual(sync.cleanToken('  ghp_AbC123xyz\n'), 'ghp_AbC123xyz');
  assert.strictEqual(sync.cleanToken('token: github_pat_11AB_cd34'), 'github_pat_11AB_cd34');
  assert.strictEqual(sync.cleanToken(' not a token '), 'not a token');
});

test('sync: passphrase rules, rate-limit waits, and the sync line for each state', () => {
  assert.match(sync.passphraseProblem('short', 'short'), /at least 8/);
  assert.match(sync.passphraseProblem('long enough', 'long enougH'), /don’t match/);
  assert.strictEqual(sync.passphraseProblem('long enough', 'long enough'), '');
  const h = (o) => new Headers(o);
  const now = Date.parse(NOW);
  assert.ok(sync.isRateLimited(429, h({})));
  assert.ok(sync.isRateLimited(403, h({ 'x-ratelimit-remaining': '0' })));
  assert.ok(!sync.isRateLimited(403, h({ 'x-ratelimit-remaining': '12' })), 'a plain 403 is a refusal, not a wait');
  assert.strictEqual(sync.retryAt(h({ 'retry-after': '30' }), now), now + 30000);
  assert.strictEqual(sync.retryAt(h({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 600) }), now), now + 600000);
  assert.strictEqual(sync.retryAt(h({}), now), now + 60000);
  const line = (s) => sync.statusLine(Object.assign({ on: true, online: true, pausedUntil: 0 }, s), now);
  assert.deepStrictEqual(sync.statusLine({ on: false }, now), { text: 'Sync off', tone: '', tap: 'setup', word: 'Off' });
  assert.match(line({ lastSynced: NOW }).text, /^Synced /);
  assert.strictEqual(line({ syncing: true }).text, 'Syncing…');
  assert.strictEqual(line({ online: false }).text, 'Offline · will sync');
  assert.deepStrictEqual([line({ lastSynced: NOW, pending: true }).text, line({ lastSynced: NOW, pending: true }).tap], ['Not synced yet', 'sync'], 'changes waiting: never Synced');
  assert.strictEqual(line({ lastSynced: NOW, pending: true, online: false }).text, 'Offline · will sync');
  assert.match(line({ pausedUntil: now + 60000 }).text, /^Paused until /);
  assert.deepStrictEqual([line({ problem: {} }).text, line({ problem: {} }).tone, line({ problem: {} }).tap], ['Sync stopped', 'error', 'open']);
});

test('sync: GitHub\'s short-term limit is a wait, not a refused token; a fault of GitHub\'s own retries; the notes say what to do', () => {
  const h = (o) => new Headers(o);
  assert.ok(sync.isRateLimited(403, h({}), 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.'));
  assert.ok(!sync.isRateLimited(403, h({}), 'Resource not accessible by personal access token'), 'a real refusal stays one');
  const now = Date.parse(NOW);
  const line = (s) => sync.statusLine(Object.assign({ on: true, online: true, pausedUntil: 0, lastSynced: NOW }, s), now);
  assert.deepStrictEqual(line({ retrying: true }), { text: 'GitHub error · will retry', tone: '', tap: 'open', word: 'Will retry' });
  assert.strictEqual(line({ retrying: true, problem: {} }).text, 'Sync stopped', 'a stop outranks a retry');
  const note = (kind, message) => sync.problemNote(new sync.SyncError(kind, message || 'Why.'));
  assert.match(note('missing'), /Turn Off Sync, then Set Up Sync again with the same token/);
  assert.match(note('locked'), /passphrase your other devices use/);
  assert.match(note('auth'), /Replace Token…/);
  assert.match(note('newer'), /Restart .*or close My Books completely/);
  assert.match(note('server', 'GitHub returned an error (HTTP 502).'), /tries again every minute/);
  assert.strictEqual(sync.problemNote(null), '');
});

test('sync: a failure on this device is never blamed on GitHub; a full device says so; a file over 10 MB is refused before it is sent', () => {
  const full = sync.deviceError(Object.assign(new Error('The quota has been exceeded.'), { name: 'QuotaExceededError' }));
  assert.strictEqual(full.kind, 'space');
  assert.match(full.message, /out of space.*On this device/);
  const other = sync.deviceError(new TypeError('Cannot read properties of undefined'));
  assert.strictEqual(other.kind, 'device');
  assert.ok(!/GitHub/.test(other.message.replace('your gist', '')), 'GitHub isn\'t named as the cause');
  assert.strictEqual(other.details, 'TypeError: Cannot read properties of undefined');
  assert.strictEqual(sync.sizeProblem(sync.SIZE_LIMIT_BYTES), null);
  const big = sync.sizeProblem(sync.SIZE_LIMIT_BYTES + 1);
  assert.strictEqual(big.kind, 'size');
  assert.match(big.message, /10 MB.*kept on this device/);
});

test('epubs: the reader says why your place isn\'t being saved, and what to do with a file that won\'t open', () => {
  assert.match(epubs.saveProblemLabel({ name: 'QuotaExceededError' }), /out of space/);
  assert.match(epubs.saveProblemLabel(new Error('Transaction aborted')), /open the book again/);
  assert.match(epubs.openFailureText('TypeError: x'), /Find… and pick the file again.*details: TypeError: x$/);
});

test('logic: a full device is recognised however the browser words it; details are one short line', () => {
  assert.ok(logic.isStorageFull({ name: 'QuotaExceededError', message: '' }));
  assert.ok(logic.isStorageFull(new Error('Disk is full')));
  assert.ok(!logic.isStorageFull(new Error('Transaction aborted')));
  assert.ok(!logic.isStorageFull(null));
  assert.strictEqual(logic.problemDetails(new Error('plain')), 'plain');
  assert.strictEqual(logic.problemDetails(Object.assign(new Error('gone'), { name: 'NotFoundError' })), 'NotFoundError: gone');
  assert.strictEqual(logic.problemDetails('x'.repeat(400)).length, 400, 'a string is given as it is');
  assert.strictEqual(logic.problemDetails(new Error('y'.repeat(400))).length, 300);
});

// ---------- rating.js ----------

test('rating: color tiers are 1-2 red, 3 yellow, 4-5 green, none for falsy', () => {
  assert.strictEqual(rating.getRatingColorClass(1), 'stars-red');
  assert.strictEqual(rating.getRatingColorClass(2), 'stars-red');
  assert.strictEqual(rating.getRatingColorClass(3), 'stars-yellow');
  assert.strictEqual(rating.getRatingColorClass(4), 'stars-green');
  assert.strictEqual(rating.getRatingColorClass(5), 'stars-green');
  assert.strictEqual(rating.getRatingColorClass(0), '');
  assert.strictEqual(rating.getRatingColorClass(null), '');
});

test('rating: normalizeRating clamps to [1,5] and rounds, or returns null', () => {
  assert.strictEqual(rating.normalizeRating(3.6), 4);
  assert.strictEqual(rating.normalizeRating(-2), 1);
  assert.strictEqual(rating.normalizeRating(9), 5);
  assert.strictEqual(rating.normalizeRating(''), null);
  assert.strictEqual(rating.normalizeRating(null), null);
  assert.strictEqual(rating.normalizeRating('not a number'), null);
});

test('rating: starGlyphs renders filled/empty stars and empty string for no rating', () => {
  assert.strictEqual(rating.starGlyphs(0), '');
  assert.strictEqual(rating.starGlyphs(3), '★★★☆☆');
});

// ---------- api.js (pure parsing/selection only - no network) ----------

test('api: chooseCoverUrl prefers ebook over print, falls back to any candidate', () => {
  assert.strictEqual(api.chooseCoverUrl([]), '');
  assert.strictEqual(api.chooseCoverUrl([{ url: 'print.jpg', format: 'print' }, { url: 'ebook.jpg', format: 'ebook' }]), 'ebook.jpg');
  assert.strictEqual(api.chooseCoverUrl([{ url: 'print.jpg', format: 'print' }]), 'print.jpg');
  assert.strictEqual(api.chooseCoverUrl([{ url: 'other.jpg', format: 'weird' }]), 'other.jpg');
});

test('api: parseOpenLibraryResults normalizes docs into match candidates, capped at 8', () => {
  const docs = Array.from({ length: 10 }, (_, i) => ({
    title: `Book ${i}`, author_name: ['Author One', 'Author Two'], cover_i: i + 1, subject: ['Sci-Fi'],
  }));
  const results = api.parseOpenLibraryResults(docs);
  assert.strictEqual(results.length, 8);
  assert.strictEqual(results[0].source, 'openlibrary');
  assert.strictEqual(results[0].author, 'Author One, Author Two');
  assert.strictEqual(results[0].category, 'Sci-Fi');
  assert.ok(results[0].coverUrl.includes('covers.openlibrary.org'));
  assert.strictEqual(results[0].year, null);
  assert.strictEqual(api.parseOpenLibraryResults([{ title: 'X', first_publish_year: 1969 }])[0].year, 1969);
});

test('api: isProbablyEnglish distinguishes English text from non-English/gibberish', () => {
  assert.strictEqual(api.isProbablyEnglish('The quick brown fox and the lazy dog were friends.'), true);
  assert.strictEqual(api.isProbablyEnglish('Der schnelle braune Fuchs sprang.'), false);
  assert.strictEqual(api.isProbablyEnglish(''), false);
  assert.strictEqual(api.isProbablyEnglish('xyz'), false); // too few words
});

test('api: fillEmptyFields only fills currently-empty fields, never overwrites', () => {
  const existing = { synopsis: 'Already has one', category: '', coverUrl: null };
  const candidate = { synopsis: 'New synopsis', category: 'Fantasy', coverUrl: 'cover.jpg' };
  const changes = api.fillEmptyFields(existing, candidate);
  assert.deepStrictEqual(changes, { category: 'Fantasy', coverUrl: 'cover.jpg' });
  assert.strictEqual(changes.synopsis, undefined); // existing synopsis preserved
});

test('api: extractDescription handles both string and {value} shapes', () => {
  assert.strictEqual(api.extractDescription({ description: 'plain string' }), 'plain string');
  assert.strictEqual(api.extractDescription({ description: { value: 'wrapped' } }), 'wrapped');
  assert.strictEqual(api.extractDescription({}), '');
  assert.strictEqual(api.extractDescription(null), '');
});

test('logic: isFramed is true only when the app is inside another page', () => {
  const top = {};
  top.top = top; top.self = top;
  assert.strictEqual(logic.isFramed(top), false);
  assert.strictEqual(logic.isFramed({ top, self: {} }), true);
  const crossOrigin = { self: {} };
  Object.defineProperty(crossOrigin, 'top', { get() { throw new Error('SecurityError'); } });
  assert.strictEqual(logic.isFramed(crossOrigin), true);
});

test('logic: shouldShowAnnouncement hides only the announcement that was dismissed', () => {
  const a = { id: '2026-12-whats-coming' };
  assert.strictEqual(logic.shouldShowAnnouncement(a, null), true);
  assert.strictEqual(logic.shouldShowAnnouncement(a, '2026-12-whats-coming'), false);
  assert.strictEqual(logic.shouldShowAnnouncement(a, 'an-older-one'), true);
  assert.strictEqual(logic.shouldShowAnnouncement(null, null), false);
});

test('logic: isHomeScreenApp is true from the Home Screen (iOS standalone or display-mode standalone), false in a tab', () => {
  const media = (standalone) => (q) => ({ matches: standalone && q === '(display-mode: standalone)' });
  assert.strictEqual(logic.isHomeScreenApp({ navigator: { standalone: true } }), true);
  assert.strictEqual(logic.isHomeScreenApp({ navigator: {}, matchMedia: media(true) }), true);
  assert.strictEqual(logic.isHomeScreenApp({ navigator: { standalone: false }, matchMedia: media(false) }), false);
  assert.strictEqual(logic.isHomeScreenApp({ navigator: {} }), false, 'no matchMedia: a tab');
});

// ---------- sw.js (the service worker's rules) ----------

test('sw: appFiles lists the page, styles, every script, manifest, icons and the CSV example, with the version\'s ?v=', () => {
  const files = sw.appFiles('v1.7.2');
  assert.strictEqual(files[0], './');
  assert.ok(files.includes('style.css?v=1.7.2'));
  ['logic', 'records', 'epubs', 'db', 'api', 'csv', 'rating', 'app', 'reader', 'counting', 'goatcounter/count'].forEach((n) => assert.ok(files.includes(`js/${n}.js?v=1.7.2`), n));
  assert.ok(files.includes('reader'), 'the reader, without .html');
  ['view', 'epub', 'epubcfi', 'paginator', 'vendor/zip'].forEach((n) => assert.ok(files.includes(`js/foliate/${n}.js`), n + ', without ?v= as the modules import it'));
  ['manifest.webmanifest', 'sample-import.csv', 'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png'].forEach((f) => assert.ok(files.includes(f), f));
});

test('sw: cachesToDelete drops older versions\' caches, keeps this version, the covers and other sites\' caches', () => {
  assert.deepStrictEqual(
    sw.cachesToDelete(['mybooks-v1.7.1', 'mybooks-v1.7.2', 'mybooks-covers', 'something-else'], 'v1.7.2'),
    ['mybooks-v1.7.1']
  );
});

test('sw: routeFor: opening the app, its files, covers from other https sites, everything else to the network', () => {
  const scope = 'https://example.github.io/mybooks/mybooks/';
  const req = (url, extra) => Object.assign({ url, method: 'GET', mode: 'no-cors', destination: '' }, extra);
  assert.strictEqual(sw.routeFor(req(scope + '?x=1', { mode: 'navigate' }), scope), 'page');
  assert.strictEqual(sw.routeFor(req('https://example.github.io/mybooks/', { mode: 'navigate' }), scope), 'network', 'the landing page is not the app');
  assert.strictEqual(sw.routeFor(req(scope + 'js/app.js?v=1.7.2', { destination: 'script' }), scope), 'app');
  assert.strictEqual(sw.routeFor(req('https://covers.openlibrary.org/b/id/1-L.jpg', { destination: 'image' }), scope), 'cover');
  assert.strictEqual(sw.routeFor(req('http://covers.example/1.jpg', { destination: 'image' }), scope), 'network', 'not https');
  assert.strictEqual(sw.routeFor(req('https://openlibrary.org/search.json?title=Dune', { mode: 'cors' }), scope), 'network');
  assert.strictEqual(sw.routeFor(req(scope + 'js/app.js', { method: 'POST' }), scope), 'network');
  assert.strictEqual(sw.routeFor(req(scope + 'reader?book=3', { mode: 'navigate' }), scope), 'page');
  assert.strictEqual(sw.routeFor(req('https://mybooksfyi.goatcounter.com/count?p=%2Fmybooks%2F', { destination: 'image' }), scope), 'network', 'a count is a visit, never kept as a cover');
});

test('sw: fileOf and hashMatches: each kept file and its check', () => {
  assert.strictEqual(sw.fileOf('./'), 'index.html');
  assert.strictEqual(sw.fileOf('reader'), 'reader.html');
  assert.strictEqual(sw.fileOf('js/app.js?v=1.10.9'), 'js/app.js');
  assert.strictEqual(sw.fileOf('js/foliate/view.js'), 'js/foliate/view.js');
  assert.deepStrictEqual(sw.FILE_HASHES, {}, 'the source lists no hashes: a copy served without building skips the check');
  assert.strictEqual(sw.hashMatches({}, './', 'abc'), true, 'no list: kept');
  assert.strictEqual(sw.hashMatches({ 'index.html': 'abc' }, './', 'abc'), true);
  assert.strictEqual(sw.hashMatches({ 'index.html': 'abc' }, './', 'def'), false, 'another version\'s file');
  assert.strictEqual(sw.hashMatches({ 'js/app.js': 'abc' }, 'js/app.js?v=9.9.9', 'abc'), true, 'listed by file, whatever the ?v=');
  assert.strictEqual(sw.hashMatches({ 'index.html': 'abc' }, 'js/app.js?v=1.10.9', 'abc'), false, 'a file missing from the list');
});

test('logic: isNewerVersion: only a later version is offered', () => {
  assert.strictEqual(logic.isNewerVersion('v1.10.9', 'v1.10.8'), true);
  assert.strictEqual(logic.isNewerVersion('v1.10.10', 'v1.10.9'), true, 'numbers, not text');
  assert.strictEqual(logic.isNewerVersion('v2.0.0', 'v1.10.9'), true);
  assert.strictEqual(logic.isNewerVersion('v1.10.7', 'v1.10.8'), false, 'the previous version');
  assert.strictEqual(logic.isNewerVersion('v1.10.8', 'v1.10.8'), false, 'the same version');
});

test('sw: pageFor: the reader is answered with the reader page, anything else with the Library', () => {
  const scope = 'https://example.github.io/mybooks/mybooks/';
  assert.strictEqual(sw.pageFor(scope + 'reader?book=3'), 'reader');
  assert.strictEqual(sw.pageFor(scope + 'reader.html?book=3'), 'reader', 'an address from before 1.10.4');
  assert.strictEqual(sw.pageFor(scope + '#book=3'), './');
  assert.strictEqual(sw.pageFor(scope + 'index.html'), './');
});

// ---------- counting.js (GoatCounter set-up) ----------

test('counting.js: counts only on mybooks.fyi and the draft; sends the path, the page\'s own title and the referrer without query', () => {
  const vm = require('vm');
  const source = require('fs').readFileSync(require('path').join(__dirname, 'js', 'counting.js'), 'utf8');
  const run = (host, pathname, title) => {
    const window = {};
    vm.runInNewContext(source, { window, location: { hostname: host, pathname }, document: { title } });
    return window.goatcounter;
  };
  ['mybooks.fyi', 'www.mybooks.fyi', 'draft-mybooks.r2pdk5r2jm.workers.dev'].forEach((host) => assert.strictEqual(run(host, '/', 'x').no_onload, undefined, host));
  ['cyberadvisor.github.io', 'example.com', 'localhost'].forEach((host) => assert.strictEqual(run(host, '/', 'x').no_onload, true, host + ': someone\'s own copy counts nothing'));
  const gc = run('mybooks.fyi', '/mybooks/reader', 'My Books');
  assert.strictEqual(gc.path('/mybooks/reader?book=3'), '/mybooks/reader');
  assert.strictEqual(gc.title('Dune · My Books'), 'My Books', 'the title as the page was written');
  assert.strictEqual(gc.referrer('https://mybooks.fyi/mybooks/reader?book=3#x'), 'https://mybooks.fyi/mybooks/reader');
  assert.strictEqual(gc.no_events, true);
});

// ---------- epubs.js ----------

const HASH = 'a'.repeat(64);

test('epubs: epubState is here only when this device holds the linked file', () => {
  const book = { epubName: 'd.epub', epubSize: 1, epubHash: HASH };
  assert.strictEqual(epubs.epubState(book, { bytes: new ArrayBuffer(4), hash: HASH }), 'here');
  assert.strictEqual(epubs.epubState(book, { hasFile: true, hash: HASH }), 'here', 'an index entry (no file loaded) counts');
  assert.strictEqual(epubs.epubState(book, { bytes: new ArrayBuffer(4), hash: 'b'.repeat(64) }), 'away', 'another file is not the linked one');
  assert.strictEqual(epubs.epubState(book, { bytes: null, hash: HASH }), 'away', 'a position without its file');
  assert.strictEqual(epubs.epubState(book, { blob: {}, hash: HASH }), 'away', 'a copy still holding a Blob is not counted until it is read');
  assert.strictEqual(epubs.epubState(book, null), 'away');
  assert.strictEqual(epubs.epubState({ epubHash: '' }, { bytes: new ArrayBuffer(4), hash: HASH }), 'none');
});

test('epubs: bookActions: Read Now for any linked EPUB (finding it first when not here); Reading gets both on its page', () => {
  const labels = (list) => list.map((a) => `${a.label}>${a.nextStatus || '-'}${a.opens ? ' opens' : ''}${a.finds ? ' finds' : ''}`);
  assert.deepStrictEqual(labels(epubs.bookActions('Reading', 'here', 'page')), ['Read Now>- opens', 'Mark Read>Read']);
  assert.deepStrictEqual(labels(epubs.bookActions('Reading', 'here', 'row')), ['Read Now>- opens']);
  assert.deepStrictEqual(labels(epubs.bookActions('Reading', 'away', 'page')), ['Read Now>- opens finds', 'Mark Read>Read']);
  assert.deepStrictEqual(labels(epubs.bookActions('Reading', 'away', 'row')), ['Read Now>- opens finds']);
  assert.deepStrictEqual(labels(epubs.bookActions('Reading', 'none', 'page')), ['Mark Read>Read']);
  assert.deepStrictEqual(labels(epubs.bookActions('Reading', 'none', 'row')), ['Mark Read>Read']);
  assert.deepStrictEqual(labels(epubs.bookActions('Next Up', 'here', 'row')), ['Read Now>Reading opens']);
  assert.deepStrictEqual(labels(epubs.bookActions('Next Up', 'away', 'row')), ['Read Now>Reading opens finds']);
  assert.deepStrictEqual(labels(epubs.bookActions('Next Up', 'none', 'row')), ['Read Now>Reading']);
  assert.deepStrictEqual(labels(epubs.bookActions('Unread', 'away', 'page')), ['Next Up>Next Up']);
  ['Read', 'Wanted'].forEach((s) => ['row', 'page'].forEach((p) => assert.deepStrictEqual(labels(epubs.bookActions(s, 'here', p)), ['Next Up>Next Up'], `${s} ${p}`)));
  assert.deepStrictEqual(epubs.bookActions('To Read', 'here', 'page'), [], 'an old status name gets no button');
});

test('epubs: progress and foot lines, sizes', () => {
  assert.strictEqual(epubs.progressLabel({ fraction: 0.423, chapter: 'Chapter 12' }), '42% · Chapter 12');
  assert.strictEqual(epubs.progressLabel({ fraction: 1, chapter: '' }), '100%');
  assert.strictEqual(epubs.progressLabel({ fraction: null }), '');
  assert.strictEqual(epubs.progressLabel(null), '');
  assert.strictEqual(epubs.footLabel('Chapter 1', 0.03), 'Chapter 1 · 3%');
  assert.strictEqual(epubs.footLabel('', 0.5), '50%');
  assert.deepStrictEqual([epubs.formatSize(740000), epubs.formatSize(8100000), epubs.formatSize(10)], ['740 KB', '8.1 MB', '1 KB']);
});

test('epubs: looksLikeEpub wants a zip whose first entry says application/epub+zip', () => {
  const bytes = (text) => Uint8Array.from(Buffer.from(text, 'latin1'));
  const epub = 'PK\u0003\u0004' + '\u0000'.repeat(26) + 'mimetypeapplication/epub+zip' + 'rest of the book';
  assert.strictEqual(epubs.looksLikeEpub(bytes(epub)), true);
  assert.strictEqual(epubs.looksLikeEpub(bytes(epub).buffer), true, 'an ArrayBuffer too');
  assert.strictEqual(epubs.looksLikeEpub(bytes('PK\u0003\u0004' + '\u0000'.repeat(26) + 'mimetypeapplication/zip' + 'x'.repeat(30))), false, 'another kind of zip');
  assert.strictEqual(epubs.looksLikeEpub(bytes('%PDF-1.7' + 'x'.repeat(80))), false);
  assert.strictEqual(epubs.isLinkedFile({ epubHash: HASH }, HASH), true);
  assert.strictEqual(epubs.isLinkedFile({ epubHash: '' }, ''), false);
});

test('epubs: reader settings: unknown values become defaults; font size steps stay in range', () => {
  assert.deepStrictEqual(epubs.normalizeReaderSettings(null), epubs.READER_DEFAULTS);
  const s = epubs.normalizeReaderSettings({ theme: 'dark', fontSize: 99, font: 'comic', columns: 'one' });
  assert.deepStrictEqual([s.theme, s.fontSize, s.font, s.columns], ['dark', 18, 'book', 'one']);
  assert.strictEqual(epubs.stepFontSize(18, 1), 20);
  assert.strictEqual(epubs.stepFontSize(32, 1), 32);
  assert.strictEqual(epubs.stepFontSize(14, -1), 14);
});

test('epubs: readerCss and readerLayout follow each setting', () => {
  const css = (over) => epubs.readerCss(Object.assign({}, epubs.READER_DEFAULTS, over))[1];
  assert.match(css({}), /font-size: 18px/);
  assert.match(css({}), /background: #FBFAF7/);
  assert.doesNotMatch(css({}), /font-family/, 'Book keeps the book\'s own fonts');
  assert.match(css({ theme: 'dark' }), /background: #000000/);
  assert.match(css({ font: 'sans' }), /font-family: -apple-system/);
  assert.match(css({ spacing: 'loose' }), /line-height: 1.75/);
  assert.match(css({ paragraphs: 'indented' }), /text-indent: 1.5em/);
  assert.match(css({ paragraphs: 'spaced' }), /margin-bottom: 0.9em/);
  assert.doesNotMatch(css({}), /text-indent/, 'Book\'s own paragraphs are left alone');
  assert.match(css({ justify: 'off' }), /text-align: start/);
  assert.match(epubs.readerCss({ theme: 'dark' })[0], /color-scheme: dark/);
  [{}, { theme: 'dark' }, { font: 'sans', paragraphs: 'spaced', justify: 'off' }].forEach((over) =>
    assert.match(css(over), /body \* \{ max-width: 100% !important; box-sizing: border-box !important; \}/, 'nothing wider than the page: ' + JSON.stringify(over)));
  assert.deepStrictEqual(epubs.readerLayout({ margins: 'wide', columns: 'one' }), { margin: '32px', gap: '10%', 'max-column-count': '1' });
  assert.deepStrictEqual(['narrow', 'medium'].map((m) => epubs.readerLayout({ margins: m }).margin), ['16px', '24px']);
  assert.strictEqual(epubs.readerLayout({})['max-column-count'], '2');
});

test('records: the EPUB link is checked in backups and restored; a version-2 file without it still restores', () => {
  const linked = v2Book({ epubName: 'dune.epub', epubSize: 1234, epubHash: HASH });
  const parsed = records.parseBackup(v2File([linked]));
  assert.deepStrictEqual([parsed.books[0].epubName, parsed.books[0].epubSize, parsed.books[0].epubHash], ['dune.epub', 1234, HASH]);
  const plain = records.parseBackup(v2File([v2Book()]));
  assert.deepStrictEqual([plain.books[0].epubName, plain.books[0].epubSize, plain.books[0].epubHash], ['', null, '']);
  const refused = (book, pattern) => assert.throws(() => records.parseBackup(v2File([book])), (e) => e instanceof records.BackupError && pattern.test(e.message));
  refused(v2Book({ epubName: 'd.epub', epubSize: 1, epubHash: 'nope' }), /EPUB fingerprint/);
  refused(v2Book({ epubName: 'd.epub', epubSize: -1, epubHash: HASH }), /EPUB size/);
  refused(v2Book({ epubName: '', epubSize: 1, epubHash: HASH }), /EPUB link is incomplete/);

  const local = [Object.assign({ id: 1 }, v2Book({ modifiedAt: '2026-11-01T00:00:00.000Z' }))];
  const { puts, counts } = records.mergeBackup(local, parsed, NOW, makeUid);
  assert.strictEqual(counts.updated, 1, 'a link added on another device is a change');
  assert.strictEqual(puts[0].epubHash, HASH);
  assert.ok(records.sameContent(v2Book(), Object.assign(v2Book(), { epubName: '', epubSize: null, epubHash: '' })), 'a book stored before the link fields equals one with them empty');
});

// ---------- EPUB details, Match EPUBs, On this device, the reader's bar ----------

test('epubs: bookDetailsFromEpub reads title, authors and description; a file without a title uses its name', () => {
  const details = epubs.bookDetailsFromEpub({
    title: { en: ' Pride and Prejudice ' },
    author: [{ name: 'Jane Austen' }, { name: { fr: 'Anon' } }],
    description: 'A novel  of manners.',
  }, 'pg1342.epub');
  assert.deepStrictEqual(details, { title: 'Pride and Prejudice', author: 'Jane Austen, Anon', synopsis: 'A novel of manners.' });
  // foliate-js gives a single author as the contributor itself, not a list
  assert.strictEqual(epubs.bookDetailsFromEpub({ title: 'Dune', author: { name: 'Frank Herbert' } }, 'd.epub').author, 'Frank Herbert');
  assert.deepStrictEqual(epubs.bookDetailsFromEpub(null, 'Some Book.EPUB'), { title: 'Some Book', author: '', synopsis: '' });
});

test('epubs: findBookForEpub finds the book linking the file first, else the same title and author', () => {
  const books = [
    { id: 1, title: 'Dune', author: 'Frank Herbert', epubHash: '' },
    { id: 2, title: 'Other', author: 'X', epubHash: 'abc' },
  ];
  assert.strictEqual(epubs.findBookForEpub(books, 'abc', 'Dune', 'Frank Herbert', records.makeDedupeKey).id, 2);
  assert.strictEqual(epubs.findBookForEpub(books, 'zzz', ' dune ', 'FRANK HERBERT', records.makeDedupeKey).id, 1);
  assert.strictEqual(epubs.findBookForEpub(books, 'zzz', 'Emma', 'Jane Austen', records.makeDedupeKey), null);
});

test('epubs: matchEpubs sorts files into Matched, Changed, No book yet and Missing', () => {
  const book = (id, title, epubName, epubHash) => ({ id, title, epubName, epubSize: 1, epubHash });
  const books = [
    book(1, 'Dune', 'dune.epub', 'h-dune'),
    book(2, 'Children of Time', 'cot.epub', 'h-cot-old'),
    book(3, 'Neuromancer', 'neuro.epub', 'h-neuro'),
    book(4, 'Foundation', 'found.epub', 'h-found'),
    { id: 5, title: 'Paper', epubHash: '' },
  ];
  const index = new Map([[4, { hasFile: true, hash: 'h-found' }]]); // Foundation is here; Neuromancer isn't
  const files = [
    { name: 'dune-renamed.epub', hash: 'h-dune' },
    { name: 'dune-copy.epub', hash: 'h-dune' }, // picked twice: counts once
    { name: 'cot.epub', hash: 'h-cot-new' },
    { name: 'accelerando.epub', hash: 'h-acc' },
  ];
  const r = epubs.matchEpubs(books, index, files);
  assert.deepStrictEqual(r.matched.map((m) => [m.book.id, m.file.name]), [[1, 'dune-renamed.epub']], 'matched by fingerprint, not name');
  assert.deepStrictEqual(r.changed.map((m) => [m.book.id, m.file.name]), [[2, 'cot.epub']]);
  assert.deepStrictEqual(r.noBook.map((m) => m.file.name), ['accelerando.epub']);
  assert.deepStrictEqual(r.missing.map((m) => m.book.id), [3], 'a copy already here isn\'t missing; a book with no link isn\'t either');
});

test('epubs: matchEpubs plans Link All by title and author: link, add, or Changed when the book uses another file', () => {
  const books = [
    { id: 10, title: 'Dune', author: 'Frank Herbert', epubHash: '' },
    { id: 11, title: 'Emma', author: 'Jane Austen', epubName: 'emma-old.epub', epubSize: 1, epubHash: 'h-emma-old' },
    { id: 12, title: 'Persuasion', author: 'Jane Austen', epubHash: '' },
  ];
  const index = new Map([[11, { hasFile: true, hash: 'h-emma-old' }]]);
  const files = [
    { name: 'walden.epub', hash: 'h-w', title: 'Walden', author: 'Henry David Thoreau' },
    { name: 'persuasion-b.epub', hash: 'h-pb', title: 'Persuasion', author: 'Jane Austen' },
    { name: 'dune.epub', hash: 'h-d', title: ' dune ', author: 'FRANK HERBERT' },
    { name: 'emma.epub', hash: 'h-e', title: 'Emma', author: 'Jane Austen' },
    { name: 'persuasion-a.epub', hash: 'h-pa', title: 'Persuasion', author: 'Jane Austen' },
  ];
  const r = epubs.matchEpubs(books, index, files, records.makeDedupeKey);
  assert.deepStrictEqual(r.noBook.map((m) => [m.file.name, m.book && m.book.id]),
    [['dune.epub', 10], ['persuasion-a.epub', 12], ['walden.epub', null]], 'linked by title and author (any case), else added');
  assert.deepStrictEqual(r.changed.map((m) => [m.book.id, m.file.name]), [[11, 'emma.epub'], [12, 'persuasion-b.epub']],
    'a book with another file, and a second file for one book, are Changed');
  assert.deepStrictEqual(r.missing, [], 'Emma is here, so not missing');
  assert.deepStrictEqual(epubs.matchEpubs(books, index, files).noBook.map((m) => m.book), [null, null, null, null, null],
    'without makeDedupeKey nothing is matched by title');
});

test('epubs: copiesOnDevice counts files kept here (not removed ones), sorted by title, with size and %', () => {
  const books = [{ id: 1, title: 'Dune' }, { id: 2, title: 'Austen' }];
  const index = new Map([
    [1, { hasFile: true, size: 2400000, fraction: 1, name: 'dune.epub' }],
    [2, { hasFile: true, size: 700000, fraction: null, name: 'pp.epub' }],
    [3, { hasFile: false, size: 9, name: 'removed.epub' }],
    [9, { hasFile: true, size: 100, name: 'orphan.epub' }],
  ]);
  const space = epubs.copiesOnDevice(books, index);
  assert.strictEqual(space.count, 3);
  assert.strictEqual(space.bytes, 3100100);
  assert.deepStrictEqual(space.copies.map((c) => [c.title, c.percent]), [['Austen', null], ['Dune', 100], ['orphan.epub', null]]);
});

test('epubs: readerBarColour is the reader page\'s background for the theme', () => {
  assert.strictEqual(epubs.readerBarColour({ theme: 'light' }), '#FBFAF7');
  assert.strictEqual(epubs.readerBarColour({ theme: 'dark' }), '#000000');
  assert.strictEqual(epubs.readerBarColour({}), '#FBFAF7', 'unset: the default theme');
});

chain.then(() => {
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail === 0 ? 0 : 1);
});

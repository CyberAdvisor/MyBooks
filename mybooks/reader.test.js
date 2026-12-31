/**
 * The reader's actual event handlers, with a deterministic clock. No browser,
 * network or EPUB is required. The browser tests exercise Foliate separately.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setImmediate: settle } = require('node:timers/promises');

const source = fs.readFileSync(path.join(__dirname, 'js/reader.js'), 'utf8')
  .replace(/^import .*$/m, '').replace(/^start\(\);$/m, '');

function fixture() {
  let now = 0, next = 0;
  const timers = new Map();
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, Object.assign(new EventTarget(), {
      classList: { toggle() {} }, querySelectorAll: () => [],
    }));
    return elements.get(id);
  }
  const document = element('document');
  document.getElementById = element;
  const saves = [], syncs = [];
  const ctx = vm.createContext({
    window: element('window'), document,
    navigator: { onLine: true }, Date: { now: () => now },
    console: { error() {}, warn() {} },
    setTimeout(fn, ms) { timers.set(++next, { at: now + ms, fn }); return next; },
    clearTimeout(id) { timers.delete(id); },
    epubs: { saveProblemLabel: () => 'Could not save' },
    db: { async saveReadingPosition(id, place) { saves.push(place.cfi); } },
    syncRun: { async locked() { syncs.push(now); return { moved: [] }; } },
  });
  const reader = vm.runInContext(source + '\nwireControls(); reader;', ctx);
  reader.view = {};
  reader.ready = true;
  reader.bookId = 1;
  reader.book = { epubHash: 'a'.repeat(64) };
  function move(cfi, reason = 'page') {
    reader.view.lastLocation = { cfi };
    ctx.onRendererRelocate(reason);
  }
  async function tick(ms) {
    // Let immediate database promises settle before advancing the fake clock.
    await settle();
    const end = now + ms;
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      timers.delete(id);
      now = t.at;
      await t.fn();
      await settle();
    }
    now = end;
  }
  async function fire(name) {
    (name === 'visibilitychange' ? document : ctx.window).dispatchEvent(new Event(name));
    await settle();
  }
  return { reader, ctx, saves, syncs, move, tick, fire };
}

test('a turn starts saving immediately without waiting for a timer or departure', async () => {
  const { move, saves, syncs, reader } = fixture();
  move('page two');
  assert.deepEqual(saves, ['page two']);
  await settle();
  assert.equal(reader.pending, null);
  assert.deepEqual(syncs, []);
});

test('rapid turns during a slow write save the latest place next without overlapping writes', async () => {
  const { ctx, reader, move, saves, syncs } = fixture();
  const save = ctx.db.saveReadingPosition;
  let finish;
  ctx.db.saveReadingPosition = async (...args) => {
    await save(...args);
    await new Promise(resolve => { finish = resolve; });
  };
  move('one');
  move('two');
  move('three');
  await settle();
  assert.deepEqual(saves, ['one']);
  ctx.db.saveReadingPosition = save;
  finish();
  await settle();
  assert.deepEqual(saves, ['one', 'three']);
  assert.equal(reader.pending, null);
  assert.deepEqual(syncs, []);
});

test('continuous reading flushes the latest saved place once a minute, never while idle', async () => {
  const { saves, syncs, move, tick } = fixture();
  for (let i = 1; i <= 8; i++) {
    move(String(i));
    await tick(15000);
  }
  assert.deepEqual(saves, ['1', '2', '3', '4', '5', '6', '7', '8']);
  assert.deepEqual(syncs, [60000, 120000]);
  await tick(180000);
  assert.equal(syncs.length, 2);
});

test('opening, layout, duplicate and synced relocations do not create changes, chapter turns do', async () => {
  const { reader, saves, syncs, move, tick, fire } = fixture();
  reader.ready = false;
  move('opening', 'navigation');
  reader.ready = true;
  move('opening');
  reader.followingSync = true;
  move('remote', 'navigation');
  reader.followingSync = false;
  await fire('pagehide');
  assert.deepEqual(syncs, []);
  move('new page');
  move('new chapter', 'navigation');
  await tick(600);
  move('reflow', 'anchor');
  move('reflow', 'snap');
  await tick(60000);
  assert.deepEqual(saves, ['new page', 'new chapter']);
  assert.deepEqual(syncs, [60000]);
});

test('hidden then pagehide publishes once without duplicating the local save', async () => {
  const { ctx, saves, syncs, move, tick, fire } = fixture();
  move('next');
  await tick(20);
  ctx.document.visibilityState = 'hidden';
  await fire('visibilitychange');
  await fire('pagehide');
  assert.deepEqual(saves, ['next']);
  assert.deepEqual(syncs, [20]);
  await tick(120000);
  assert.equal(syncs.length, 1);
});

test('a failed local save survives and is retried on departure without another page turn', async () => {
  const { ctx, reader, saves, syncs, move, tick, fire } = fixture();
  const save = ctx.db.saveReadingPosition;
  ctx.db.saveReadingPosition = async () => { throw Error('storage full'); };
  move('next');
  await tick(600);
  assert.equal(reader.pending.cfi, 'next');
  assert.ok(reader.saveProblem);
  ctx.db.saveReadingPosition = save;
  await fire('pagehide');
  assert.equal(reader.saveProblem, '');
  assert.deepEqual(saves, ['next']);
  assert.deepEqual(syncs, [600]);
});

test('offline changes are kept, then sent on reconnect', async () => {
  const { ctx, reader, saves, syncs, move, tick, fire } = fixture();
  ctx.navigator.onLine = false;
  move('next');
  await tick(60000);
  assert.deepEqual(saves, ['next']);
  assert.deepEqual(syncs, []);
  assert.equal(reader.published, 0);
  ctx.navigator.onLine = true;
  await fire('online');
  assert.deepEqual(syncs, [60000]);
  assert.equal(reader.published, 1);
  await tick(60000);
  assert.equal(syncs.length, 1);
});

test('rate pauses survive reconnect and pagehide, transient failures retry automatically', async () => {
  const { ctx, reader, syncs, move, tick, fire } = fixture();
  const publish = ctx.syncRun.locked;
  let calls = 0;
  ctx.syncRun.locked = async () => {
    calls++;
    if (calls === 1) throw { kind: 'rate', until: 180000 };
    if (calls === 2) throw { kind: 'server' };
    return publish();
  };
  move('next');
  await tick(60000);
  await fire('online');
  await fire('pagehide');
  await tick(119999);
  assert.equal(calls, 1);
  await tick(1);
  assert.equal(reader.published, 0);
  await tick(60000);
  assert.deepEqual(syncs, [240000]);
});

test('a position saved during an outstanding publication requires its own acknowledgment', async () => {
  const { ctx, reader, syncs, move, tick, fire } = fixture();
  const publish = ctx.syncRun.locked;
  let finish;
  ctx.syncRun.locked = () => new Promise((resolve) => { finish = resolve; });
  move('one');
  await fire('pagehide');
  move('two');
  await tick(600);
  ctx.syncRun.locked = publish;
  finish({ moved: [] });
  await settle();
  assert.equal(reader.published, 1);
  await tick(59400);
  assert.deepEqual(syncs, [60000]);
  assert.equal(reader.published, 2);
});

test('a newer page is saved even when the previous write fails in flight', async () => {
  const { ctx, move, fire, saves, syncs, reader } = fixture();
  const save = ctx.db.saveReadingPosition;
  let rejectFirst;
  ctx.db.saveReadingPosition = (id, place, hash) => {
    assert.equal(hash, reader.book.epubHash);
    return new Promise((resolve, reject) => { rejectFirst = reject; });
  };
  move('one');
  const first = ctx.savePending();
  move('two');
  await fire('pagehide');
  ctx.db.saveReadingPosition = save;
  rejectFirst(Error('write failed'));
  await first;
  await settle();
  assert.deepEqual(saves, ['two']);
  assert.deepEqual(syncs, [0]);
  assert.equal(reader.pending, null);
});

test('a direct reader bookmark routes old databases to the Library before opening them', async () => {
  for (const version of [1, 2]) {
    const { ctx, reader } = fixture();
    reader.view = null;
    let redirected;
    ctx.location = { search: '?book=16', replace(href) { redirected = href; } };
    ctx.URLSearchParams = URLSearchParams;
    ctx.logic = { isFramed: () => false };
    ctx.document.documentElement = { classList: { toggle() {} } };
    ctx.document.querySelector = () => null;
    ctx.epubs.normalizeReaderSettings = () => ({ theme: 'dark', fontSize: 16 });
    ctx.db.DB_VERSION = 3;
    ctx.db.peekStoredLibrary = async () => ({ version });
    await ctx.start();
    assert.equal(redirected, './#book=16');
  }
});

/**
 * e2e/fake-github.js
 * A stand-in for the parts of GitHub that sync uses (gists: list, create,
 * read, newest version, write; a large file's raw address), kept in memory.
 * One instance can serve several "devices", so tests see what each writes.
 * app.test.js calls it through `fetch`; the browser tests route requests to
 * it (it answers CORS preflights the way GitHub does).
 *
 * gh.handle(method, url, headers, body) -> { status, headers, body }
 * Switches: gh.down (no connection), gh.rateLimited, gh.shortLimit (GitHub's
 * short-term limit: a 403 with only its reason), gh.fault (a status such as
 * 502 for every API request), gh.scopes (the token's scopes GitHub lists),
 * gh.truncate (the API sends large files truncated).
 */
function fakeGitHub() {
  const gh = { token: 'ghp_test', gists: new Map(), calls: [], down: false, rateLimited: false, shortLimit: false, fault: 0, scopes: 'gist', truncate: false };
  let n = 0;
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'ETag, Link, Location, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-OAuth-Scopes',
  };
  const reply = (status, body, extra) => ({
    status,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'X-OAuth-Scopes': gh.scopes }, cors, extra || {}),
    body: body === undefined ? '' : JSON.stringify(body),
  });
  const view = (g) => ({
    id: g.id,
    updated_at: g.updated,
    public: false,
    description: g.description,
    files: {
      [g.name]: gh.truncate
        ? { filename: g.name, truncated: true, content: g.content.slice(0, 10), raw_url: `https://gist.githubusercontent.com/raw/${g.id}/${g.version}/${g.name}` }
        : { filename: g.name, truncated: false, content: g.content, raw_url: `https://gist.githubusercontent.com/raw/${g.id}/${g.version}/${g.name}` },
    },
    history: [{ version: g.version }],
  });
  const lower = (h) => Object.fromEntries(Object.entries(h || {}).map(([k, v]) => [k.toLowerCase(), v]));

  gh.handle = (method, url, headersIn, body) => {
    const m = String(method || 'GET').toUpperCase();
    const headers = lower(headersIn);
    gh.calls.push(`${m} ${url}`);
    const u = new URL(url);
    if (m === 'OPTIONS') {
      return { status: 204, headers: Object.assign({}, cors, { 'Access-Control-Allow-Methods': 'GET, POST, PATCH', 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Accept, X-GitHub-Api-Version' }), body: '' };
    }
    if (u.host === 'gist.githubusercontent.com') {
      const [, , id] = u.pathname.split('/');
      const g = gh.gists.get(id);
      return g ? { status: 200, headers: Object.assign({ 'Content-Type': 'text/plain; charset=utf-8' }, cors), body: g.content } : reply(404, { message: 'Not Found' });
    }
    if (gh.fault) return reply(gh.fault, { message: 'Server Error' });
    if (gh.shortLimit) return reply(403, { message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.' });
    if (gh.rateLimited) return reply(403, { message: 'API rate limit exceeded' }, { 'X-RateLimit-Remaining': '0', 'X-RateLimit-Reset': String(Math.floor(Date.now() / 1000) + 600) });
    if (headers.authorization !== `Bearer ${gh.token}`) return reply(401, { message: 'Bad credentials' });
    const path = u.pathname.match(/^\/gists(?:\/([^/]+)(\/commits)?)?$/);
    if (!path) return reply(404, { message: 'Not Found' });
    const [, id, commits] = path;
    if (!id && m === 'GET') {
      const page = Number(u.searchParams.get('page') || 1);
      return reply(200, page === 1 ? Array.from(gh.gists.values()).map(view) : []);
    }
    if (!id && m === 'POST') {
      const data = JSON.parse(body);
      const [name, file] = Object.entries(data.files)[0];
      const g = { id: `gist${++n}`, name, content: file.content, version: `v${++n}`, updated: new Date().toISOString(), description: data.description, public: data.public };
      gh.gists.set(g.id, g);
      return reply(201, view(g));
    }
    const g = gh.gists.get(id);
    if (!g) return reply(404, { message: 'Not Found' });
    if (commits) return reply(200, [{ version: g.version, committed_at: g.updated }]);
    if (m === 'GET') return reply(200, view(g));
    if (m === 'PATCH') {
      const data = JSON.parse(body);
      g.content = data.files[g.name].content;
      g.version = `v${++n}`;
      g.updated = new Date().toISOString();
      return reply(200, view(g));
    }
    return reply(405, { message: 'Not allowed' });
  };

  /** A fetch for jsdom: GitHub's answers as Responses; anything else is unexpected. */
  gh.fetch = async (url, init) => {
    const u = new URL(url);
    if (!/^(api\.github\.com|gist\.githubusercontent\.com)$/.test(u.host)) throw new Error('unexpected real fetch: ' + url);
    if (gh.down) throw new TypeError('Failed to fetch');
    const r = gh.handle((init && init.method) || 'GET', url, init && init.headers, init && init.body);
    return new Response(r.status === 204 ? null : r.body, { status: r.status, headers: r.headers });
  };
  return gh;
}

module.exports = { fakeGitHub };

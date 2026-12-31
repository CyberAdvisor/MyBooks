/**
 * gist.js
 * Gist sync's requests to GitHub: finding, creating, reading and writing
 * the one secret gist that holds the sync file (sync.FILE_NAME). Each
 * request is given 30 seconds; failures become sync.SyncError with a kind
 * app.js can act on (see sync.js). Requests skip the browser's HTTP cache,
 * so no conditional request is ever sent (WebKit fails a 304 here).
 *
 * Only the token's owner can see a secret gist through the API, but anyone
 * with its address can read it: what's in it is encrypted (sync.js).
 */

const GITHUB_API = 'https://api.github.com';
const REQUEST_LIMIT_MS = 30 * 1000;
const LIST_PAGES = 10; // up to 1,000 gists are searched for the sync file

/** fetch with a time limit; network failures and timeouts become a SyncError('network'). */
async function fetchWithLimit(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_LIMIT_MS);
  try {
    return await fetch(url, Object.assign({ cache: 'no-store', signal: controller.signal }, init));
  } catch (e) {
    throw new sync.SyncError('network', 'GitHub couldn’t be reached. Check your connection.');
  } finally {
    clearTimeout(timer);
  }
}

/** GitHub's reason in a failed answer ({ message }), or ''. */
async function reasonOf(res) {
  try {
    const body = await res.json();
    return body && typeof body.message === 'string' ? body.message : '';
  } catch (e) {
    return '';
  }
}

/**
 * A failed answer from GitHub as a SyncError. Its reason is read too: GitHub
 * sends its short-term limit as a 403, the same code as a refused token.
 */
async function errorFor(res) {
  if (res.status === 401) return new sync.SyncError('auth', 'GitHub didn’t accept the token. It may have expired or been revoked.');
  const reason = res.status === 403 || res.status === 429 ? await reasonOf(res) : '';
  if (sync.isRateLimited(res.status, res.headers, reason)) {
    return new sync.SyncError('rate', 'GitHub asked My Books to wait.', { until: sync.retryAt(res.headers, Date.now()) });
  }
  if (res.status === 403) return new sync.SyncError('auth', 'GitHub refused the request. The token needs the gist scope.');
  if (res.status === 404) return new sync.SyncError('missing', 'The gist that holds your synced library wasn’t found.');
  if (res.status >= 500) return new sync.SyncError('server', `GitHub returned an error (HTTP ${res.status}).`);
  return new sync.SyncError('http', `GitHub returned an error (HTTP ${res.status}). Tap Sync Now to try again. If it keeps happening, use Report a problem in Settings.`);
}

/** One request to GitHub's API with the token; resolves the parsed JSON. */
async function githubRequest(token, path, method, body) {
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetchWithLimit(GITHUB_API + path, { method: method || 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw await errorFor(res);
  return { data: await res.json(), headers: res.headers };
}

/** The scopes GitHub lists for a classic token, when it lists them: a token without gist is refused. */
function checkScopes(headers) {
  const scopes = headers.get('x-oauth-scopes');
  if (scopes === null || scopes === undefined) return; // not a classic token: GitHub says what it refuses
  if (!scopes.split(',').map((s) => s.trim()).includes('gist')) {
    throw new sync.SyncError('auth', 'This token doesn’t have the gist scope. Make a classic token with only the gist scope.');
  }
}

/**
 * The token owner's gist holding the sync file: { id } of the only
 * matching secret gist, or null when there is none.
 */
async function findSyncGist(token, expectedId) {
  const found = [];
  for (let page = 1; page <= LIST_PAGES; page++) {
    const { data, headers } = await githubRequest(token, `/gists?per_page=100&page=${page}`);
    if (page === 1) checkScopes(headers);
    if (!Array.isArray(data)) throw new sync.SyncError('bad', 'GitHub did not return a list of gists.');
    if (expectedId) {
      const existing = data.find((g) => g.id === expectedId && g.files && g.files[sync.FILE_NAME]);
      if (existing && existing.public === false) return { id: existing.id };
    }
    if (page === LIST_PAGES && data.length === 100) throw new sync.SyncError('http', 'Too many gists to identify the correct library safely.');
    data.filter((g) => g && g.files && g.files[sync.FILE_NAME]).forEach((g) => found.push(g));
    if (data.length < 100) break;
  }
  if (expectedId) return null;
  if (found.length > 1) throw new sync.SyncError('http', 'More than one gist contains mybooks-sync.json. Check your gists before setting up sync.');
  if (found.length && found[0].public !== false) throw new sync.SyncError('http', 'The matching gist must be secret. Check its visibility in GitHub.');
  return found.length ? { id: found[0].id } : null;
}

/** The newest version (commit) of a gist from its answer. */
function versionOf(gist) {
  return gist && Array.isArray(gist.history) && gist.history[0] ? gist.history[0].version : '';
}

/** Creates the secret gist with the file's text: { id, version }. */
async function createGist(token, text) {
  const tooLarge = sync.sizeProblem(text.length);
  if (tooLarge) throw tooLarge;
  const { data } = await githubRequest(token, '/gists', 'POST', {
    description: sync.GIST_DESCRIPTION, public: false, files: { [sync.FILE_NAME]: { content: text } },
  });
  return { id: data.id, version: versionOf(data) };
}

/** The gist's newest version, without its files (a small request). */
async function latestVersion(token, id) {
  const { data } = await githubRequest(token, `/gists/${encodeURIComponent(id)}/commits?per_page=1`);
  return Array.isArray(data) && data[0] ? data[0].version : '';
}

/**
 * The sync file's text and the gist's version: { content, version }. A file
 * too large for the API's answer is read whole from its raw address.
 */
async function readFile(token, id) {
  const { data } = await githubRequest(token, `/gists/${encodeURIComponent(id)}`);
  if (data.public !== false) throw new sync.SyncError('http', 'The sync gist must be secret. Check its visibility in GitHub.');
  const file = data.files && data.files[sync.FILE_NAME];
  if (!file) throw new sync.SyncError('missing', 'The gist no longer holds your synced library.');
  let content = file.content;
  if (file.truncated) {
    const res = await fetchWithLimit(file.raw_url, {});
    if (!res.ok) throw await errorFor(res);
    content = await res.text();
  }
  return { content, version: versionOf(data) };
}

/** Writes the sync file's text; resolves the gist's new version. */
async function writeFile(token, id, text) {
  const tooLarge = sync.sizeProblem(text.length);
  if (tooLarge) throw tooLarge;
  const { data } = await githubRequest(token, `/gists/${encodeURIComponent(id)}`, 'PATCH', { files: { [sync.FILE_NAME]: { content: text } } });
  return versionOf(data);
}

const gistExports = { GITHUB_API, REQUEST_LIMIT_MS, findSyncGist, createGist, latestVersion, readFile, writeFile };

if (typeof module !== 'undefined' && module.exports) {
  module.exports = gistExports;
} else if (typeof window !== 'undefined') {
  window.gist = gistExports;
}

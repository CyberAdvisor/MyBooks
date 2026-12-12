// The security headers in _site/_headers (scripts/build-headers.js), sent
// here by e2e/server.js as Cloudflare sends them. The other browser tests
// run under the same headers, so the app and the reader working there shows
// the header policies break nothing; app.spec.js checks framing.
const { test, expect } = require('@playwright/test');

const PAGES = ['/', '/guide/', '/privacy/', '/security/', '/limitations/', '/mybooks/', '/mybooks/reader'];

test('every page sends the security headers and its own policy, with frame-ancestors', async ({ request }) => {
  for (const address of PAGES) {
    const response = await request.get(address);
    expect(response.status(), address).toBe(200);
    const headers = response.headers();
    expect(headers['strict-transport-security'], address).toBe('max-age=31536000');
    expect(headers['x-content-type-options'], address).toBe('nosniff');
    expect(headers['referrer-policy'], address).toBe('strict-origin-when-cross-origin');
    expect(headers['permissions-policy'], address).toBe('camera=(), microphone=(), geolocation=()');
    const meta = (await response.text()).match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/)[1];
    const frames = address === '/mybooks/reader' ? "'self'" : "'none'";
    expect(headers['content-security-policy'], address).toBe(`${meta}; frame-ancestors ${frames}`);
  }
});

test('files other than pages get no policy (one on sw.js would bind the service worker)', async ({ request }) => {
  for (const file of ['/mybooks/sw.js', '/mybooks/js/app.js', '/site.css']) {
    const headers = (await request.get(file)).headers();
    expect(headers['content-security-policy'], file).toBeUndefined();
    expect(headers['x-content-type-options'], file).toBe('nosniff');
  }
});

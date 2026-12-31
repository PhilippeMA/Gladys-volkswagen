import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIENT_ID,
  VwAuthError,
  decodeEntities,
  isPortalLandingPage,
  login,
  marketingConsentCallback,
  parseForm,
  marketingSkipForm,
  parseIdkData,
  parseTemplateModel,
  portalAuthorizeUrl,
} from '../src/vw/auth.js';
import { CookieJar, WebSession } from '../src/vw/http.js';
import { createFakeVolkswagen } from './helpers/fakeVolkswagen.js';

const credentials = { email: 'driver@example.com', password: 'secret-password' };
const PORTAL_API = 'https://eu-data-act.vwgroup-datahub.com/proxy_api/';

test('signs in to the portal and keeps its session cookie', async () => {
  const vw = createFakeVolkswagen();
  const session = await login({ ...credentials, fetch: vw.fetch });
  assert.equal(vw.logins, 1);
  assert.equal(session.jar.value('access_token', PORTAL_API), 'session-1');
  // The portal starts the sign-in, then its authorization is followed as is.
  const [start, authorize] = vw.requests;
  assert.equal(start.host, 'eu-data-act.vwgroup-datahub.com');
  assert.match(start.path, /^\/services\/redirect\/authentication\?/);
  assert.equal(authorize.host, 'identity.vwgroup.io');
  assert.match(authorize.path, /^\/oidc\/v1\/authorize\?/);
  assert.ok(authorize.path.includes(encodeURIComponent(CLIENT_ID)), 'the portal client');
  assert.ok(authorize.path.includes('state=portal-state-1'), 'the state the portal built');
});

test('a sign-in the portal did not start comes back without a session', async () => {
  // What the integration did before December 2026, and why it broke: the
  // authorization built by hand, without the portal's cookie.
  const vw = createFakeVolkswagen();
  const direct = vw.fetch;
  const skipPortalStart = async (url, init) =>
    String(url).includes('/services/redirect/authentication')
      ? new Response(null, {
          status: 302,
          headers: {
            location: `/content/euda/de/en/redirect.html?redirect=${encodeURIComponent(
              `https://identity.vwgroup.io/oidc/v1/authorize?client_id=${encodeURIComponent(CLIENT_ID)}&redirect_uri=${encodeURIComponent('https://eu-data-act.vwgroup-datahub.com/login')}&state=de__en__VOLKSWAGEN_PASSENGER_CARS`,
            )}`,
          },
        })
      : direct(url, init);
  await assert.rejects(
    login({ ...credentials, fetch: skipPortalStart }),
    (err) => err instanceof VwAuthError && err.message === 'no portal session',
  );
});

test('a portal that does not start the sign-in is reported', async () => {
  const vw = createFakeVolkswagen();
  const refuse = async (url, init) =>
    String(url).includes('/services/redirect/authentication')
      ? new Response('<html>AEM error</html>', { status: 500 })
      : vw.fetch(url, init);
  await assert.rejects(
    login({ ...credentials, fetch: refuse }),
    /did not start the sign-in \(HTTP 500\)/,
  );
});

test('the password is never sent to a host the portal should not send it to', async () => {
  const vw = createFakeVolkswagen({ signInHost: 'https://identity.example.com' });
  await assert.rejects(login({ ...credentials, fetch: vw.fetch }), /unknown host/);
  assert.ok(!vw.requests.some((r) => r.host === 'identity.example.com'));
});

test('the newer group identity provider is accepted as a sign-in host', async () => {
  const vw = createFakeVolkswagen({ signInHost: 'https://group.identity.vwgroup.io' });
  const url = await portalAuthorizeUrl(new WebSession({ fetch: vw.fetch }));
  assert.equal(new URL(url).host, 'group.identity.vwgroup.io');
});

test('the retired app client is not used any more', async () => {
  const vw = createFakeVolkswagen();
  await login({ ...credentials, fetch: vw.fetch });
  assert.ok(!vw.requests.some((r) => r.path.includes('a24fba63')));
  assert.ok(!vw.requests.some((r) => r.host === 'emea.bff.cariad.digital'));
});

test('the optional marketing consent is skipped through its callback', async () => {
  const vw = createFakeVolkswagen({ marketingConsent: true });
  const session = await login({ ...credentials, fetch: vw.fetch });
  assert.equal(session.jar.value('access_token', PORTAL_API), 'session-1');
});

test('a wrong password is an account error', async () => {
  const vw = createFakeVolkswagen();
  await assert.rejects(
    login({ ...credentials, password: 'wrong', fetch: vw.fetch }),
    (err) => err instanceof VwAuthError && /password/.test(err.userMessage.en),
  );
  assert.equal(vw.logins, 0);
});

test('an unknown account is an account error', async () => {
  const vw = createFakeVolkswagen();
  await assert.rejects(
    login({ ...credentials, email: 'nobody@example.com', fetch: vw.fetch }),
    (err) => err instanceof VwAuthError && /password/.test(err.userMessage.en),
  );
});

test('a portal never authorised in a browser says what to do', async () => {
  const vw = createFakeVolkswagen({ portalConsent: false });
  await assert.rejects(
    login({ ...credentials, fetch: vw.fetch }),
    (err) => err instanceof VwAuthError && /portal/.test(err.userMessage.en),
  );
});

test('missing credentials never reach Volkswagen', async () => {
  const vw = createFakeVolkswagen();
  await assert.rejects(login({ email: '', password: '', fetch: vw.fetch }), VwAuthError);
  assert.equal(vw.requests.length, 0);
});

test('form and script parsing', () => {
  const form = parseForm(
    '<form id="other"></form><form id="emailPasswordForm" action="/a?x=1&amp;y=2"><input name="hmac" value="h&#39;1"><input name="email"></form>',
    'emailPasswordForm',
  );
  assert.deepEqual(form, { action: '/a?x=1&y=2', data: { hmac: "h'1", email: '' } });
  assert.equal(parseForm('<html></html>', 'emailPasswordForm'), undefined);

  const template = parseTemplateModel(
    '<script>\n  templateModel: {"hmac":"h","nested":{"a":"}"}},\n  csrf_token: \'c\',\n</script>',
  );
  assert.deepEqual(template, { model: { hmac: 'h', nested: { a: '}' } }, csrf: 'c' });
  assert.equal(decodeEntities('&lt;a&gt; &#x41;'), '<a> A');
});

test('landing page and marketing callback detection', () => {
  const portal = 'https://eu-data-act.vwgroup-datahub.com';
  assert.equal(isPortalLandingPage(`${portal}/de/en/user.html`), true);
  assert.equal(isPortalLandingPage(`${portal}/content/euda/fr/fr/user.html`), true);
  assert.equal(isPortalLandingPage(`${portal}/login`), false);

  const callback = 'https://identity.vwgroup.io/oidc/v1/oauth/client/callback?a=1';
  const page = `https://identity.vwgroup.io/signin-service/v1/consent/marketing/x?callback=${encodeURIComponent(callback)}`;
  assert.equal(marketingConsentCallback(page), callback);
  // A callback elsewhere than on the identity provider is refused.
  const evil = `https://identity.vwgroup.io/signin-service/v1/consent/marketing/x?callback=${encodeURIComponent('https://evil.example/oidc/v1/oauth/client/callback')}`;
  assert.equal(marketingConsentCallback(evil), undefined);
  assert.equal(marketingConsentCallback(`${portal}/login`), undefined);
});

test('the cookie jar honors domains and expiries', () => {
  const jar = new CookieJar();
  const headers = new Headers();
  headers.append('set-cookie', 'a=1; Path=/');
  headers.append('set-cookie', 'b=2; Domain=.vwgroup.io; Path=/');
  jar.store('https://identity.vwgroup.io/x', { headers });
  assert.equal(jar.header('https://identity.vwgroup.io/y'), 'a=1; b=2');
  assert.equal(jar.header('https://other.vwgroup.io/'), 'b=2');
  assert.equal(jar.header('https://example.com/'), undefined);
  assert.equal(jar.value('b', 'https://identity.vwgroup.io/'), '2');

  const expire = new Headers();
  expire.append('set-cookie', 'a=; Max-Age=0');
  jar.store('https://identity.vwgroup.io/x', { headers: expire });
  assert.equal(jar.header('https://identity.vwgroup.io/y'), 'b=2');
});

test('signs in on the new portal host, even when the landing passes by the old one', async () => {
  const vw = createFakeVolkswagen({ legacyLanding: true });
  const session = await login({ ...credentials, fetch: vw.fetch });
  assert.equal(session.jar.value('access_token', PORTAL_API), 'session-1');
  const authorize = new URL(`https://identity.vwgroup.io${vw.requests[1].path}`);
  assert.equal(
    authorize.searchParams.get('redirect_uri'),
    'https://eu-data-act.vwgroup-datahub.com/login',
    'the code is bound to the new host',
  );
  assert.equal(
    isPortalLandingPage('https://eu-data-act.drivesomethinggreater.com/de/en/user.html'),
    true,
  );
  assert.equal(isPortalLandingPage('https://eu-data-act.example.org/de/en/user.html'), false);
});

for (const signInHost of ['https://identity.vwgroup.io', 'https://group.identity.vwgroup.io']) {
  test(`signs in through the newer single-form page on ${new URL(signInHost).host}`, async () => {
    const vw = createFakeVolkswagen({ singleForm: true, signInHost });
    const session = await login({ ...credentials, fetch: vw.fetch });
    assert.equal(session.jar.value('access_token', PORTAL_API), 'session-1');
    const submission = vw.requests.find((r) => r.method === 'POST');
    assert.equal(submission.host, new URL(signInHost).host, 'the password stays on that host');
    assert.equal(submission.path, '/u/login?state=auth0-state');
  });
}

test('a wrong password on the single-form page is an account error', async () => {
  const vw = createFakeVolkswagen({ singleForm: true });
  await assert.rejects(
    login({ ...credentials, password: 'wrong', fetch: vw.fetch }),
    (err) => err instanceof VwAuthError && /password/.test(err.userMessage.en),
  );
  assert.equal(vw.logins, 0);
});

test('the chained marketing consents are declined, page by page', async () => {
  const vw = createFakeVolkswagen({ singleForm: true, marketingChain: 3 });
  const session = await login({ ...credentials, fetch: vw.fetch });
  assert.equal(session.jar.value('access_token', PORTAL_API), 'session-1');
  // The fake refuses a skip that would opt into the optional channel.
  assert.deepEqual(vw.marketingDeclined, ['md-1', 'md-2', 'md-3']);
});

test('a terms page is left to the user, never accepted for them', async () => {
  const vw = createFakeVolkswagen({ singleForm: true, termsToAccept: true });
  await assert.rejects(
    login({ ...credentials, fetch: vw.fetch }),
    (err) => err instanceof VwAuthError && /browser/.test(err.userMessage.en),
  );
  assert.equal(vw.logins, 0);
});

test('the "Not now" answer keeps the status quo and declines everything else', () => {
  assert.deepEqual(
    marketingSkipForm({
      channels: [
        { channelId: '1', channelType: 'BOUND_TO_BASIC_AGREEMENT' },
        { channelId: '2', channelType: 'NOT_USED' },
        { channelId: '3', channelType: 'SOMETHING_NEW' },
        { channelType: 'BOUND_TO_BASIC_AGREEMENT' },
      ],
      state: 's',
      relayStateToken: 'r',
      mdKey: 'm',
    }),
    {
      channel1: 'true',
      channel2: 'not_used',
      channel3: 'not_used',
      state: 's',
      relayState: 'r',
      mdKey: 'm',
    },
  );
  assert.deepEqual(parseIdkData('<script>window._IDK = {"Data":{"a":"}"}};</script>'), { a: '}' });
});

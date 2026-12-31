// -----------------------------------------------------------------------------
// An in-memory Volkswagen: the identity provider (identity.vwgroup.io) and the
// EU Data Act portal, served through a `fetch` replacement. Tests never touch
// the network.
//
// The fake checks what the real sites need: the session cookies hop to hop,
// the CSRF / hmac values of the forms, the portal cookie on every API call.
// -----------------------------------------------------------------------------

import zlib from 'node:zlib';

export const VIN = 'WVWZZZE1ZMP012345';
const CLIENT = '9b58543e-1c15-4193-91d5-8a14145bebb0@apps_vw-dilab_com';
const IDENTITY = 'https://identity.vwgroup.io';
// The identity provider some brands moved to, with the newer sign-in page.
const GROUP_IDENTITY = 'https://group.identity.vwgroup.io';
const IDENTITY_ORIGINS = new Set([IDENTITY, GROUP_IDENTITY]);
const PORTAL = 'https://eu-data-act.vwgroup-datahub.com';
// The host Volkswagen left in November 2026: it 301s everything to the new one.
const LEGACY_PORTAL = 'https://eu-data-act.drivesomethinggreater.com';

/** A dataset of the portal, as its JSON document. */
export function sampleDataset({
  soc = 64,
  range = 251,
  chargeState = 'CHARGE_STATE_READY_FOR_CHARGING',
  plug = 'connected',
  targetSoc = 80,
  locked = true,
  doorOpen = false,
  at = '2026-10-17T08:00:00Z',
} = {}) {
  const point = (dataFieldName, value, key) => ({
    key: key ?? `${dataFieldName}-key`,
    dataFieldName,
    value: String(value),
    timestampUtc: at,
  });
  return {
    vin: VIN,
    Data: [
      // The ID.3 soc arrives under a generic name: only its GUID tells.
      point('value', soc, '506cb83e-f99f-3af3-bbeb-0429b69a78d9'),
      point('cruising_range_combined', range, '153e8c40-4c6c-3c17-a11b-0ecc35d55b81'),
      point('charging_state_report.current_charge_state', chargeState),
      point(
        'battery_state_report.charge_power',
        chargeState === 'CHARGE_STATE_CHARGING_HV_BATTERY' ? 11 : 0,
      ),
      point(
        'remaining_charging_time',
        chargeState === 'CHARGE_STATE_CHARGING_HV_BATTERY' ? 95 : 65535,
      ),
      point('charging_plug1_connectionstate', plug),
      point('settings.target_soc', targetSoc),
      // A dataset mixes snapshots: the larger mileage is the current one.
      point('mileage.value', 23450, 'mileage-a'),
      point('mileage.value', 23456, 'mileage-b'),
      point('outside_temperature', 2852),
      point('locked', locked),
      point('doors.0.open', doorOpen),
      point('doors.1.open', false),
      point('windows.0.open', false),
    ],
  };
}

/** A ZIP archive holding `document` as JSON (one deflated entry). */
// A valid 1×1 PNG: the picture the fake portal holds for the car.
export const CAR_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
export const CAR_IMAGE_PATH = `/media/vehicles/${VIN}/front_left.png`;

export function zipJson(document, name = 'dataset.json') {
  const data = zlib.deflateRawSync(Buffer.from(JSON.stringify(document)));
  const fileName = Buffer.from(name);
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0, 6);
  header.writeUInt16LE(8, 8);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(JSON.stringify(document).length, 22);
  header.writeUInt16LE(fileName.length, 26);
  header.writeUInt16LE(0, 28);
  return Buffer.concat([header, fileName, data]);
}

function reply(status, { body = '', headers = {}, cookies = [] } = {}) {
  const responseHeaders = new Headers(headers);
  for (const cookie of cookies) {
    responseHeaders.append('set-cookie', cookie);
  }
  let payload = body;
  if (typeof body === 'object' && !Buffer.isBuffer(body)) {
    payload = JSON.stringify(body);
    responseHeaders.set('content-type', 'application/json');
  }
  return new Response(status === 204 ? null : payload, { status, headers: responseHeaders });
}

const redirect = (location, cookies = []) => reply(302, { headers: { location }, cookies });

export function createFakeVolkswagen({
  email = 'driver@example.com',
  password = 'secret-password',
  vehicles = [
    {
      vin: VIN,
      nickName: 'Ma ID.3',
      modelName: 'ID.3',
      imageLocation: `${PORTAL}${CAR_IMAGE_PATH}`,
    },
  ],
  carImage = CAR_PNG,
  relationImage,
  legacyLanding = false,
  signInHost = IDENTITY,
  // The newer single-form sign-in (`/u/login`) instead of the classic one.
  singleForm = false,
  // How many marketing consent pages the newer sign-in chains, and whether it
  // shows a terms page the user must accept in a browser.
  marketingChain = 0,
  termsToAccept = false,
  datasets = [
    {
      name: 'request_20261017T0800.zip',
      createdOn: '2026-10-17T08:00:00Z',
      content: sampleDataset(),
    },
  ],
  dataRequest = true,
  portalConsent = true,
  marketingConsent = false,
} = {}) {
  const vw = {
    email,
    password,
    vehicles,
    datasets,
    dataRequest,
    portalConsent,
    marketingConsent,
    carImage,
    relationImage,
    legacyLanding,
    signInHost,
    singleForm,
    marketingChain,
    termsToAccept,
    marketingDeclined: [],
    listMovedTo: undefined,
    portalStarts: 0,
    requests: [],
    logins: 0,
    validSessions: new Set(),
    expiredAnswer: 401,

    /** Add a dataset delivered at `createdOn`. */
    deliver(content, createdOn) {
      this.datasets.push({ name: `request_${createdOn}.zip`, createdOn, content });
    },
    expireSessions() {
      this.validSessions.clear();
    },
    count(pathPart) {
      return this.requests.filter((r) => r.path.includes(pathPart)).length;
    },
  };

  // The state of the sign-in the portal started, carried through to its callback.
  let pendingPortalState;

  async function handle(url, init) {
    const method = init.method ?? 'GET';
    const headers = new Headers(init.headers);
    const form = headers.get('content-type')?.includes('form')
      ? new URLSearchParams(init.body)
      : null;
    const cookies = headers.get('cookie') ?? '';
    vw.requests.push({ method, host: url.host, path: url.pathname + url.search, headers });
    const signin = `/signin-service/v1/${CLIENT}`;

    // --- Identity provider -------------------------------------------------
    if (
      IDENTITY_ORIGINS.has(url.origin) &&
      (url.pathname === '/oidc/v1/authorize' || url.pathname === '/authorize')
    ) {
      if (url.searchParams.get('client_id') !== CLIENT) {
        return reply(403, { body: 'tenant misconfiguration' });
      }
      if (url.searchParams.get('redirect_uri') !== `${PORTAL}/login`) {
        return reply(400);
      }
      pendingPortalState = url.searchParams.get('state');
      if (vw.singleForm) {
        return redirect('/u/login?state=auth0-state', ['auth0=idp-session; Path=/; HttpOnly']);
      }
      return redirect(`${signin}?relayState=relay-1`, ['SESSION=idp-session; Path=/; HttpOnly']);
    }
    // --- Newer sign-in (Auth0 universal login) ---------------------------
    if (IDENTITY_ORIGINS.has(url.origin) && url.pathname === '/u/login') {
      requireCookie(cookies, 'auth0=idp-session');
      if (method === 'GET') {
        // No action attribute: the browser posts to the page URL.
        return reply(200, {
          body: `<html><form method="POST"><input type="hidden" name="state" value="auth0-state"><input name="username"><input name="password" type="password"><button>Continue</button></form></html>`,
        });
      }
      if (url.searchParams.get('state') !== 'auth0-state' || form.get('state') !== 'auth0-state') {
        return reply(400, { body: '<html>Invalid state</html>' });
      }
      if (form.get('username') !== vw.email || form.get('password') !== vw.password) {
        return reply(400, { body: '<html>Wrong email or password</html>' });
      }
      return redirect('/authorize/resume?state=auth0-state');
    }
    if (IDENTITY_ORIGINS.has(url.origin) && url.pathname === '/authorize/resume') {
      if (vw.termsToAccept) return redirect('/v2/login/ui/terms-and-conditions?state=auth0-state');
      if (vw.marketingChain > 0)
        return redirect('/v2/login/ui/marketing-consent?state=auth0-state');
      return redirect(`${PORTAL}/login?code=auth-code&state=${pendingPortalState}`);
    }
    if (IDENTITY_ORIGINS.has(url.origin) && url.pathname.startsWith('/v2/login/ui/terms')) {
      if (method !== 'GET') throw new Error('legal terms must never be accepted for the user');
      return reply(200, {
        body: `<html><script>window._IDK = {"Data":{"state":"auth0-state","relayStateToken":"relay","countryOfResidence":"FR"}};</script></html>`,
      });
    }
    const marketingPage = (n) => {
      const data = {
        channels: [
          { channelId: '1', channelType: 'BOUND_TO_BASIC_AGREEMENT' },
          { channelId: '2', channelType: 'OPTIONAL_MARKETING' },
        ],
        state: 'auth0-state',
        relayStateToken: 'relay',
        mdKey: `md-${n}`,
        mdLanguage: 'fr',
      };
      return reply(200, {
        body: `<html><script>window._IDK = {"Data":${JSON.stringify(data)}};</script></html>`,
      });
    };
    if (IDENTITY_ORIGINS.has(url.origin) && url.pathname === '/v2/login/ui/marketing-consent') {
      return marketingPage(vw.marketingDeclined.length + 1);
    }
    if (
      IDENTITY_ORIGINS.has(url.origin) &&
      url.pathname === '/v2/login/ui/marketing-consent/skip'
    ) {
      const expected = `md-${vw.marketingDeclined.length + 1}`;
      if (
        form.get('mdKey') !== expected ||
        form.get('state') !== 'auth0-state' ||
        form.get('channel1') !== 'true' ||
        form.get('channel2') !== 'not_used'
      ) {
        return reply(500, { body: '<html>Bad skip</html>' });
      }
      vw.marketingDeclined.push(expected);
      // A chain: the next consent page, until the last, then on to the portal.
      if (vw.marketingDeclined.length < vw.marketingChain) {
        return marketingPage(vw.marketingDeclined.length + 1);
      }
      return redirect(`${PORTAL}/login?code=auth-code&state=${pendingPortalState}`);
    }

    if (url.origin === IDENTITY && url.pathname === signin) {
      requireCookie(cookies, 'SESSION=idp-session');
      return reply(200, {
        body: `<html><form id="emailPasswordForm" method="POST" action="${signin}/login/identifier">
<input type="hidden" name="_csrf" value="csrf-1"/><input type="hidden" name="relayState" value="relay-1"/>
<input type="hidden" name="hmac" value="hmac-1"/><input type="email" name="email" value=""/></form></html>`,
      });
    }
    if (url.origin === IDENTITY && url.pathname === `${signin}/login/identifier`) {
      requireCookie(cookies, 'SESSION=idp-session');
      if (form.get('_csrf') !== 'csrf-1' || form.get('hmac') !== 'hmac-1') {
        return reply(403);
      }
      const known = form.get('email') === vw.email;
      return reply(303, {
        headers: { location: `${signin}/login/authenticate?relayState=relay-1&known=${known}` },
      });
    }
    if (url.origin === IDENTITY && url.pathname === `${signin}/login/authenticate`) {
      if (method === 'GET') {
        const model = {
          hmac: 'hmac-2',
          relayState: 'relay-1',
          postAction: 'login/authenticate',
          identifierUrl: 'login/identifier',
          emailPasswordForm: { email: vw.email, nested: { ok: true } },
          ...(url.searchParams.get('known') === 'false'
            ? { registerCredentialsPath: 'register' }
            : {}),
          ...(url.searchParams.get('error') ? { error: url.searchParams.get('error') } : {}),
        };
        return reply(200, {
          body: `<html><script>window._IDK = {\n  templateModel: ${JSON.stringify(model)},\n  csrf_token: 'csrf-2',\n};</script></html>`,
        });
      }
      if (form.get('_csrf') !== 'csrf-2' || form.get('hmac') !== 'hmac-2') {
        return reply(403);
      }
      if (form.get('password') !== vw.password) {
        return reply(303, {
          headers: {
            location: `${signin}/login/authenticate?relayState=relay-1&error=login.errors.password_invalid`,
          },
        });
      }
      return redirect(`${IDENTITY}/oidc/v1/oauth/sso?userId=user-1`);
    }
    if (url.origin === IDENTITY && url.pathname === '/oidc/v1/oauth/sso') {
      if (!vw.portalConsent) {
        return redirect(`${IDENTITY}/signin-service/v1/consent/users/user-1?scopes=cars`);
      }
      if (vw.marketingConsent) {
        const callback = `${IDENTITY}/oidc/v1/oauth/client/callback?state=s&user=user-1`;
        return redirect(
          `${IDENTITY}/signin-service/v1/consent/marketing/user-1?callback=${encodeURIComponent(callback)}`,
        );
      }
      return redirect(`${PORTAL}/login?code=auth-code&state=${pendingPortalState}`);
    }
    if (url.origin === IDENTITY && url.pathname.includes('/consent/marketing/')) {
      throw new Error('the optional marketing consent page must be skipped, not fetched');
    }
    if (url.origin === IDENTITY && url.pathname.includes('/consent/')) {
      return reply(200, { body: '<html>Allow Gladys to use your data? consent-screen</html>' });
    }
    if (url.origin === IDENTITY && url.pathname === '/oidc/v1/oauth/client/callback') {
      return redirect(`${PORTAL}/login?code=auth-code&state=${pendingPortalState}`);
    }

    // --- Portal ------------------------------------------------------------
    if (url.origin === LEGACY_PORTAL) {
      throw new Error('the old portal host must not be requested any more');
    }
    // Since December 2026 the portal starts the sign-in itself: it sets the
    // cookie its callback checks, and hands over the authorization URL it
    // built (its state, its nonce) through a redirect page.
    if (url.origin === PORTAL && url.pathname === '/services/redirect/authentication') {
      if (headers.get('referer') !== `${PORTAL}/de/en/login.html`) {
        return reply(500, { body: '<html>AEM error</html>' });
      }
      if (url.searchParams.get('brand') !== 'VOLKSWAGEN_PASSENGER_CARS') return reply(400);
      vw.portalStarts += 1;
      const portalState = `portal-state-${vw.portalStarts}`;
      const authorize = new URL('/oidc/v1/authorize', vw.signInHost);
      authorize.search = new URLSearchParams({
        client_id: CLIENT,
        response_type: 'code',
        scope: 'openid cars profile',
        state: portalState,
        redirect_uri: `${PORTAL}/login`,
        prompt: 'login',
        nonce: `nonce-${vw.portalStarts}`,
      }).toString();
      return redirect(
        `/content/euda/de/en/redirect.html?redirect=${encodeURIComponent(authorize)}`,
        [`portal-login=${portalState}; Path=/; Secure; HttpOnly`],
      );
    }
    if (url.origin === PORTAL && url.pathname.endsWith('/redirect.html')) {
      throw new Error('the redirect page only carries the URL: it need not be fetched');
    }
    if (url.origin === PORTAL && url.pathname === '/login') {
      if (url.searchParams.get('code') !== 'auth-code') {
        return reply(400);
      }
      return redirect(
        `/services/callbacklogin?state=${encodeURIComponent(url.searchParams.get('state'))}`,
        ['login-flow=1; Path=/'],
      );
    }
    if (url.origin === PORTAL && url.pathname === '/services/callbacklogin') {
      // Like the real portal: a sign-in it did not start (no cookie of its
      // own, or another state) comes back to the landing page without a
      // session.
      const started = cookies.match(/portal-login=([^;]+)/)?.[1];
      if (!started || started !== url.searchParams.get('state')) {
        return redirect('/de/en/user.html');
      }
      vw.logins += 1;
      const session = `session-${vw.logins}`;
      vw.validSessions.add(session);
      // During the migration the landing page may still be on the old host.
      const landing = vw.legacyLanding ? `${LEGACY_PORTAL}/de/en/user.html` : '/de/en/user.html';
      return redirect(landing, [`access_token=${session}; Path=/; Secure; HttpOnly`]);
    }
    if (
      url.origin === PORTAL &&
      (url.pathname === CAR_IMAGE_PATH || url.pathname === vw.relationImage)
    ) {
      if (!vw.validSessions.has(cookies.match(/access_token=([^;]+)/)?.[1])) {
        return reply(401);
      }
      return reply(200, { body: vw.carImage, headers: { 'content-type': 'image/png' } });
    }
    if (url.origin === PORTAL && url.pathname.endsWith('/user.html')) {
      throw new Error('the heavy portal landing page must not be fetched');
    }
    if (url.origin === PORTAL && url.pathname.startsWith('/proxy_api/')) {
      const session = cookies.match(/access_token=([^;]+)/)?.[1];
      if (!vw.validSessions.has(session)) {
        return vw.expiredAnswer === 500
          ? reply(500, { body: '<html>AEM error</html>' })
          : reply(401);
      }
      if (url.pathname === '/proxy_api/consent/me/vehicles') {
        return reply(200, { body: vw.vehicles });
      }
      const relation = url.pathname.match(/^\/proxy_api\/vum\/v2\/users\/me\/relations\/([^/]+)$/);
      if (relation) {
        if (!vw.vehicles.some((v) => v.vin === relation[1])) return reply(404);
        return reply(200, {
          body: {
            relation: {
              vehicleNickname: 'Ma ID.3',
              role: 'PRIMARY_USER',
              ...(vw.relationImage ? { vehicleImage: { url: vw.relationImage } } : {}),
            },
          },
        });
      }
      const match = url.pathname.match(/\/vehicles\/([^/]+)\//);
      if (!match || !vw.vehicles.some((v) => v.vin === match[1])) {
        return reply(404);
      }
      if (url.pathname.endsWith('/metadata/partial')) {
        return vw.dataRequest ? reply(200, { body: { Identifier: 'req-1' } }) : reply(404);
      }
      if (url.pathname.endsWith('/req-1/list')) {
        if (vw.listMovedTo) return reply(301, { headers: { location: vw.listMovedTo } });
        if (headers.get('type') !== 'partial') return reply(400);
        if (vw.datasets.length === 0) return reply(404, { body: 'No files available' });
        return reply(200, {
          body: [
            ...vw.datasets.map(({ name, createdOn }) => ({ name, createdOn })),
            { name: 'request_asleep_no_content_found.zip', createdOn: '2026-10-17T09:00:00Z' },
          ],
        });
      }
      if (url.pathname.endsWith('/req-1/download')) {
        const dataset = vw.datasets.find((d) => d.name === headers.get('filename'));
        return dataset ? reply(200, { body: zipJson(dataset.content) }) : reply(404);
      }
    }
    return reply(404);
  }

  vw.fetch = async (input, init = {}) => {
    if (init.redirect !== 'manual') {
      throw new Error('the sign-in must follow redirects by hand');
    }
    return handle(new URL(input), init);
  };
  return vw;
}

function requireCookie(cookies, expected) {
  if (!cookies.includes(expected)) {
    throw new Error(`missing cookie ${expected}`);
  }
}

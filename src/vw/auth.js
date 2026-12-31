// -----------------------------------------------------------------------------
// Sign-in to the Volkswagen EU Data Act portal.
//
// Volkswagen retired the OAuth client of the ID. app API on 2026-06-01 (its
// sign-in now answers HTTP 403). What remains open to third parties is the
// portal Volkswagen runs for the EU Data Act
// (https://eu-data-act.vwgroup-datahub.com): read-only datasets of the
// car, delivered every 15 minutes, with the same account as the Volkswagen
// app. This flow follows the open-source ioBroker.vw-connect and evcc
// clients:
//   1. the portal starts the sign-in: it sets the cookies its callback checks
//      at the end, and hands over the OpenID authorization URL of its own
//      client (since December 2026, a sign-in started anywhere else comes
//      back without a session);
//   2. that authorization on identity.vwgroup.io serves the email form, then
//      the password page;
//   3. after the password, the redirects go back to the portal, whose
//      callback sets the session cookies (`access_token` among them);
//   4. the flow stops before the portal's landing page, which is not needed.
// The session IS the cookie jar: the API calls carry its cookies.
//
// Every URL, client id and header lives here and in src/vw/client.js, so a
// change on Volkswagen's side is fixed in one place.
// -----------------------------------------------------------------------------

import { WebSession, hostOf } from './http.js';
import { httpsFetch } from './transport.js';

// Volkswagen moved the portal from eu-data-act.drivesomethinggreater.com in
// November 2026: the old host answers every API call with a 301 to a path
// that does not exist. Every request goes to the new host; the sign-in
// redirects may still pass through the old one during the migration, so the
// landing checks accept both (as ioBroker.vw-connect and evcc do).
export const PORTAL_URL = 'https://eu-data-act.vwgroup-datahub.com';
const LEGACY_PORTAL_URL = 'https://eu-data-act.drivesomethinggreater.com';
const PORTAL_ORIGINS = new Set([PORTAL_URL, LEGACY_PORTAL_URL]);
export const IDENTITY_URL = 'https://identity.vwgroup.io';

// OpenID client of the portal for Volkswagen passenger cars (the ID. range).
export const CLIENT_ID = '9b58543e-1c15-4193-91d5-8a14145bebb0@apps_vw-dilab_com';
const BRAND = 'VOLKSWAGEN_PASSENGER_CARS';
// Where the portal starts a sign-in; it refuses one without its own login
// page as referer.
const PORTAL_SIGN_IN = `${PORTAL_URL}/services/redirect/authentication`;
const PORTAL_LOGIN_PAGE = `${PORTAL_URL}/de/en/login.html`;
// The identity providers the portal may send the sign-in to: the classic one,
// and the newer one some brands moved to. The password goes nowhere else.
const IDENTITY_HOSTS = new Set(['identity.vwgroup.io', 'group.identity.vwgroup.io']);
export const USER_AGENT = 'Gladys-Volkswagen (+https://github.com/PhilippeMA/Gladys-volkswagen)';

const WEB_HEADERS = {
  'user-agent': USER_AGENT,
  accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'accept-language': 'en-US,en;q=0.9',
};

/**
 * The account cannot sign in: wrong credentials, portal consent missing,
 * locked account... Retrying will not help until the user acts, unlike a
 * network failure. `userMessage` is the multi-language text shown in Gladys.
 */
export class VwAuthError extends Error {
  constructor(message, userMessage) {
    super(message);
    this.name = 'VwAuthError';
    this.userMessage = userMessage ?? {
      en: `Volkswagen sign-in failed: ${message}`,
      fr: `Échec de la connexion Volkswagen : ${message}`,
    };
  }
}

export const MESSAGES = {
  missingCredentials: {
    en: 'Enter the email address and the password of your Volkswagen account.',
    fr: 'Renseignez l’adresse e-mail et le mot de passe de votre compte Volkswagen.',
  },
  badCredentials: {
    en: 'Volkswagen sign-in refused: check the email address and the password.',
    fr: 'Connexion Volkswagen refusée : vérifiez l’adresse e-mail et le mot de passe.',
  },
  portalConsent: {
    en: 'Sign in once to the Volkswagen EU Data Act portal in a browser and accept its terms (see the documentation).',
    fr: 'Connectez-vous une fois au portail EU Data Act de Volkswagen dans un navigateur et acceptez ses conditions (voir la documentation).',
  },
  throttled: {
    en: 'Too many sign-in attempts: Volkswagen blocks the account for a while.',
    fr: 'Trop de tentatives de connexion : Volkswagen bloque le compte pour un moment.',
  },
  locked: {
    en: 'The Volkswagen account is locked or disabled.',
    fr: 'Le compte Volkswagen est verrouillé ou désactivé.',
  },
};

// --- HTML parsing (no dependency: the pages are small and stable enough) -----

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'", '#x27': "'" };

export function decodeEntities(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (match, entity) => {
    const key = entity.toLowerCase();
    if (ENTITIES[key] !== undefined) {
      return ENTITIES[key];
    }
    if (key.startsWith('#x')) {
      return String.fromCodePoint(parseInt(key.slice(2), 16));
    }
    if (key.startsWith('#')) {
      return String.fromCodePoint(parseInt(key.slice(1), 10));
    }
    return match;
  });
}

function attribute(tag, name) {
  const match = tag.match(new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i'));
  if (!match) {
    return undefined;
  }
  return decodeEntities(match[2] ?? match[3]);
}

/**
 * The `action` and the `<input>` values of the form whose id is `formId`
 * (the first form when `formId` is omitted), or undefined.
 */
export function parseForm(html, formId) {
  for (const [formHtml] of html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/gi)) {
    const openTag = formHtml.match(/<form\b[^>]*>/i)[0];
    if (formId !== undefined && attribute(openTag, 'id') !== formId) {
      continue;
    }
    const data = {};
    for (const [input] of formHtml.matchAll(/<input\b[^>]*>/gi)) {
      const name = attribute(input, 'name');
      if (name) {
        data[name] = attribute(input, 'value') ?? '';
      }
    }
    return { action: attribute(openTag, 'action'), data };
  }
  return undefined;
}

/**
 * The identity pages carry their form state in a script object,
 * `templateModel: {...}`, plus `csrf_token: '...'`. The object is read by
 * brace matching: it holds nested objects.
 */
export function parseTemplateModel(html) {
  const model = jsonObjectAfter(html, 'templateModel');
  if (!model) {
    return undefined;
  }
  const csrf = html.match(/csrf_token\s*[:=]\s*['"]([^'"]+)['"]/);
  return { model, csrf: csrf ? csrf[1] : undefined };
}

/**
 * The newer sign-in pages (`/u/login`, `/v2/login/ui/...`) are scripts: their
 * form state lives in `window._IDK = { Data: {...} }`. Resolves that Data.
 */
export function parseIdkData(html) {
  return jsonObjectAfter(html, 'window._IDK')?.Data;
}

/** The JSON object that follows `marker` in a page, read by brace matching. */
function jsonObjectAfter(html, marker) {
  const index = html.indexOf(marker);
  const start = index < 0 ? -1 : html.indexOf('{', index);
  if (start < 0) {
    return undefined;
  }
  let depth = 0;
  let inString = false;
  for (let i = start; i < html.length; i += 1) {
    const char = html[i];
    if (inString) {
      if (char === '\\') i += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') {
      inString = true;
    } else if (char === '{') {
      depth += 1;
    } else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

// --- Landing pages ------------------------------------------------------------

/** True for an https URL on the portal, new or old host. */
export function isPortalUrl(url) {
  return PORTAL_ORIGINS.has(new URL(url).origin);
}

/** The portal page the sign-in ends on (`/<country>/<language>/user.html`). */
export function isPortalLandingPage(url) {
  const target = new URL(url);
  return (
    isPortalUrl(target) &&
    /^\/(?:content\/euda\/)?[a-z]{2}\/[a-z]{2}\/user\.html$/.test(target.pathname)
  );
}

/**
 * Volkswagen sometimes shows an OPTIONAL marketing-consent page after a
 * successful sign-in. Its URL embeds the callback that completes the sign-in
 * without consenting: resolve it, or undefined for any other URL. Only a
 * callback on the identity provider itself is accepted.
 */
export function marketingConsentCallback(url) {
  const page = new URL(url);
  if (page.origin !== IDENTITY_URL || !/\/consent\/marketing\//i.test(page.pathname)) {
    return undefined;
  }
  const callback = page.searchParams.get('callback');
  if (!callback || !URL.canParse(callback)) {
    return undefined;
  }
  const target = new URL(callback);
  const validPath =
    target.pathname === '/oidc/v1/oauth/client/callback' ||
    target.pathname === '/oidc/v1/oauth/client/callback/success';
  if (target.origin !== IDENTITY_URL || !validPath) {
    return undefined;
  }
  target.search = target.searchParams.toString();
  return target.toString();
}

/** The marketing consent page of the newer sign-in (one page per consent). */
function isMarketingConsentPage(url) {
  const page = new URL(url);
  return (
    IDENTITY_HOSTS.has(page.host) && /^\/v2\/login\/ui\/marketing-consent\b/.test(page.pathname)
  );
}

/**
 * The "Not now" answer of a marketing consent page, from its _IDK data: the
 * channels bound to the basic agreement keep their status quo, every other
 * channel is declined. Never consents to anything new (as evcc does).
 */
export function marketingSkipForm(data) {
  const form = {};
  for (const channel of Array.isArray(data?.channels) ? data.channels : []) {
    if (channel?.channelId) {
      form[`channel${channel.channelId}`] =
        channel.channelType === 'BOUND_TO_BASIC_AGREEMENT' ? 'true' : 'not_used';
    }
  }
  const fields = {
    state: data?.state,
    relayState: data?.relayStateToken,
    mdKey: data?.mdKey,
    mdLanguage: data?.mdLanguage,
  };
  for (const [key, value] of Object.entries(fields)) {
    if (value) form[key] = value;
  }
  return form;
}

/** The account-side reason of a sign-in that ended back on the identity pages. */
function failureFrom(url, html = '') {
  const page = new URL(url);
  const code = page.searchParams.get('error') ?? parseTemplateModel(html)?.model?.error ?? '';
  const text = typeof code === 'string' ? code : JSON.stringify(code);
  if (/password_invalid|email_invalid|identifier|user_id/i.test(text)) {
    return new VwAuthError(text, MESSAGES.badCredentials);
  }
  if (/throttle|rate_limit|too_many/i.test(text)) {
    return new VwAuthError(text, MESSAGES.throttled);
  }
  if (/account_disabled|locked|blocked/i.test(text)) {
    return new VwAuthError(text, MESSAGES.locked);
  }
  return new VwAuthError(text || `sign-in stopped on ${page.pathname}`, MESSAGES.portalConsent);
}

// --- Sign-in --------------------------------------------------------------------

/**
 * Ask the portal to start a sign-in. It sets the cookies its callback will
 * check, then redirects to a page carrying the OpenID authorization URL to
 * follow (`.../redirect.html?redirect=<url>`): resolves that URL, as the
 * portal built it (its state, its nonce), once checked to lead to a
 * Volkswagen identity provider with the portal's own client and callback.
 */
export async function portalAuthorizeUrl(web) {
  const start = new URL(PORTAL_SIGN_IN);
  start.search = new URLSearchParams({ brand: BRAND, method: 'login' }).toString();
  const first = await web.request('GET', start.toString(), {
    headers: { referer: PORTAL_LOGIN_PAGE },
  });
  const handOver = (url) => isPortalUrl(url) && new URL(url).searchParams.has('redirect');
  const hop = await web.follow(start.toString(), first, { stopBefore: handOver });
  const redirect = new URL(hop.stoppedAt ?? hop.url).searchParams.get('redirect');
  if (!redirect) {
    throw new Error(
      `The Volkswagen portal did not start the sign-in (HTTP ${hop.response.status})`,
    );
  }
  const target = new URL(redirect, PORTAL_URL);
  if (
    target.protocol !== 'https:' ||
    !IDENTITY_HOSTS.has(target.host) ||
    target.username ||
    target.password
  ) {
    throw new Error(`The Volkswagen portal sent the sign-in to an unknown host (${target.host})`);
  }
  const callback = target.searchParams.get('redirect_uri');
  if (target.searchParams.get('client_id') !== CLIENT_ID || !callback || !isPortalUrl(callback)) {
    throw new Error('The Volkswagen portal sent an unexpected sign-in request');
  }
  return target.toString();
}

/**
 * Run the complete sign-in with the account email and password. Resolves the
 * WebSession holding the portal cookies. Throws VwAuthError when the account
 * itself is refused.
 */
export async function login({ email, password, fetch: fetchImpl = httpsFetch, logger }) {
  if (!email || !password) {
    throw new VwAuthError('missing credentials', MESSAGES.missingCredentials);
  }
  const web = new WebSession({ fetch: fetchImpl, headers: WEB_HEADERS });

  // 1. The portal starts the sign-in, then its OpenID authorization serves
  // the email page. One cookie jar for the whole flow: the portal checks at
  // the end the cookies it set at the start.
  const authorize = await portalAuthorizeUrl(web);
  const first = await web.request('GET', authorize, { headers: { referer: PORTAL_LOGIN_PAGE } });
  const signInPage = await web.follow(authorize, first);
  if (signInPage.response.status !== 200) {
    throw new Error(
      `Volkswagen sign-in page unavailable (HTTP ${signInPage.response.status}, ${hostOf(signInPage.url)})`,
    );
  }
  const signInHtml = await signInPage.response.text();

  // 2. The credentials, on whichever sign-in page Volkswagen serves the
  // account: the classic two steps (email, then password), or the newer
  // single form (`/u/login`) it is moving accounts to.
  const afterPassword = /^\/u\/login\b/.test(new URL(signInPage.url).pathname)
    ? await singleFormSignIn(web, signInPage.url, signInHtml, { email, password })
    : await classicSignIn(web, signInPage.url, signInHtml, { email, password });

  // 3. The redirects lead back to the portal, which sets the session cookies.
  // Stop before its landing page; decline the optional marketing consents.
  await reachPortal(web, afterPassword);
  // The cookie must be valid on the new host: every API call goes there.
  if (!web.jar.value('access_token', `${PORTAL_URL}/proxy_api/`)) {
    throw new VwAuthError('no portal session', MESSAGES.portalConsent);
  }
  logger?.info('Signed in to the Volkswagen EU Data Act portal');
  return web;
}

/**
 * The classic sign-in: the email form, then the password page. Resolves
 * `{ url, response }` of the password submission.
 */
async function classicSignIn(web, pageUrl, html, { email, password }) {
  const emailForm = parseForm(html, 'emailPasswordForm') ?? parseForm(html);
  const emailTemplate = parseTemplateModel(html);
  const emailFields = {
    ...(emailForm?.data ?? {}),
    ...pick(emailTemplate?.model, ['hmac', 'relayState']),
  };
  if (emailTemplate?.csrf && !emailFields._csrf) {
    emailFields._csrf = emailTemplate.csrf;
  }
  if (!emailForm?.action || !emailFields.hmac || !emailFields._csrf) {
    throw new Error('Volkswagen sign-in page not recognized (the layout may have changed)');
  }

  const identifierUrl = new URL(emailForm.action, pageUrl).toString();
  const afterEmail = await web.request('POST', identifierUrl, {
    form: { ...emailFields, email },
    headers: { referer: pageUrl },
  });
  const passwordPage = await web.follow(identifierUrl, afterEmail);
  const passwordHtml = await passwordPage.response.text();
  const template = parseTemplateModel(passwordHtml);
  const model = template?.model ?? {};
  if (passwordPage.response.status >= 400 || model.error || model.errorCode) {
    throw failureFrom(passwordPage.url, passwordHtml);
  }
  if (model.registerCredentialsPath === 'register') {
    throw new VwAuthError('unknown account', MESSAGES.badCredentials);
  }
  if (!model.hmac || !model.relayState) {
    throw new Error('Volkswagen password page not recognized (the layout may have changed)');
  }
  // The password goes where the email went, `identifierUrl` -> `postAction`.
  const passwordForm = parseForm(passwordHtml);
  const authenticateUrl =
    model.identifierUrl && model.postAction && identifierUrl.includes(model.identifierUrl)
      ? identifierUrl.replace(model.identifierUrl, model.postAction)
      : new URL(
          passwordForm?.action ?? passwordPage.url.split('?')[0],
          passwordPage.url,
        ).toString();
  const response = await web.request('POST', authenticateUrl, {
    form: {
      _csrf: template.csrf ?? passwordForm?.data?._csrf ?? '',
      relayState: model.relayState,
      hmac: model.hmac,
      email,
      password,
    },
    headers: { referer: passwordPage.url },
  });
  return { url: authenticateUrl, response };
}

/**
 * The newer single-form sign-in (`/u/login`): email, password and the page's
 * `state` in one submission, to the identity host serving the page only.
 * Resolves `{ url, response }` of that submission.
 */
async function singleFormSignIn(web, pageUrl, html, { email, password }) {
  const page = new URL(pageUrl);
  if (page.protocol !== 'https:' || !IDENTITY_HOSTS.has(page.host)) {
    throw new Error(`Unexpected Volkswagen sign-in host (${page.host})`);
  }
  const state = parseForm(html)?.data?.state || parseIdkData(html)?.state;
  if (!state) {
    throw new Error('Volkswagen sign-in page not recognized (the layout may have changed)');
  }
  const url = `https://${page.host}/u/login?state=${encodeURIComponent(state)}`;
  const response = await web.request('POST', url, {
    form: { state, username: email, password },
    headers: { referer: pageUrl },
  });
  // Wrong credentials: the page is served again, with an error status.
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    throw new VwAuthError(`sign-in refused (HTTP ${response.status})`, MESSAGES.badCredentials);
  }
  if (response.status === 429) {
    throw new VwAuthError('throttled', MESSAGES.throttled);
  }
  if (response.status < 300 || response.status >= 400) {
    throw new Error(`Volkswagen sign-in answered HTTP ${response.status}`);
  }
  return { url, response };
}

/**
 * Follow the redirects after the password back to the portal, stopping
 * before its landing page. The classic marketing consent is skipped through
 * its callback; the newer one (a chain of pages, one per consent) is
 * declined page by page. Any other page (country, terms, data consent) is a
 * legal step left to the user, in a browser: reported, never accepted here.
 */
async function reachPortal(web, { url, response }) {
  const follow = (from, first) =>
    web.follow(from, first, {
      stopBefore: isPortalLandingPage,
      rewrite: (next) => marketingConsentCallback(next) ?? next,
    });
  let landing = await follow(url, response);
  const declined = new Set();
  for (;;) {
    const html = landing.stoppedAt ? '' : await landing.response.text();
    const end = new URL(landing.stoppedAt ?? landing.url);
    if (isPortalUrl(end)) {
      if (!landing.stoppedAt && landing.response.status >= 400) {
        throw new Error(
          `The Volkswagen portal refused the sign-in (HTTP ${landing.response.status})`,
        );
      }
      return;
    }
    const data = isMarketingConsentPage(end) ? parseIdkData(html) : undefined;
    const pageKey = data ? `${data.mdKey ?? ''}` : undefined;
    if (!data || declined.has(pageKey) || declined.size >= 10) {
      throw failureFrom(end.toString(), html);
    }
    declined.add(pageKey);
    // Absolute path: in a chain, the current page already is .../skip.
    const skipUrl = new URL('/v2/login/ui/marketing-consent/skip', end).toString();
    const answer = await web.request('POST', skipUrl, {
      form: marketingSkipForm(data),
      headers: { referer: end.toString() },
    });
    landing = await follow(skipUrl, answer);
  }
}

function pick(object, keys) {
  const picked = {};
  for (const key of keys) {
    if (object?.[key]) {
      picked[key] = object[key];
    }
  }
  return picked;
}

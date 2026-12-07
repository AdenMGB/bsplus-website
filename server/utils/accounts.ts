import type { H3Event } from 'h3';
import { getRequestHost } from 'h3';
import { getSiteIntegrationSettings } from './site-integrations';

const PRODUCTION_ACCOUNTS_PUBLIC_URL = 'https://accounts.betterseqta.org';
const PRODUCTION_ACCOUNTS_SERVER_URL = 'https://worker.accounts.betterseqta.org';
const ACCOUNTS_FORWARDED_HOST = 'accounts.betterseqta.org';

/** Browser-facing authorize/login links */
export const ACCOUNTS_OAUTH_BASE_URL = PRODUCTION_ACCOUNTS_PUBLIC_URL;

export interface AccountsCredentials {
  apiKey: string;
  url: string;
}

export interface AccountsTokenResponse {
  access_token: string;
  expires_in?: number;
  token_type?: string;
  refresh_token?: string;
  error?: string;
  [key: string]: any;
}

export interface AccountsUserInfo {
  id: string;
  username: string;
  displayName?: string;
  pfpUrl?: string;
  admin_level?: number;
  [key: string]: any;
}

function getCloudflareEnv(event?: H3Event | null) {
  return (
    (event as any)?.context?.cloudflare?.env ??
    (event as any)?.req?.runtime?.cloudflare?.env ??
    (globalThis as any).__env__ ??
    null
  );
}

export interface WebsiteOAuthConfig {
  oauthClientId: string;
  oauthClientSecret: string;
  oauthRedirectUri: string;
}

/** Prefer Worker secrets (runtime); fall back to Nitro runtimeConfig (build-time .env). */
export function getWebsiteOAuthConfig(event?: H3Event | null): WebsiteOAuthConfig {
  const cfEnv = getCloudflareEnv(event);
  let runtime: { oauthClientId?: string; oauthClientSecret?: string; oauthRedirectUri?: string } = {};
  try {
    runtime = useRuntimeConfig(event as H3Event);
  } catch {
    // Outside request context (tests)
  }

  const pick = (cfKey: string, runtimeKey: keyof typeof runtime) =>
    String(cfEnv?.[cfKey] ?? runtime[runtimeKey] ?? '').trim();

  return {
    oauthClientId: pick('NUXT_OAUTH_CLIENT_ID', 'oauthClientId'),
    oauthClientSecret: pick('NUXT_OAUTH_CLIENT_SECRET', 'oauthClientSecret'),
    oauthRedirectUri: pick('NUXT_OAUTH_REDIRECT_URI', 'oauthRedirectUri'),
  };
}

export function isLocalServiceUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.endsWith('.localhost')
    );
  } catch {
    return false;
  }
}

export function isLocalRequest(event?: H3Event | null): boolean {
  if (!event) return false;
  try {
    const host = getRequestHost(event, { xForwardedHost: true }) || '';
    return (
      host.startsWith('localhost') ||
      host.startsWith('127.0.0.1') ||
      host.includes('.localhost')
    );
  } catch {
    return false;
  }
}

/**
 * True only when explicitly running in local dev (never inferred from request host).
 * Internal Nitro subrequests to /api/* arrive with Host: localhost on Workers and must
 * not flip outbound service URLs to localhost.
 */
export function isLocalDev(event?: H3Event | null): boolean {
  if (process.env.NODE_ENV === 'development' || process.env.CF_DEV === '1') {
    return true;
  }
  const cfEnv = getCloudflareEnv(event);
  if (cfEnv?.CF_DEV === '1' || cfEnv?.NODE_ENV === 'development') {
    return true;
  }
  const devAccounts = readDevServiceUrl('DEV_ACCOUNTS_URL', event);
  return Boolean(devAccounts && isLocalServiceUrl(devAccounts));
}

function readDevServiceUrl(
  key: 'DEV_ACCOUNTS_URL' | 'DEV_BSPLUS_URL' | 'DEV_MAIL_URL',
  event?: H3Event | null,
): string | null {
  const cfEnv = getCloudflareEnv(event);
  const raw =
    cfEnv?.[key] ??
    process.env[key] ??
    null;
  return raw ? String(raw).replace(/\/$/, '') : null;
}

/** Public origin for browser redirects (oauth/authorize, profile links). */
export function getAccountsOAuthBaseUrl(event?: H3Event | null): string {
  const devUrl = readDevServiceUrl('DEV_ACCOUNTS_URL', event);
  if (devUrl && isLocalDev(event)) {
    return devUrl;
  }
  if (isLocalDev(event)) {
    return 'http://localhost:8788';
  }
  return PRODUCTION_ACCOUNTS_PUBLIC_URL;
}

/** Prefer public `accounts` (edge); fall back to worker hostname when CF subrequests loop. */
export function getAccountsServerApiBaseUrl(event?: H3Event | null): string {
  return getAccountsOAuthBaseUrl(event);
}

function isAccountsRedirectLoopError(error: unknown): boolean {
  const message = String((error as { message?: string })?.message ?? error ?? '');
  return message.includes('Too many redirects') || message.includes('redirect');
}

/** Server OAuth/API: from Cloudflare Workers, call worker.accounts first (no redirect loop), then public edge. */
type AccountsFetchInit = {
  method?: string;
  headers?: Record<string, string>;
  body?: Record<string, unknown> | string;
};

function headersForAccountsBase(
  base: string,
  initHeaders: Record<string, string> | undefined,
  event: H3Event | null | undefined,
): Record<string, string> {
  if (base === PRODUCTION_ACCOUNTS_SERVER_URL) {
    return accountsServerApiHeaders(initHeaders, event);
  }
  return {
    'Content-Type': 'application/json',
    ...initHeaders,
  };
}

export async function $fetchAccountsApi<T>(
  event: H3Event | null | undefined,
  path: string,
  init: AccountsFetchInit = {},
): Promise<T> {
  if (isLocalDev(event)) {
    return $fetch<T>(`${getAccountsOAuthBaseUrl(event)}${path}`, init);
  }

  // Worker hostname first: bs-website runs on CF; public hostname may return 3xx without throwing.
  const bases = [PRODUCTION_ACCOUNTS_SERVER_URL, PRODUCTION_ACCOUNTS_PUBLIC_URL];

  let lastError: unknown;
  for (let i = 0; i < bases.length; i++) {
    const base = bases[i]!;
    const headers = headersForAccountsBase(
      base,
      init.headers as Record<string, string> | undefined,
      event,
    );
    const url = `${base}${path}`;
    try {
      const response = await $fetch.raw<T>(url, {
        ...init,
        headers,
        redirect: 'manual',
      });
      const status = response.status;
      if (status >= 300 && status < 400) {
        lastError = createError({ statusCode: status, statusMessage: `Accounts redirect (${status})` });
        continue;
      }
      if (status >= 500 && i < bases.length - 1) {
        lastError = createError({ statusCode: status, statusMessage: response.statusText });
        continue;
      }
      if (!response.ok) {
        const data = response._data as { error?: string } | string | null;
        const message =
          typeof data === 'object' && data?.error
            ? data.error
            : response.statusText || 'Accounts API error';
        throw createError({ statusCode: status, statusMessage: message, data });
      }
      return response._data as T;
    } catch (error) {
      lastError = error;
      if (isAccountsRedirectLoopError(error) && i < bases.length - 1) {
        continue;
      }
      const status =
        (error as { statusCode?: number })?.statusCode
        ?? (error as { response?: { status?: number } })?.response?.status;
      if (status && status >= 300 && status < 400 && i < bases.length - 1) {
        continue;
      }
      throw error;
    }
  }
  throw lastError ?? createError({ statusCode: 502, statusMessage: 'Accounts API unavailable' });
}

export function accountsServerApiHeaders(
  extra?: Record<string, string>,
  event?: H3Event | null,
): Record<string, string> {
  if (isLocalDev(event)) {
    return { ...extra };
  }
  return {
    'X-Forwarded-Host': ACCOUNTS_FORWARDED_HOST,
    ...extra,
  };
}

export async function getAccountsApiCredentials(event?: H3Event | null): Promise<AccountsCredentials> {
  const cfEnv = getCloudflareEnv(event);
  const devAccountsUrl = readDevServiceUrl('DEV_ACCOUNTS_URL', event);
  const productionFallback = PRODUCTION_ACCOUNTS_PUBLIC_URL;

  let storedApiKey = '';
  if (event) {
    try {
      const stored = await getSiteIntegrationSettings(event);
      storedApiKey = stored.accountsApiKey;
    } catch {
      // D1 unavailable during build or tests
    }
  }

  const apiKey =
    storedApiKey
    || String(
      cfEnv?.ACCOUNTS_API_KEY
      ?? cfEnv?.NUXT_ACCOUNTS_API_KEY
      ?? process.env.ACCOUNTS_API_KEY
      ?? process.env.NUXT_ACCOUNTS_API_KEY
      ?? (() => {
        try {
          return useRuntimeConfig(event as H3Event).accountsApiKey as string;
        } catch {
          return '';
        }
      })()
      ?? '',
    );

  let url =
    cfEnv?.ACCOUNTS_API_URL ??
    cfEnv?.NUXT_ACCOUNTS_API_URL ??
    process.env.ACCOUNTS_API_URL ??
    process.env.NUXT_ACCOUNTS_API_URL ??
    (() => {
      try {
        return useRuntimeConfig(event as H3Event).accountsApiUrl as string;
      } catch {
        return productionFallback;
      }
    })() ??
    productionFallback;

  if (isLocalDev(event) && devAccountsUrl) {
    url = devAccountsUrl;
  } else if (isLocalDev(event) && !url.includes('localhost')) {
    url = 'http://localhost:8788';
  }

  return {
    apiKey: String(apiKey || '').trim(),
    url: String(url || productionFallback).replace(/\/$/, ''),
  };
}

export function normalizeAccountsUser(user: AccountsUserInfo, event?: H3Event | null): AccountsUserInfo {
  const accountsBase = getAccountsOAuthBaseUrl(event);

  if (!user.pfpUrl) {
    return user;
  }

  user.pfpUrl = user.pfpUrl.replace(
    'https://betterseqta.org/pfp/',
    `${accountsBase}/pfp/`,
  );

  if (user.pfpUrl.startsWith('/pfp/')) {
    user.pfpUrl = `${accountsBase}${user.pfpUrl}`;
  }

  return user;
}

export async function fetchAccountsUserInfo(event: H3Event, accessToken: string): Promise<AccountsUserInfo> {
  const user = await $fetchAccountsApi<AccountsUserInfo>(event, '/api/oauth/userinfo', {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  return normalizeAccountsUser(user, event);
}

export async function exchangeAccountsAuthorizationCode(
  event: H3Event,
  code: string,
  redirectUri: string
): Promise<AccountsTokenResponse> {
  const oauth = getWebsiteOAuthConfig(event);
  const tokenResponse = await $fetchAccountsApi<AccountsTokenResponse>(event, '/api/oauth/token', {
    method: 'POST',
    body: {
      client_id: oauth.oauthClientId,
      client_secret: oauth.oauthClientSecret,
      code,
      grant_type: 'authorization_code',
      redirect_uri: redirectUri,
    },
  });

  if (tokenResponse.error || !tokenResponse.access_token) {
    throw createError({
      statusCode: 401,
      statusMessage: tokenResponse.error || 'OAuth exchange failed',
    });
  }

  return tokenResponse;
}

export function getIncomingCookieHeader(event: H3Event) {
  return getHeader(event, 'cookie') || '';
}

async function fetchAccountsRawResponse(
  event: H3Event | null | undefined,
  path: string,
  init: RequestInit,
): Promise<Response> {
  if (isLocalDev(event)) {
    return fetch(`${getAccountsOAuthBaseUrl(event)}${path}`, { ...init, redirect: 'manual' });
  }

  const bases = [PRODUCTION_ACCOUNTS_SERVER_URL, PRODUCTION_ACCOUNTS_PUBLIC_URL];
  let last: Response | null = null;
  for (const base of bases) {
    const headers = new Headers(init.headers);
    if (base === PRODUCTION_ACCOUNTS_SERVER_URL) {
      headers.set('X-Forwarded-Host', ACCOUNTS_FORWARDED_HOST);
    }
    const response = await fetch(`${base}${path}`, {
      ...init,
      headers,
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) {
      last = response;
      continue;
    }
    return response;
  }
  return last ?? new Response('{}', { status: 502 });
}

export async function fetchAccountsSessionEndpoint<T>(
  event: H3Event,
  path: string,
  options: {
    method?: 'GET' | 'POST';
    body?: Record<string, any>;
    accessToken?: string | null;
    includeApiKey?: boolean;
  } = {}
): Promise<{ data: T; setCookie: string[] }> {
  const { apiKey } = await getAccountsApiCredentials(event);
  const headers = new Headers();
  const cookieHeader = getIncomingCookieHeader(event);

  if (cookieHeader) {
    headers.set('cookie', cookieHeader);
  }

  if (options.accessToken) {
    headers.set('authorization', `Bearer ${options.accessToken}`);
  }

  if (options.includeApiKey && apiKey) {
    headers.set('x-api-key', apiKey);
  }

  const response = await fetchAccountsRawResponse(event, path, {
    method: options.method || 'POST',
    headers,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });

  const text = await response.text();
  const data = text ? JSON.parse(text) as T : {} as T;
  const setCookie = response.headers.getSetCookie?.() || [];

  if (!response.ok) {
    throw createError({
      statusCode: response.status,
      statusMessage: (data as any)?.error || (data as any)?.message || response.statusText,
      data,
    });
  }

  return { data, setCookie };
}

export function appendProxySetCookies(event: H3Event, cookies: string[]) {
  if (!cookies.length) {
    return;
  }

  for (const cookie of cookies) {
    appendResponseHeader(event, 'set-cookie', cookie);
  }
}

export function getBearerOrCookieAccessToken(event: H3Event) {
  const authHeader = getHeader(event, 'authorization');
  const bearerToken = authHeader?.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;

  return bearerToken || getCookie(event, 'auth_token') || null;
}

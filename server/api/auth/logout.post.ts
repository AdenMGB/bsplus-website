import { $fetchAccountsApi, getWebsiteOAuthConfig } from '../../utils/accounts';
import {
  AUTH_REFRESH_COOKIE_NAME,
  AUTH_TOKEN_COOKIE_NAME,
  getAuthRefreshCookieSetOptions,
  getAuthTokenCookieSetOptions,
} from '~/utils/auth-session';

export default defineEventHandler(async (event) => {
  const oauth = getWebsiteOAuthConfig(event);
  const refreshToken = getCookie(event, AUTH_REFRESH_COOKIE_NAME);

  if (refreshToken && oauth.oauthClientId && oauth.oauthClientSecret) {
    try {
      await $fetchAccountsApi(event, '/api/oauth/revoke', {
        method: 'POST',
        body: {
          refresh_token: refreshToken,
          client_id: oauth.oauthClientId,
          client_secret: oauth.oauthClientSecret,
        },
      });
    } catch {
      // Best-effort revoke; still clear local cookies
    }
  }

  deleteCookie(event, AUTH_TOKEN_COOKIE_NAME, { path: '/' });
  deleteCookie(event, AUTH_REFRESH_COOKIE_NAME, { path: '/' });

  return { success: true };
});

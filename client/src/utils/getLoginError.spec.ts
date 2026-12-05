import { ErrorTypes } from 'librechat-data-provider';
import getLoginError from './getLoginError';

describe('getLoginError', () => {
  it.each([
    ['com_auth_logout_unconfirmed', 'com_auth_logout_unconfirmed'],
    ['com_auth_error_recovery_reauth', 'com_auth_error_recovery_reauth'],
    ['com_auth_error_recovery_unavailable', 'com_auth_error_recovery_unavailable'],
    ['com_auth_error_recovery_denied', 'com_auth_error_recovery_denied'],
    [ErrorTypes.AUTH_CROSS_ORIGIN, 'com_auth_error_login_cross_origin'],
    ['Request failed with status code 403', 'com_auth_error_login_ban'],
    ['Request failed with status code 429', 'com_auth_error_login_rl'],
    ['Request failed with status code 422', 'com_auth_error_login_unverified'],
    ['Request failed with status code 500', 'com_auth_error_login_server'],
    ['Request failed with status code 401', 'com_auth_error_login'],
    ['', 'com_auth_error_login'],
  ])('maps %p to %p', (errorText, key) => {
    expect(getLoginError(errorText)).toBe(key);
  });
});

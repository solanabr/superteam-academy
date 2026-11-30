import {
  isAuthApiError,
  isAuthSessionMissingError,
  type AuthError,
} from "@supabase/supabase-js";

/**
 * Whether a failed `supabase.auth.getUser()` means the caller has no valid
 * session, which a route answers with 401 and the client with "sign in again".
 *
 * The other failures are the check itself failing: a timeout, a network error,
 * or the auth service answering 5xx or 429. The session may be fine, so a route
 * answers those with 503 and the client offers a retry, not a sign-in.
 */
export function sessionIsInvalid(error: AuthError | null | undefined): boolean {
  // No user and no error: there is no session to check.
  if (!error) return true;
  if (isAuthSessionMissingError(error)) return true;
  // The auth service read the token and refused it: a bad or expired JWT, a
  // revoked session, a deleted user, a used refresh token.
  if (isAuthApiError(error))
    return error.status >= 400 && error.status < 500 && error.status !== 429;
  return false;
}

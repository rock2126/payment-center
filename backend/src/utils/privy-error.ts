/**
 * Privy auth error detection utility
 *
 * Privy throws various error shapes when a token is invalid/expired:
 *   - "Invalid Compact JWS"      (most common – malformed token)
 *   - "jwt expired"              (expired token)
 *   - "invalid signature"
 *   - "Unauthorized"
 *   - error.status === 401
 *
 * All of these should be surfaced as HTTP 401 to the client.
 */
export function isPrivyAuthError(error: any): boolean {
  if (error?.status === 401 || error?.statusCode === 401) return true;
  const msg: string = (error?.message || '').toLowerCase();
  return (
    msg.includes('invalid compact jws') ||
    msg.includes('invalid compact') ||
    msg.includes('jws') ||
    msg.includes('jwt') ||
    msg.includes('invalid token') ||
    msg.includes('token is') ||
    msg.includes('expired') ||
    msg.includes('invalid signature') ||
    msg.includes('unauthorized')
  );
}

import type { OwnerAuth } from '@moot/shared';

/** Owner sign-in for the admin page (contracts/auth.md). Not built yet: no method, so the admin page answers 404. */
export function createOwnerAuth(): OwnerAuth {
  return {
    method: () => null,
    signInWithPassword: async () => ({ ok: false, status: 400, message: 'Sign-in is not available yet.' }),
    startGithubSignIn: () => null,
    session: () => null,
    checkCsrf: () => false,
    signOut: () => []
  };
}

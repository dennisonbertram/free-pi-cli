/** In-process JWT/guest flag so /login can keep the same conversation. */
export interface SessionAuth {
  getJwt: () => string;
  isGuest: () => boolean;
  becomeSignedIn: (token: string) => void;
  /** Runs after becomeSignedIn (the footer meter re-polls /me with the new account). */
  setOnSignedIn: (fn: () => void) => void;
}

export function createSessionAuth(initial: { jwt: string; guest: boolean }): SessionAuth {
  let jwt = initial.jwt;
  let guest = initial.guest;
  let onSignedIn: (() => void) | undefined;
  return {
    getJwt: () => jwt,
    isGuest: () => guest,
    becomeSignedIn(token: string) {
      jwt = token;
      guest = false;
      onSignedIn?.();
    },
    setOnSignedIn(fn) {
      onSignedIn = fn;
    },
  };
}

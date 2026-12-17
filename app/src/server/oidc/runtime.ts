import type { NameRoster } from '../discord-auth/names.js';
import { OidcProvider } from './provider.js';
import { loadOidcSecrets } from './secrets.js';
import { ClientRegistry, SiteRoleTable } from './state.js';

// The sign-in provider as the app runs it (2026-12-12): the clients and the website's roles beside the account file,
// and the provider itself when SMM_OIDC_DIR gives its keys.

export interface OidcRuntime {
  provider: OidcProvider | null;
  clients: ClientRegistry;
  siteRoles: SiteRoleTable;
  /** The client's secret file is in place (null while the provider is off). */
  secretReady: ((clientId: string) => boolean) | null;
}

/** Throws ConfigError (the start is refused) when SMM_OIDC_DIR is set but its keys cannot be used. */
export function createOidcRuntime(o: { stateFile: string; oidcDir: string | null; issuer: string; names: NameRoster; sessionDays?: number; now?: () => number }): OidcRuntime {
  const clients = ClientRegistry.besideAccounts(o.stateFile);
  const siteRoles = SiteRoleTable.besideAccounts(o.stateFile);
  if (!o.oidcDir) return { provider: null, clients, siteRoles, secretReady: null };
  const secrets = loadOidcSecrets(o.oidcDir);
  const provider = new OidcProvider({
    issuer: o.issuer,
    secrets,
    clients,
    siteRoles,
    nameOf: (identity) => o.names.nameOf(identity.discordUserId),
    // The window for the password and the second factor: a session's lifetime (委員長 2026-12-17).
    ...(o.sessionDays ? { sessionSeconds: o.sessionDays * 86_400 } : {}),
    ...(o.now ? { now: o.now } : {}),
  });
  return { provider, clients, siteRoles, secretReady: secrets.clientSecretReady };
}

import { Permissions, PermissionTypes } from 'librechat-data-provider';
import type { AppConfig, createMethods, OpenIDFamilyIdentity } from '@librechat/data-schemas';
import type { Request } from 'express';
import type { EnterpriseAccess } from '../access';
import { resolveStrictAppConfig } from '../../app/service';
import { isMCPDomainAllowed } from '../../auth/domain';

type Host = {
  db: Pick<ReturnType<typeof createMethods>, 'findUser' | 'findRolesByNames'>;
  getAppConfig: Parameters<typeof resolveStrictAppConfig>[0];
  access: Pick<EnterpriseAccess, 'authorizeChatKnowledge' | 'authorizeChatSources' | 'gateway'>;
  env: NodeJS.ProcessEnv;
};

type Principal = {
  id?: string;
  role?: string;
  provider?: string;
  openidId?: string;
  openidIssuer?: string;
  tenantId?: string;
  idOnTheSource?: string | null;
};

/** The caller may only request conversation access for an MT-published history
 * or a turn with no new lookup. It still needs the original account and session. */
export type KnowledgeScope = 'source' | 'conversation' | { servers: readonly string[] };
export type AuthorizeKnowledge = (
  req: Request & { user?: Principal },
  check?: () => Promise<void>,
  scope?: KnowledgeScope,
) => Promise<boolean>;

function binding(config: AppConfig | undefined, env: NodeJS.ProcessEnv) {
  const server = config?.config?.mcpServers?.mt_knowledge;
  const resource = config?.config?.enterpriseAccess?.mcpServers?.mt_knowledge;
  if (
    env.MT_WEB_CHAT_HARNESS === '1' &&
    env.MT_WEB_CHAT_KNOWLEDGE === '1' &&
    env.MT_PUBLISHER_SOCKET &&
    server?.type === 'streamable-http' &&
    server.chatMenu !== false &&
    server.url &&
    resource
  )
    return { resource, url: server.url };
}

/** Discovery only. A capability in a startup response is never a grant. */
export function webChatCapabilities(
  config: AppConfig | undefined,
  env: NodeJS.ProcessEnv,
): { mtWebChatKnowledge?: true; mtWebChatSources?: true } {
  return {
    ...(binding(config, env) && { mtWebChatKnowledge: true }),
    ...(env.MT_WEB_CHAT_HARNESS === '1' &&
      env.MT_PUBLISHER_SOCKET &&
      env.MT_WEB_CHAT_SOURCES === '1' &&
      config?.config?.enterpriseAccess?.autoMcp?.cards && { mtWebChatSources: true }),
  };
}

/** The publisher has no HTTP request scope. Restrict it to the strict, effective
 * operator configuration and approved placeholders, never user-defined servers. */
export async function nativeChatSources(
  config: AppConfig | undefined,
  env: NodeJS.ProcessEnv,
  access: Pick<EnterpriseAccess, 'gateway'>,
  names: readonly string[],
): Promise<string[]> {
  if (
    !config?.mcpConfig ||
    env.MT_WEB_CHAT_HARNESS !== '1' ||
    env.MT_WEB_CHAT_SOURCES !== '1' ||
    !env.MT_PUBLISHER_SOCKET
  )
    return [];
  const gateways = access.gateway.servers(config.mcpConfig);
  const { allowedDomains, allowedAddresses } = config.mcpSettings ?? {};
  const eligible: string[] = [];
  const permitted =
    names.some((n) => Object.prototype.hasOwnProperty.call(gateways, n)) &&
    (await access.gateway.chatDestinationsAllowed(allowedDomains, allowedAddresses));
  for (const name of names) {
    const entry = config.mcpConfig[name];
    if (!entry || entry.type !== 'streamable-http' || entry.chatMenu === false) continue;
    if (name === 'mt_knowledge') {
      if (
        binding(config, env)?.url === entry.url &&
        (await isMCPDomainAllowed({ url: entry.url }, allowedDomains, allowedAddresses))
      )
        eligible.push(name);
    } else if (permitted && Object.prototype.hasOwnProperty.call(gateways, name))
      eligible.push(name);
  }
  return eligible;
}

/** Called inside the verified OpenID family's tenant context on the private socket. */
export async function checkNativeSources(
  { db, getAppConfig, access, env }: Host,
  identity: OpenIDFamilyIdentity,
  servers: string[],
): Promise<string[] | null> {
  if (
    env.MT_WEB_CHAT_HARNESS !== '1' ||
    env.MT_WEB_CHAT_SOURCES !== '1' ||
    !env.MT_PUBLISHER_SOCKET
  )
    return null;
  const user = await db.findUser(
    {
      _id: identity.appUserId,
      provider: 'openid',
      openidId: identity.openidSubject,
      openidIssuer: identity.openidIssuer,
      tenantId: identity.tenantId || null,
    },
    '_id role idOnTheSource',
  );
  if (!user?.role) return null;
  const roles = await db.findRolesByNames([user.role], 'name permissions');
  if (roles.length !== 1 || roles[0].name !== user.role) return null;
  if (roles[0].permissions?.[PermissionTypes.MCP_SERVERS]?.[Permissions.USE] !== true) return [];
  const config = await getAppConfig({
    userId: identity.appUserId,
    role: user.role,
    tenantId: identity.tenantId || undefined,
    idOnTheSource: user.idOnTheSource,
    failClosed: true,
    bypassOverrideCache: true,
    skipRuntimeAugmentation: true,
  });
  if (!config?.mcpConfig) return null;
  return nativeChatSources(config, env, access, servers);
}

export function createChatKnowledge({ db, getAppConfig, access, env }: Host): AuthorizeKnowledge {
  return async ({ user }, check, scope = 'source') => {
    if (!user) return false;
    const { id, role, provider, openidId, openidIssuer, tenantId } = user;
    if (!id || !role || provider !== 'openid' || !openidId || !openidIssuer) return false;
    const host = () => env.MT_WEB_CHAT_HARNESS === '1' && !!env.MT_PUBLISHER_SOCKET;
    if (!host()) return false;

    // Bypass the request and role caches. Never recreate a missing system
    // role with default permissions. The tenant must still match as well.
    const local = async () => {
      await check?.();
      const [account, roles] = await Promise.all([
        db.findUser(
          { _id: id, role, provider, openidId, openidIssuer, tenantId: tenantId ?? null },
          '_id',
        ),
        db.findRolesByNames([role], 'name permissions'),
      ]);
      return (
        host() &&
        !!account &&
        roles.length === 1 &&
        roles[0].name === role &&
        (scope === 'conversation' ||
          roles[0].permissions?.[PermissionTypes.MCP_SERVERS]?.[Permissions.USE] === true)
      );
    };
    if (scope === 'conversation') return local();
    const liveConfig = () =>
      resolveStrictAppConfig(
        (options) => getAppConfig({ ...options, bypassOverrideCache: true }),
        user,
      );
    const config = await liveConfig();
    if (typeof scope === 'object') {
      const names = scope.servers;
      if (env.MT_WEB_CHAT_SOURCES !== '1' || !config?.mcpConfig) return false;
      return access.authorizeChatSources(id, names, async () => {
        if (!(await local())) return false;
        const current = await liveConfig();
        return (
          !!current?.mcpConfig &&
          env.MT_WEB_CHAT_SOURCES === '1' &&
          (await nativeChatSources(current, env, access, names)).length === names.length
        );
      });
    }
    const expected = binding(config, env);
    if (!expected) return false;
    return access.authorizeChatKnowledge(id, expected.resource, expected.url, async () => {
      if (!(await local())) return false;
      const current = binding(await liveConfig(), env);
      return current?.resource === expected.resource && current.url === expected.url;
    });
  };
}

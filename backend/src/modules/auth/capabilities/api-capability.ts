/**
 * Fine-grained authorization capabilities.
 *
 * Capabilities describe WHAT an authenticated principal may do. They
 * intentionally do not describe WHICH sessions/resources the principal may
 * access. Resource/tenant authorization is handled separately by
 * SessionTenantAccessService.
 */
export enum ApiCapability {
  // Session access and lifecycle
  SESSION_READ = 'session_read',
  SESSION_CREATE = 'session_create',
  SESSION_MANAGE = 'session_manage',
  SESSION_CONFIGURE = 'session_configure',
  SESSION_RESTART = 'session_restart',
  SESSION_RECOVER = 'session_recover',
  SESSION_START = 'session_start',
  SESSION_SHUTDOWN = 'session_shutdown',
  /** View QR codes, subscribe to `session.qr`, and request pairing codes for authorized sessions. */
  SESSION_PAIR = 'session_pair',

  // Chat access
  CHAT_READ = 'chat_read',
  CHAT_HISTORY_MANAGE = 'chat_history_manage',
  CHAT_OPERATE = 'chat_operate',

  // Message access
  MESSAGE_SEND = 'message_send',
  MESSAGE_OPERATE = 'message_operate',
  MESSAGE_BULK = 'message_bulk',

  // Session-scoped management features
  WEBHOOK_MANAGE = 'webhook_manage',
  TEMPLATE_READ = 'template_read',
  TEMPLATE_MANAGE = 'template_manage',
  SEARCH_MESSAGES = 'search_messages',

  /**
   * Team Leader self-service management.
   *
   * TEAM_LEADER credentials intentionally retain this capability for their
   * own /team-leader/* surface. Do not use it to protect global Admin/Operator
   * principal-management routes.
   */
  TEAM_MANAGE = 'team_manage',

  /**
   * Global read-only access to Team Leader / Agent principal inventories.
   *
   * ADMIN, OPERATOR, and VIEWER receive this capability. It must be used only
   * for non-mutating global principal endpoints.
   */
  PRINCIPAL_READ = 'principal_read',

  /**
   * Global Team Leader / Agent principal administration.
   *
   * ADMIN and OPERATOR receive this capability. VIEWER and TEAM_LEADER do not.
   */
  PRINCIPAL_MANAGE = 'principal_manage',

  // Administrative capabilities
  API_KEY_MANAGE = 'api_key_manage',
  AUDIT_READ = 'audit_read',
  STATS_READ = 'stats_read',
  INFRA_MANAGE = 'infra_manage',
  PLUGIN_MANAGE = 'plugin_manage',

  // Proxy infrastructure management (ADMIN only by policy)
  PROXY_READ = 'proxy_read',
  PROXY_CREATE = 'proxy_create',
  PROXY_UPDATE = 'proxy_update',
  PROXY_TEST = 'proxy_test',
  PROXY_DELETE = 'proxy_delete',
  PROXY_DEPLOY = 'proxy_deploy',
  PROXY_ASSIGN = 'proxy_assign',
}

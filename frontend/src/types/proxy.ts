export type ProxyScheme = 'http' | 'https' | 'socks4' | 'socks5';
export type SessionProxy = { assigned: boolean; source: 'managed' | 'legacy' | 'direct' };
export type ProxyAssignment = { sessionId: string; proxyId: string; runtimeActive?: boolean };
export type ProxyCapabilities = { registryEnabled: boolean; mutationsEnabled: boolean; retryEnabled?: boolean; offlineAssignmentEnabled?: boolean; allowUnverifiedLocal?: boolean; trialSessionId?: string };
export type DestinationResult = {host:'google.com'|'web.whatsapp.com';latencyMs:number} &
  ({httpStatus:number}|{code:string});
export interface SafeProxy {
  connectionCurrent?:boolean;
  destinations?:DestinationResult[];
  testCurrent?: boolean;
  engineEligibility?: 'unknown' | 'unsupported' | 'verified';
  deferredReason?: string | null;
  id: string; name: string; scheme: ProxyScheme; host: string; port: number;
  authenticationConfigured: boolean; secretRequired: boolean;
  status: 'SAVED' | 'DEPLOYED' | 'DELETING';
  capacity: number | null; assignedCount: number; freeCount: number | null;
  lastTestStatus: string | null; lastTestAt: string | null; lastExitIp: string | null; lastLatencyMs: number | null;
}
export type ProxyEndpoint = Pick<SafeProxy, 'name' | 'scheme' | 'host' | 'port'>;
export type ProxyCreate = ProxyEndpoint & { authMethod: 'none' | 'username-password'; username?: string; password?: string };
export type ProxyEdit = Partial<ProxyEndpoint> & { secretAction?: 'retain' | 'remove' | 'replace'; username?: string; password?: string };
export type ProxyStartPolicy = 'preserve' | 'start';
export type ProxyOperationStatus = 'ACCEPTED' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'SUPERSEDED';
export interface ProxyOperation {
  id: string; status: ProxyOperationStatus; affectedCount: number; succeededCount: number;
  failedCount: number; pendingCount: number; supersededCount: number; lastErrorCode: string | null;
}
export interface ProxyOperationDetail extends ProxyOperation {
  sessions: { sessionId: string; status: 'PENDING' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'SUPERSEDED'; lastErrorCode: string | null; retirementPending: boolean; attempts: number }[];
}
export type ProxyDeleteReceipt = { operationId: string; affectedCount: number; status: 'accepted' };
export type ProxyTestResult = {destinations?:DestinationResult[]} & ({ ok: true; ip: string; latencyMs: number; testedAt: string } | { ok: false; code: string; latencyMs: number; testedAt: string });

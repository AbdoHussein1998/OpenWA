/** Internal command provenance; never read from a request body. */
export type SessionStartOrigin = 'USER_START' | 'SAVED_RECONNECT' | 'ADMIN_RESTART' | 'BOOT' | 'ACTIVATION_RESTORE' | 'ADOPTION' | 'RECONCILE' | 'INTERNAL';

/** Internal command provenance; never read from a request body. */
export type SessionStartOrigin = 'USER_START' | 'BOOT' | 'ACTIVATION_RESTORE' | 'ADOPTION' | 'RECONCILE' | 'INTERNAL';

export interface EngineAuthDirectory {
  /** Absolute session-specific path within a configured provider namespace. */
  readonly path: string;
  /** Revalidate an exclusive reservation immediately before removing the directory. */
  assertCurrent?(): void;
}

/** The lifecycle owner holds the session fence while every provider reserves its known namespaces. */
export interface EngineAuthPurgeReservation {
  readonly directories: readonly EngineAuthDirectory[];
  assertSafe(): Promise<void>;
  release(): void;
}

export interface EngineAuthStorage {
  reservePurge(sessionName: string, registeredConfig?: Record<string, unknown>): EngineAuthPurgeReservation;
}

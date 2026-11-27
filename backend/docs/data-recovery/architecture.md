# Data integrity and session recovery

Baseline commit `e47922de`. Implementation revision `data-recovery-v3`.

Data SQLite, data PostgreSQL, and main SQLite use distinct migration entry points. The PostgreSQL boot path serializes migrations with an advisory lock. Main SQLite now defaults to the migration path, and production rejects its synchronize flag. SQLite's historical drift snapshot is preserved. Among the observed differences are date column declarations, equivalent boolean defaults, and constraint names. Migration-owned checks, foreign keys, indexes, and the generated search column remain authoritative.

Portable v2 backup keeps its format and STOP import policy. Its PostgreSQL column inspection reads the catalog in the backup transaction. The stored search column stays migration-owned and is recomputed by PostgreSQL from imported message bodies. Other generated or identity columns require their own portability rules.

The Baileys SQLite pilot packages the portable data database, the serialized main SQLite database, and the Baileys multi-file auth directory in a versioned encrypted container. The manifest binds the exact Baileys version, both applied migration ledgers, the primary account stored in the session row, the session ID and name, and per-file SHA-256 values. A separate sealed credential artifact carries one managed proxy's exact route and revision. Reprovisioning encrypts its credentials under the target proxy keyring.

The operator supplies a private external AES-256-GCM key file and confirms that database writers and runtime owners are offline. Capture also checks the portable backup's DB ownership and retirement fences. The pilot uses bounded in-memory processing, with a 64 MiB encrypted plaintext limit, a 24 MiB data SQLite page limit, a 16 MiB main image limit, and a 24 MiB aggregate auth limit. Export publishes ciphertext only.

Restore publishes a new detached directory after validation. Its main database, data database, and auth directory are promoted together within one filesystem. The existing application's database paths and runtime lineage are outside this staging step. Sessions are imported as STOP. Verified storage identity and a reviewed activation path are still required for a pairing-free deployment.

Cross-process deletion recovery continues to require G2 evidence. The existing deletion reservation protects the session name and proxy capacity while retirement or credential ownership is uncertain. A proxy deletion disconnects sessions and keeps their authentication state.

# Data recovery entry points

Baseline commit `e47922de`. Implementation revision `data-recovery-v3`.

| Symbol | Source | Responsibility |
| --- | --- | --- |
| `createBootDataSource`, `loadMigrationFiles` | `src/database/pg-boot-migrations.ts`, `src/database/migration-files.ts` | Load the existing ordered migration chains and serialize PostgreSQL boot. |
| `exportPortableBackup`, `restorePortableBackup` | `src/modules/infra/proxy-backup-v2.ts` | Validate and import v2 data on a quiescent database with a fresh target. The PostgreSQL catalog supplies portable column metadata. |
| `exportPortableProxySecret`, `validatePortableProxySecret`, `reprovisionPortableProxy` | `src/modules/infra/proxy-backup-v2.ts` | Export and validate a separately sealed managed proxy credential. Bind reprovisioning to the original route and revision before reencrypting. |
| `sealAuthBackup`, `openAuthBackup`, `publishEncryptedBackup` | `src/database/authenticated-backup-file.ts` | Apply authenticated encryption, enforce private Linux storage, and publish a complete ciphertext file with no overwrite. |
| `captureBaileysAuth`, `validateBaileysAuth`, `stageBaileysAuth` | `src/engine/builtin/baileys/baileys-auth-snapshot.ts` | Inventory the flat auth store, check the session/account binding, and assemble a private detached auth tree. |
| `exportBaileysAuthBackup`, `prepareBaileysAuthRestore` | `src/database/baileys-auth-backup.ts` | Compose the V3 capsule and stage both databases and auth as a unit. |
| `DurableSessionDeletion`, `SessionCrashRecovery` | `src/modules/session/durable-session-deletion.ts`, `src/modules/session/session-crash-recovery.ts` | Retain the existing ownership and committed-runtime-proof fences for deletion and recovery. |

The PostgreSQL and SQLite portable backup specs use real database drivers. The encryption and file inventory specs use synthetic auth material. The full detached restore spec requires the Linux `better-sqlite3` binding. Live account tests are separate from these fixtures.

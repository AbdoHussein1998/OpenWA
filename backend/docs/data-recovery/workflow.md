# Offline backup and recovery workflow

Baseline commit `e47922de`. Implementation revision `data-recovery-v3`.

Use an isolated Linux host or a maintenance window where every owner of the relevant repositories and auth volume is stopped. Verify the effective Baileys root used by the application and account for any persisted provider override. The pilot supports the Linux SQLite/SQLite configuration and explicit `ENGINE_TYPE=baileys`. Use absolute, canonical source and destination paths. The operating UID must own the input key file, the auth files, and the private backup and restore directories. Keep the original deployment and volumes available until live acceptance passes.

The binary key file named by `PROXY_AUTH_BACKUP_KEY_FILE` must contain 32 random bytes with owner-only permissions. Manage it outside the backup directory and protect it separately. Set `PROXY_BACKUP_OFFLINE_CONFIRMATION=OFFLINE_ALL_WRITERS_AND_RUNTIME_OWNERS_STOPPED` after stopping the relevant processes. The configured `DATABASE_NAME`, `MAIN_DATABASE_NAME`, and `BAILEYS_AUTH_DIR` select the existing sources for export. Set `DATABASE_LOGGING=false`.

```sh
node dist/database/proxy-backup-cli.js export-auth-v3 /private/backups/baileys.auth
node dist/database/proxy-backup-cli.js prepare-auth-v3 /private/backups/baileys.auth /private/detached
node dist/database/proxy-backup-cli.js export-proxy-secret /private/backups/proxy.credential PROXY_UUID
node dist/database/proxy-backup-cli.js reprovision-sealed /private/backups/proxy.credential
```

Reprovisioning requires the matching restored proxy and unchanged route revision. Use the source keyring for credential export and the target keyring for reprovisioning through `PROXY_SECRET_ACTIVE_KEY_ID` and `PROXY_SECRET_KEYS_JSON`. A credential export and its portable database snapshot should come from the same offline source state. Reprovisioning preserves STOP and never creates a fallback route.

The restore command verifies the encryption tag before reading the manifest. Auth checksums, account bindings, and filenames must validate before staging. After migration checks, foreign-key validation, and the STOP import, the command publishes a generated `openwa-restore-*` directory with `data.sqlite`, `main.sqlite`, and `baileys/`. A process interruption can leave a private `.openwa-restore-*` directory. Keep it detached and retry to a new generated destination. Review and remove an abandoned staging directory only after confirming its CLI process has stopped. The original source remains the rollback point.

The pilot does not activate the restored instance. Verify source retirement, storage identity, clean target ownership, and linked-account identity before any explicit activation. Chromium, active-instance replacement, automatic deletion adoption, and pairing-free production signoff remain gated.

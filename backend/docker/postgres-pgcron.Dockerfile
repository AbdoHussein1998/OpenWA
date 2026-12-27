FROM postgres:16-bookworm

# Install pg_cron so built-in PostgreSQL can truncate operational logging tables
# every 6 months automatically (see backend/src/common/services/logging/log-pg-cron.ts).
RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql-16-cron \
  && rm -rf /var/lib/apt/lists/*

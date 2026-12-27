import { LogArchive } from './log-archive.entity';
import { LogEvent } from './log-event.entity';
import { LogIncidentEvidence } from './log-incident-evidence.entity';
import { LogIncidentLink } from './log-incident-link.entity';
import { LogIncidentProjection } from './log-incident-projection.entity';
import { LogIncidentScope } from './log-incident-scope.entity';
import { LogIncident } from './log-incident.entity';
import { LogIngestionCheckpoint } from './log-ingestion-checkpoint.entity';

export {
  LogArchive,
  LogEvent,
  LogIncident,
  LogIncidentEvidence,
  LogIncidentLink,
  LogIncidentProjection,
  LogIncidentScope,
  LogIngestionCheckpoint,
};

export const LOG_DATA_ENTITIES = [
  LogEvent,
  LogIngestionCheckpoint,
  LogIncidentProjection,
  LogIncidentScope,
  LogIncidentEvidence,
  LogIncident,
  LogIncidentLink,
  LogArchive,
] as const;

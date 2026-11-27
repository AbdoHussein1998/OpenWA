import { ApiKey } from '../modules/auth/entities/api-key.entity';
import { AuditLog } from '../modules/audit/entities/audit-log.entity';
import { TeamLeader } from '../modules/teamleader/entities/team-leader.entity';
import { Agent } from '../modules/teamleader/entities/agent.entity';
import { AgentTemplateSendUsage } from '../modules/teamleader/entities/agent-template-send-usage.entity';

export const MAIN_ENTITIES = [ApiKey, AuditLog, TeamLeader, Agent, AgentTemplateSendUsage];

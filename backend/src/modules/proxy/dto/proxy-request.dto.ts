import { isIP } from 'node:net';
import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsDefined, IsIn, IsInt, IsString, IsUUID, Length, Matches, Max, Min, Validate, ValidateIf, ValidationArguments, ValidatorConstraint, ValidatorConstraintInterface } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { NETWORK_PROXY_PROTOCOLS, type NetworkProxyProtocol } from '../../../engine/network/effective-network-config';
import { MAX_PROXY_CAPACITY } from '../domain/proxy-policy';

export const MAX_PROXY_ASSIGNMENT_BATCH = 500;
export const PROXY_START_POLICIES = ['preserve', 'start'] as const;
export type ProxyStartPolicy = typeof PROXY_START_POLICIES[number];
export type ProxyAuthMethod = 'none' | 'username-password';
export type ProxySecretAction = 'retain' | 'remove' | 'replace';

// Global validation enables implicit conversion. Preserve the JSON scalar type;
// neither numeric strings nor boolean-as-number may change an admin mutation.
const Raw = () => Transform(({ obj, key }) => obj[key], { toClassOnly: true });
const OptionalUndefined = () => ValidateIf((_object, value) => value !== undefined);
const TEXT = /^[^\x00-\x1f\x7f]+$/;
const SECRET = /^[^\x00-\x1f\x7f]+$/;

export function isProxyHostInput(host: unknown): boolean {
  if (typeof host !== 'string' || host.length > 253 || !host) return false;
  if (isIP(host)) return true;
  if (host.startsWith('[') && host.endsWith(']')) return isIP(host.slice(1, -1)) === 6;
  // DNS ASCII shape only; normalization, endpoint policy and rebinding checks belong to Phase 4.
  const dns = host.endsWith('.') ? host.slice(0, -1) : host;
  return dns.length > 0 && dns.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));
}

@ValidatorConstraint({ name: 'proxyHostInput', async: false })
class ProxyHostInput implements ValidatorConstraintInterface {
  validate(value: unknown): boolean { return isProxyHostInput(value); }
  defaultMessage(): string { return 'host must be a hostname or IP address without URL components'; }
}

export function validProxySecretIntent(action: unknown, username: unknown, password: unknown): boolean {
  if (action === 'username-password' || action === 'replace') {
    return typeof username === 'string' && username.length >= 1 && username.length <= 255 && SECRET.test(username) &&
      typeof password === 'string' && password.length >= 1 && password.length <= 1024 && SECRET.test(password);
  }
  return (action === 'none' || action === 'retain' || action === 'remove' || action === undefined) && username === undefined && password === undefined;
}

@ValidatorConstraint({ name: 'proxySecretIntent', async: false })
class ProxySecretIntent implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    const body = args.object as { username?: unknown; password?: unknown };
    return validProxySecretIntent(value, body.username, body.password);
  }
  defaultMessage(): string { return 'credential fields must match the explicit authentication or secret action'; }
}

@ValidatorConstraint({ name: 'proxyUpdateSecretIntent', async: false })
class ProxyUpdateSecretIntent implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    const body = args.object as UpdateProxyDto;
    if (value !== undefined && value !== 'retain' && value !== 'remove' && value !== 'replace') return false;
    if (value === undefined && [body.name, body.scheme, body.host, body.port].every(field => field === undefined)) return false;
    return validProxySecretIntent(value, body.username, body.password);
  }
  defaultMessage(): string { return 'update must specify a field and valid credential action'; }
}

class ProxyCredentialInput {
  @ApiPropertyOptional({ writeOnly: true, maxLength: 255 })
  @Raw() @OptionalUndefined() @IsString() @Length(1, 255) @Matches(SECRET)
  username?: string;

  @ApiPropertyOptional({ writeOnly: true, maxLength: 1024 })
  @Raw() @OptionalUndefined() @IsString() @Length(1, 1024) @Matches(SECRET)
  password?: string;
}

export class CreateProxyDto extends ProxyCredentialInput {
  @ApiProperty({ maxLength: 100 })
  @Raw() @IsString() @Length(1, 100) @Matches(TEXT) @Matches(/\S/)
  name!: string;

  @ApiProperty({ enum: [...NETWORK_PROXY_PROTOCOLS] })
  @Raw() @IsIn([...NETWORK_PROXY_PROTOCOLS])
  scheme!: NetworkProxyProtocol;

  @ApiProperty({ maxLength: 253 })
  @Raw() @Validate(ProxyHostInput)
  host!: string;

  @ApiProperty({ minimum: 1, maximum: 65535 })
  @Raw() @IsInt() @Min(1) @Max(65535)
  port!: number;

  @ApiProperty({ enum: ['none', 'username-password'] })
  @Raw() @IsIn(['none', 'username-password']) @Validate(ProxySecretIntent)
  authMethod!: ProxyAuthMethod;
}

export class UpdateProxyDto extends ProxyCredentialInput {
  @ApiPropertyOptional({ maxLength: 100 })
  @Raw() @OptionalUndefined() @IsString() @Length(1, 100) @Matches(TEXT) @Matches(/\S/)
  name?: string;

  @ApiPropertyOptional({ enum: [...NETWORK_PROXY_PROTOCOLS] })
  @Raw() @OptionalUndefined() @IsIn([...NETWORK_PROXY_PROTOCOLS])
  scheme?: NetworkProxyProtocol;

  @ApiPropertyOptional({ maxLength: 253 })
  @Raw() @OptionalUndefined() @Validate(ProxyHostInput)
  host?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 65535 })
  @Raw() @OptionalUndefined() @IsInt() @Min(1) @Max(65535)
  port?: number;

  // Intentionally not IsOptional: credentials without an action must fail validation.
  @ApiPropertyOptional({ enum: ['retain', 'remove', 'replace'], default: 'retain' })
  @Raw() @Validate(ProxyUpdateSecretIntent)
  secretAction?: ProxySecretAction;
}

export class ProxyCapacityDto {
  @ApiProperty({ minimum: 1, maximum: MAX_PROXY_CAPACITY })
  @Raw() @IsInt() @Min(1) @Max(MAX_PROXY_CAPACITY)
  capacity!: number;
}

export class DeployProxyDto extends ProxyCapacityDto {
  @ApiPropertyOptional({ type: [String], maxItems: MAX_PROXY_ASSIGNMENT_BATCH })
  @Raw() @OptionalUndefined() @IsArray() @ArrayMaxSize(MAX_PROXY_ASSIGNMENT_BATCH)
  @ArrayUnique((id: unknown) => typeof id === 'string' ? id.toLowerCase() : id) @IsUUID('all', { each: true })
  existingSessionIds?: string[];

  @ApiPropertyOptional({ enum: [...PROXY_START_POLICIES], default: 'preserve' })
  @Raw() @OptionalUndefined() @IsIn([...PROXY_START_POLICIES])
  startPolicy?: ProxyStartPolicy;
}

export class AssignProxySessionsDto {
  @ApiProperty({ type: [String], minItems: 1, maxItems: MAX_PROXY_ASSIGNMENT_BATCH })
  @Raw() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_PROXY_ASSIGNMENT_BATCH)
  @ArrayUnique((id: unknown) => typeof id === 'string' ? id.toLowerCase() : id) @IsUUID('all', { each: true })
  sessionIds!: string[];

  @ApiPropertyOptional({ enum: [...PROXY_START_POLICIES], default: 'preserve' })
  @Raw() @OptionalUndefined() @IsIn([...PROXY_START_POLICIES])
  startPolicy?: ProxyStartPolicy;
}

export class AssignSessionProxyDto {
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  // null explicitly clears. Undefined must fail, unlike @IsOptional().
  @Raw() @ValidateIf((_object, value) => value !== null) @IsDefined() @IsUUID()
  proxyId!: string | null;

  @ApiPropertyOptional({ enum: [...PROXY_START_POLICIES], default: 'preserve' })
  @Raw() @OptionalUndefined() @IsIn([...PROXY_START_POLICIES])
  startPolicy?: ProxyStartPolicy;
}

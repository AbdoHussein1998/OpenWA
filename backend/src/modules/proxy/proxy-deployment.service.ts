import { allowUnverifiedLocalProxy } from './proxy-configuration.policy';
import { requireRecentProxyTest } from './proxy-test-policy';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { DeployProxyDto, ProxyCapacityDto } from './dto/proxy-request.dto';
import { ProxyDeploymentResponseDto } from './dto/proxy-response.dto';
import { assertProxyCapacity } from './domain/proxy-policy';
import { Proxy } from './entities/proxy.entity';
import { withProxyMutationTransaction } from './proxy-allocation-lock';
import { assertMutable, proxyFailure, ProxyRegistryService } from './proxy-registry.service';

interface DeploymentResult {
  response: ProxyDeploymentResponseDto;
  changed: boolean;
}

function validateCapacity(capacity: number): void {
  try { assertProxyCapacity(capacity); }
  catch { throw new BadRequestException({ code: 'PROXY_CAPACITY_INVALID', message: 'Invalid proxy capacity' }); }
}

function assertCount(used: number): void {
  if (!Number.isSafeInteger(used) || used < 0) throw new Error('INVALID_PROXY_ASSIGNMENT_COUNT');
}

function assertCapacityFits(capacity: number, used: number): void {
  if (capacity < used) throw new ConflictException({ code: 'CAPACITY_BELOW_ASSIGNED', message: 'Capacity cannot be below assigned sessions' });
}

function assertDeployed(proxy: Proxy): void {
  if (proxy.status !== 'DEPLOYED') throw new ConflictException({ code: 'PROXY_NOT_DEPLOYED', message: 'Deploy the proxy first' });
  if (proxy.capacity === null || !(proxy.deployedAt instanceof Date) || !Number.isFinite(proxy.deployedAt.getTime())) {
    throw new Error('INVALID_DEPLOYED_PROXY');
  }
  assertProxyCapacity(proxy.capacity);
}

/** Phase 5 is registry-only. DEPLOYED means offered to a future verified allocator,
 * not proof of runtime compatibility. No session writes or network I/O occur here.
 */
@Injectable()
export class ProxyDeploymentService {
  constructor(@InjectDataSource('data') private readonly source: DataSource, private readonly registry: ProxyRegistryService) {}

  async deploy(id: string, input: DeployProxyDto): Promise<DeploymentResult> {
    validateCapacity(input.capacity);
    if (input.existingSessionIds !== undefined && !Array.isArray(input.existingSessionIds)) {
      throw new BadRequestException({ code: 'PROXY_SELECTION_INVALID', message: 'Invalid session selection' });
    }
    if (input.existingSessionIds?.length || input.startPolicy === 'start') {
      throw new ConflictException({ code: 'RECONCILIATION_NOT_ENABLED', message: 'Session assignment and start are not available in this release' });
    }
    if (input.startPolicy !== undefined && input.startPolicy !== 'preserve') {
      throw new BadRequestException({ code: 'PROXY_SELECTION_INVALID', message: 'Invalid start policy' });
    }
    try {
      return await withProxyMutationTransaction(this.source, async manager => {
        const proxy = await this.registry.load(manager, id, true);
        assertMutable(proxy);
        const used = await this.registry.count(manager, proxy.id);
        assertCount(used);
        assertCapacityFits(input.capacity, used);
        if (proxy.status === 'DEPLOYED') {
          assertDeployed(proxy);
          if (proxy.capacity !== input.capacity) throw new ConflictException({ code: 'PROXY_ALREADY_DEPLOYED', message: 'Use the deployment capacity endpoint' });
          return { response: ProxyDeploymentResponseDto.fromDeployment(proxy, used), changed: false };
        }
        if (proxy.status !== 'SAVED' || proxy.capacity !== null || proxy.deployedAt !== null || used !== 0) {
          throw new Error('INVALID_SAVED_PROXY');
        }
        // Local validation and decryption only; a generic probe is not runtime admission.
        this.registry.network(proxy);
        if (!allowUnverifiedLocalProxy()) requireRecentProxyTest(proxy,'reachable');
        const patch = { status: 'DEPLOYED' as const, capacity: input.capacity, deployedAt: new Date() };
        const result = await manager.update(Proxy, { id: proxy.id, status: 'SAVED' }, patch);
        if (result.affected !== 1) throw new Error('PROXY_DEPLOYMENT_WRITE_FAILED');
        return { response: ProxyDeploymentResponseDto.fromDeployment({ ...proxy, ...patch }, used), changed: true };
      });
    } catch (error) { return proxyFailure(error); }
  }

  async setCapacity(id: string, input: ProxyCapacityDto): Promise<DeploymentResult> {
    validateCapacity(input.capacity);
    try {
      return await withProxyMutationTransaction(this.source, async manager => {
        const proxy = await this.registry.load(manager, id);
        assertMutable(proxy);
        assertDeployed(proxy);
        const used = await this.registry.count(manager, proxy.id);
        assertCount(used);
        assertCapacityFits(input.capacity, used);
        if (proxy.capacity === input.capacity) return { response: ProxyDeploymentResponseDto.fromDeployment(proxy, used), changed: false };
        const patch = { capacity: input.capacity };
        const result = await manager.update(Proxy, { id: proxy.id, status: 'DEPLOYED' }, patch);
        if (result.affected !== 1) throw new Error('PROXY_CAPACITY_WRITE_FAILED');
        return { response: ProxyDeploymentResponseDto.fromDeployment({ ...proxy, ...patch }, used), changed: true };
      });
    } catch (error) { return proxyFailure(error); }
  }
}

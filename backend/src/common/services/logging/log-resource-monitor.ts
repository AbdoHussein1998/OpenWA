import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { createLogger, LogLevel } from '../logger.service';
import { lifecycleEvent } from './log-lifecycle';
import { runWithLogRoot } from './log-context';
import { applicationLogWriter } from './log-writer';
import { getResourceLogSettings } from './logging-settings';

export interface ResourceSample {
  rssBytes: number; heapUsedBytes: number; heapTotalBytes: number;
  cpuPercent: number; eventLoopP99Ms: number; eventLoopUtilization: number;
  queueBytes: number; queueCapacityBytes: number; droppedEvents: number;
  writeFailures: number; diskPressureDropped: number;
}
let latest: ResourceSample | undefined;
export function getResourceSample(): ResourceSample | undefined { return latest; }

@Injectable()
export class LogResourceMonitor implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('InfraResources');
  private readonly settings = getResourceLogSettings();
  private timer?: ReturnType<typeof setInterval>;
  private histogram?: ReturnType<typeof monitorEventLoopDelay>;
  private cpu = process.cpuUsage();
  private lastTime = performance.now();
  private elu = performance.eventLoopUtilization();
  private previous?: ResourceSample;
  private pressure = false;
  onModuleInit(): void {
    if (!this.settings.enabled || this.timer) return;
    this.histogram = monitorEventLoopDelay({ resolution: 20 });
    this.histogram.enable();
    this.cpu = process.cpuUsage(); this.lastTime = performance.now(); this.elu = performance.eventLoopUtilization();
    this.timer = setInterval(() => this.sample(), this.settings.intervalMs);
    this.timer.unref();
  }
  private sample(): void {
    try {
      const now = performance.now(), cpu = process.cpuUsage(), elu = performance.eventLoopUtilization(), mem = process.memoryUsage();
      const writer = applicationLogWriter.getCounters();
      const sample: ResourceSample = { rssBytes: mem.rss, heapUsedBytes: mem.heapUsed, heapTotalBytes: mem.heapTotal,
        cpuPercent: (cpu.user-this.cpu.user+cpu.system-this.cpu.system) / Math.max(1, now-this.lastTime) / 10,
        eventLoopP99Ms: (this.histogram?.percentile(99) ?? 0) / 1e6,
        eventLoopUtilization: performance.eventLoopUtilization(elu,this.elu).utilization,
        queueBytes: writer.queueBytes, queueCapacityBytes: writer.queueCapacityBytes, droppedEvents: writer.dropped,
        writeFailures: writer.writeFailures, diskPressureDropped: writer.diskPressureDropped };
      this.cpu=cpu; this.lastTime=now; this.elu=elu; this.histogram?.reset(); latest=sample;
      const pressure = sample.eventLoopP99Ms >= this.settings.eventLoopWarnMs || sample.queueBytes >= sample.queueCapacityBytes * 0.8;
      const loss = sample.droppedEvents > (this.previous?.droppedEvents ?? 0) || sample.writeFailures > (this.previous?.writeFailures ?? 0);
      runWithLogRoot({ detached: true }, () => {
        lifecycleEvent(this.logger, LogLevel.INFO, 'infra.resource.sample', 'sampleResources', 'Process resource snapshot', { ...sample });
        if (pressure !== this.pressure || loss) lifecycleEvent(this.logger, pressure || loss ? LogLevel.WARN : LogLevel.INFO,
          'infra.resource.pressure_changed', 'sampleResources', 'Resource pressure or writer loss observed', { ...sample, pressure, loss });
      });
      this.pressure=pressure; this.previous=sample;
    } catch { /* monitoring cannot disrupt the application */ }
  }
  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer=undefined; this.histogram?.disable(); this.histogram=undefined; latest=undefined;
  }
}

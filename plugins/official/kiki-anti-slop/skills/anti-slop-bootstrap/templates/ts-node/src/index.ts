export interface HealthReport {
  readonly service: string;
  readonly status: 'ok';
}

export function createHealthReport(service: string): HealthReport {
  return { service, status: 'ok' };
}

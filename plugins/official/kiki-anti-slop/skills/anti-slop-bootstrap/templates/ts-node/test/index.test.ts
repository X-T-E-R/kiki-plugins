import { deepEqual } from 'node:assert/strict';
import { test } from 'node:test';

import { createHealthReport } from '../src/index.ts';

void test('createHealthReport returns ok status for service name', () => {
  const report = createHealthReport('{{PACKAGE_NAME}}');
  deepEqual(report, { service: '{{PACKAGE_NAME}}', status: 'ok' });
});

import { describe, it } from 'node:test';
import { strict as assert } from 'node:assert';
import { isTransient } from '../../panel';

describe('model errors: which ones are retried', () => {
  const temporary = [
    'Request failed (429): You exceeded your current quota',
    'Request failed (503): This model is currently experiencing high demand',
    'Cannot connect to API: Headers Timeout Error',
    'Cannot connect to API: connect ECONNREFUSED 127.0.0.1:11434',
    'Cannot connect to API: unable to verify the first certificate',
    'Rate limit exceeded: free-models-per-day',
  ];
  const permanent = [
    'Request failed (401): Unauthorized',
    'Request failed (400): Provider returned error',
    'Agent not found: forge-coder-agent-local',
    'MCP error -32602: Input validation error',
  ];
  for (const msg of temporary) {
    it(`retries: ${msg}`, () => {
      assert.equal(isTransient(msg), true);
    });
  }
  for (const msg of permanent) {
    it(`does not retry: ${msg}`, () => {
      assert.equal(isTransient(msg), false);
    });
  }
});

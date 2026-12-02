import test from 'node:test';
import assert from 'node:assert/strict';
import { formatTestStepsGoal, parseTestStepsJson } from './test-steps.js';

test('parses and formats structured SAP test steps in order', () => {
  const steps = parseTestStepsJson(JSON.stringify([
    {
      'Test Case Name': 'Goods Receipt Export',
      'Test Step Number': 1,
      'Test Step Details': 'Search for the app.',
      'Input Data': 'Goods Receipt for Process Order',
      'Expected Results': 'The app appears.'
    },
    {
      'Test Case Name': 'Goods Receipt Export',
      'Test Step Number': 2,
      'Test Step Details': 'Export the list.',
      'Input Data': 'N/A',
      'Expected Results': 'The file downloads.'
    }
  ]));

  const goal = formatTestStepsGoal(steps);
  assert.match(goal, /1\. Step 1: Search for the app\./);
  assert.match(goal, /Input Data: Goods Receipt for Process Order/);
  assert.match(goal, /2\. Step 2: Export the list\./);
  assert.ok(goal.indexOf('Search for the app') < goal.indexOf('Export the list'));
});

test('rejects invalid structured test step JSON', () => {
  assert.throws(() => parseTestStepsJson('{'), /must be valid JSON/);
  assert.throws(() => parseTestStepsJson('[]'), /non-empty JSON array/);
  assert.throws(() => parseTestStepsJson('[{"Test Step Number": 1}]'), /missing Test Step Details/);
});

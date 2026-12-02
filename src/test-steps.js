const compactText = (value) => {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  return JSON.stringify(value);
};

export function parseTestStepsJson(source, sourceName = 'TEST_STEPS_JSON') {
  let parsed;
  try {
    parsed = JSON.parse(source.replace(/^\uFEFF/, ''));
  } catch (error) {
    throw new Error(`${sourceName} must be valid JSON: ${error.message}`);
  }

  if (!Array.isArray(parsed) || parsed.length === 0) {
    throw new Error(`${sourceName} must be a non-empty JSON array of test steps.`);
  }

  return parsed.map((step, index) => {
    if (!step || typeof step !== 'object' || Array.isArray(step)) {
      throw new Error(`${sourceName} step ${index + 1} must be an object.`);
    }

    const details = compactText(step['Test Step Details']);
    if (!details) {
      throw new Error(`${sourceName} step ${index + 1} is missing Test Step Details.`);
    }

    const stepNumber = Number.isFinite(step['Test Step Number'])
      ? step['Test Step Number']
      : index + 1;

    return {
      testCaseName: compactText(step['Test Case Name']) || `Test case ${index + 1}`,
      stepNumber,
      details,
      inputData: compactText(step['Input Data']),
      expectedResults: compactText(step['Expected Results'])
    };
  });
}

export function formatTestStepsGoal(steps) {
  const lines = [
    'Execute the following SAP UI5 test steps strictly in the listed order. Verify each Expected Results before moving to the next step:'
  ];
  let currentTestCase;

  steps.forEach((step, index) => {
    if (step.testCaseName !== currentTestCase) {
      currentTestCase = step.testCaseName;
      lines.push(`Test case: ${currentTestCase}`);
    }
    lines.push(`${index + 1}. Step ${step.stepNumber}: ${step.details}`);
    if (step.inputData) lines.push(`   Input Data: ${step.inputData}`);
    if (step.expectedResults) lines.push(`   Expected Results: ${step.expectedResults}`);
  });

  return lines.join('\n');
}

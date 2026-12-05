// Eval-only model candidates on the existing TaskBrain Foundry account.
// Deployed by .github/workflows/model-candidates.yml, never by infra/main.bicep, so
// production app settings and the `cheap`/`standard`/`embed` deployments stay untouched.
// Candidates are compared with `intent-eval` via its workflow_dispatch overrides.
//
// Deployments on one account are created serially (dependsOn): parallel creation is rejected.

@description('Name of the existing Foundry (AIServices) account that hosts the production deployments')
param foundryAccountName string

@description('Deploy the intent candidate (gpt-5.4-mini)')
param deployIntentCandidate bool = true

@description('Deploy the agent candidate gpt-5.5')
param deployAgentGpt55 bool = true

@description('Deploy the agent candidate gpt-6.2-sol')
param deployAgentGpt62Sol bool = true

@description('GlobalStandard capacity (thousands of TPM) for each candidate')
param candidateCapacity int = 50

resource foundry 'Microsoft.CognitiveServices/accounts@2024-10-01' existing = {
  name: foundryAccountName
}

resource evalIntentGpt54Mini 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (deployIntentCandidate) {
  parent: foundry
  name: 'eval-intent-gpt54mini'
  sku: { name: 'GlobalStandard', capacity: candidateCapacity }
  properties: {
    model: { format: 'OpenAI', name: 'gpt-5.4-mini', version: '2026-03-17' }
  }
}

resource evalAgentGpt55 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (deployAgentGpt55) {
  parent: foundry
  name: 'eval-agent-gpt55'
  sku: { name: 'GlobalStandard', capacity: candidateCapacity }
  properties: {
    model: { format: 'OpenAI', name: 'gpt-5.5', version: '2026-04-24' }
  }
  dependsOn: [ evalIntentGpt54Mini ]
}

resource evalAgentGpt62Sol 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = if (deployAgentGpt62Sol) {
  parent: foundry
  name: 'eval-agent-gpt62sol'
  sku: { name: 'GlobalStandard', capacity: candidateCapacity }
  properties: {
    model: { format: 'OpenAI', name: 'gpt-6.2-sol', version: '2026-11-17' }
  }
  dependsOn: [ evalAgentGpt55 ]
}

output intentCandidate string = deployIntentCandidate ? evalIntentGpt54Mini.name : ''
output agentCandidates array = concat(
  deployAgentGpt55 ? [ evalAgentGpt55.name ] : [],
  deployAgentGpt62Sol ? [ evalAgentGpt62Sol.name ] : []
)

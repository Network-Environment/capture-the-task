// TaskBrain infrastructure — resource-group scope
// az group create -n rg-taskbrain -l eastus
// az deployment group create -g rg-taskbrain -f infra/main.bicep -p appName=taskbrain botAppId=<entra-app-id>

@description('Base name for all resources')
param appName string = 'taskbrain'

@description('Entra app registration (client) ID for the bot')
param botAppId string

@description('Location')
param location string = resourceGroup().location

// ---- Runtime inputs supplied by the pipeline (GitHub secrets). Optional ones may be empty. ----
@secure()
@description('Bot app registration client secret (from bootstrap.sh)')
param botAppPassword string

@description('Entra app (client) ID for the admin dashboard Easy Auth app. Separate from the bot so assignment-required sign-in does not block Teams/Graph users.')
param adminAppId string

@secure()
@description('Client secret for the admin dashboard Entra app')
param adminAppSecret string

@description('Entra object id that receives admin alerts')
param adminAadObjectId string = ''

@secure()
@description('Smartsheet API token for mcp.smartsheet.com (optional)')
param smartsheetApiToken string = ''

@description('Photon project id for iMessage (optional; empty disables the channel)')
param spectrumProjectId string = ''

@secure()
@description('Photon project secret (optional)')
param spectrumProjectSecret string = ''

@secure()
@description('Tavily API key for native web_search and public page reads (optional)')
param webSearchApiKey string = ''

@description('Enable the shared TaskBrain execution graph')
param executionGraphEnabled bool = true

@description('Allow human and agent graph mutations after read-only rollout validation')
param executionGraphWritesEnabled bool = false

@description('Enable Hindsight-style memory facts (retain/recall/reflect)')
param memoryFactsEnabled bool = true

@description('Stable partition key for the shared execution graph')
param graphWorkspaceId string = 'org'

@description('Teams team id for the Follow-through channel (Graph ChannelMessage fallback)')
param followthroughTeamId string = ''

@description('Teams channel id inside the Follow-through team')
param followthroughChannelId string = ''

@description('Planner plan id for people whose org queue includes planner')
param plannerPlanId string = ''

@description('Optional Planner bucket id')
param plannerBucketId string = ''

@description('Mailbox UPN used with Mail.Send when Teams delivery fails')
param followthroughMailFrom string = ''

@description('Shared mailbox the signed-in user can search from any channel')
param sharedMailbox string = 'jjrmac@netenv.com'

@description('Minimum interpretation confidence before a mutation can proceed')
param intentConfidenceThreshold string = '0.72'

@description('Reject probes, noise, unsafe requests, and context-free fragments before persistence')
param inboundQualityGateEnabled bool = true

@description('Discover Plaud recordings with the configured OAuth tokens')
param plaudIngestEnabled bool = false

@description('Capture voicemail emails from the voicemail distribution list member\'s inbox (gateway only)')
param voicemailIngestEnabled bool = true

@description('Comma-separated Entra object ids of distribution list members whose inboxes are polled for voicemails')
param voicemailUserIds string = 'bceb24c5-ef85-4301-9ab2-073805d535aa,4f323599-0df8-47f7-aa01-46dbb211894c'

@description('Daily token budget before cheap-tier downgrade')
param dailyTokenBudget string = '5000000'

@description('Cron timezone for scheduled jobs')
param jobsTimezone string = 'America/Chicago'

@description('Record recovery incidents')
param recoveryIncidentsEnabled bool = true

@description('Stop delivery and processing after the retry cap')
param recoveryEnforceQuarantine bool = false

@description('Automatically requeue transient meeting transcript failures')
param recoveryMeetingRetry bool = false

@description('Allow administrators to replay quarantined work')
param recoveryReplayEnabled bool = false

@description('Repair invalid model output inside a turn')
param modelRepairEnabled bool = false

@description('Score answers without changing them')
param modelVerifierShadow bool = true

@description('Store new lessons and skills as review candidates')
param modelLearningCandidatesEnabled bool = false

@description('Compare candidate behavior without showing it to users')
param modelBehaviorShadow bool = false

@description('Azure Monitor email recipient. Leave empty to skip alert resources.')
param alertEmail string = ''

@description('Region for the App Service plan and web app only. Kept separate from `location` because App Service SKU quota is granted per region: this subscription has 0 quota for every Basic/Free SKU in eastus, but centralus and westus2 allow any SKU. Move back to `location` once an eastus B1 quota request is approved.')
param appLocation string = location

@description('App Service plan SKU. F1 (Free) forces alwaysOn off, which stops the 60s job poller and the Photon stream from staying warm.')
@allowed(['F1', 'B1', 'B2', 'S1', 'P0v4', 'P1v4'])
param planSku string = 'B1'

var planAlwaysOn = planSku != 'F1'

// Stable internal bearer for worker → gateway delivery. Not the admin app secret:
// that credential can sign in as the admin app, and this one can only post a message.
var deliveryGatewayToken = concat(uniqueString(resourceGroup().id, appName, 'delivery-gateway-a'), uniqueString(resourceGroup().id, appName, 'delivery-gateway-b'))

@description('Immutable container tag deployed to App Service. CI passes the Git commit SHA.')
param containerImageTag string = 'bootstrap'

// ---- Model deployments created in Foundry. Verify names/versions in your region's model catalog. ----
// New Pay-As-You-Go subscriptions often have 0 TPM for full gpt-5 / gpt-4.1 / gpt-4o.
// Defaults here are the mini-class models that actually have quota so a first deploy
// can complete. Swap standardModelName back to gpt-5 once GlobalStandard quota is granted.
param cheapModelName string = 'gpt-4.1-mini'
param cheapModelVersion string = '2025-04-14'
param standardModelName string = 'gpt-5-mini'
param standardModelVersion string = '2025-08-07'
param embedModelName string = 'text-embedding-3-small'
param embedModelVersion string = '1'

// Cosmos stores diskANN quantization defaults on every vector container. A container
// replace that omits them is seen as changing an existing vector path and fails with
// "Paths in existing vector indexing policy cannot be modified". Declare the stored
// values explicitly so redeploys are no-ops for the containers. The 2024-11-15 Bicep
// type does not list these three properties, so `az bicep build` warns (BCP037), but
// they are emitted into the ARM body unchanged.
var embeddingVectorIndex = [
  {
    path: '/embedding'
    type: 'diskANN'
    indexingSearchListSize: 100
    quantizationByteSize: 96
    quantizerType: 'product'
  }
]

var suffix = uniqueString(resourceGroup().id)
var acrPullRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  '7f951dda-4ed3-4680-a7ca-43fe172d538d'
)
var keyVaultSecretsOfficerRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'
)

resource plaudVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: 'kv-${take(appName, 8)}-${take(suffix, 10)}'
  location: location
  properties: {
    tenantId: tenant().tenantId
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    publicNetworkAccess: 'Enabled'
    sku: {
      family: 'A'
      name: 'standard'
    }
  }
}

// ---------- Container registry ----------
resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' = {
  name: 'acr${appName}${suffix}'
  location: location
  sku: { name: 'Basic' }
  properties: {
    adminUserEnabled: false
    publicNetworkAccess: 'Enabled'
  }
}

// ---------- Storage: markdown notes (the portable brain) ----------
resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'st${appName}${suffix}'
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
  }
}

resource notesContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  name: '${storage.name}/default/notes'
  properties: { publicAccess: 'None' }
}

resource meetingsBlobContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  name: '${storage.name}/default/meetings'
  properties: { publicAccess: 'None' }
}

resource fnPackagesContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  name: '${storage.name}/default/fn-packages'
  properties: { publicAccess: 'None' }
}

resource storageLifecycle 'Microsoft.Storage/storageAccounts/managementPolicies@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    policy: {
      rules: [
        {
          enabled: true
          name: 'meetings-cool-and-delete'
          type: 'Lifecycle'
          definition: {
            filters: {
              blobTypes: [ 'blockBlob' ]
              prefixMatch: [ 'meetings/' ]
            }
            actions: {
              baseBlob: {
                tierToCool: { daysAfterModificationGreaterThan: 1 }
                delete: { daysAfterModificationGreaterThan: 90 }
              }
            }
          }
        }
      ]
    }
  }
}

// ---------- Cosmos DB serverless: metadata, embeddings, session ----------
resource cosmos 'Microsoft.DocumentDB/databaseAccounts@2024-11-15' = {
  name: 'cos-${appName}-${suffix}'
  location: location
  kind: 'GlobalDocumentDB'
  properties: {
    databaseAccountOfferType: 'Standard'
    capabilities: [
      { name: 'EnableServerless' }
      { name: 'EnableNoSQLVectorSearch' }
    ]
    locations: [ { locationName: location, failoverPriority: 0 } ]
  }
}

resource cosmosDb 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases@2024-11-15' = {
  parent: cosmos
  name: 'taskbrain'
  properties: { resource: { id: 'taskbrain' } }
}

resource notesColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'notes'
  properties: {
    resource: {
      id: 'notes'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
      vectorEmbeddingPolicy: {
        vectorEmbeddings: [
          {
            path: '/embedding'
            dataType: 'float32'
            distanceFunction: 'cosine'
            dimensions: 1536
          }
        ]
      }
      // Cosmos rejects a custom policy that leaves the root path uncovered:
      // "The special mandatory indexing path / is not provided in any of the
      // path type sets." Index everything except the raw vector, which is
      // served by the diskANN index rather than the normal inverted index.
      indexingPolicy: {
        indexingMode: 'consistent'
        automatic: true
        includedPaths: [ { path: '/*' } ]
        excludedPaths: [ { path: '/embedding/*' }, { path: '/"_etag"/?' } ]
        vectorIndexes: embeddingVectorIndex
      }
    }
  }
}

resource sessionColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'sessions'
  properties: {
    resource: {
      id: 'sessions'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
      defaultTtl: 14400 // 4-hour safety net; item ttl matches. Undo still expires at 15 minutes.
    }
  }
}

resource inboundReceiptsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'inbound-receipts'
  properties: {
    resource: {
      id: 'inbound-receipts'
      partitionKey: { paths: ['/channel'], kind: 'Hash' }
      defaultTtl: 172800
    }
  }
}

resource jobsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'jobs'
  properties: {
    resource: {
      id: 'jobs'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
    }
  }
}

resource outcomesColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'outcomes'
  properties: {
    resource: {
      id: 'outcomes'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
    }
  }
}

resource savedSkillsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'saved-skills'
  properties: {
    resource: {
      id: 'saved-skills'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
    }
  }
}

resource skillTracesColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'skill-traces'
  properties: {
    resource: {
      id: 'skill-traces'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
    }
  }
}

resource agentRequestsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'agent-requests'
  properties: {
    resource: {
      id: 'agent-requests'
      partitionKey: { paths: ['/bucket'], kind: 'Hash' }
      defaultTtl: 604800
      indexingPolicy: {
        indexingMode: 'consistent'
        automatic: true
        includedPaths: [ { path: '/*' } ]
        excludedPaths: [ { path: '/result/body/?' }, { path: '/"_etag"/?' } ]
        compositeIndexes: [
          [
            { path: '/status', order: 'ascending' }
            { path: '/availableAt', order: 'ascending' }
            { path: '/createdAt', order: 'ascending' }
          ]
          [
            { path: '/status', order: 'ascending' }
            { path: '/nextDeliveryAt', order: 'ascending' }
            { path: '/finishedAt', order: 'ascending' }
          ]
        ]
      }
    }
  }
}


resource recoveryIncidentsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'recovery-incidents'
  properties: {
    resource: {
      id: 'recovery-incidents'
      partitionKey: { paths: ['/shard'], kind: 'Hash' }
      defaultTtl: 2592000
      indexingPolicy: {
        indexingMode: 'consistent'
        automatic: true
        includedPaths: [ { path: '/*' } ]
        excludedPaths: [ { path: '/"_etag"/?' } ]
        compositeIndexes: [
          [
            { path: '/status', order: 'ascending' }
            { path: '/kind', order: 'ascending' }
            { path: '/createdAt', order: 'descending' }
          ]
        ]
      }
    }
  }
}

resource activityColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'activity'
  properties: {
    resource: {
      id: 'activity'
      partitionKey: { paths: ['/day'], kind: 'Hash' }
      defaultTtl: 2592000 // 30-day retention on raw events
    }
  }
}

resource agentMemoryColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'agent-memory'
  properties: {
    resource: {
      id: 'agent-memory'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
    }
  }
}


resource conversationsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'conversations'
  properties: {
    resource: {
      id: 'conversations'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
    }
  }
}

resource pendingColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'pending'
  properties: {
    resource: {
      id: 'pending'
      partitionKey: { paths: ['/userId'], kind: 'Hash' }
      defaultTtl: 3600 // unapproved write actions expire after an hour
    }
  }
}

resource meetingsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'meetings'
  properties: {
    resource: {
      id: 'meetings'
      partitionKey: { paths: ['/organizerId'], kind: 'Hash' }
      defaultTtl: 7776000 // 90 days; MEETING_TTL_DAYS on the document can shorten
      vectorEmbeddingPolicy: {
        vectorEmbeddings: [
          {
            path: '/embedding'
            dataType: 'float32'
            distanceFunction: 'cosine'
            dimensions: 1536
          }
        ]
      }
      indexingPolicy: {
        indexingMode: 'consistent'
        automatic: true
        includedPaths: [ { path: '/*' } ]
        excludedPaths: [ { path: '/embedding/*' }, { path: '/"_etag"/?' } ]
        vectorIndexes: embeddingVectorIndex
      }
    }
  }
}

resource commitmentsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'commitments'
  properties: {
    resource: {
      id: 'commitments'
      partitionKey: { paths: ['/ownerKey'], kind: 'Hash' }
      defaultTtl: 15552000 // 180 days; delete earlier when status is done
    }
  }
}

resource workColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'work'
  properties: {
    resource: {
      id: 'work'
      partitionKey: { paths: ['/ownerPersonId'], kind: 'Hash' }
      defaultTtl: -1
    }
  }
}

resource checkInsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'check-ins'
  properties: {
    resource: {
      id: 'check-ins'
      partitionKey: { paths: ['/personId'], kind: 'Hash' }
      defaultTtl: 2592000 // 30 days; individual docs may override
    }
  }
}

resource pmoBoardsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'pmo-boards'
  properties: {
    resource: {
      id: 'pmo-boards'
      partitionKey: { paths: ['/boardId'], kind: 'Hash' }
      defaultTtl: -1
    }
  }
}

resource graphNodesColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'graph-nodes'
  properties: {
    resource: {
      id: 'graph-nodes'
      partitionKey: { paths: ['/workspaceId'], kind: 'Hash' }
      defaultTtl: -1
      vectorEmbeddingPolicy: {
        vectorEmbeddings: [
          {
            path: '/embedding'
            dataType: 'float32'
            distanceFunction: 'cosine'
            dimensions: 1536
          }
        ]
      }
      indexingPolicy: {
        indexingMode: 'consistent'
        automatic: true
        includedPaths: [ { path: '/*' } ]
        excludedPaths: [ { path: '/embedding/*' }, { path: '/"_etag"/?' } ]
        vectorIndexes: embeddingVectorIndex
        compositeIndexes: [
          [
            { path: '/updatedAt', order: 'descending' }
            { path: '/id', order: 'descending' }
          ]
        ]
      }
    }
  }
}

resource graphEdgesColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'graph-edges'
  properties: {
    resource: {
      id: 'graph-edges'
      partitionKey: { paths: ['/workspaceId'], kind: 'Hash' }
      defaultTtl: -1
      indexingPolicy: {
        indexingMode: 'consistent'
        automatic: true
        includedPaths: [ { path: '/*' } ]
        excludedPaths: [ { path: '/"_etag"/?' } ]
      }
    }
  }
}

resource memoryFactsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'memory-facts'
  properties: {
    resource: {
      id: 'memory-facts'
      partitionKey: { paths: ['/bankId'], kind: 'Hash' }
      defaultTtl: -1
      vectorEmbeddingPolicy: {
        vectorEmbeddings: [
          {
            path: '/embedding'
            dataType: 'float32'
            distanceFunction: 'cosine'
            dimensions: 1536
          }
        ]
      }
      indexingPolicy: {
        indexingMode: 'consistent'
        automatic: true
        includedPaths: [ { path: '/*' } ]
        excludedPaths: [ { path: '/embedding/*' }, { path: '/"_etag"/?' } ]
        vectorIndexes: embeddingVectorIndex
      }
    }
  }
}

resource meetingCheckpointsColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'meeting-checkpoints'
  properties: {
    resource: {
      id: 'meeting-checkpoints'
      partitionKey: { paths: ['/organizerId'], kind: 'Hash' }
    }
  }
}

resource transcriptAvailabilityColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'transcript-availability'
  properties: {
    resource: {
      id: 'transcript-availability'
      partitionKey: { paths: ['/organizerId'], kind: 'Hash' }
      defaultTtl: 7776000 // 90 days of metadata; raw transcript content is never stored
    }
  }
}

resource orgColl 'Microsoft.DocumentDB/databaseAccounts/sqlDatabases/containers@2024-11-15' = {
  parent: cosmosDb
  name: 'org'
  properties: {
    resource: {
      id: 'org'
      partitionKey: { paths: ['/kind'], kind: 'Hash' }
    }
  }
}

resource appInsights 'Microsoft.Insights/components@2020-02-02' = {
  name: 'appi-${appName}-${suffix}'
  location: location
  kind: 'web'
  properties: {
    Application_Type: 'web'
    RetentionInDays: 30
  }
}

// ---------- Azure AI Speech ----------
resource speech 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: 'spch-${appName}-${suffix}'
  location: location
  kind: 'SpeechServices'
  sku: { name: 'S0' }
  properties: { publicNetworkAccess: 'Enabled' }
}

// ---------- Azure AI Foundry (AIServices) — deploy chat + embedding models here ----------
resource foundry 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: 'aif-${appName}-${suffix}'
  location: location
  kind: 'AIServices'
  sku: { name: 'S0' }
  properties: {
    customSubDomainName: 'aif-${appName}-${suffix}'
    publicNetworkAccess: 'Enabled'
  }
}

// Deployments are created serially (dependsOn) — parallel creation on one account is rejected.
resource depCheap 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundry
  name: 'cheap'
  sku: { name: 'GlobalStandard', capacity: 50 }
  properties: {
    model: { format: 'OpenAI', name: cheapModelName, version: cheapModelVersion }
  }
}

resource depStandard 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundry
  name: 'standard'
  sku: { name: 'GlobalStandard', capacity: 50 }
  properties: {
    model: { format: 'OpenAI', name: standardModelName, version: standardModelVersion }
  }
  dependsOn: [ depCheap ]
}

resource depEmbed 'Microsoft.CognitiveServices/accounts/deployments@2024-10-01' = {
  parent: foundry
  name: 'embed'
  sku: { name: 'GlobalStandard', capacity: 50 }
  properties: {
    model: { format: 'OpenAI', name: embedModelName, version: embedModelVersion }
  }
  dependsOn: [ depStandard ]
}

// ---------- Isolated runtimes ----------
// All three roles use the same immutable image and shared data services, but
// run on separate App Service plans so CPU starvation cannot cross boundaries.
var runtimeAppSettings = [
  { name: 'MicrosoftAppType', value: 'SingleTenant' }
  { name: 'MicrosoftAppId', value: botAppId }
  { name: 'MicrosoftAppPassword', value: botAppPassword }
  { name: 'MicrosoftAppTenantId', value: tenant().tenantId }
  { name: 'FOUNDRY_ENDPOINT', value: 'https://${foundry.properties.customSubDomainName}.openai.azure.com' }
  { name: 'FOUNDRY_API_KEY', value: foundry.listKeys().key1 }
  { name: 'CHEAP_DEPLOYMENT', value: depCheap.name }
  { name: 'STANDARD_DEPLOYMENT', value: depStandard.name }
  { name: 'PREMIUM_DEPLOYMENT', value: depStandard.name }
  { name: 'EMBED_DEPLOYMENT', value: depEmbed.name }
  { name: 'SPEECH_REGION', value: location }
  { name: 'SPEECH_KEY', value: speech.listKeys().key1 }
  { name: 'STORAGE_CONNECTION_STRING', value: 'DefaultEndpointsProtocol=https;AccountName=${storage.name};AccountKey=${storage.listKeys().keys[0].value};EndpointSuffix=${environment().suffixes.storage}' }
  { name: 'NOTES_CONTAINER', value: 'notes' }
  { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
  { name: 'COSMOS_KEY', value: cosmos.listKeys().primaryMasterKey }
  { name: 'COSMOS_DB', value: cosmosDb.name }
  { name: 'GRAPH_CONNECTION_NAME', value: 'graph-connection' }
  { name: 'SMARTSHEET_API_TOKEN', value: smartsheetApiToken }
  { name: 'WEB_SEARCH_API_KEY', value: webSearchApiKey }
  { name: 'EXECUTION_GRAPH_ENABLED', value: string(executionGraphEnabled) }
  { name: 'EXECUTION_GRAPH_WRITES_ENABLED', value: string(executionGraphWritesEnabled) }
  { name: 'MEMORY_FACTS_ENABLED', value: string(memoryFactsEnabled) }
  { name: 'GRAPH_WORKSPACE_ID', value: graphWorkspaceId }
  { name: 'INTENT_CONFIDENCE_THRESHOLD', value: intentConfidenceThreshold }
  { name: 'INBOUND_QUALITY_GATE_ENABLED', value: string(inboundQualityGateEnabled) }
  { name: 'SPECTRUM_PROJECT_ID', value: spectrumProjectId }
  { name: 'SPECTRUM_PROJECT_SECRET', value: spectrumProjectSecret }
  { name: 'ADMIN_APP_ID', value: adminAppId }
  { name: 'ADMIN_APP_SECRET', value: adminAppSecret }
  { name: 'ADMIN_AAD_OBJECT_ID', value: adminAadObjectId }
  { name: 'DAILY_TOKEN_BUDGET', value: dailyTokenBudget }
  { name: 'JOBS_TIMEZONE', value: jobsTimezone }
  { name: 'RECOVERY_INCIDENTS_ENABLED', value: string(recoveryIncidentsEnabled) }
  { name: 'RECOVERY_ENFORCE_QUARANTINE', value: string(recoveryEnforceQuarantine) }
  { name: 'RECOVERY_MEETING_RETRY', value: string(recoveryMeetingRetry) }
  { name: 'RECOVERY_REPLAY_ENABLED', value: string(recoveryReplayEnabled) }
  { name: 'MODEL_REPAIR_ENABLED', value: string(modelRepairEnabled) }
  { name: 'MODEL_VERIFIER_SHADOW', value: string(modelVerifierShadow) }
  { name: 'MODEL_LEARNING_CANDIDATES_ENABLED', value: string(modelLearningCandidatesEnabled) }
  { name: 'MODEL_BEHAVIOR_SHADOW', value: string(modelBehaviorShadow) }
  { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
  { name: 'WEBSITES_PORT', value: '3978' }
  { name: 'WEBSITE_HEALTHCHECK_MAXPINGFAILURES', value: '10' }
  { name: 'WEBSITES_CONTAINER_START_TIME_LIMIT', value: '600' }
  { name: 'MEETING_VIEWERS', value: 'bceb24c5-ef85-4301-9ab2-073805d535aa,4f323599-0df8-47f7-aa01-46dbb211894c' }
  { name: 'MEETINGS_CONTAINER', value: 'meetings' }
  { name: 'MEETING_TTL_DAYS', value: '90' }
  { name: 'COMMITMENT_TTL_DAYS', value: '180' }
  { name: 'FOLLOWTHROUGH_TEAM_ID', value: followthroughTeamId }
  { name: 'FOLLOWTHROUGH_CHANNEL_ID', value: followthroughChannelId }
  { name: 'PLANNER_PLAN_ID', value: plannerPlanId }
  { name: 'PLANNER_BUCKET_ID', value: plannerBucketId }
  { name: 'FOLLOWTHROUGH_MAIL_FROM', value: followthroughMailFrom }
  { name: 'SHARED_MAILBOX', value: sharedMailbox }
]

resource plan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: 'plan-${appName}'
  location: appLocation
  sku: { name: planSku }
  properties: { reserved: true } // linux
}

resource app 'Microsoft.Web/sites@2024-04-01' = {
  name: 'app-${appName}-${suffix}'
  location: appLocation
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'DOCKER|${registry.properties.loginServer}/taskbrain:${containerImageTag}'
      acrUseManagedIdentityCreds: true
      alwaysOn: planAlwaysOn
      healthCheckPath: '/healthz'
      appSettings: concat(runtimeAppSettings, [
        { name: 'TASKBRAIN_ROLE', value: 'gateway' }
        { name: 'ADMIN_BASE_URL', value: 'https://admin-${appName}-${suffix}.azurewebsites.net' }
        { name: 'DELIVERY_GATEWAY_TOKEN', value: deliveryGatewayToken }
        { name: 'VOICEMAIL_INGEST_ENABLED', value: string(voicemailIngestEnabled) }
        { name: 'VOICEMAIL_USER_IDS', value: voicemailUserIds }
      ])
    }
  }
  identity: { type: 'SystemAssigned' }
  dependsOn: [ graphNodesColl, graphEdgesColl, memoryFactsColl, agentRequestsColl, workColl, pmoBoardsColl ]
}

resource adminPlan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: 'plan-${appName}-admin'
  location: appLocation
  sku: { name: planSku }
  properties: { reserved: true }
}

resource adminApp 'Microsoft.Web/sites@2024-04-01' = {
  name: 'admin-${appName}-${suffix}'
  location: appLocation
  properties: {
    serverFarmId: adminPlan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'DOCKER|${registry.properties.loginServer}/taskbrain:${containerImageTag}'
      acrUseManagedIdentityCreds: true
      alwaysOn: planAlwaysOn
      healthCheckPath: '/healthz'
      appSettings: concat(runtimeAppSettings, [
        { name: 'TASKBRAIN_ROLE', value: 'admin' }
      ])
    }
  }
  identity: { type: 'SystemAssigned' }
  dependsOn: [ graphNodesColl, graphEdgesColl, memoryFactsColl, agentRequestsColl, workColl, pmoBoardsColl ]
}

resource workerPlan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: 'plan-${appName}-worker'
  location: appLocation
  sku: { name: planSku }
  properties: { reserved: true }
}

resource workerApp 'Microsoft.Web/sites@2024-04-01' = {
  name: 'worker-${appName}-${suffix}'
  location: appLocation
  properties: {
    serverFarmId: workerPlan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'DOCKER|${registry.properties.loginServer}/taskbrain:${containerImageTag}'
      acrUseManagedIdentityCreds: true
      alwaysOn: planAlwaysOn
      healthCheckPath: '/healthz'
      appSettings: concat(runtimeAppSettings, [
        { name: 'TASKBRAIN_ROLE', value: 'worker' }
        { name: 'DELIVERY_GATEWAY_URL', value: 'https://${app.properties.defaultHostName}' }
        { name: 'DELIVERY_GATEWAY_TOKEN', value: deliveryGatewayToken }
      ])
    }
  }
  identity: { type: 'SystemAssigned' }
  dependsOn: [ graphNodesColl, graphEdgesColl, memoryFactsColl, agentRequestsColl, workColl, pmoBoardsColl ]
}

// App Service pulls from ACR without registry credentials or stored secrets.
resource appAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, app.id, acrPullRoleId)
  scope: registry
  properties: {
    roleDefinitionId: acrPullRoleId
    principalId: app.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource adminAppAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, adminApp.id, acrPullRoleId)
  scope: registry
  properties: {
    roleDefinitionId: acrPullRoleId
    principalId: adminApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource workerAppAcrPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, workerApp.id, acrPullRoleId)
  scope: registry
  properties: {
    roleDefinitionId: acrPullRoleId
    principalId: workerApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// The gateway must stay anonymous for Bot Framework and health probes. This
// explicit disable removes the old combined app's Easy Auth config.
resource gatewayAuth 'Microsoft.Web/sites/config@2024-04-01' = {
  parent: app
  name: 'authsettingsV2'
  properties: {
    platform: { enabled: false }
  }
}

// Entra Easy Auth exists only on the isolated admin control plane.
resource adminAppAuth 'Microsoft.Web/sites/config@2024-04-01' = {
  parent: adminApp
  name: 'authsettingsV2'
  properties: {
    platform: { enabled: true }
    globalValidation: {
      requireAuthentication: true
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureactivedirectory'
      excludedPaths: [
        '/healthz'
        '/readyz'
      ]
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        // /admin is browser-only; a Bearer challenge would just mislead clients.
        login: { disableWWWAuthenticate: true }
        registration: {
          clientId: adminAppId
          clientSecretSettingName: 'ADMIN_APP_SECRET'
          openIdIssuer: '${environment().authentication.loginEndpoint}${tenant().tenantId}/v2.0'
        }
        validation: {
          allowedAudiences: [ adminAppId ]
        }
      }
    }
    login: {
      tokenStore: { enabled: true }
    }
    httpSettings: {
      requireHttps: true
    }
  }
}

var storageConn = 'DefaultEndpointsProtocol=https;AccountName=${storage.name};AccountKey=${storage.listKeys().keys[0].value};EndpointSuffix=${environment().suffixes.storage}'

// ---------- Meeting ingest Function (Flex Consumption, Node 22) ----------
resource fnPlan 'Microsoft.Web/serverfarms@2024-04-01' = {
  name: 'plan-${appName}-fn'
  location: appLocation
  kind: 'functionapp'
  sku: {
    name: 'FC1'
    tier: 'FlexConsumption'
  }
  properties: { reserved: true }
}

resource functionApp 'Microsoft.Web/sites@2024-04-01' = {
  name: 'func-${appName}-${suffix}'
  location: appLocation
  kind: 'functionapp,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: fnPlan.id
    httpsOnly: true
    reserved: true
    siteConfig: {
      minTlsVersion: '1.2'
      appSettings: [
        { name: 'AzureWebJobsStorage', value: storageConn }
        { name: 'APPLICATIONINSIGHTS_CONNECTION_STRING', value: appInsights.properties.ConnectionString }
        { name: 'EXECUTION_GRAPH_ENABLED', value: string(executionGraphEnabled) }
        { name: 'GRAPH_WORKSPACE_ID', value: graphWorkspaceId }
        { name: 'FOUNDRY_ENDPOINT', value: 'https://${foundry.properties.customSubDomainName}.openai.azure.com' }
        { name: 'FOUNDRY_API_KEY', value: foundry.listKeys().key1 }
        { name: 'CHEAP_DEPLOYMENT', value: depCheap.name }
        { name: 'STANDARD_DEPLOYMENT', value: depStandard.name }
        { name: 'PREMIUM_DEPLOYMENT', value: depStandard.name }
        { name: 'EMBED_DEPLOYMENT', value: depEmbed.name }
        { name: 'STORAGE_CONNECTION_STRING', value: storageConn }
        { name: 'MEETINGS_CONTAINER', value: 'meetings' }
        { name: 'COSMOS_ENDPOINT', value: cosmos.properties.documentEndpoint }
        { name: 'COSMOS_KEY', value: cosmos.listKeys().primaryMasterKey }
        { name: 'COSMOS_DB', value: cosmosDb.name }
        { name: 'MEETING_TTL_DAYS', value: '90' }
        { name: 'COMMITMENT_TTL_DAYS', value: '180' }
        { name: 'FOLLOWTHROUGH_TEAM_ID', value: followthroughTeamId }
        { name: 'FOLLOWTHROUGH_CHANNEL_ID', value: followthroughChannelId }
        { name: 'PLANNER_PLAN_ID', value: plannerPlanId }
        { name: 'PLANNER_BUCKET_ID', value: plannerBucketId }
        { name: 'FOLLOWTHROUGH_MAIL_FROM', value: followthroughMailFrom }
        { name: 'MEETING_ORGANIZERS_PER_RUN', value: '25' }
        { name: 'MEETING_VIEWERS', value: 'bceb24c5-ef85-4301-9ab2-073805d535aa,4f323599-0df8-47f7-aa01-46dbb211894c' }
        { name: 'PLAUD_INGEST_ENABLED', value: string(plaudIngestEnabled) }
        { name: 'PLAUD_KEY_VAULT_URL', value: plaudVault.properties.vaultUri }
        { name: 'PLAUD_TOKEN_SECRET_NAME', value: 'plaud-oauth-tokens' }
      ]
    }
    functionAppConfig: {
      deployment: {
        storage: {
          type: 'blobContainer'
          value: '${storage.properties.primaryEndpoints.blob}fn-packages'
          authentication: {
            type: 'StorageAccountConnectionString'
            storageAccountConnectionStringName: 'AzureWebJobsStorage'
          }
        }
      }
      runtime: {
        name: 'node'
        version: '22'
      }
      scaleAndConcurrency: {
        maximumInstanceCount: 40
        instanceMemoryMB: 2048
      }
    }
  }
  dependsOn: [
    fnPackagesContainer
    meetingsBlobContainer
    meetingsColl
    commitmentsColl
    workColl
    pmoBoardsColl
    meetingCheckpointsColl
    graphNodesColl
    graphEdgesColl
    memoryFactsColl
  ]
}

var storageBlobDataOwnerRoleId = subscriptionResourceId(
  'Microsoft.Authorization/roleDefinitions',
  'b7e6dc6d-f1e8-4753-8033-0f276bb0955b'
)

resource functionBlobOwner 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, functionApp.id, storageBlobDataOwnerRoleId)
  scope: storage
  properties: {
    roleDefinitionId: storageBlobDataOwnerRoleId
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource functionPlaudSecretsOfficer 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(plaudVault.id, functionApp.id, keyVaultSecretsOfficerRoleId)
  scope: plaudVault
  properties: {
    roleDefinitionId: keyVaultSecretsOfficerRoleId
    principalId: functionApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource plaudAdminSecretsOfficer 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!empty(adminAadObjectId)) {
  name: guid(plaudVault.id, adminAadObjectId, keyVaultSecretsOfficerRoleId)
  scope: plaudVault
  properties: {
    roleDefinitionId: keyVaultSecretsOfficerRoleId
    principalId: adminAadObjectId
    principalType: 'User'
  }
}

// ---------- Bot Service ----------
resource bot 'Microsoft.BotService/botServices@2023-09-15-preview' = {
  name: 'bot-${appName}-${suffix}'
  location: 'global'
  sku: { name: 'S1' }
  kind: 'azurebot'
  properties: {
    displayName: 'TaskBrain'
    endpoint: 'https://${app.properties.defaultHostName}/api/messages'
    msaAppId: botAppId
    msaAppType: 'SingleTenant'
    msaAppTenantId: tenant().tenantId
  }
}

resource teamsChannel 'Microsoft.BotService/botServices/channels@2023-09-15-preview' = {
  parent: bot
  name: 'MsTeamsChannel'
  location: 'global'
  properties: {
    channelName: 'MsTeamsChannel'
    properties: { isEnabled: true }
  }
}

// Delegated Graph OAuth for Microsoft To Do and the requester's own calendar.
// serviceProviderId is the portal's
// "Azure Active Directory v2" provider — not documented in the ARM schema.
resource graphConnection 'Microsoft.BotService/botServices/connections@2023-09-15-preview' = {
  parent: bot
  name: 'graph-connection'
  location: 'global'
  properties: {
    serviceProviderDisplayName: 'Azure Active Directory v2'
    serviceProviderId: '30dd229c-58e3-4a48-bdfd-91ec48eb906c'
    clientId: botAppId
    clientSecret: botAppPassword
    scopes: 'Tasks.ReadWrite Calendars.ReadWrite Mail.ReadWrite Mail.Send Mail.Read.Shared Files.ReadWrite.All'
    parameters: [
      { key: 'tenantId', value: tenant().tenantId }
      { key: 'tokenExchangeUrl', value: ' ' }
    ]
  }
}

resource alertGroup 'Microsoft.Insights/actionGroups@2023-01-01' = if (!empty(alertEmail)) {
  name: 'ag-${appName}-${suffix}'
  location: 'global'
  properties: {
    groupShortName: 'tbAlert'
    enabled: true
    emailReceivers: [
      {
        name: 'operator'
        emailAddress: alertEmail
        useCommonAlertSchema: true
      }
    ]
  }
}

resource gatewayHealthAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(alertEmail)) {
  name: 'health-${app.name}'
  location: 'global'
  properties: {
    description: 'Gateway App Service health check is failing'
    severity: 2
    enabled: true
    scopes: [ app.id ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'HealthCheck'
          metricName: 'HealthCheckStatus'
          metricNamespace: 'Microsoft.Web/sites'
          operator: 'LessThan'
          threshold: 100
          timeAggregation: 'Average'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [ { actionGroupId: alertGroup.id } ]
  }
}

resource workerHealthAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(alertEmail)) {
  name: 'health-${workerApp.name}'
  location: 'global'
  properties: {
    description: 'Worker App Service health check is failing'
    severity: 2
    enabled: true
    scopes: [ workerApp.id ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'HealthCheck'
          metricName: 'HealthCheckStatus'
          metricNamespace: 'Microsoft.Web/sites'
          operator: 'LessThan'
          threshold: 100
          timeAggregation: 'Average'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [ { actionGroupId: alertGroup.id } ]
  }
}

resource adminHealthAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(alertEmail)) {
  name: 'health-${adminApp.name}'
  location: 'global'
  properties: {
    description: 'Admin App Service health check is failing'
    severity: 2
    enabled: true
    scopes: [ adminApp.id ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT5M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'HealthCheck'
          metricName: 'HealthCheckStatus'
          metricNamespace: 'Microsoft.Web/sites'
          operator: 'LessThan'
          threshold: 100
          timeAggregation: 'Average'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [ { actionGroupId: alertGroup.id } ]
  }
}

resource cosmosAvailabilityAlert 'Microsoft.Insights/metricAlerts@2018-03-01' = if (!empty(alertEmail)) {
  name: 'cosmos-availability-${uniqueString(cosmos.id)}'
  location: 'global'
  properties: {
    description: 'Cosmos DB availability dropped'
    severity: 1
    enabled: true
    scopes: [ cosmos.id ]
    evaluationFrequency: 'PT5M'
    windowSize: 'PT15M'
    criteria: {
      'odata.type': 'Microsoft.Azure.Monitor.SingleResourceMultipleMetricCriteria'
      allOf: [
        {
          name: 'Availability'
          metricName: 'ServiceAvailability'
          metricNamespace: 'Microsoft.DocumentDB/databaseAccounts'
          operator: 'LessThan'
          threshold: 99
          timeAggregation: 'Average'
          criterionType: 'StaticThresholdCriterion'
        }
      ]
    }
    actions: [ { actionGroupId: alertGroup.id } ]
  }
}

output appHostname string = app.properties.defaultHostName
output appName string = app.name
output gatewayAppName string = app.name
output workerAppName string = workerApp.name
output adminAppName string = adminApp.name
output adminUrl string = 'https://${adminApp.properties.defaultHostName}/admin'
output registryName string = registry.name
output registryLoginServer string = registry.properties.loginServer
output storageAccount string = storage.name
output cosmosAccount string = cosmos.name
output speechEndpoint string = speech.properties.endpoint
output foundryEndpoint string = foundry.properties.endpoint
output functionAppName string = functionApp.name
output functionPrincipalId string = functionApp.identity.principalId

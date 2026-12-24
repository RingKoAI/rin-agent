export {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_MODES,
  isAutopilotMode,
  isCapabilityAllowed,
  isPermissionMode,
  parsePermissionMode,
  resolvePermissionPolicy,
  type PermissionMode,
  type PermissionModePolicy,
  type RuntimeCapability,
} from "./src/modes.ts";

export {
  DEFAULT_WORKFLOW_PRESET,
  WORKFLOW_PRESETS,
  isWorkflowPreset,
  parseWorkflowPreset,
  resolveWorkflowPolicy,
  type WorkflowPreset,
  type WorkflowPresetPolicy,
} from "./src/workflows.ts";

export {
  DEFAULT_THINKING_LEVEL,
  DEFAULT_THINKING_LEVELS,
  THINKING_LEVELS,
  findModelConfig,
  isThinkingLevel,
  modelThinkingLevels,
  normalizeReasoningEfforts,
  parseThinkingLevel,
  reasoningEffortsForSelector,
  resolveThinkingWire,
  type ThinkingLevel,
} from "./src/thinking.ts";

export {
  PROVIDER_NAME_PATTERN,
  findDuplicateProviderName,
  isValidProviderName,
  parseModelSelector,
  resolveConfiguredModel,
  validateProviders,
  type ModelConfig,
  type ParsedModelSelector,
  type ProviderConfig,
  type ReasoningEffortMap,
} from "./src/providers.ts";

export {
  parseRuntimeConfig,
  type ParsedRuntimeConfig,
  type RuntimeConfigInput,
} from "./src/config.ts";

export {
  authFilePath,
  backendsDir,
  configFilePath,
  pluginsDir,
  providersFilePath,
  rinRoot,
  sessionsDir,
  workspacePluginsDir,
} from "./src/paths.ts";

export {
  DEFAULT_ATOMIC_DIR_MODE,
  DEFAULT_ATOMIC_FILE_MODE,
  DEFAULT_MAX_JSON_BYTES,
  ensurePrivateDir,
  readFileSafeBounded,
  readJsonSafe,
  writeJsonAtomic,
} from "./src/atomic.ts";

export {
  OAUTH_DOMAINS,
  getApiKey,
  getApiKeys,
  getOAuthAccount,
  getOAuthDomain,
  loadAuth,
  removeApiKey,
  removeOAuthAccount,
  setApiKey,
  setDefaultOAuthAccount,
  setOAuthAccount,
  updateOAuthCredential,
  verifyAuthStoreIntegrity,
  type AuthStoreData,
  type KeyCredentialEntry,
  type OAuthAccount,
  type OAuthCredential,
  type OAuthDomain,
  type OAuthDomainName,
} from "./src/auth.ts";

export {
  OAUTH_DOMAIN_BY_TYPE,
  inspectProviderCredential,
  loadConfigFile,
  oauthDomainForProviderType,
  removeProvidersForOAuthDomain,
  saveConfigFile,
  type CompactionConfig,
  type CredentialInspection,
  type ProviderCredentialTarget,
  type StoredConfig,
} from "./src/store.ts";

export {
  BACKEND_REGISTRY_VERSION,
  DEFAULT_BACKEND_PORT,
  backendKey,
  claimBackendRegistration,
  isProcessAlive,
  listBackendRegistrations,
  localBackendOrigin,
  readBackendRegistration,
  removeBackendRegistration,
  writeBackendRegistration,
  type BackendRegistration,
  type BackendRegistrationInput,
} from "./src/backend-registry.ts";

export {
  INSTRUCTION_FILE_NAMES,
  INSTRUCTION_LIMITS,
  INSTRUCTION_SCAN_DEFAULTS,
  instructionsText,
  loadInstructions,
  type InstructionFile,
  type InstructionScanPolicy,
  type InstructionScope,
  type LoadInstructionsOptions,
} from "./src/instructions.ts";

export {
  MAX_PLUGIN_MANIFEST_BYTES,
  NPM_PACKAGE_NAME_PATTERN,
  PLUGIN_ALT_MANIFEST_DIR,
  PLUGIN_ID_PATTERN,
  PLUGIN_MANIFEST_FILE,
  isValidNpmPackageName,
  isValidPluginId,
  parsePluginManifest,
  validatePluginConfigs,
  validatePluginRelativePath,
  type PluginConfigEntry,
  type PluginManifest,
} from "./src/plugins.ts";

export {
  DEFAULT_COMPACTION_SETTINGS,
  resolveCompactionSettings,
  type CompactionSettings,
} from "./src/compaction.ts";

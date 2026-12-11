// Public surface of PH. Plugins import only './sdk' (the plugin SDK); components use the host.
export * from './sdk'
export {
  registerPlugin,
  registeredPlugins,
  Catalogue,
  CORE_RULE_FACTS,
  SLOT_CONTRACTS,
} from './catalogue'
export type { PhIssue, CatalogReason, CatalogueEntry } from './catalogue'
export { CORE_REASONS, STANDARD_REASONS } from './core-reasons'
export { pluginFingerprint, pluginCodeHash } from './fingerprint'
export { PluginHost, PhMissing, makeFactBag, PH_PORTS, PH_HEALTH } from './plugin-host'
export type {
  CallerViews,
  CheckOutcome,
  HostFailed,
  Hosted,
  PhHealthSink,
  PortHandles,
  RuleFacts,
  RuleOutcome,
  StationWiring,
} from './plugin-host'

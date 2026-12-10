// Injection token for the curated toolset. This is the `mock|real` seam (DESIGN-0014 pillar 5):
// the demo binds it to the mock toolset; a real deployment binds it to connector-backed tools
// behind the same `GatewayTool` contract — zero changes to the gateway router itself.
export const GATEWAY_TOOLSET = Symbol('GATEWAY_TOOLSET')

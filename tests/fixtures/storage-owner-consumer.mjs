// Formal A consumer: its Loader/Cordis plugin scope owns only this Binding.
// The actual DSH agent was created independently and owns the stable Owner service.
export const inject = ['agents', 'sessionPersistence']
export async function apply(ctx, config) {
  const ownerModule = await import(config.ownerModule)
  const storeModule = await import(config.storeModule)
  const { SessionStore } = storeModule
  const agent = ctx.agents.get(config.sessionId)
  if (agent === undefined) throw new Error('Owner consumer requires its existing DSH agent')
  await agent.runMaintenance(async () => {
    const owner = ownerModule.findStorageOwner({ agent, canonicalRoot: config.canonicalRoot,
      persistenceIdentity: ctx.sessionPersistence.identity })
    if (owner === undefined) throw new Error('Owner consumer requires the exact existing owner')
    const binding = ownerModule.claimStorageBinding(owner, guard => SessionStore.open({ guard, meterSignature: 'fixture-meter' }))
    // The plugin scope joins the same real drain; it never closes the agent or releases its guard.
    ctx.effect(() => async () => {
      const closure = await binding.drain()
      if (closure.release !== 'released' || closure.errors.length !== 0) {
        throw new AggregateError(closure.errors, 'Owner consumer Binding did not drain cleanly')
      }
    })
    await binding.prepareResources()
    // Test-only service, absent from every production module and public Context type.
    ctx.provide('shutterStorageAConsumer', Object.freeze({ binding, ownerModule, storeModule,
      ownerUrl: config.ownerModule, storeUrl: config.storeModule }))
  })
}

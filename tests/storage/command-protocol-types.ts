import type { StoreCommandRequest,StoreCommandResult,StoreCommandsFor,StoreWorkerData } from '../../src/storage/core/command-protocol.js'
import type { StoreCommandHandlers } from '../../src/storage/core/command-handlers.js'
import type { SessionReadStore } from '../../src/storage/session-read-store.js'
import type { SessionStore } from '../../src/storage/session-store.js'
import type { PreparedInitialization } from '../../src/storage/core/store-types.js'
import type { PreparedTargetReconstruction,ReconstructionSourceResource } from '../../src/storage/reconstruction/reconstruction-types.js'
import type { ActivityId } from '../../src/storage/primitives.js'

/** Compile-time contract only: never run or acquire a resource. Each negative must stay
 * a type error, including commands whose worker runtime also checks its fixed role. */
function checkProtocol(store:SessionStore,read:SessionReadStore,source:ReconstructionSourceResource,id:ActivityId,preparedConstruction:PreparedTargetReconstruction,initialization:PreparedInitialization) {
  const identity:StoreCommandRequest<'read-identity'>={kind:'read-identity',input:null}
  // @ts-expect-error All current commands carry an explicit input, including no-argument reads.
  const missing:StoreCommandRequest<'read-identity'>={kind:'read-identity'}
  // @ts-expect-error A different command's input cannot be sent under this kind.
  const input:StoreCommandRequest={kind:'read-blocks',input:{reason:null,referenceTaskStartActivityId:null}}
  // @ts-expect-error Current no-argument wire is null, never undefined or an old empty-object shape.
  const old:StoreCommandRequest<'read-overview'>={kind:'read-overview',input:{}}
  // @ts-expect-error Output derives from kind; a maintenance instruction is not an identity.
  const output:StoreCommandResult<'read-identity'>={value:{activityId:id,kind:'silence',reasonJson:null,resumesActivityId:null,referenceTaskStartActivityId:null}}
  // @ts-expect-error Pure reads cannot carry a commit notification.
  const changed:StoreCommandResult<'read-identity'>={value:{sessionId:'x',meterSignature:'m',parentSessionId:null,enrollmentActivityId:null},change:{kind:'maintenance-instruction',activityId:id}}
  // @ts-expect-error A write's change must be the notification belonging to that actual command.
  const handler:StoreCommandHandlers['accept-silence']=()=>({value:{activityId:id,kind:'silence' as const,reasonJson:null,resumesActivityId:null,referenceTaskStartActivityId:null},change:{kind:'decision',activityId:id,blockNumbers:[]}})
  // @ts-expect-error Read-only cannot call a writable facade method.
  read.acceptSilence({reason:null,referenceTaskStartActivityId:null})
  // @ts-expect-error Source resources have no product query surface.
  source.readOverview()
  // @ts-expect-error No execute helper is exposed as a public typed escape hatch.
  store.request({kind:'read-identity',input:null})
  // @ts-expect-error A construct role cannot also carry initialization material.
  const mode:StoreWorkerData={role:'construct-target',paths:store.paths,meterSignature:'m',construction:preparedConstruction,initialization}
  const product:StoreCommandsFor<'read-only'>='read-overview'
  // @ts-expect-error The sole role table excludes writable commands from RO types.
  const writer:StoreCommandsFor<'read-only'>='accept-silence'
  // @ts-expect-error Source role exposes only its five closed reads.
  const sourceProduct:StoreCommandsFor<'reconstruction-source'>='read-identity'
  // @ts-expect-error Construction has no command RPC; only lifecycle close is allowed.
  const construction:StoreCommandsFor<'construct-target'>='read-identity'
  void [identity,missing,input,old,output,changed,handler,mode,product,writer,sourceProduct,construction]
}
void checkProtocol

import { AuthenticationRequiredError, authenticationError } from "../../application/authentication";
import type { EngineId } from "../../domain/types";
import { agentManifests } from "./manifest";

export function createNativeAuthenticationError(engine: EngineId): AuthenticationRequiredError {
  return new AuthenticationRequiredError(engine, agentManifests[engine].name);
}

export function nativeAuthenticationError(error: unknown, engine: EngineId): AuthenticationRequiredError | undefined {
  return authenticationError(error, engine, agentManifests[engine].name);
}

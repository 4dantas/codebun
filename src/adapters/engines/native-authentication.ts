import { AuthenticationRequiredError, authenticationError } from "../../application/authentication";
import type { EngineId } from "../../domain/types";
import { agentManifest } from "./manifest";

export function createNativeAuthenticationError(engine: EngineId): AuthenticationRequiredError {
  return new AuthenticationRequiredError(engine, agentManifest(engine).name);
}

export function nativeAuthenticationError(error: unknown, engine: EngineId): AuthenticationRequiredError | undefined {
  return authenticationError(error, engine, agentManifest(engine).name);
}

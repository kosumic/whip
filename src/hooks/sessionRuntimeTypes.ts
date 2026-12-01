import type { MutableRefObject } from 'react';
import type {
  AppCoreProjection,
  SessionConnectionAttemptLike,
  HostRuntimeState,
  NativeAppCore,
  RuntimeAgentStatusTransition,
} from 'react-native-whip-ssh';

import type { HerdrClient } from '../services/HerdrClient';
import type { HostProfile } from '../types';

export interface LiveRuntime {
  client: HerdrClient;
  /** UI metadata only; Rust owns credentials for the runtime's reconnect lifetime. */
  profile: HostProfile;
  latencyDiagnosticFailureRecorded: boolean;
  acceptHostState: (
    state: HostRuntimeState,
    transitions?: RuntimeAgentStatusTransition[],
  ) => void;
}

export interface SessionRuntimeStore {
  state: AppCoreProjection;
  getState: () => AppCoreProjection;
  runtimesRef: MutableRefObject<Map<string, LiveRuntime>>;
  appCore: NativeAppCore;
  sessionProfilesRef: MutableRefObject<Map<string, HostProfile>>;
  commitAppCore: (view: AppCoreProjection) => void;
}

export interface ConnectOptions {
  reuseRuntime?: boolean;
  connectionAttempt?: SessionConnectionAttemptLike;
  signal?: AbortSignal;
  persistProfile?: boolean;
  loadSavedCredential?: boolean;
  navigate?: boolean;
  activateSession?: boolean;
  reuseConnectingSession?: boolean;
  biometricVerified?: boolean;
  promptForUnknownHosts?: boolean;
}

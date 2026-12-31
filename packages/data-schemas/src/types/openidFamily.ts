/** Internal application-session records. No bearer, database driver, or Mongoose types escape. */
export interface OpenIDFamilyIdentity {
  appUserId: string;
  openidSubject: string;
  openidIssuer: string;
  tenantId: string;
}
export interface OpenIDFamilyAttempt {
  id: string;
  ownerId: string;
  phase: 'acquired' | 'grant_started' | 'uncertain' | 'awaiting_recovery' | 'result_persisted';
  acquiredAt?: Date;
  startedAt?: Date;
  encryptedCandidate?: string;
}
export interface OpenIDFamilyBearer {
  hash: string;
  expiresAt: Date;
}
export interface OpenIDFamilyRecord extends OpenIDFamilyIdentity {
  applicationId: string;
  familyId: string;
  credentialGrantRef: string;
  refreshTokenHashes: string[];
  status: 'live' | 'retired';
  lifecycleRevision: number;
  recordVersion: number;
  currentCredentialGeneration: number;
  encryptedActiveCredential: string;
  acceptedBearers: OpenIDFamilyBearer[];
  absoluteExpiresAt: Date;
  outstandingRefreshAttempt?: OpenIDFamilyAttempt;
  retiredAt?: Date;
  retiredReason?: string;
  cleanupPending?: boolean;
  createdAt: Date;
  updatedAt: Date;
}
export interface OpenIDFamilyKey {
  appUserId: string;
  tenantId: string;
  applicationId: string;
  familyId: string;
}
/** Before hydration, a signed browser marker supplies the account and family.
 * Tenant-scoped requests still receive the tenant predicate from the plugin. */
export type OpenIDFamilyLookup = Omit<OpenIDFamilyKey, 'tenantId'> & { tenantId?: string };
export interface OpenIDFamilyOwner extends OpenIDFamilyKey {
  ownerId: string;
}
export interface OpenIDFamilyStorage {
  createOpenIDFamily(data: OpenIDFamilyRecord): Promise<OpenIDFamilyRecord>;
  findOpenIDFamily(key: OpenIDFamilyLookup): Promise<OpenIDFamilyRecord | null>;
  beginOpenIDFamilyRefresh(
    data: OpenIDFamilyKey & {
      expectedVersion: number;
      attempt: OpenIDFamilyAttempt;
    },
  ): Promise<OpenIDFamilyRecord | null>;
  markOpenIDFamilyGrantStarted(data: OpenIDFamilyOwner): Promise<OpenIDFamilyRecord | null>;
  storeOpenIDFamilyCandidate(
    data: OpenIDFamilyOwner & {
      encryptedCandidate: string;
      refreshTokenHash: string;
    },
  ): Promise<OpenIDFamilyRecord | null>;
  activateOpenIDFamilyCredential(
    data: OpenIDFamilyOwner & {
      expectedVersion: number;
      refreshTokenHash: string;
      acceptedBearers: OpenIDFamilyBearer[];
    },
  ): Promise<OpenIDFamilyRecord | null>;
  freezeOpenIDFamilyRefresh(data: OpenIDFamilyOwner): Promise<OpenIDFamilyRecord | null>;
  awaitOpenIDFamilyRecovery(data: OpenIDFamilyOwner): Promise<OpenIDFamilyRecord | null>;
  releaseOpenIDFamilyRefresh(data: OpenIDFamilyOwner): Promise<OpenIDFamilyRecord | null>;
  releaseOpenIDFamilyUnconsumedGrant(data: OpenIDFamilyOwner): Promise<OpenIDFamilyRecord | null>;
  completeOpenIDFamilyCleanup(
    data: OpenIDFamilyKey & { expectedVersion: number },
  ): Promise<OpenIDFamilyRecord | null>;
  retireOpenIDFamily(
    data: OpenIDFamilyKey & {
      expectedVersion: number;
      reason: string;
    },
  ): Promise<OpenIDFamilyRecord | null>;
}

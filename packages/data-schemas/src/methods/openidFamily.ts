import type { Model } from 'mongoose';
import type {
  OpenIDFamilyKey,
  OpenIDFamilyLookup,
  OpenIDFamilyOwner,
  OpenIDFamilyRecord,
  OpenIDFamilyStorage,
} from '~/types/openidFamily';
import { currentTenantScope, TenantIsolationError } from '~/tenant/policy';
import { createIndexesWithRetry } from '~/utils/retry';
import { getUserId } from '~/config/tenantContext';

/** Single-document activation/retirement CAS; safe on a standalone Mongo deployment. */
export function createOpenIDFamilyMethods(
  mongoose: typeof import('mongoose'),
): OpenIDFamilyStorage {
  const model = () => mongoose.models.OpenIDFamily as Model<OpenIDFamilyRecord>;
  let indexes: Promise<void> | undefined;
  const ensure = () => {
    indexes ??= createIndexesWithRetry(model()).catch((error) => {
      indexes = undefined;
      throw error;
    });
    return indexes;
  };
  const options = { new: true, writeConcern: { w: 1, j: true } } as const;
  // Authentication can precede the request tenant middleware. Preserve the verified
  // account even on those reads, and never let a plugin stamp change the binding.
  function lookup({ applicationId, familyId, appUserId, tenantId }: OpenIDFamilyLookup) {
    const context = currentTenantScope();
    const user = getUserId();
    if (
      !applicationId ||
      !familyId ||
      !appUserId ||
      (user && user !== appUserId) ||
      (context.kind === 'scoped' && tenantId != null && context.tenantId !== tenantId)
    ) {
      throw new TenantIsolationError('OpenID family does not match the active identity');
    }
    return { applicationId, familyId, appUserId, ...(tenantId != null ? { tenantId } : {}) };
  }
  function scope(data: OpenIDFamilyKey) {
    // An empty string explicitly denotes the tenantless partition.
    if (typeof data.tenantId !== 'string') {
      throw new TenantIsolationError('OpenID family writes require a tenant binding');
    }
    return lookup(data);
  }
  const owner = (data: OpenIDFamilyOwner) => ({
    ...scope(data),
    'outstandingRefreshAttempt.ownerId': data.ownerId,
  });
  return {
    async createOpenIDFamily(data) {
      scope(data);
      await ensure();
      const created = await model().create([data], { writeConcern: options.writeConcern });
      return created[0].toObject();
    },
    async findOpenIDFamily(key) {
      return model().findOne(lookup(key)).read('primary').lean<OpenIDFamilyRecord>().exec();
    },
    async beginOpenIDFamilyRefresh(data) {
      return model()
        .findOneAndUpdate(
          {
            ...scope(data),
            status: 'live',
            absoluteExpiresAt: { $gt: new Date() },
            recordVersion: data.expectedVersion,
            outstandingRefreshAttempt: { $exists: false },
          },
          {
            $set: { outstandingRefreshAttempt: data.attempt, updatedAt: new Date() },
            $inc: { recordVersion: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
    async markOpenIDFamilyGrantStarted(data) {
      return model()
        .findOneAndUpdate(
          {
            ...owner(data),
            status: 'live',
            'outstandingRefreshAttempt.phase': 'acquired',
          },
          {
            $set: {
              'outstandingRefreshAttempt.phase': 'grant_started',
              'outstandingRefreshAttempt.startedAt': new Date(),
              updatedAt: new Date(),
            },
            $inc: { recordVersion: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
    async storeOpenIDFamilyCandidate(data) {
      // Retirement is irreversible. If it wins the live write, retain the late
      // result for cleanup only. A stale cleanup receipt cannot clear this version.
      const persist = (status: 'live' | 'retired') =>
        model()
          .findOneAndUpdate(
            {
              ...owner(data),
              status,
              'outstandingRefreshAttempt.phase': {
                $in: ['grant_started', 'uncertain', 'awaiting_recovery'],
              },
            },
            {
              $set: {
                'outstandingRefreshAttempt.phase': 'result_persisted',
                'outstandingRefreshAttempt.encryptedCandidate': data.encryptedCandidate,
                updatedAt: new Date(),
                ...(status === 'retired' ? { cleanupPending: true } : {}),
              },
              // Reserve ownership even for a late result that will only be cleaned up.
              $addToSet: { refreshTokenHashes: data.refreshTokenHash },
              $inc: { recordVersion: 1 },
            },
            options,
          )
          .lean<OpenIDFamilyRecord>()
          .exec();
      return (await persist('live')) ?? persist('retired');
    },
    async activateOpenIDFamilyCredential(data) {
      const seen = await model()
        .findOne({
          ...owner(data),
          status: 'live',
          recordVersion: data.expectedVersion,
          'outstandingRefreshAttempt.phase': 'result_persisted',
        })
        .read('primary')
        .lean<OpenIDFamilyRecord>()
        .exec();
      const encrypted = seen?.outstandingRefreshAttempt?.encryptedCandidate;
      if (!seen || !encrypted) return null;
      return model()
        .findOneAndUpdate(
          {
            ...owner(data),
            status: 'live',
            absoluteExpiresAt: { $gt: new Date() },
            recordVersion: data.expectedVersion,
            'outstandingRefreshAttempt.phase': 'result_persisted',
          },
          {
            $set: {
              encryptedActiveCredential: encrypted,
              acceptedBearers: data.acceptedBearers,
              updatedAt: new Date(),
            },
            // Existing persisted candidates may predate reservation at write time.
            $addToSet: { refreshTokenHashes: data.refreshTokenHash },
            $unset: { outstandingRefreshAttempt: '' },
            $inc: { recordVersion: 1, currentCredentialGeneration: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
    async freezeOpenIDFamilyRefresh(data) {
      return model()
        .findOneAndUpdate(
          {
            ...owner(data),
            'outstandingRefreshAttempt.phase': 'grant_started',
          },
          {
            $set: { 'outstandingRefreshAttempt.phase': 'uncertain', updatedAt: new Date() },
            $inc: { recordVersion: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
    async awaitOpenIDFamilyRecovery(data) {
      return model()
        .findOneAndUpdate(
          { ...owner(data), status: 'live', 'outstandingRefreshAttempt.phase': 'grant_started' },
          {
            $set: { 'outstandingRefreshAttempt.phase': 'awaiting_recovery', updatedAt: new Date() },
            $inc: { recordVersion: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
    async releaseOpenIDFamilyRefresh(data) {
      // This method cannot release a sent/uncertain grant.
      return model()
        .findOneAndUpdate(
          {
            ...owner(data),
            'outstandingRefreshAttempt.phase': 'acquired',
          },
          {
            $unset: { outstandingRefreshAttempt: '' },
            $set: { updatedAt: new Date() },
            $inc: { recordVersion: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
    async releaseOpenIDFamilyUnconsumedGrant(data) {
      return model()
        .findOneAndUpdate(
          {
            ...owner(data),
            status: 'live',
            'outstandingRefreshAttempt.phase': 'grant_started',
          },
          {
            $unset: { outstandingRefreshAttempt: '' },
            $set: { updatedAt: new Date() },
            $inc: { recordVersion: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
    async completeOpenIDFamilyCleanup(data) {
      return model()
        .findOneAndUpdate(
          {
            ...scope(data),
            status: 'retired',
            recordVersion: data.expectedVersion,
            cleanupPending: true,
            $or: [
              { outstandingRefreshAttempt: { $exists: false } },
              {
                'outstandingRefreshAttempt.phase': {
                  $in: ['acquired', 'result_persisted', 'awaiting_recovery'],
                },
              },
            ],
          },
          {
            $set: { cleanupPending: false, updatedAt: new Date() },
            $inc: { recordVersion: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
    async retireOpenIDFamily(data) {
      return model()
        .findOneAndUpdate(
          {
            ...scope(data),
            status: 'live',
            recordVersion: data.expectedVersion,
          },
          {
            $set: {
              status: 'retired',
              retiredAt: new Date(),
              retiredReason: data.reason,
              cleanupPending: true,
              updatedAt: new Date(),
            },
            $inc: { lifecycleRevision: 1, recordVersion: 1 },
          },
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
    },
  };
}

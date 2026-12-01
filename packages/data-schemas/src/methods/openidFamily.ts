import type { Model } from 'mongoose';
import type {
  OpenIDFamilyKey,
  OpenIDFamilyOwner,
  OpenIDFamilyRecord,
  OpenIDFamilyStorage,
} from '~/types/openidFamily';
import { createIndexesWithRetry } from '~/utils/retry';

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
  const owner = (data: OpenIDFamilyOwner) => ({
    applicationId: data.applicationId,
    familyId: data.familyId,
    'outstandingRefreshAttempt.ownerId': data.ownerId,
  });
  return {
    async createOpenIDFamily(data) {
      await ensure();
      const created = await model().create([data], { writeConcern: options.writeConcern });
      return created[0].toObject();
    },
    async findOpenIDFamily(key: OpenIDFamilyKey) {
      return model().findOne(key).read('primary').lean<OpenIDFamilyRecord>().exec();
    },
    async beginOpenIDFamilyRefresh(data) {
      return model()
        .findOneAndUpdate(
          {
            applicationId: data.applicationId,
            familyId: data.familyId,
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
      // Also retain a late result under a retired family for scoped cleanup; never activate it.
      return model()
        .findOneAndUpdate(
          {
            ...owner(data),
            'outstandingRefreshAttempt.phase': {
              $in: ['grant_started', 'uncertain', 'awaiting_recovery'],
            },
          },
          [
            {
              $set: {
                'outstandingRefreshAttempt.phase': 'result_persisted',
                'outstandingRefreshAttempt.encryptedCandidate': {
                  $literal: data.encryptedCandidate,
                },
                updatedAt: new Date(),
                recordVersion: { $add: ['$recordVersion', 1] },
                cleanupPending: {
                  $cond: [
                    { $eq: ['$status', 'retired'] },
                    true,
                    { $ifNull: ['$cleanupPending', false] },
                  ],
                },
              },
            },
          ],
          options,
        )
        .lean<OpenIDFamilyRecord>()
        .exec();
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
            applicationId: data.applicationId,
            familyId: data.familyId,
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
            applicationId: data.applicationId,
            familyId: data.familyId,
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

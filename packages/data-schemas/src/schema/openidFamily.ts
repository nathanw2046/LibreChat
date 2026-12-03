import { Schema } from 'mongoose';
import type { OpenIDFamilyRecord } from '~/types/openidFamily';

const schema: Schema<OpenIDFamilyRecord> = new Schema<OpenIDFamilyRecord>(
  {
    applicationId: { type: String, required: true },
    familyId: { type: String, required: true },
    appUserId: { type: String, required: true },
    openidSubject: { type: String, required: true },
    openidIssuer: { type: String, required: true },
    tenantId: { type: String, default: '' },
    credentialGrantRef: { type: String, required: true },
    refreshTokenHashes: { type: [String], required: true },
    status: { type: String, enum: ['live', 'retired'], required: true },
    lifecycleRevision: { type: Number, required: true },
    recordVersion: { type: Number, required: true },
    currentCredentialGeneration: { type: Number, required: true },
    encryptedActiveCredential: { type: String, required: true },
    acceptedBearers: [
      {
        _id: false,
        hash: { type: String, required: true },
        expiresAt: { type: Date, required: true },
      },
    ],
    absoluteExpiresAt: { type: Date, required: true },
    outstandingRefreshAttempt: {
      type: new Schema(
        {
          id: { type: String, required: true },
          ownerId: { type: String, required: true },
          phase: {
            type: String,
            enum: [
              'acquired',
              'grant_started',
              'uncertain',
              'awaiting_recovery',
              'result_persisted',
            ],
            required: true,
          },
          acquiredAt: Date,
          startedAt: Date,
          encryptedCandidate: String,
        },
        { _id: false },
      ),
      required: false,
    },
    retiredAt: Date,
    retiredReason: String,
    cleanupPending: Boolean,
    createdAt: { type: Date, required: true },
    updatedAt: { type: Date, required: true },
  },
  { minimize: false },
);

schema.index({ applicationId: 1, familyId: 1 }, { unique: true });
schema.index({ applicationId: 1, credentialGrantRef: 1 }, { unique: true });
schema.index({ applicationId: 1, refreshTokenHashes: 1 }, { unique: true });
schema.index({ appUserId: 1, applicationId: 1, status: 1 });
// Deliberately no TTL: an uncertain grant and retired-chain ownership cannot expire by accident.
export default schema;

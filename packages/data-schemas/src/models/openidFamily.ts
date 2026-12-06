import type { Model } from 'mongoose';
import type { OpenIDFamilyRecord } from '~/types/openidFamily';
import schema from '~/schema/openidFamily';

export function createOpenIDFamilyModel(
  mongoose: typeof import('mongoose'),
): Model<OpenIDFamilyRecord> {
  return mongoose.models.OpenIDFamily || mongoose.model<OpenIDFamilyRecord>('OpenIDFamily', schema);
}

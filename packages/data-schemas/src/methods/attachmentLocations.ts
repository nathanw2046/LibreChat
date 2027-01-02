import type { mongo } from 'mongoose';

type Location = { envelope: string };
type Write = { key: string; previous: string | null; envelope: string };
type Outcome = 'saved' | 'conflict' | 'unacknowledged';

export type AttachmentLocationStorage = {
  read: (key: string) => Promise<Location | null>;
  write: (change: Write) => Promise<Outcome>;
};

/** The host supplies the existing private collection. Only opaque envelopes cross this boundary. */
export function createAttachmentLocationStorage(
  db: mongo.Db,
  name: string,
): AttachmentLocationStorage {
  const collection = db.collection<Location & { _id: string }>(name);
  const writeConcern = { w: 'majority', j: true } as const;
  return {
    async read(key) {
      const row = await collection.findOne(
        { _id: key },
        { readPreference: 'primary', readConcern: { level: 'majority' } },
      );
      return row ? { envelope: row.envelope } : null;
    },
    async write({ key, previous, envelope }) {
      const result =
        previous === null
          ? await collection.updateOne(
              { _id: key },
              { $setOnInsert: { envelope } },
              { upsert: true, writeConcern },
            )
          : await collection.updateOne(
              { _id: key, envelope: previous },
              { $set: { envelope } },
              { writeConcern },
            );
      if (!result.acknowledged) return 'unacknowledged';
      const saved = previous === null ? result.upsertedCount : result.matchedCount;
      return saved ? 'saved' : 'conflict';
    },
  };
}

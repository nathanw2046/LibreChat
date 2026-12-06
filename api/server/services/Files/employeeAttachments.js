const { resolveDownloadPath } = require('@librechat/api');
const { FileContext } = require('librechat-data-provider');
const db = require('~/models');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const maxImage = 5 * 1024 * 1024;
const maxText = 512 * 1024;
const wireBudget = 7 * 1024 * 1024;
const documents = new Set([
  'text/plain',
  'application/pdf',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);
const stores = new Set(['local', 's3', 'cloudfront', 'azure_blob', 'firebase']);

async function readOwnedAttachment(req, id, budget) {
  const now = new Date();
  const [file] =
    (await db.getFiles(
      {
        user: req.user.id,
        tenantId: req.user.tenantId || null,
        file_id: id,
        context: FileContext.message_attachment,
        $and: [
          { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
          { $or: [{ expiredAt: null }, { expiredAt: { $gt: now } }] },
        ],
      },
      null,
      {
        filename: 1,
        type: 1,
        metadata: 1,
        source: 1,
        text: 1,
        filepath: 1,
        bytes: 1,
        storageKey: 1,
        storageRegion: 1,
        llmDeliveryPath: 1,
      },
    )) ?? [];
  if (!file) return null;
  const name = file.filename;
  const mime = file.metadata?.routingMimeType ?? file.type;
  if (
    file.llmDeliveryPath === 'text' &&
    documents.has(mime) &&
    typeof file.text === 'string' &&
    file.text.trim()
  ) {
    if (Buffer.byteLength(file.text) > Math.min(maxText, budget)) return null;
    return { id, name, kind: 'text', content: file.text };
  }
  if (
    mime !== 'image/png' ||
    file.llmDeliveryPath !== 'provider' ||
    !['image/png', 'image/webp'].includes(file.type) ||
    !stores.has(file.source)
  )
    return null;
  const limit = Math.min(maxImage, Math.floor(((budget - 32) * 3) / 4));
  if (limit < 1 || file.bytes > limit) return null;
  const stream = await getStrategyFunctions(file.source).getDownloadStream(
    req,
    resolveDownloadPath(file),
  );
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) return null;
      chunks.push(chunk);
    }
  } finally {
    stream.destroy();
  }
  return {
    id,
    name,
    kind: 'image',
    content: 'data:' + file.type + ';base64,' + Buffer.concat(chunks).toString('base64'),
  };
}

async function resolveEmployeeAttachments(req, res, next) {
  const { file_id: current, history_file_ids: history = [] } = req.body ?? {};
  if (
    (current != null && (typeof current !== 'string' || !uuid.test(current))) ||
    !Array.isArray(history) ||
    history.length > 12 ||
    history.some((id) => typeof id !== 'string' || !uuid.test(id))
  ) {
    return res.status(422).json({ error: '附件编号无效' });
  }
  try {
    if (current || history.length) {
      let remaining = wireBudget;
      const data = {};
      for (const id of new Set([current, ...history].filter(Boolean))) {
        let attachment;
        try {
          attachment = await readOwnedAttachment(req, id, remaining);
        } catch (error) {
          const missing = error?.code === 'ENOENT' || error?.code === 'NoSuchKey' || error?.statusCode === 404;
          if (!missing) throw error;
        }
        if (!attachment && id === current)
          return res.status(422).json({ error: '附件不可读取、过大或已过期，请重新上传。' });
        if (!attachment) continue;
        const bytes = Buffer.byteLength(JSON.stringify(attachment));
        if (bytes > remaining) {
          if (id === current)
            return res.status(413).json({ error: '附件过大，请拆分后重新上传。' });
          continue;
        }
        remaining -= bytes;
        if (id === current) data.attachment = attachment;
        else (data.history_attachments ??= []).push(attachment);
      }
      res.locals.employeeAttachments = data;
    }
    return next();
  } catch {
    return res.status(503).json({ error: '暂时无法读取附件，请稍后重试。' });
  }
}
module.exports = { resolveEmployeeAttachments };

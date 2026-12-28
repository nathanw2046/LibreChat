const { employeeFileVersion, resolveDownloadPath } = require('@librechat/api');
const { FileContext } = require('librechat-data-provider');
const db = require('~/models');
const { getStrategyFunctions } = require('~/server/services/Files/strategies');

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const maxImage = 8 * 1024 * 1024;
const maxText = 1024 * 1024;
const maxBinaryDocument = 6 * 1024 * 1024;
const wireBudget = 12 * 1024 * 1024;
const maxCurrentAttachments = 10;
const maxHistoryAttachments = 12;

const documents = new Set([
  'text/plain',
  'text/markdown',
  'text/x-markdown',
  'text/md',
  'application/markdown',
  'application/x-markdown',
  'text/csv',
  'application/csv',
  'text/tab-separated-values',
  'application/json',
  'application/pdf',
  'application/msword',
  'application/rtf',
  'text/rtf',
  'application/vnd.ms-excel',
  'application/msexcel',
  'application/x-msexcel',
  'application/x-ms-excel',
  'application/x-excel',
  'application/x-dos_ms_excel',
  'application/xls',
  'application/x-xls',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
]);

const binarySandboxDocuments = new Set([
  'application/pdf',
  'application/msword',
  'application/rtf',
  'text/rtf',
  'application/vnd.ms-excel',
  'application/msexcel',
  'application/x-msexcel',
  'application/x-ms-excel',
  'application/x-excel',
  'application/x-dos_ms_excel',
  'application/xls',
  'application/x-xls',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
]);

const images = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);

const stores = new Set(['local', 's3', 'cloudfront', 'azure_blob', 'firebase']);

function normalizeMime(raw) {
  if (typeof raw !== 'string') return '';
  return raw.split(';', 1)[0].trim().toLowerCase();
}

function canonicalImageMime(mime) {
  return mime === 'image/jpg' ? 'image/jpeg' : mime;
}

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
        updatedAt: 1,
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
      1,
      true,
    )) ?? [];
  if (!file) return null;
  return readEmployeeAttachment(req, id, budget, file);
}

async function readEmployeeAttachment(req, id, budget, file, binary = true) {
  const name = file.filename;
  const mime = normalizeMime(file.metadata?.routingMimeType ?? file.type);
  const storedMime = normalizeMime(file.type);

  if (
    file.llmDeliveryPath === 'text' &&
    documents.has(mime) &&
    typeof file.text === 'string' &&
    file.text.trim()
  ) {
    const textBytes = Buffer.byteLength(file.text, 'utf8');
    if (textBytes > maxText || textBytes > budget) {
      return { tooLarge: true };
    }
    const attachment = { id, name, kind: 'text', content: file.text, ...employeeFileVersion(file) };
    if (binary && binarySandboxDocuments.has(mime) && stores.has(file.source)) {
      const rawLimit = Math.min(
        maxBinaryDocument,
        Math.floor(((budget - textBytes - 256) * 3) / 4),
      );
      if (rawLimit > 0 && (typeof file.bytes !== 'number' || file.bytes <= rawLimit)) {
        try {
          const getStream = getStrategyFunctions(file.source)?.getDownloadStream;
          if (typeof getStream === 'function') {
            const docStream = await getStream(req, resolveDownloadPath(file));
            const rawChunks = [];
            let rawSize = 0;
            let withinLimit = true;
            try {
              for await (const chunk of docStream) {
                rawSize += chunk.length;
                if (rawSize > rawLimit) {
                  withinLimit = false;
                  break;
                }
                rawChunks.push(chunk);
              }
            } finally {
              docStream.destroy();
            }
            if (withinLimit && rawSize > 0) {
              attachment.raw_base64 = Buffer.concat(rawChunks).toString('base64');
              attachment.mime_type = storedMime || mime;
            }
          }
        } catch {
          // Graceful fallback to extracted Markdown text when raw blob is unavailable.
        }
      }
    }
    return { attachment };
  }

  if (
    !images.has(mime) ||
    file.llmDeliveryPath !== 'provider' ||
    !images.has(storedMime) ||
    !stores.has(file.source)
  ) {
    return null;
  }

  const limit = Math.min(maxImage, Math.floor(((budget - 32) * 3) / 4));
  if (limit < 1 || (typeof file.bytes === 'number' && file.bytes > limit)) {
    return { tooLarge: true };
  }

  const stream = await getStrategyFunctions(file.source).getDownloadStream(
    req,
    resolveDownloadPath(file),
  );
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (size > limit) return { tooLarge: true };
      chunks.push(chunk);
    }
  } finally {
    stream.destroy();
  }
  if (size === 0) return null;

  return {
    attachment: {
      id,
      name,
      kind: 'image',
      ...employeeFileVersion(file),
      content:
        'data:' +
        canonicalImageMime(storedMime) +
        ';base64,' +
        Buffer.concat(chunks).toString('base64'),
    },
  };
}

async function resolveEmployeeAttachments(req, res, next) {
  const {
    file_id: singleCurrent,
    file_ids: multiCurrent,
    history_file_ids: history = [],
  } = req.body ?? {};

  if (
    (singleCurrent != null && (typeof singleCurrent !== 'string' || !uuid.test(singleCurrent))) ||
    (multiCurrent != null &&
      (!Array.isArray(multiCurrent) ||
        multiCurrent.length > maxCurrentAttachments ||
        multiCurrent.some((id) => typeof id !== 'string' || !uuid.test(id)))) ||
    !Array.isArray(history) ||
    history.length > maxHistoryAttachments ||
    history.some((id) => typeof id !== 'string' || !uuid.test(id))
  ) {
    return res.status(422).json({ error: '附件编号无效' });
  }

  const currentIds = [
    ...new Set([...(singleCurrent ? [singleCurrent] : []), ...(multiCurrent ?? [])]),
  ];
  if (currentIds.length > maxCurrentAttachments) {
    return res.status(422).json({ error: `单次最多附加 ${maxCurrentAttachments} 个文件` });
  }

  const currentIdSet = new Set(currentIds);
  const historyIds = [...new Set(history.filter((id) => !currentIdSet.has(id)))];

  try {
    if (currentIds.length || historyIds.length) {
      let remaining = wireBudget;
      const currentAttachments = [];
      const historyAttachments = [];

      for (const id of currentIds) {
        let outcome = null;
        try {
          outcome = await readOwnedAttachment(req, id, remaining);
        } catch (error) {
          const missing =
            error?.code === 'ENOENT' || error?.code === 'NoSuchKey' || error?.statusCode === 404;
          if (!missing) throw error;
        }
        if (outcome?.tooLarge) {
          return res.status(413).json({ error: '附件过大，请拆分后重新上传。' });
        }
        if (!outcome?.attachment) {
          return res.status(422).json({ error: '附件不可读取、过大或已过期，请重新上传。' });
        }
        const bytes = Buffer.byteLength(JSON.stringify(outcome.attachment), 'utf8');
        if (bytes > remaining) {
          return res.status(413).json({ error: '附件过大，请拆分后重新上传。' });
        }
        remaining -= bytes;
        currentAttachments.push(outcome.attachment);
      }

      for (const id of historyIds) {
        let outcome = null;
        try {
          outcome = await readOwnedAttachment(req, id, remaining);
        } catch (error) {
          const missing =
            error?.code === 'ENOENT' || error?.code === 'NoSuchKey' || error?.statusCode === 404;
          if (!missing) throw error;
        }
        if (!outcome?.attachment) continue;
        const bytes = Buffer.byteLength(JSON.stringify(outcome.attachment), 'utf8');
        if (bytes > remaining) continue;
        remaining -= bytes;
        historyAttachments.push(outcome.attachment);
      }

      const data = {};
      if (currentAttachments.length > 0) {
        data.attachment = currentAttachments[0];
        data.attachments = currentAttachments;
      }
      if (historyAttachments.length > 0) {
        data.history_attachments = historyAttachments;
      }
      res.locals.employeeAttachments = data;
    }
    return next();
  } catch {
    return res.status(503).json({ error: '暂时无法读取附件，请稍后重试。' });
  }
}

module.exports = {
  readEmployeeAttachment,
  resolveEmployeeAttachments,
  MAX_EMPLOYEE_IMAGE_BYTES: maxImage,
  MAX_EMPLOYEE_TEXT_BYTES: maxText,
  EMPLOYEE_WIRE_BUDGET_BYTES: wireBudget,
};

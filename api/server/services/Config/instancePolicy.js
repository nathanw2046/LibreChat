const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_BOUNDED_ID_LENGTH = 128;
const MAX_APP_TITLE_LENGTH = 120;
const MAX_CUSTOM_FOOTER_LENGTH = 500;
const MAX_HELP_URL_LENGTH = 500;
const MAX_BUNDLER_URL_LENGTH = 2048;
const MAX_BANNER_MESSAGE_LENGTH = 1000;
const MAX_IMPORT_FILE_SIZE_BYTES = 500 * 1024 * 1024;

const HELP_LINK_SCHEMES = new Set(['http', 'https', 'mailto']);
// eslint-disable-next-line no-control-regex
const URL_SCHEME = /^[\u0000-\u0020\s]*([a-z][a-z\d+.\t\n\r-]*):/i;
const URL_TAB_OR_NEWLINE = /[\t\n\r]/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const WHITESPACE_OR_CONTROL = /[\u0000-\u0020\u007f]/;

function parseBoundedRevision(value) {
  if (value === undefined || value === null) {
    return { valid: true, value: null };
  }
  if (
    typeof value === 'string' &&
    value.trim().length >= 1 &&
    value.length <= MAX_BOUNDED_ID_LENGTH &&
    !CONTROL_CHARS.test(value)
  ) {
    return { valid: true, value };
  }
  return { valid: false, value: null };
}

function sanitizeHelpAndFaqURL(value) {
  if (typeof value !== 'string' || value.length > MAX_HELP_URL_LENGTH) {
    return undefined;
  }
  if (CONTROL_CHARS.test(value)) {
    return undefined;
  }
  const schemeMatch = URL_SCHEME.exec(value)?.[1];
  if (schemeMatch != null) {
    const scheme = schemeMatch.replace(URL_TAB_OR_NEWLINE, '').toLowerCase();
    if (!HELP_LINK_SCHEMES.has(scheme)) {
      return undefined;
    }
    const trimmed = value.trim();
    if (scheme === 'mailto') {
      const recipient = trimmed.slice(trimmed.indexOf(':') + 1).trim();
      return recipient.length > 0 ? trimmed : undefined;
    }
    try {
      const parsed = new URL(trimmed);
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
        return trimmed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  const trimmed = value.trim();
  if (trimmed === '') {
    return '';
  }
  if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return undefined;
  }
  return trimmed;
}

function sanitizeHttpOrEmptyUrl(value) {
  if (typeof value !== 'string' || value.length > MAX_BUNDLER_URL_LENGTH) {
    return undefined;
  }
  if (value === '') {
    return '';
  }
  const trimmed = value.trim();
  if (!trimmed || WHITESPACE_OR_CONTROL.test(trimmed)) {
    return undefined;
  }
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname) {
      return trimmed;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

function sanitizeBanner(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const { enabled, bannerId, message, dismissible } = value;
  if (
    typeof enabled === 'boolean' &&
    typeof bannerId === 'string' &&
    bannerId.trim().length >= 1 &&
    bannerId.length <= MAX_BOUNDED_ID_LENGTH &&
    !CONTROL_CHARS.test(bannerId) &&
    typeof message === 'string' &&
    message.length <= MAX_BANNER_MESSAGE_LENGTH &&
    typeof dismissible === 'boolean'
  ) {
    return {
      enabled,
      bannerId,
      message,
      dismissible,
    };
  }
  return undefined;
}

/**
 * Reads and sanitizes `${process.env.MT_LC_UI_POLICY_DIR}/instance-policy.json`.
 * Never throws: returns `null` if the directory env var is unset, the file is missing,
 * JSON is malformed, or the envelope revision markers are invalid.
 */
async function readInstancePolicy() {
  const directory = process.env.MT_LC_UI_POLICY_DIR;
  if (!directory) {
    return null;
  }

  let data;
  try {
    const raw = await fs.readFile(path.join(directory, 'instance-policy.json'), 'utf8');
    data = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return null;
  }

  const parsedRevision = parseBoundedRevision(data.revision);
  if (!parsedRevision.valid) {
    return null;
  }
  const parsedConfigRevision = parseBoundedRevision(data.configRevision);
  if (!parsedConfigRevision.valid) {
    return null;
  }

  const policy = {
    revision: parsedRevision.value,
    configRevision: parsedConfigRevision.value,
  };

  if (
    typeof data.appTitle === 'string' &&
    data.appTitle.trim().length >= 1 &&
    data.appTitle.length <= MAX_APP_TITLE_LENGTH &&
    !CONTROL_CHARS.test(data.appTitle)
  ) {
    policy.appTitle = data.appTitle;
  }

  if (
    typeof data.customFooter === 'string' &&
    data.customFooter.length <= MAX_CUSTOM_FOOTER_LENGTH
  ) {
    policy.customFooter = data.customFooter;
  }

  const safeHelpUrl = sanitizeHelpAndFaqURL(data.helpAndFaqURL);
  if (safeHelpUrl !== undefined) {
    policy.helpAndFaqURL = safeHelpUrl;
  }

  if (typeof data.sharedLinksEnabled === 'boolean') {
    policy.sharedLinksEnabled = data.sharedLinksEnabled;
  }

  if (typeof data.publicSharedLinksEnabled === 'boolean') {
    policy.publicSharedLinksEnabled = data.publicSharedLinksEnabled;
  }

  if (typeof data.hideBirthdayIcon === 'boolean') {
    policy.hideBirthdayIcon = data.hideBirthdayIcon;
  }

  const safeBundlerUrl = sanitizeHttpOrEmptyUrl(data.sandpackBundlerURL);
  if (safeBundlerUrl !== undefined) {
    policy.sandpackBundlerURL = safeBundlerUrl;
  }

  const safeStaticBundlerUrl = sanitizeHttpOrEmptyUrl(data.sandpackStaticBundlerURL);
  if (safeStaticBundlerUrl !== undefined) {
    policy.sandpackStaticBundlerURL = safeStaticBundlerUrl;
  }

  if (
    typeof data.conversationImportMaxFileSizeBytes === 'number' &&
    Number.isInteger(data.conversationImportMaxFileSizeBytes) &&
    data.conversationImportMaxFileSizeBytes >= 0 &&
    data.conversationImportMaxFileSizeBytes <= MAX_IMPORT_FILE_SIZE_BYTES
  ) {
    policy.conversationImportMaxFileSizeBytes = data.conversationImportMaxFileSizeBytes;
  }

  if (typeof data.mcpWriteApprovalEnabled === 'boolean') {
    policy.mcpWriteApprovalEnabled = data.mcpWriteApprovalEnabled;
  }

  const safeBanner = sanitizeBanner(data.banner);
  if (safeBanner !== undefined) {
    policy.banner = safeBanner;
  }

  return policy;
}

module.exports = { readInstancePolicy };

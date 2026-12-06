const fs = require('node:fs/promises');
const path = require('node:path');

const defaultFields = ['id', 'email'];

// A dedicated read-only directory mount observes MT's atomic file replacements.
async function readAccountMenu() {
  const directory = process.env.MT_LC_UI_POLICY_DIR;
  if (!directory) {
    return null;
  }
  try {
    const data = JSON.parse(await fs.readFile(path.join(directory, 'account-menu.json'), 'utf8'));
    const { fields, revision } = data;
    if (
      Array.isArray(fields) &&
      fields.length > 0 &&
      new Set(fields).size === fields.length &&
      fields.every((f) => ['name', 'id', 'email'].includes(f)) &&
      typeof revision === 'string' &&
      revision.length > 0 &&
      revision.length <= 64
    ) {
      return { fields, revision };
    }
  } catch (err) {
    if (err.code === 'ENOENT' && (await fs.stat(directory).catch(() => null))?.isDirectory()) {
      return { fields: defaultFields, revision: 'default' };
    }
  }
  return null;
}

module.exports = { readAccountMenu };

import {
  EMPLOYEE_ALLOWED_ATTACHMENT_RE,
  EMPLOYEE_FILE_INPUT_ACCEPT,
  EMPLOYEE_IMAGE_EXT_RE,
  MAX_EMPLOYEE_ATTACHMENTS,
  extractTurnAttachments,
} from '../EmployeeApp';

describe('EmployeeApp multi-format image & document attachment helpers (HB-03 / LC-015)', () => {
  it('accepts PNG, JPG, JPEG, WebP, GIF images and Office/CSV/Markdown/TXT documents', () => {
    for (const allowed of [
      'photo.jpg',
      'PHOTO.JPEG',
      'capture.webp',
      'anim.gif',
      'screen.png',
      'drawing.pdf',
      'legacy.doc',
      'report.docx',
      'sheet.xls',
      'workbook.xlsx',
      'slides.ppt',
      'deck.pptx',
      'notes.odt',
      'table.ods',
      'memo.rtf',
      'export.csv',
      'export.tsv',
      'readme.md',
      'guide.markdown',
      'log.txt',
      'payload.json',
    ]) {
      expect(EMPLOYEE_ALLOWED_ATTACHMENT_RE.test(allowed)).toBe(true);
    }

    for (const imageFile of ['a.png', 'b.jpg', 'c.jpeg', 'd.webp', 'e.gif', 'F.JPEG']) {
      expect(EMPLOYEE_IMAGE_EXT_RE.test(imageFile)).toBe(true);
    }
    for (const docFile of ['a.pdf', 'b.docx', 'c.xlsx', 'd.csv', 'e.md']) {
      expect(EMPLOYEE_IMAGE_EXT_RE.test(docFile)).toBe(false);
    }
    for (const disallowed of ['malware.exe', 'archive.rar', 'binary.bin']) {
      expect(EMPLOYEE_ALLOWED_ATTACHMENT_RE.test(disallowed)).toBe(false);
    }
  });

  it('exposes multi-image and office MIME/extensions in file picker accept attribute', () => {
    expect(MAX_EMPLOYEE_ATTACHMENTS).toBe(10);
    for (const token of [
      '.jpg',
      '.jpeg',
      '.webp',
      '.gif',
      '.png',
      '.pdf',
      '.doc',
      '.docx',
      '.xls',
      '.xlsx',
      '.csv',
      '.md',
      'image/jpeg',
      'image/webp',
      'image/gif',
      'image/png',
    ]) {
      expect(EMPLOYEE_FILE_INPUT_ACCEPT).toContain(token);
    }
  });

  it('extracts turn attachments across multi-item attachments[], attachment.items[], and legacy single attachment', () => {
    expect(
      extractTurnAttachments({
        attachments: [
          { id: '1', name: 'before.jpg' },
          { id: '2', name: 'after.webp' },
        ],
        attachment: { id: '1', name: 'before.jpg' },
      }),
    ).toEqual([
      { id: '1', name: 'before.jpg' },
      { id: '2', name: 'after.webp' },
    ]);

    expect(
      extractTurnAttachments({
        attachment: {
          id: '1',
          name: 'before.jpg',
          items: [
            { id: '1', name: 'before.jpg' },
            { id: '3', name: 'report.xlsx' },
          ],
        },
      }),
    ).toEqual([
      { id: '1', name: 'before.jpg' },
      { id: '3', name: 'report.xlsx' },
    ]);

    expect(
      extractTurnAttachments({
        attachment: { id: '9', name: 'single.png' },
      }),
    ).toEqual([{ id: '9', name: 'single.png' }]);

    expect(extractTurnAttachments({ attachment: null })).toEqual([]);
  });
});

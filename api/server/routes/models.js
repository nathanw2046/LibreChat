const express = require('express');
const { modelController, modelAccessController } = require('~/server/controllers/ModelController');
const { configMiddleware, requireJwtAuth } = require('~/server/middleware/');

const { employeeAppHandler, harnessRunHandler } = require('@librechat/api');
const employeeSessions = process.env.MT_PUBLISHER_SOCKET
  ? require('~/server/services/EmployeeSessions')
  : undefined;
const { resolveEmployeeAttachments } = require('~/server/services/Files/employeeAttachments');
const router = express.Router();
for (const resource of ['conversations', 'memory']) {
  const path = '/lc-apps/employees/:id/' + resource;
  router.get(path, requireJwtAuth, employeeAppHandler(resource));
  router.post(path, requireJwtAuth, employeeAppHandler(resource));
}
router.get('/lc-apps/plans', requireJwtAuth, employeeAppHandler('plans'));
router.post('/lc-apps/plans/:id/manage', requireJwtAuth, employeeAppHandler('manage'));
router.get('/lc-apps/inbox', requireJwtAuth, employeeAppHandler('inbox'));
router.post('/lc-apps/inbox/:id/read', requireJwtAuth, employeeAppHandler('read'));
router.post(
  '/lc-apps/employees/:id/schedule-draft',
  requireJwtAuth,
  employeeAppHandler('schedule-draft'),
);
router.post(
  '/lc-apps/employees/:id/schedule-confirm',
  requireJwtAuth,
  employeeAppHandler('schedule-confirm'),
);
router.get('/lc-apps/employees/:id/watch', requireJwtAuth, employeeAppHandler('watch'));
router.post('/lc-apps/employees/:id/watch', requireJwtAuth, employeeAppHandler('watch'));
router.get('/lc-apps/me', requireJwtAuth, employeeAppHandler('me'));
router.get('/lc-apps/employees', requireJwtAuth, employeeAppHandler('employees'));
router.get('/lc-apps/employees/:id/messages', requireJwtAuth, employeeAppHandler('messages'));
router.post(
  '/lc-apps/employees/:id/messages',
  requireJwtAuth,
  configMiddleware,
  resolveEmployeeAttachments,
  employeeAppHandler('messages', employeeSessions),
);
router.post(
  '/lc-apps/employees/:id/approvals/:ticketId',
  requireJwtAuth,
  employeeAppHandler('approvals', employeeSessions),
);
router.get('/lc-apps/harness/runs/:runId', requireJwtAuth, harnessRunHandler('get'));
router.get('/lc-apps/harness/runs/:runId/events', requireJwtAuth, harnessRunHandler('events'));
router.post('/lc-apps/harness/runs/:runId/steer', requireJwtAuth, harnessRunHandler('steer'));
router.post('/lc-apps/harness/runs/:runId/cancel', requireJwtAuth, harnessRunHandler('cancel'));
router.get(
  '/lc-apps/harness/runs/:runId/artifacts/:fileId',
  requireJwtAuth,
  harnessRunHandler('artifact'),
);
router.get('/access', requireJwtAuth, modelAccessController);
router.get('/', requireJwtAuth, modelController);

module.exports = router;

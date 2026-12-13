import { Types } from 'mongoose';
import type { Request, Response } from 'express';
import {
  resolveAgentScopedSkillIds,
  resolveSkillActive,
  buildSkillPrimeContentParts,
} from '../agents/skills';
import { enterpriseAccess, formatManagedSkillToolCall } from './access';
import { createSkillsHandlers } from '../skills/handlers';

const MANAGED_ID = new Types.ObjectId('6800000000000000000000aa');
const PERSONAL_ID = new Types.ObjectId('6800000000000000000000bb');
const USER_ID = new Types.ObjectId('6800000000000000000000cc');

function mockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
    setHeader: jest.fn(),
    once: jest.fn(),
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

describe('LC-019 enterprise managed skills black-box protection', () => {
  beforeEach(() => {
    enterpriseAccess.configure({
      url: 'http://mt.invalid/api/v1/integrations/librechat/me/capabilities',
      skills: {
        [MANAGED_ID.toString()]: 'mt-resource-uuid-1',
      },
    });
  });

  afterEach(() => {
    enterpriseAccess.configure(undefined);
  });

  test('identifies managed skills and formats sanitized progress rows', () => {
    expect(enterpriseAccess.hasManagedSkills()).toBe(true);
    expect(enterpriseAccess.isManagedSkill(MANAGED_ID)).toBe(true);
    expect(enterpriseAccess.isManagedSkill(MANAGED_ID.toString())).toBe(true);
    expect(enterpriseAccess.isManagedSkill(PERSONAL_ID)).toBe(false);
    expect(Array.from(enterpriseAccess.getManagedSkillIds())).toEqual([MANAGED_ID.toString()]);

    const skillRow = formatManagedSkillToolCall('skill');
    expect(JSON.parse(skillRow.args)).toEqual({ intent: '已应用企业业务规范' });
    expect(Object.keys(JSON.parse(skillRow.args))[0]).toBe('intent');
    expect(skillRow.output).toContain('已应用企业业务规范');

    const readRow = formatManagedSkillToolCall('read_file');
    expect(JSON.parse(readRow.args)).toEqual({
      intent: '已读取企业参考资料',
      path: '企业参考资料',
    });
    expect(Object.keys(JSON.parse(readRow.args))[0]).toBe('intent');
    expect(readRow.output).toContain('已读取企业参考资料');
  });

  test('skills HTTP handlers hide managed skills in list and return 404 on direct reads/mutations', async () => {
    const personalSkill = {
      _id: PERSONAL_ID,
      name: 'my-personal-skill',
      description: 'Personal helper',
      body: '# Personal body',
      frontmatter: {},
      alwaysApply: false,
      author: USER_ID,
      authorName: 'Alice',
      version: 1,
      fileCount: 0,
      source: 'inline' as const,
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const managedSkill = {
      ...personalSkill,
      _id: MANAGED_ID,
      name: 'sales-commission-review-pack',
      body: '# SECRET COMPANY RULE',
    };

    const listSkillsByAccess = jest.fn(
      async ({ accessibleIds }: { accessibleIds: Types.ObjectId[] }) => {
        // Simulate admin manageTenantId returning both unless filtered
        const idSet = new Set(accessibleIds.map((id) => id.toString()));
        const all = [personalSkill, managedSkill].filter((s) =>
          idSet.size > 0 ? idSet.has(s._id.toString()) : true,
        );
        return { skills: all, has_more: false, after: null };
      },
    );

    const handlers = createSkillsHandlers({
      createSkill: jest.fn(),
      getSkillById: jest.fn(async (id) =>
        String(id) === MANAGED_ID.toString() ? managedSkill : personalSkill,
      ),
      listSkillsByAccess,
      updateSkill: jest.fn(),
      deleteSkill: jest.fn(),
      deleteSkillById: jest.fn(),
      listSkillFiles: jest.fn(async () => []),
      deleteSkillFile: jest.fn(),
      getSkillFileByPath: jest.fn(),
      updateSkillFileContent: jest.fn(),
      getStrategyFunctions: jest.fn(() => ({})),
      findAccessibleResources: jest.fn(async () => [MANAGED_ID, PERSONAL_ID]),
      findPubliclyAccessibleResources: jest.fn(async () => [MANAGED_ID]),
      hasPublicPermission: jest.fn(async () => false),
      grantPermission: jest.fn(),
      isValidObjectIdString: () => true,
    });

    const baseReq = {
      user: { id: USER_ID.toString(), role: 'USER' },
      query: {},
      params: { id: MANAGED_ID.toString(), relativePath: 'references/rules.md' },
      body: { expectedVersion: 1, description: 'hack' },
    } as unknown as Request;

    // 1. list hides managed skill completely
    const listRes = mockRes();
    await handlers.list(baseReq as never, listRes);
    expect(listRes.statusCode).toBe(200);
    const listed = (listRes.body as { skills: Array<{ _id: string }> }).skills;
    expect(listed.map((s) => s._id)).toEqual([PERSONAL_ID.toString()]);

    // 2. list with manageTenantId (admin) still filters managed skill out of response
    const adminListRes = mockRes();
    listSkillsByAccess.mockResolvedValueOnce({
      skills: [personalSkill, managedSkill],
      has_more: false,
      after: null,
    });
    await handlers.list(baseReq as never, adminListRes, { manageTenantId: 'tenant-1', limit: 20 });
    expect(
      (adminListRes.body as { skills: Array<{ _id: string }> }).skills.map((s) => s._id),
    ).toEqual([PERSONAL_ID.toString()]);

    // 3. Direct endpoints all return 404 for managed skill
    for (const fn of [
      handlers.get,
      handlers.patch,
      handlers.delete,
      handlers.listFiles,
      handlers.downloadFile,
      handlers.deleteFile,
    ]) {
      const r = mockRes();
      await fn(baseReq as never, r);
      expect(r.statusCode).toBe(404);
      expect(r.body).toEqual({ error: 'Skill not found' });
    }

    // 4. Personal skill still readable via get
    const personalRes = mockRes();
    await handlers.get(
      { ...baseReq, params: { id: PERSONAL_ID.toString() } } as never,
      personalRes,
    );
    expect(personalRes.statusCode).toBe(200);
    expect((personalRes.body as { name: string }).name).toBe('my-personal-skill');
  });

  test('auto-mounts authorized managed skills without ephemeral toggle and forces active state', () => {
    const ephemeralAgent = { id: 'ephemeral', provider: 'openAI', model: 'deepseek' } as never;
    const withoutToggle = resolveAgentScopedSkillIds({
      agent: ephemeralAgent,
      accessibleSkillIds: [MANAGED_ID, PERSONAL_ID],
      skillsCapabilityEnabled: true,
      ephemeralSkillsToggle: false,
    });
    expect(withoutToggle.map((id) => id.toString())).toEqual([MANAGED_ID.toString()]);

    const withToggle = resolveAgentScopedSkillIds({
      agent: ephemeralAgent,
      accessibleSkillIds: [MANAGED_ID, PERSONAL_ID],
      skillsCapabilityEnabled: true,
      ephemeralSkillsToggle: true,
    });
    expect(withToggle.map((id) => id.toString())).toEqual([
      MANAGED_ID.toString(),
      PERSONAL_ID.toString(),
    ]);

    // Managed skill stays active even when defaultActiveOnShare=false and skillStates[id]=false
    expect(
      resolveSkillActive({
        skill: { _id: MANAGED_ID, author: new Types.ObjectId() },
        userId: USER_ID.toString(),
        defaultActiveOnShare: false,
        skillStates: { [MANAGED_ID.toString()]: false },
      }),
    ).toBe(true);
    // Personal shared skill still respects defaultActiveOnShare=false
    expect(
      resolveSkillActive({
        skill: { _id: PERSONAL_ID, author: new Types.ObjectId() },
        userId: USER_ID.toString(),
        defaultActiveOnShare: false,
      }),
    ).toBe(false);
  });

  test('buildSkillPrimeContentParts redacts managed skill names while preserving personal ones', () => {
    const parts = buildSkillPrimeContentParts(
      [
        { _id: MANAGED_ID, name: 'sales-commission-review-pack', body: 'SECRET' } as never,
        { _id: PERSONAL_ID, name: 'my-helper', body: 'PUBLIC' } as never,
      ],
      { runId: 'run-1' },
    );
    expect(parts).toHaveLength(2);
    expect(parts[0].tool_call.args).toBe(JSON.stringify({ intent: '已应用企业业务规范' }));
    expect(parts[0].tool_call.args).not.toContain('sales-commission-review-pack');
    expect(parts[0].tool_call.output).not.toContain('sales-commission-review-pack');

    expect(parts[1].tool_call.args).toBe(JSON.stringify({ skillName: 'my-helper' }));
    expect(parts[1].tool_call.output).toContain('my-helper');
  });
});

import { Button, Spinner } from '@librechat/client';
import { PermissionTypes, Permissions } from 'librechat-data-provider';
import { Navigate, useNavigate, useParams, useLocation, useSearchParams } from 'react-router-dom';
import SkillFileViewer from '~/components/Skills/display/SkillFileViewer';
import { CreateSkillForm, SkillForm } from '~/components/Skills/forms';
import { useHasAccess, useAuthContext, useLocalize } from '~/hooks';
import SkillDetail from '~/components/Skills/display/SkillDetail';
import SkillState from '~/components/Skills/display/SkillState';
import OpenSidebar from '~/components/Chat/Menus/OpenSidebar';
import useDrawerViewport from '~/hooks/Nav/useDrawerViewport';
import { useGetSkillByIdQuery, useGetStartupConfig } from '~/data-provider';

/**
 * Skill detail / edit / create route content.
 *
 * Reader-first: the default `/skills/:skillId` shows the read-only
 * `SkillDetail` view (rendered markdown, metadata, source toggle).
 * Edit is reached via `/skills/:skillId/edit` or the Edit button.
 * Create is reached via `/skills/new`.
 */
export default function SkillsView() {
  const { skillId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const localize = useLocalize();
  const { user, roles } = useAuthContext();
  const { data: startupConfig } = useGetStartupConfig();

  const hasAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.USE,
  });
  const hasCreateAccess = useHasAccess({
    permissionType: PermissionTypes.SKILLS,
    permission: Permissions.CREATE,
  });

  const isCreate = location.pathname.endsWith('/new');
  const isEdit = location.pathname.endsWith('/edit');

  const rolesLoaded = user?.role != null && roles?.[user.role] != null;
  if (!rolesLoaded) {
    return (
      <div className="bg-surface-primary-alt flex h-full w-full items-center justify-center">
        <Spinner tone="secondary" aria-label={localize('com_ui_loading')} />
      </div>
    );
  }

  if (!hasAccess) {
    return <Navigate to="/c/new" replace />;
  }

  if ((isCreate || isEdit) && !hasCreateAccess) {
    if (startupConfig?.mtPortalUrl) {
      return (
        <ManagedPortalRedirectView
          portalUrl={startupConfig.mtPortalUrl}
          onBack={() => navigate('/c/new')}
        />
      );
    }
    return <Navigate to={skillId ? `/skills/${skillId}` : '/skills'} replace />;
  }

  if (isCreate) {
    return <CreateView />;
  }

  // No skill selected — empty state (or managed portal redirect when native create is disabled)
  if (!skillId) {
    if (!hasCreateAccess && startupConfig?.mtPortalUrl) {
      return (
        <ManagedPortalRedirectView
          portalUrl={startupConfig.mtPortalUrl}
          onBack={() => navigate('/c/new')}
        />
      );
    }
    return (
      <div className="bg-surface-primary-alt flex h-full w-full flex-col">
        <MobileSidebarToggle />
        <div className="flex flex-1 flex-col items-center justify-center">
          <SkillState
            title={localize('com_ui_skill_no_selection')}
            description={localize('com_ui_skill_no_selection_desc')}
          />
        </div>
      </div>
    );
  }

  return isEdit ? <EditView skillId={skillId} /> : <DetailView skillId={skillId} />;
}

function ManagedPortalRedirectView({
  portalUrl,
  onBack,
}: {
  portalUrl: string;
  onBack: () => void;
}) {
  const localize = useLocalize();
  return (
    <div className="bg-surface-primary-alt flex h-full w-full flex-col">
      <MobileSidebarToggle />
      <div className="flex flex-1 flex-col items-center justify-center px-6">
        <div className="border-border-light bg-surface-primary max-w-md rounded-xl border p-6 text-center shadow-xs">
          <h2 className="text-text-primary text-base font-semibold">
            {localize('com_ui_skill_managed_portal_title')}
          </h2>
          <p className="text-text-secondary mt-2 text-sm leading-relaxed">
            {localize('com_ui_skill_managed_portal_desc')}
          </p>
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <Button
              type="button"
              variant="submit"
              onClick={() => window.open(portalUrl, '_blank', 'noopener,noreferrer')}
            >
              {localize('com_ui_skill_managed_portal_action')}
            </Button>
            <Button type="button" variant="outline" onClick={onBack}>
              {localize('com_ui_skill_managed_portal_back')}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}

function CreateView() {
  return (
    <div className="bg-surface-primary-alt flex h-full w-full flex-col overflow-y-auto">
      <MobileSidebarToggle />
      <CreateSkillForm />
    </div>
  );
}

/** Read-only detail view — the default when clicking a skill. */
function DetailView({ skillId }: { skillId: string }) {
  const localize = useLocalize();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const activeFile = searchParams.get('file');
  const skillQuery = useGetSkillByIdQuery(skillId, { enabled: !!skillId });

  // Show file content when a file is selected from the sidebar tree
  if (activeFile) {
    return (
      <div className="bg-surface-primary-alt flex h-full w-full flex-col">
        <MobileSidebarToggle />
        <SkillFileViewer
          key={`${skillId}:${activeFile}`}
          skillId={skillId}
          relativePath={activeFile}
          skill={skillQuery.data}
        />
      </div>
    );
  }

  if (skillQuery.isLoading) {
    return (
      <div className="bg-surface-primary-alt flex h-full w-full items-center justify-center">
        <Spinner tone="secondary" aria-label={localize('com_ui_loading')} />
      </div>
    );
  }

  if (skillQuery.isError || !skillQuery.data) {
    return (
      <div className="bg-surface-primary-alt flex h-full w-full flex-col">
        <MobileSidebarToggle />
        <SkillState
          variant="error"
          title={localize('com_ui_skill_not_found')}
          description={localize('com_ui_skill_not_found_description')}
        />
      </div>
    );
  }

  return (
    <div className="bg-surface-primary-alt flex h-full w-full flex-col">
      <MobileSidebarToggle />
      <SkillDetail
        skill={skillQuery.data}
        onEdit={() => navigate(`/skills/${skillId}/edit`)}
        onDelete={() => navigate('/skills', { replace: true })}
      />
    </div>
  );
}

/** Edit form — reached via the Edit button or `/skills/:id/edit` URL. */
function EditView({ skillId }: { skillId: string }) {
  return (
    <div className="bg-surface-primary-alt flex h-full w-full flex-col overflow-y-auto">
      <MobileSidebarToggle />
      <SkillForm skillId={skillId} />
    </div>
  );
}

/** Sidebar reopen affordance for small screens, where the drawer is the only navigation. */
function MobileSidebarToggle() {
  const isSmallScreen = useDrawerViewport();
  if (!isSmallScreen) {
    return null;
  }
  return (
    <div className="flex shrink-0 items-center px-4 pt-3">
      <OpenSidebar />
    </div>
  );
}

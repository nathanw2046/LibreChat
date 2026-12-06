import type { MouseEvent } from 'react';
import { Link, useMatch } from 'react-router-dom';
import { inboxPath, useWorkInbox } from '../Chat/WorkInbox';
import { Bot, Inbox } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Button, TooltipAnchor } from '@librechat/client';
import { useLocalize } from '~/hooks';
import useEmployeeApp, {
  employeeDirectoryPath,
  employeeChatPath,
  lastEmployeeKey,
  useEmployeePageActive,
} from '~/hooks/useEmployeeApp';

function navigate(event: MouseEvent<HTMLAnchorElement>, onNavigate?: () => void) {
  if (event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
    onNavigate?.();
  }
}

export default function EmployeeAppButton({
  row = false,
  onNavigate,
  onEmployeeNavigate,
}: {
  row?: boolean;
  onNavigate?: () => void;
  onEmployeeNavigate?: () => void;
}) {
  const employeePage = useEmployeePageActive();
  const inboxActive = Boolean(useMatch(inboxPath));
  const active = employeePage && !inboxActive;
  const t = useLocalize();
  const { viewer, available } = useEmployeeApp();
  const { data: last } = useQuery<string | null>(lastEmployeeKey(viewer), { enabled: false });
  const inbox = useWorkInbox(viewer, available);
  if (!available) return null;
  const title = t('com_mt_employee_app');
  const button = (
    <Button
      asChild
      variant="nav"
      size={row ? 'row' : 'icon'}
      className={row ? 'w-full justify-start' : 'h-9 w-9 shrink-0'}
    >
      <Link
        to={last ? employeeChatPath(last) : employeeDirectoryPath}
        aria-label={title}
        aria-current={active ? 'page' : undefined}
        className="aria-[current=page]:bg-surface-nav-selected"
        onClick={(event) => navigate(event, onEmployeeNavigate)}
      >
        <Bot aria-hidden="true" className="text-text-primary h-5 w-5 shrink-0" />
        {row && <span className="truncate text-sm font-medium">{title}</span>}
      </Link>
    </Button>
  );
  const unread = inbox.data?.unread ?? 0;
  const inboxLabel = '工作收件箱' + (unread ? '（' + unread + ' 条未读）' : '');
  const inboxButton = (
    <Button
      asChild
      variant="nav"
      size={row ? 'row' : 'icon'}
      className={row ? 'w-full justify-start' : 'relative h-9 w-9 shrink-0'}
    >
      <Link
        to={inboxPath}
        aria-label={inboxLabel}
        aria-current={inboxActive ? 'page' : undefined}
        className="aria-[current=page]:bg-surface-nav-selected"
        onClick={(event) => navigate(event, onEmployeeNavigate ?? onNavigate)}
      >
        <Inbox className="h-5 w-5 shrink-0" aria-hidden="true" />
        {row && <span>工作收件箱</span>}
        {unread > 0 && (
          <span
            aria-hidden="true"
            className={
              row
                ? 'ms-auto rounded-full px-2 text-xs font-semibold'
                : 'bg-text-primary absolute end-0 top-0 h-2 w-2 rounded-full'
            }
          >
            {row ? unread : ''}
          </span>
        )}
      </Link>
    </Button>
  );
  return (
    <>
      {row ? button : <TooltipAnchor side="right" description={title} render={button} />}
      {row ? (
        inboxButton
      ) : (
        <TooltipAnchor side="right" description={inboxLabel} render={inboxButton} />
      )}
    </>
  );
}

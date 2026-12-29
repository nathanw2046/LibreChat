import { Button } from '@librechat/client';
import type { ReactNode } from 'react';
import { useGetStartupConfig } from '~/data-provider/Endpoints/queries';
import { useLocalize } from '~/hooks';

/** Mount neither editable controls nor their keyboard handlers until this
 * site explicitly selects the legacy chat route. EmployeeApp has its own UI. */
export default function EditGuard({
  children,
  enterEdit,
}: {
  children: ReactNode;
  enterEdit: (cancel: boolean) => void;
}) {
  const { data: startup } = useGetStartupConfig();
  const localize = useLocalize();
  if (startup?.mtWebChatHarness === false) {
    return <>{children}</>;
  }
  return (
    <div className="flex items-center gap-2">
      <span role="status">
        {localize('com_ui_edit')} · {localize('com_nav_not_supported')}
      </span>
      <Button type="button" size="sm" variant="outline" onClick={() => enterEdit(true)}>
        {localize('com_ui_cancel')}
      </Button>
    </div>
  );
}

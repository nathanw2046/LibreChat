import type { TMessage } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import { EmployeePortal, employeePortalOrigin } from './employeeCitations';
import { useGetStartupConfig } from '~/data-provider/Endpoints/queries';

function KnowledgeCitations({ children }: { children: ReactNode }) {
  const { data, isSuccess } = useGetStartupConfig();
  const portal =
    isSuccess && data?.mtWebChatHarness === true ? employeePortalOrigin(data.mtPortalUrl) : null;
  return <EmployeePortal.Provider value={portal}>{children}</EmployeePortal.Provider>;
}

/** The first reply can arrive before the conversation cache is available.
 * Only the verified answer itself selects citation rendering. */
export function wrapKnowledgeAnswer(message: TMessage, body: ReactNode): ReactNode {
  if (
    message.mtKnowledgeAnswer !== true ||
    message.endpoint !== 'MT Models' ||
    message.isCreatedByUser !== false ||
    message.isUserSubmitted ||
    message.userSubmittedPaths?.length ||
    message.userSubmittedMessageFieldPaths?.length ||
    message.error ||
    message.unfinished
  )
    return body;
  return <KnowledgeCitations>{body}</KnowledgeCitations>;
}

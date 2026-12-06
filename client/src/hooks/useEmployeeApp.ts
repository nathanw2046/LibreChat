import { useMatch } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { employeeAppService, QueryKeys } from 'librechat-data-provider';
import { useAuthContext } from '~/hooks/AuthContext';

export const employeeDirectoryPath = '/employees';
export function useEmployeePageActive() {
  return useMatch(employeeDirectoryPath + '/*') != null;
}
export const employeeChatPath = (id: string) =>
  employeeDirectoryPath + '/' + encodeURIComponent(id);
export const lastEmployeeKey = (viewer: string) => [
  QueryKeys.employeeDirectory,
  viewer,
  'last-visited',
];

export default function useEmployeeApp() {
  const { user } = useAuthContext();
  const viewer = user?.id ?? '';
  const discovery = useQuery([QueryKeys.employeeApps, viewer], employeeAppService.discover, {
    enabled: Boolean(viewer),
    retry: false,
  });
  return {
    viewer,
    discovery,
    available: discovery.isSuccess && discovery.data.apps.includes('find-ai-employees'),
  };
}

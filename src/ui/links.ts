import { useHostContext, useHostNavigation } from '@paperclipai/plugin-sdk/ui';
import { pluginPagePath } from './format.ts';

export function usePageLink() {
  const { companyPrefix } = useHostContext();
  const nav = useHostNavigation();
  return (hash = '') => nav.linkProps(pluginPagePath(companyPrefix, hash));
}

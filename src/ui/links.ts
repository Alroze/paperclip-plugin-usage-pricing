import { useHostContext, useHostNavigation } from '@paperclipai/plugin-sdk/ui';
import { pluginPagePath, prefixFromPath } from './format.ts';

export function usePageLink() {
  const { companyPrefix } = useHostContext();
  const nav = useHostNavigation();
  // The dashboard widget slot gets no companyPrefix from the host; fall back to the current URL.
  const prefix = companyPrefix ?? prefixFromPath(typeof window === 'undefined' ? null : window.location.pathname);
  return (hash = '') => nav.linkProps(pluginPagePath(prefix, hash));
}

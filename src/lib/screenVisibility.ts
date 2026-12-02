import { createContext, useContext } from 'react';

/** Retained screens can pause presentation work without losing their local state. */
export const ScreenVisibilityContext = createContext<boolean | undefined>(undefined);

export function useScreenVisible(whenUnscoped = true): boolean {
  return useContext(ScreenVisibilityContext) ?? whenUnscoped;
}

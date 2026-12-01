import { createContext, useContext } from 'react';

export const ChatImageGallery = createContext<((source: string, uri: string, scope?: string) => void) | undefined>(undefined);
export const ChatImageScope = createContext<string | undefined>(undefined);

export function useChatImageGallery() {
  const open = useContext(ChatImageGallery);
  const scope = useContext(ChatImageScope);
  return open ? (source: string, uri: string) => open(source, uri, scope) : undefined;
}

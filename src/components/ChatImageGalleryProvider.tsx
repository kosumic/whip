import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AgentTranscript } from '../agentChat';
import { ChatImageGallery } from '../hooks/useChatImageGallery';
import { chatImages, type ChatImage } from '../lib/chatImages';
import { remoteEntryName, remotePreviewKind } from '../lib/remoteFiles';
import { transcriptFileLinkTarget } from '../lib/transcriptLinks';
import { cacheRemoteFile, type CachedRemoteFile, type RemoteFileClient } from '../services/remoteFileTransfer';
import { ChatImagePreview } from './ChatImagePreview';

interface Gallery {
  images: ChatImage[];
  index: number;
  initialUri: string;
  sessionId: string;
}

export function ChatImageGalleryProvider({ transcript, client, visible, children }: {
  transcript: AgentTranscript;
  client?: RemoteFileClient;
  visible: boolean;
  children: ReactNode;
}) {
  const [gallery, setGallery] = useState<Gallery>();
  const latest = useRef({ transcript, client, visible });
  latest.current = { transcript, client: client ?? (latest.current.transcript.sessionId === transcript.sessionId ? latest.current.client : undefined), visible };
  const open = useCallback((source: string, uri: string, scope?: string) => {
    const current = latest.current;
    if (!current.visible) return;
    const images = chatImages(current.transcript);
    let index = images.findIndex(image => image.source === source && (!scope || image.scope === scope));
    if (index < 0) {
      index = images.length;
      images.push({ source, scope: scope ?? '' });
    }
    setGallery({ images, index, initialUri: uri, sessionId: current.transcript.sessionId });
  }, []);
  useEffect(() => { setGallery(undefined); }, [visible, transcript.sessionId]);
  return <ChatImageGallery.Provider value={open}>
    {children}
    {gallery && visible && gallery.sessionId === transcript.sessionId && <GalleryPreview
      gallery={gallery} client={latest.current.client} directory={transcript.info?.directory} onClose={() => setGallery(undefined)}
    />}
  </ChatImageGallery.Provider>;
}

function GalleryPreview({ gallery, client, directory, onClose }: {
  gallery: Gallery;
  client?: RemoteFileClient;
  directory?: string;
  onClose: () => void;
}) {
  const [index, setIndex] = useState(gallery.index);
  const [loaded, setLoaded] = useState<{ source: string; uri?: string }>();
  const downloads = useRef(new Map<string, Promise<CachedRemoteFile>>());
  const source = gallery.images[index].source;
  const direct = /^(?:data:image\/|https?:\/\/)/i.test(source);
  const uri = index === gallery.index ? gallery.initialUri : direct ? source : loaded?.source === source ? loaded.uri : undefined;
  const unavailable = !uri && loaded?.source === source;

  useEffect(() => {
    const files = downloads.current;
    return () => { files.forEach(file => { void file.then(cached => cached.dispose(), () => {}); }); };
  }, []);
  useEffect(() => {
    if (index === gallery.index || direct) return;
    let cancelled = false;
    const path = transcriptFileLinkTarget(source, directory)?.path;
    if (!client || !path) { setLoaded({ source }); return; }
    let download = downloads.current.get(path);
    if (!download) {
      download = (async () => {
        const entry = await client.native.statRemotePath(path);
        if (entry.kind === 'directory' || remotePreviewKind(remoteEntryName(entry), entry.size) !== 'image') {
          throw new Error('Image unavailable');
        }
        return cacheRemoteFile(client, entry.path);
      })();
      downloads.current.set(path, download);
    }
    void download.then(
      cached => { if (!cancelled) setLoaded({ source, uri: cached.uri }); },
      () => { if (!cancelled) setLoaded({ source }); },
    );
    return () => { cancelled = true; };
  }, [source, client, directory, index, gallery.index, direct]);

  return <ChatImagePreview uri={uri} onClose={onClose} loading={!uri && !unavailable} unavailable={unavailable}
    position={gallery.images.length > 1 ? `${index + 1} / ${gallery.images.length}` : undefined}
    onPrevious={index > 0 ? () => setIndex(index - 1) : undefined}
    onNext={index < gallery.images.length - 1 ? () => setIndex(index + 1) : undefined}
  />;
}

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { AgentTranscript } from '../agentChat';
import { ChatImageGallery } from '../hooks/useChatImageGallery';
import { chatImages, type ChatImage } from '../lib/chatImages';
import { transcriptFileLinkTarget } from '../lib/transcriptLinks';
import type { CachedRemoteFile, RemoteFileClient } from '../services/remoteFileTransfer';
import { acquireRemoteImage, retainRemoteImage } from '../services/remoteImageCache';
import { ChatImagePreview } from './ChatImagePreview';

// Keep back-swipes quick without retaining every image visited in a long chat.
const MAX_RECENT_IMAGES = 3;

interface Gallery {
  id: number;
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
  const initialImage = useRef<CachedRemoteFile>(undefined);
  const galleryId = useRef(0);
  const latest = useRef({ transcript, client, visible });
  latest.current = { transcript, client: client ?? (latest.current.transcript.sessionId === transcript.sessionId ? latest.current.client : undefined), visible };
  const close = useCallback(() => {
    initialImage.current?.dispose();
    initialImage.current = undefined;
    setGallery(undefined);
  }, []);
  const open = useCallback((source: string, uri: string, scope?: string) => {
    const current = latest.current;
    if (!current.visible) return;
    const images = chatImages(current.transcript);
    let index = images.findIndex(image => image.source === source && (!scope || image.scope === scope));
    if (index < 0) {
      index = images.length;
      images.push({ source, scope: scope ?? '' });
    }
    // Retain before releasing the old gallery: the source row may unmount while
    // the modal is open, and replacing a gallery may reuse that same file.
    const retained = retainRemoteImage(uri);
    initialImage.current?.dispose();
    initialImage.current = retained;
    setGallery({ id: ++galleryId.current, images, index, initialUri: uri, sessionId: current.transcript.sessionId });
  }, []);
  useEffect(() => { close(); }, [visible, transcript.sessionId, close]);
  useEffect(() => {
    const retained = initialImage;
    return () => { retained.current?.dispose(); retained.current = undefined; };
  }, []);
  return <ChatImageGallery.Provider value={open}>
    {children}
    {gallery && visible && gallery.sessionId === transcript.sessionId && <GalleryPreview
      key={gallery.id} gallery={gallery} client={latest.current.client} directory={transcript.info?.directory} onClose={close}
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
    return () => {
      files.forEach(file => { void file.then(cached => cached.dispose(), () => {}); });
      files.clear();
    };
  }, []);
  useEffect(() => {
    if (index === gallery.index || direct) return;
    let cancelled = false;
    const path = transcriptFileLinkTarget(source, directory)?.path;
    if (!client || !path) { setLoaded({ source }); return; }
    let download = downloads.current.get(path);
    if (!download) {
      download = acquireRemoteImage(client, path, { preferUpload: true });
    }
    // Touch the entry so eviction releases the least recently visited lease.
    downloads.current.delete(path);
    downloads.current.set(path, download);
    while (downloads.current.size > MAX_RECENT_IMAGES) {
      const oldest = downloads.current.entries().next().value;
      if (!oldest) break;
      downloads.current.delete(oldest[0]);
      void oldest[1].then(cached => cached.dispose(), () => {});
    }
    void download.then(
      cached => { if (!cancelled) setLoaded({ source, uri: cached.uri }); },
      () => {
        if (downloads.current.get(path) === download) downloads.current.delete(path);
        if (!cancelled) setLoaded({ source });
      },
    );
    return () => { cancelled = true; };
  }, [source, client, directory, index, gallery.index, direct]);

  return <ChatImagePreview uri={uri} onClose={onClose} loading={!uri && !unavailable} unavailable={unavailable}
    position={gallery.images.length > 1 ? `${index + 1} / ${gallery.images.length}` : undefined}
    onPrevious={index > 0 ? () => setIndex(index - 1) : undefined}
    onNext={index < gallery.images.length - 1 ? () => setIndex(index + 1) : undefined}
  />;
}

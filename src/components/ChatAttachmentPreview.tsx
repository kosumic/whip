import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ActivityIndicator, View } from 'react-native';
import type { RuntimePreviewInfo } from 'react-native-whip-ssh';
import { MAX_REMOTE_TEXT_PREVIEW_BYTES, type RemotePreviewKind } from '../lib/remoteFiles';
import { transcriptFileLinkTarget } from '../lib/transcriptLinks';
import { bestEffortCleanup } from '../services/backgroundOperations';
import type { RemoteContentIdentity } from '../services/remoteContentProgress';
import { cacheRemoteFile, type CachedRemoteFile, type RemoteFileClient } from '../services/remoteFileTransfer';
import { RemoteAudioPreview } from './RemoteAudioPreview';
import { RemoteVideoPreview } from './RemoteVideoPreview';
import { Text } from './ui/text';

const PREVIEW_WIDTH = 240;
const VIDEO_HEIGHT = 180;
const AUDIO_HEIGHT = 160;
const TEXT_PREVIEW_CHARACTERS = 4_000;
const TEXT_PREVIEW_KINDS = new Set<RemotePreviewKind>(['text', 'code', 'markdown', 'mermaid']);

interface PreviewProps {
  source: string;
  filename: string;
  kind: RemotePreviewKind;
  client: RemoteFileClient;
  directory?: string;
}

export function ChatAttachmentPreview({ active, ...props }: PreviewProps & { active: boolean }) {
  const [fullscreen, setFullscreen] = useState(false);
  // Android's fullscreen player takes foreground activity away from the chat.
  if (!active && !fullscreen) return null;
  return <LoadedAttachmentPreview {...props} onFullscreenChange={setFullscreen} />;
}

function LoadedAttachmentPreview({ source, filename, kind, client, directory, onFullscreenChange }: PreviewProps & {
  onFullscreenChange: (fullscreen: boolean) => void;
}) {
  const { t } = useTranslation();
  const media = kind === 'video' || kind === 'audio';
  const supported = media || TEXT_PREVIEW_KINDS.has(kind);
  const [preview, setPreview] = useState<{ uri?: string; text?: string; identity: RemoteContentIdentity }>();
  const [failed, setFailed] = useState(false);
  const native = client.native;
  useEffect(() => {
    if (!supported) return;
    let disposed = false;
    let stream: RuntimePreviewInfo | undefined;
    let cached: CachedRemoteFile | undefined;
    setPreview(undefined);
    setFailed(false);
    void (async () => {
      try {
        const path = transcriptFileLinkTarget(source, directory)?.path;
        if (!path) throw new Error('Attachment has no remote path');
        const entry = await native.statRemotePath(path);
        if (disposed) return;
        if (entry.kind === 'directory') throw new Error('Attachment is a directory');
        const identity: RemoteContentIdentity = {
          hostId: native.runtimeId, remotePath: entry.path, fileSize: entry.size ?? 0,
          modificationDate: String(entry.modifiedAt ?? ''),
        };
        if (media) {
          stream = await native.startRemoteFilePreview(entry.path);
          if (!disposed) setPreview({ uri: stream.url, identity });
        } else {
          if (entry.size === undefined || entry.size > MAX_REMOTE_TEXT_PREVIEW_BYTES) throw new Error('Attachment is too large');
          cached = await cacheRemoteFile(client, entry.path, { utf8: true });
          if (disposed) return;
          const text = await cached.file.text();
          if (!disposed) setPreview({ text: text.slice(0, TEXT_PREVIEW_CHARACTERS), identity });
        }
      } catch {
        if (!disposed) setFailed(true);
      } finally {
        if (disposed) {
          cached?.dispose();
          if (stream) bestEffortCleanup(native.stopPreview(stream.id));
        }
      }
    })();
    return () => {
      disposed = true;
      cached?.dispose();
      cached = undefined;
      if (stream) bestEffortCleanup(native.stopPreview(stream.id));
      stream = undefined;
    };
  }, [source, kind, supported, media, client, native, directory]);

  if (!supported) return null;
  return <View className="max-w-full overflow-hidden rounded-lg bg-black/20" style={{ width: PREVIEW_WIDTH, height: kind === 'audio' ? AUDIO_HEIGHT : VIDEO_HEIGHT }}>
    {failed ? <Text className="p-3 text-xs text-muted-foreground">{t('files.previewUnavailable')}</Text>
      : !preview ? <View className="flex-1 items-center justify-center"><ActivityIndicator /></View>
      : kind === 'video' && preview.uri ? <RemoteVideoPreview filename={filename} onFullscreenChange={onFullscreenChange} progressIdentity={preview.identity} uri={preview.uri} />
      : kind === 'audio' && preview.uri ? <RemoteAudioPreview compact filename={filename} progressIdentity={preview.identity} uri={preview.uri} />
      : <Text selectable numberOfLines={8} className="p-3 font-mono text-xs text-foreground">{preview.text}</Text>}
  </View>;
}

import { useTranslation } from 'react-i18next';
import { Pressable, View } from 'react-native';
import { attachmentPreviewKind, type ChatAttachmentPart } from '../lib/chatAttachments';
import type { RemoteFileClient } from '../services/remoteFileTransfer';
import { ChatAttachmentPreview } from './ChatAttachmentPreview';
import { ChatPromptImage } from './ChatPromptImage';
import { SearchText } from './SearchText';
import { Text } from './ui/text';

export function ChatAttachment({ part, client, directory, active, visible, onOpen }: {
  part: ChatAttachmentPart;
  client?: RemoteFileClient;
  directory?: string;
  active: boolean;
  visible: boolean;
  onOpen: (source: string) => void;
}) {
  const { t } = useTranslation();
  const kind = attachmentPreviewKind(part);
  const source = part.source;
  return <View className="max-w-full gap-1 py-1">
    <Text className="text-[10px] uppercase text-muted-foreground">{t('chat.attachment')}</Text>
    {source && kind === 'image' && <ChatPromptImage source={source} label={part.name} client={client} directory={directory} active={active} visible={visible} />}
    {source && client && visible && kind !== 'image' && <ChatAttachmentPreview
      key={source} active={active} source={source} filename={part.name} kind={kind} client={client} directory={directory}
    />}
    <Pressable accessibilityRole="button" accessibilityLabel={t('files.openFile', { name: part.name })}
      disabled={!source || !visible} onPress={() => { if (source && visible) onOpen(source); }}>
      <Text numberOfLines={2} className="text-[13px] font-medium text-foreground"><SearchText text={part.name} /></Text>
      {part.mimeType && <Text className="text-[10px] text-muted-foreground">{part.mimeType}</Text>}
      {source && source !== part.name && <Text numberOfLines={2} className="text-[10px] text-muted-foreground"><SearchText text={source} /></Text>}
    </Pressable>
  </View>;
}

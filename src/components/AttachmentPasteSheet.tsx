import type { RuntimeTransferProgress } from 'react-native-whip-ssh';
import Camera from 'lucide-react-native/icons/camera';
import Clipboard from 'lucide-react-native/icons/clipboard';
import FileUp from 'lucide-react-native/icons/file-up';
import ImageIcon from 'lucide-react-native/icons/image';
import Paperclip from 'lucide-react-native/icons/paperclip';
import X from 'lucide-react-native/icons/x';
import { useEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { Alert, Modal, Pressable, View, type ViewInstance } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { reportBackgroundFailure } from '../services/backgroundOperations';

import { errorCode } from '../lib/connectionErrors';
import { APP_FROSTED_GLASS_SURFACE_PROPS } from '../lib/appGlass';
import { useAppGlassEnabled } from '../lib/glassContext';
import { cn } from '../lib/utils';
import type { AttachmentSource, PickedAttachment } from '../services/attachmentPaste';
import { uploadLocalAttachment, type UploadedAttachment, type AttachmentUploadRuntime } from '../services/attachmentUpload';
import {
  hasClipboardAttachment,
  pickLocalAttachments,
} from '../services/attachmentPaste';
import { useTheme } from '../theme';
import { hapticPress } from './app-ui';
import { GlassSurface } from './GlassSurface';
import { Button } from './ui/button';
import { Text } from './ui/text';

interface Props {
  runtime: AttachmentUploadRuntime;
  visible: boolean;
  blurTarget?: RefObject<ViewInstance | null>;
  onClose: () => void;
  onUploadStart: (name: string | undefined, cancel: () => void) => {
    onProgress: (progress: RuntimeTransferProgress) => void;
    finish: (attachment?: UploadedAttachment) => void;
  };
}

export function AttachmentPasteSheet({ runtime, visible, blurTarget, onClose, onUploadStart }: Props) {
  const appGlassEnabled = useAppGlassEnabled();
  const { colors } = useTheme();
  const { t } = useTranslation();
  const safeAreaInsets = useSafeAreaInsets();
  const [clipboardAvailable, setClipboardAvailable] = useState(false);
  const picker = useRef<AbortController | null>(null);
  const operations = useRef(new Set<AbortController>());
  const uploadQueue = useRef(Promise.resolve());

  useEffect(() => {
    const pending = operations.current;
    return () => {
      for (const operation of pending) operation.abort();
    };
  }, []);

  useEffect(() => {
    if (!visible) return;
    let active = true;
    setClipboardAvailable(false);
    reportBackgroundFailure(
      hasClipboardAttachment().then(value => {
        if (active) setClipboardAvailable(value);
      }),
      'clipboard-attachment-inspection',
    );
    return () => { active = false; };
  }, [visible]);

  const queueUpload = (picked: PickedAttachment) => {
    const operation = new AbortController();
    const upload = onUploadStart(picked.name, () => operation.abort());
    operations.current.add(operation);
    const run = async () => {
      let attachment: UploadedAttachment | null = null;
      try {
        if (!operation.signal.aborted) {
          attachment = await uploadLocalAttachment(runtime, picked.stage(), operation.signal, upload.onProgress);
        }
      } catch (reason) {
        if (!operation.signal.aborted && errorCode(reason) !== 'TRANSFER_CANCELLED') {
          Alert.alert(t('attachments.failedTitle'), `${picked.name ? `${picked.name}: ` : ''}${String(reason)}`);
        }
      } finally {
        picked.dispose();
        if (operation.signal.aborted) {
          attachment?.dispose();
          attachment = null;
        }
        upload.finish(attachment ?? undefined);
        operations.current.delete(operation);
      }
    };
    // Share one queue across picker openings so a batch cannot exceed the
    // host's native transfer limit. A failed item must not block later files.
    uploadQueue.current = uploadQueue.current.then(run, run);
    reportBackgroundFailure(uploadQueue.current, 'attachment-upload');
  };

  const select = async (source: AttachmentSource) => {
    if (picker.current) return;
    const operation = new AbortController();
    picker.current = operation;
    operations.current.add(operation);
    let picked: PickedAttachment[] = [];
    let queued = 0;
    try {
      picked = await pickLocalAttachments(source);
      if (operation.signal.aborted) return;
      if (!picked.length) {
        if (source === 'clipboard') setClipboardAvailable(false);
        return;
      }
      for (const attachment of picked) {
        queueUpload(attachment);
        queued += 1;
      }
      picker.current = null;
      onClose();
    } catch (reason) {
      if (!operation.signal.aborted && errorCode(reason) !== 'TRANSFER_CANCELLED') {
        Alert.alert(t('attachments.failedTitle'), String(reason));
      }
    } finally {
      for (const attachment of picked.slice(queued)) attachment.dispose();
      if (picker.current === operation) picker.current = null;
      operations.current.delete(operation);
    }
  };

  const close = () => {
    picker.current?.abort();
    picker.current = null;
    onClose();
  };

  return (
    <Modal
      animationType="fade"
      onRequestClose={close}
      statusBarTranslucent
      transparent
      visible={visible}>
      <View className="flex-1 justify-end bg-black/50">
        <Pressable accessibilityLabel={t('attachments.close')} className="flex-1" onPress={close} />
        <GlassSurface {...APP_FROSTED_GLASS_SURFACE_PROPS} blurTarget={blurTarget} className="rounded-t-3xl px-4 pt-3" fallbackClassName="bg-background" style={{ paddingBottom: Math.max(16, safeAreaInsets.bottom) }}>
          <View className="mb-2 flex-row items-center">
            <View className={cn('size-10 items-center justify-center rounded-full', appGlassEnabled ? 'bg-muted/40' : 'bg-muted')}>
              <Paperclip size={18} color={colors.text} />
            </View>
            <View className="min-w-0 flex-1 px-3">
              <Text className="text-[17px] font-bold text-foreground">{t('attachments.title')}</Text>
              <Text className="text-[11px] text-muted-foreground">{t('attachments.copy')}</Text>
            </View>
            <Button accessibilityLabel={t('attachments.close')} className="size-10 rounded-full px-0" variant="ghost" onPress={close}>
              <X size={19} color={colors.text} />
            </Button>
          </View>
          <AttachmentAction icon={<Camera size={19} color={colors.text} />} label={t('attachments.camera')} onPress={() => select('camera')} />
          <AttachmentAction icon={<ImageIcon size={19} color={colors.text} />} label={t('attachments.photo')} onPress={() => select('photo')} />
          <AttachmentAction icon={<FileUp size={19} color={colors.text} />} label={t('attachments.file')} onPress={() => select('file')} />
          {clipboardAvailable && (
            <AttachmentAction icon={<Clipboard size={19} color={colors.text} />} label={t('attachments.clipboard')} onPress={() => select('clipboard')} />
          )}
        </GlassSurface>
      </View>
    </Modal>
  );
}

function AttachmentAction({ icon, label, onPress }: { icon: ReactNode; label: string; onPress: () => void }) {
  return (
    <Button className="h-12 justify-start gap-3 rounded-none border-t border-border px-2" variant="ghost" onPress={hapticPress(onPress)}>
      <View className="size-8 items-center justify-center">{icon}</View>
      <Text className="text-[13px] font-semibold text-foreground">{label}</Text>
    </Button>
  );
}

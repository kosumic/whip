import { ActivityIndicator, Modal, Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';
import { Text } from './ui/text';
import { ZoomableImagePreview } from './ZoomableImagePreview';

/** The shared full-screen viewer for prompt and assistant chat images. */
export function ChatImagePreview({ uri, onClose, onPrevious, onNext, position, loading = false, unavailable = false }: {
  uri?: string;
  onClose: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
  position?: string;
  loading?: boolean;
  unavailable?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <Modal visible animationType="fade" onRequestClose={onClose} statusBarTranslucent navigationBarTranslucent>
      <SafeAreaView className="flex-1 bg-black">
        <View className="flex-row items-center justify-between">
          {position && <Text accessibilityLiveRegion="polite" className="px-5 text-base text-white">{position}</Text>}
          <Pressable accessibilityRole="button" accessibilityLabel="Close image" className="ml-auto min-h-12 items-center justify-center px-5" onPress={onClose}>
            <Text className="text-base text-white">Close</Text>
          </Pressable>
        </View>
        {loading && <ActivityIndicator color="white" accessibilityLabel={t('chat.loadingImage')} />}
        {unavailable && <Text className="text-center text-base text-white">{t('chat.imageUnavailable')}</Text>}
        <ZoomableImagePreview accessibilityLabel="Attached image" uri={uri ?? ''} onSwipe={direction => {
          if (direction === 'next') onNext?.();
          else onPrevious?.();
        }} />
        {position && <View className="flex-row justify-between">
          <Pressable accessibilityRole="button" accessibilityLabel={t('chat.previousImage')} disabled={!onPrevious} onPress={onPrevious} className="min-h-12 justify-center px-5" style={{ opacity: onPrevious ? 1 : 0.35 }}>
            <Text className="text-base text-white">{t('common.previous')}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={t('chat.nextImage')} disabled={!onNext} onPress={onNext} className="min-h-12 justify-center px-5" style={{ opacity: onNext ? 1 : 0.35 }}>
            <Text className="text-base text-white">{t('common.next')}</Text>
          </Pressable>
        </View>}
      </SafeAreaView>
    </Modal>
  );
}

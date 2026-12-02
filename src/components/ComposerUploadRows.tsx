import File from 'lucide-react-native/icons/file';
import { ActivityIndicator, ScrollView, View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { useTranslation } from 'react-i18next';
import type { PendingAttachmentUpload } from '../lib/terminalComposerStore';
import { colors as terminalColors, useTheme } from '../theme';
import { Button } from './ui/button';
import { Text } from './ui/text';

const RING_SIZE = 34;
const CENTER = RING_SIZE / 2;
const STROKE = 3;
const RADIUS = CENTER - STROKE / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

export function ComposerUploadRows({ uploads, onCancel, glass }: {
  uploads: ReadonlyMap<number, PendingAttachmentUpload>;
  onCancel: (id: number) => void;
  glass: boolean;
}) {
  const { colors } = useTheme();
  const { t } = useTranslation();
  if (!uploads.size) return null;
  const accent = glass ? colors.primary : terminalColors.acid;
  const track = glass ? colors.divider : terminalColors.line;
  const foreground = glass ? colors.text : terminalColors.text;
  return (
    <ScrollView className="max-h-40 flex-grow-0" keyboardShouldPersistTaps="always">
      {Array.from(uploads, ([id, { name, percent }]) => {
        const filename = name || t('attachments.file');
        return (
          <View key={id} className="mx-3 flex-row items-center gap-3 border-b py-1" style={{ borderColor: track }}>
            <View accessible accessibilityRole="progressbar" accessibilityLabel={filename}
              accessibilityValue={percent === undefined ? undefined : { min: 0, max: 100, now: percent }}
              className="items-center justify-center" style={{ width: RING_SIZE, height: RING_SIZE }}>
              {percent === undefined ? <ActivityIndicator color={accent} /> : <>
                <Svg width={RING_SIZE} height={RING_SIZE} style={{ position: 'absolute' }}>
                  <Circle cx={CENTER} cy={CENTER} r={RADIUS} fill="none" stroke={track} strokeWidth={STROKE} />
                  {percent > 0 && <Circle cx={CENTER} cy={CENTER} r={RADIUS} fill="none" stroke={accent}
                    strokeWidth={STROKE} strokeLinecap="round" strokeDasharray={[CIRCUMFERENCE, CIRCUMFERENCE]}
                    strokeDashoffset={CIRCUMFERENCE * (1 - percent / 100)} rotation={-90} originX={CENTER} originY={CENTER} />}
                </Svg>
                <File size={15} color={foreground} />
              </>}
            </View>
            <Text numberOfLines={1} ellipsizeMode="middle" className="min-w-0 flex-1 text-sm font-semibold" style={{ color: foreground }}>
              {filename}
            </Text>
            <Button variant="outline" accessibilityLabel={`${t('attachments.cancel')}, ${filename}`}
              className="my-1 h-8 rounded-full bg-transparent px-3" hitSlop={6} onPress={() => onCancel(id)}>
              <Text className="text-xs" style={{ color: foreground }}>{t('common.cancel')}</Text>
            </Button>
          </View>
        );
      })}
    </ScrollView>
  );
}

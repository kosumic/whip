import { createContext, useContext, useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import type { FlashListRef } from '@shopify/flash-list';
import { StyleSheet, View } from 'react-native';
import Animated, { cancelAnimation, Easing, FadeInUp, LinearTransition, useAnimatedStyle, useSharedValue, withTiming, type SharedValue } from 'react-native-reanimated';
import type { ChatRow } from '../lib/nativeChatRows';

const CHAT_BLOCK_TRANSITION_MS = 180;
const CHAT_BLOCK_ENTER_DISTANCE = 6;
const easing = Easing.out(Easing.cubic);

const chatBlockEntrance = FadeInUp.duration(CHAT_BLOCK_TRANSITION_MS)
  .easing(easing).withInitialValues({ opacity: 0, translateY: CHAT_BLOCK_ENTER_DISTANCE });
const chatBlockLayout = LinearTransition.duration(CHAT_BLOCK_TRANSITION_MS).easing(easing);
const styles = StyleSheet.create({ cell: { width: '100%', overflow: 'hidden' } });

export const ChatBlockMotionContext = createContext<{
  enabled: boolean;
  generation: number;
  rows: readonly ChatRow[];
  width?: number;
  alignmentCorrection?: SharedValue<number>;
}>({ enabled: false, generation: 0, rows: [] });

/** Keep FlashList's measurements and ref on the animated cell itself. */
export function ChatCell({ index, style, ...props }: React.ComponentPropsWithRef<typeof View> & { index: number }) {
  const motion = useContext(ChatBlockMotionContext);
  const id = motion.rows[index]?.id;
  const previous = useRef({ id, generation: motion.generation, width: motion.width });
  // A recycled cell or a resized viewport must take its new position immediately.
  const animate = motion.enabled && id !== undefined && previous.current.id === id
    && previous.current.generation === motion.generation && previous.current.width === motion.width;
  useLayoutEffect(() => {
    previous.current = { id, generation: motion.generation, width: motion.width };
  });
  const correction = motion.alignmentCorrection;
  const alignmentStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: correction?.value ?? 0 }],
  }), [correction]);
  return <Animated.View {...props} layout={animate ? chatBlockLayout : undefined}
    style={[style, styles.cell, alignmentStyle]} />;
}

/** Short lists grow upward through a parent margin, outside individual cell layouts. */
export function useChatBlockAlignment(list: RefObject<FlashListRef<ChatRow> | null>, enabled: boolean, generation: number) {
  const correction = useSharedValue(0);
  const previous = useRef<{ margin: number; viewportHeight: number; generation: number; enabled: boolean; width?: number } | undefined>(undefined);
  const settle = () => {
    cancelAnimation(correction);
    correction.value = 0;
  };
  const ease = (delta: number) => {
    if (delta === 0) return;
    cancelAnimation(correction);
    correction.value += delta;
    correction.value = withTiming(0, { duration: CHAT_BLOCK_TRANSITION_MS, easing });
  };
  useLayoutEffect(() => {
    if (!enabled) {
      cancelAnimation(correction);
      correction.value = 0;
      previous.current = undefined;
    }
  }, [enabled, correction]);
  const update = () => {
    const current = list.current;
    const { height: viewportHeight, width } = current?.getWindowSize?.() ?? {};
    const contentHeight = current?.getChildContainerDimensions?.().height;
    const firstOffset = current?.getFirstItemOffset?.();
    if (viewportHeight === undefined || contentHeight === undefined || firstOffset === undefined) return;
    const margin = Math.max(0, viewportHeight - contentHeight - firstOffset);
    const before = previous.current;
    previous.current = { margin, viewportHeight, generation, width, enabled };
    if (enabled && before?.enabled && before.generation === generation && before.width === width
      && before.viewportHeight === viewportHeight && margin !== before.margin) {
      ease(before.margin - margin);
    } else if (!enabled || !before?.enabled || before.generation !== generation || before.width !== width
      || before.viewportHeight !== viewportHeight) {
      settle();
    }
  };
  const follow = (delta: number, animated: boolean) => {
    if (enabled && animated) ease(delta);
    else settle();
  };
  return { correction, update, follow };
}

/** Only live insertions enter; restored history and revealed chats are already settled. */
export function useChatBlockEntrances(rows: readonly ChatRow[], enabled: boolean, generation: number) {
  const candidates = useMemo(() => {
    const latest: ChatRow[] = [];
    const turnId = rows.at(-1)?.turnId;
    for (let index = rows.length - 1; index >= 0 && rows[index].turnId === turnId; index--) latest.push(rows[index]);
    return latest;
  }, [rows]);
  const ids = useMemo(() => new Set(candidates.map(row => row.id)), [candidates]);
  const previous = useRef({ ids, enabled, generation });
  const entrances = useMemo(() => {
    const added = new Set<string>();
    const before = previous.current;
    if (enabled && before.enabled && before.generation === generation) {
      for (const row of candidates) {
        if (!before.ids.has(row.id)
          && (row.type === 'user' || row.type === 'part' || row.type === 'toolGroup')) added.add(row.id);
      }
    }
    return added;
  }, [candidates, enabled, generation]);
  useLayoutEffect(() => { previous.current = { ids, enabled, generation }; });
  return entrances;
}

/** Claim an entrance once, even if FlashList later unmounts and recycles the row. */
export function ChatBlockEntrance({ id, entrances, ...props }: React.ComponentPropsWithRef<typeof View> & {
  id: string; entrances?: Set<string>;
}) {
  const entrance = useRef(entrances?.has(id) ? chatBlockEntrance : undefined).current;
  useLayoutEffect(() => { entrances?.delete(id); }, [entrances, id]);
  return <Animated.View {...props} entering={entrance} />;
}

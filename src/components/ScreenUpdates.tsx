import { memo, useLayoutEffect, useState, type ReactNode } from 'react';
import { ScreenVisibilityContext } from '../lib/screenVisibility';

interface Props {
  active: boolean;
  /** Reuse mounted children while the outer view changes visibility. */
  holdContent?: boolean;
  /** Allow retained content to prepare changed data without following parent renders. */
  updateKey?: unknown;
  children: () => ReactNode;
}

/** Keep a mounted screen's local state, but stop routine parent-driven updates.
 * Commit the hide transition so its effects/animations can deactivate first.
 * Reopening always renders the latest props; context changes still propagate.
 * Transport and session lifecycle owners must remain outside this boundary.
 */
const ScreenContent = memo(
  function RetainedContent({ children }: Props) { return children(); },
  (previous, next) => !!next.holdContent || (!previous.active && !next.active &&
    Object.is(previous.updateKey, next.updateKey)),
);

export function ScreenUpdates(props: Props) {
  return (
    <ScreenVisibilityContext.Provider value={props.active}>
      <ScreenContent {...props} />
    </ScreenVisibilityContext.Provider>
  );
}

/** A return to the same mounted destination gets a frame to display its
 * committed content. A first visit or different destination refreshes immediately.
 */
export function WarmScreenReveal({ active, contentKey, children }: {
  active: boolean;
  contentKey: string | null;
  children: (deferRefresh: boolean) => ReactNode;
}) {
  const [visit, setVisit] = useState({ active, contentKey, seen: active, defer: false });
  if (visit.active !== active || visit.contentKey !== contentKey) {
    const seen = contentKey !== null && visit.seen && visit.contentKey === contentKey;
    setVisit({ active, contentKey, seen: active || seen, defer: active && seen });
  }
  useLayoutEffect(() => {
    if (!visit.defer) return;
    // The first callback can run before the reveal is drawn. Release content
    // on the following frame, using the latest props supplied by the parent.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        setVisit(current => current === visit ? { ...current, defer: false } : current);
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [visit]);
  return children(visit.defer);
}

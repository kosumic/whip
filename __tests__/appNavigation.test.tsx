import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useLayoutEffect } from 'react';

import {
  useAppNavigation,
  type AppNavigationController,
} from '../src/hooks/useAppNavigation';
import { beginAppPerformanceTrace } from '../src/services/performanceTrace';
import type { AppTab } from '../src/types';

jest.mock('react-native-css-interop/jsx-runtime', () =>
  jest.requireActual('react/jsx-runtime'),
);
jest.mock('react-native', () => ({
  BackHandler: {
    addEventListener: jest.fn(() => ({ remove: jest.fn() })),
  },
}));
jest.mock('../src/services/performanceTrace', () => ({
  beginAppPerformanceTrace: jest.fn(() => null),
  endAppPerformanceTrace: jest.fn(),
}));

let navigation: AppNavigationController | null = null;

function NavigationHarness({
  onFirstTabMounted,
  appReady = true,
  firstScreenLaidOut = false,
  preferredTab = 'hosts',
  onCommit,
}: {
  onFirstTabMounted: () => void;
  appReady?: boolean;
  firstScreenLaidOut?: boolean;
  preferredTab?: AppTab;
  onCommit?: (current: AppNavigationController) => void;
}) {
  const current = useAppNavigation({
    appReady,
    firstScreenLaidOut,
    preferencesLoaded: true,
    preferredTab,
    recordLastTab: jest.fn(),
    dismissTopOverlay: () => false,
    onFirstTabMounted,
  });
  navigation = current;
  useLayoutEffect(() => { onCommit?.(current); });
  return null;
}

describe('useAppNavigation', () => {
  let renderer: ReactTestRenderer;
  let idleCallbacks: Map<number, Parameters<typeof requestIdleCallback>[0]>;
  const idleScheduling = {
    requestIdleCallback: global.requestIdleCallback,
    cancelIdleCallback: global.cancelIdleCallback,
  };

  beforeEach(() => {
    idleCallbacks = new Map();
    let nextIdle = 0;
    global.requestIdleCallback = callback => {
      const handle = ++nextIdle;
      idleCallbacks.set(handle, callback);
      return handle;
    };
    global.cancelIdleCallback = handle => {
      if (handle != null) idleCallbacks.delete(handle);
    };
  });

  afterEach(() => {
    act(() => renderer?.unmount());
    navigation = null;
    Object.assign(global, idleScheduling);
    jest.clearAllMocks();
  });

  test('prepares More during idle time after the first screen lays out, without changing the selected tab', () => {
    const onFirstTabMounted = jest.fn();
    act(() => {
      renderer = create(<NavigationHarness onFirstTabMounted={onFirstTabMounted} />);
    });
    expect(navigation?.mountedTabs.has('more')).toBe(false);
    expect(idleCallbacks.size).toBe(0);

    act(() => {
      renderer.update(<NavigationHarness firstScreenLaidOut onFirstTabMounted={onFirstTabMounted} />);
    });
    expect(navigation?.mountedTabs.has('more')).toBe(false);
    const idle = [...idleCallbacks.values()][0];
    expect(idle).toBeDefined();
    act(() => { idle({ didTimeout: false, timeRemaining: () => 50 }); });

    expect(navigation?.mountedTabs.has('more')).toBe(true);
    expect(navigation?.state.tab).toBe('hosts');
    expect(onFirstTabMounted).toHaveBeenCalledTimes(1);
  });

  test('opening More before idle preparation never commits an empty destination', () => {
    const destinations: boolean[] = [];
    act(() => {
      renderer = create(<NavigationHarness
        firstScreenLaidOut
        onFirstTabMounted={jest.fn()}
        onCommit={current => {
          if (current.state.tab === 'more') destinations.push(current.mountedTabs.has('more'));
        }}
      />);
    });
    expect(idleCallbacks.size).toBe(1);
    act(() => navigation?.selectTab('more'));

    expect(destinations.length).toBeGreaterThan(0);
    expect(destinations.every(Boolean)).toBe(true);
    expect(idleCallbacks.size).toBe(0);
  });

  test('cancels pending preparation when the app unmounts', () => {
    act(() => {
      renderer = create(<NavigationHarness firstScreenLaidOut onFirstTabMounted={jest.fn()} />);
    });
    expect(idleCallbacks.size).toBe(1);
    act(() => renderer.unmount());
    expect(idleCallbacks.size).toBe(0);
  });

  test('hydrates the preferred tab while startup is pending and mounts it only when ready', () => {
    const onFirstTabMounted = jest.fn();
    act(() => {
      renderer = create(<NavigationHarness appReady={false} preferredTab="more" onFirstTabMounted={onFirstTabMounted} />);
    });
    expect(navigation?.state.tab).toBe('more');
    expect(navigation?.mountedTabs.size).toBe(0);
    expect(onFirstTabMounted).not.toHaveBeenCalled();
    act(() => {
      renderer.update(<NavigationHarness appReady preferredTab="more" onFirstTabMounted={onFirstTabMounted} />);
    });
    expect([...navigation!.mountedTabs]).toEqual(['more']);
    expect(onFirstTabMounted).toHaveBeenCalledTimes(1);
  });

  test('notifies once after the first tab mounts when performance tracing is disabled', () => {
    const onFirstTabMounted = jest.fn();

    act(() => {
      renderer = create(
        <NavigationHarness onFirstTabMounted={onFirstTabMounted} />,
      );
    });

    expect(beginAppPerformanceTrace).toHaveReturnedWith(null);
    expect(navigation?.mountedTabs.has('hosts')).toBe(true);
    expect(onFirstTabMounted).toHaveBeenCalledTimes(1);

    act(() => navigation?.selectTab('herd'));

    expect(navigation?.mountedTabs.has('herd')).toBe(true);
    expect(onFirstTabMounted).toHaveBeenCalledTimes(1);
  });

  test('keeps the terminal mounted after switching to another tab', () => {
    act(() => {
      renderer = create(<NavigationHarness onFirstTabMounted={jest.fn()} />);
    });

    act(() => navigation?.selectTab('terminal'));
    expect(navigation?.mountedTabs.has('terminal')).toBe(true);

    act(() => navigation?.selectTab('more'));

    expect(navigation?.state.tab).toBe('more');
    expect(navigation?.mountedTabs.has('terminal')).toBe(true);
    expect(navigation?.mountedTabs.has('more')).toBe(true);
  });

  test('owns Android back handling for terminal navigation', () => {
    act(() => {
      renderer = create(<NavigationHarness onFirstTabMounted={jest.fn()} />);
    });
    act(() => navigation?.selectTab('terminal'));

    const backHandler = jest.requireMock('react-native').BackHandler as {
      addEventListener: jest.Mock;
    };
    const listener = backHandler.addEventListener.mock.calls.at(-1)?.[1] as
      | (() => boolean)
      | undefined;
    let handled = false;
    act(() => {
      handled = listener?.() ?? false;
    });

    expect(handled).toBe(true);
    expect(navigation?.state.tab).toBe('herd');
  });

  test('coordinates terminal navigation and session filter cleanup without losing other hosts', () => {
    act(() => { renderer = create(<NavigationHarness onFirstTabMounted={jest.fn()} />); });
    act(() => {
      navigation?.showHerd('host-1', 'workspace-1');
      navigation?.showHerd('host-2', 'workspace-2');
      navigation?.selectPane('pane-2');
      navigation?.clearSessionView('host-1');
    });
    expect(navigation?.state.tab).toBe('herd');
    expect(navigation?.herdHostFilterId).toBe('host-2');
    expect(navigation?.herdWorkspaceFilterIds).toEqual({ 'host-2': 'workspace-2' });
    expect(navigation?.selectedPaneId).toBeNull();
    act(() => { navigation?.selectPane('pane-2'); navigation?.showTerminal(); });
    expect(navigation?.state.tab).toBe('terminal');
    expect(navigation?.selectedPaneId).toBeNull();
    act(() => { navigation?.clearSessionView('host-2'); });
    expect(navigation?.herdHostFilterId).toBeNull();
    expect(navigation?.herdWorkspaceFilterIds).toEqual({});
  });

  test('Back closes licenses and the selected pane before changing the tab', () => {
    act(() => { renderer = create(<NavigationHarness onFirstTabMounted={jest.fn()} />); });
    act(() => {
      navigation?.showTerminal();
      navigation?.selectPane('pane-1');
      navigation?.openLicenses();
    });
    const pressBack = () => {
      const listener = jest.requireMock('react-native').BackHandler.addEventListener.mock.calls.at(-1)[1] as () => boolean;
      let handled = false;
      act(() => { handled = listener(); });
      return handled;
    };
    expect(pressBack()).toBe(true);
    expect(navigation?.licensesOpen).toBe(false);
    expect(navigation?.selectedPaneId).toBe('pane-1');
    expect(navigation?.state.tab).toBe('terminal');
    expect(pressBack()).toBe(true);
    expect(navigation?.selectedPaneId).toBeNull();
    expect(navigation?.state.tab).toBe('terminal');
    expect(pressBack()).toBe(true);
    expect(navigation?.state.tab).toBe('herd');
  });
});

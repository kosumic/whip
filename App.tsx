import './global.css';

import { useEffect, useRef, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { useFonts } from 'expo-font';
import { PortalHost } from '@rn-primitives/portal';
import { Alert, NativeModules, View } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { useTranslation } from 'react-i18next';

import { AppShell } from './src/components/AppShell';
import { PhonePhotoCapture } from './src/browser/PhonePhotoCapture';
import { ReducedMotionProvider } from './src/components/app-ui';
import { chatCjkFontFamily, guiFontFamilies } from './src/lib/guiFonts';
import { bundledAsset } from './src/lib/bundledAsset';
import { chatCjkFontAsset } from './src/services/chatFontAsset';
import { terminalFontFamily } from './src/lib/terminalFonts';
import { reportBackgroundFailure } from './src/services/backgroundOperations';
import { useAgentNotifications } from './src/hooks/useAgentNotifications';
import { useAutomaticChatSpeech } from './src/hooks/useAutomaticChatSpeech';
import { useUsageTracking } from './src/hooks/useUsageTracking';
import { useAppNavigation } from './src/hooks/useAppNavigation';
import { useApplicationSecurity } from './src/hooks/useApplicationSecurity';
import { useDevicePreferences } from './src/hooks/useDevicePreferences';
import { AppFontScaleContext } from './src/hooks/useAppFontScale';
import { DEFAULT_APP_FONT_SIZE_PERCENT } from './src/lib/appFontSize';
import { useHostManagement } from './src/hooks/useHostManagement';
import { useLiveHostTelemetry } from './src/hooks/useLiveHostTelemetry';
import { useRemoteFilesController } from './src/hooks/useRemoteFilesController';
import { useReverseControlHosts } from './src/hooks/useReverseControlHosts';
import {
  useSessionRuntimeManager,
  type SessionRuntimeController,
} from './src/hooks/useSessionRuntimeManager';
import { useStartupStorage } from './src/hooks/useStartupStorage';
import { useTerminalHistory } from './src/hooks/useTerminalHistory';
import { useTerminalSessions } from './src/hooks/useTerminalSessions';
import { useWhipEntitlements } from './src/billing/useWhipEntitlements';
import { LAUNCH_BACKGROUND_COLOR } from './src/lib/launchScreen.cjs';
import { appQueryClient } from './src/services/appQueryClient';
import { useAppQueryLifecycle } from './src/hooks/useAppQueryLifecycle';
import { beginAppPerformanceTrace, endAppPerformanceTrace } from './src/services/performanceTrace';

const appLoadingStyle = { backgroundColor: LAUNCH_BACKGROUND_COLOR };

const guiFontAssets = {
  [chatCjkFontFamily]: chatCjkFontAsset,
  [guiFontFamilies.regular]: bundledAsset(require('./assets/gui-fonts/Inter-Regular.ttf')),
  [guiFontFamilies.medium]: bundledAsset(require('./assets/gui-fonts/Inter-Medium.ttf')),
  [guiFontFamilies.semiBold]: bundledAsset(require('./assets/gui-fonts/Inter-SemiBold.ttf')),
  [guiFontFamilies.bold]: bundledAsset(require('./assets/gui-fonts/Inter-Bold.ttf')),
  [guiFontFamilies.extraBold]: bundledAsset(require('./assets/gui-fonts/Inter-ExtraBold.ttf')),
  [guiFontFamilies.black]: bundledAsset(require('./assets/gui-fonts/Inter-Black.ttf')),
  [terminalFontFamily]: bundledAsset(require('./assets/terminal-fonts/JetBrainsMono-Regular.ttf')),
};

function hideLaunchScreen() {
  (NativeModules.WhipLaunchScreen as { hide(): void } | undefined)?.hide();
}

function App() {
  const [guiFontsLoaded, guiFontError] = useFonts(guiFontAssets);
  const fontsReady = guiFontsLoaded || !!guiFontError;
  useAppQueryLifecycle();

  useEffect(() => {
    if (fontsReady) return;
    const trace = beginAppPerformanceTrace('Whip startup fonts');
    return () => endAppPerformanceTrace(trace);
  }, [fontsReady]);

  return (
    <SafeAreaProvider>
      <KeyboardProvider statusBarTranslucent navigationBarTranslucent preserveEdgeToEdge preload={false}>
        <QueryClientProvider client={appQueryClient}>
          <ReducedMotionProvider>
            <AppContent fontsReady={fontsReady} />
          </ReducedMotionProvider>
        </QueryClientProvider>
      </KeyboardProvider>
    </SafeAreaProvider>
  );
}

function AppLoadingScreen() {
  const { t } = useTranslation();
  // Both native platforms retain the launch artwork until hideLaunchScreen.
  // Rebuilding its SVG here would create thousands of hidden native views.
  return (
    <View
      className="flex-1"
      style={appLoadingStyle}
      accessible
      accessibilityLabel={t('app.loading')}
    />
  );
}

function AppContent({ fontsReady }: { fontsReady: boolean }) {
  useUsageTracking();
  const { t } = useTranslation();
  const startupStorage = useStartupStorage();
  const preferences = useDevicePreferences(startupStorage);
  const preferencesLoaded = preferences.hydration.status !== 'loading';
  useAutomaticChatSpeech(preferences.value.ttsEnabled, preferencesLoaded, preferences.value.readAloudWhileLocked);
  const entitlements = useWhipEntitlements(
    preferencesLoaded,
    preferences.value.developerOptionsEnabled,
    preferences.value.developerMembershipState,
  );
  const terminals = useTerminalSessions();
  const telemetry = useLiveHostTelemetry();
  const notifications = useAgentNotifications();
  const [deferredHydrationReady, setDeferredHydrationReady] = useState(false);
  const [firstScreenLaidOut, setFirstScreenLaidOut] = useState(false);
  const sessionsRef = useRef<SessionRuntimeController | null>(null);

  const security = useApplicationSecurity({
    preferencesLoaded,
    biometricForKeys: preferences.value.biometricForKeys,
    biometricOnResume: preferences.value.biometricOnResume,
    onBiometricForKeysChange: enabled =>
      preferences.setPreference('biometricForKeys', enabled),
    onBiometricOnResumeChange: enabled =>
      preferences.setPreference('biometricOnResume', enabled),
    biometricUnavailableTitle: t('settings.biometricUnavailable'),
    biometricUnavailableMessage: error =>
      t('settings.biometricUnavailableCopy', { error: String(error) }),
  });

  const hosts = useHostManagement({
    startupStorage,
    deferredHydrationReady,
    t,
    onDeleteConnectedHost: hostId => {
      const operation = sessionsRef.current?.closeHostById(hostId, false);
      if (operation) reportBackgroundFailure(operation, 'delete-connected-host');
    },
  });
  const appReady = fontsReady && hosts.profilesLoaded && preferencesLoaded;

  const navigation = useAppNavigation({
    appReady,
    firstScreenLaidOut,
    preferencesLoaded,
    preferredTab: preferences.value.lastTab,
    recordLastTab: preferences.recordLastTab,
    dismissTopOverlay: hosts.dismissTopOverlay,
    onFirstTabMounted: () => setDeferredHydrationReady(true),
  });
  const history = useTerminalHistory({
    startupStorage,
    deferredHydrationReady,
  });
  const sessions = useSessionRuntimeManager({
    startupStorage,
    deferredHydrationReady,
    preferencesLoaded,
    terminalHistoryLoaded: history.loaded,
    reopenTerminalOnLaunch: preferences.value.reopenTerminalOnLaunch,
    alertsEnabled: preferences.value.alertsEnabled,
    afkMode: preferences.value.terminal.afkMode,
    agentAlertLevel: preferences.value.agentAlertLevel,
    persistentAlertDurationSeconds:
      preferences.value.persistentAlertDurationSeconds,
    ttsEnabled: preferences.value.ttsEnabled,
    appAccessLocked: security.locked,
    hostsVisible: navigation.state.tab === 'hosts',
    transcriptCacheCapacity: preferences.value.terminal.xtermCacheCapacity,
    t,
    hosts,
    navigation,
    security,
    notifications,
    terminals,
    telemetry,
  });
  sessionsRef.current = sessions;
  useReverseControlHosts(hosts, sessions, preferences, security);

  const remoteFiles = useRemoteFilesController({
    getSessions: sessions.getState,
    getClient: sessions.getClient,
    openTerminal: sessions.openPaneTerminal,
    onOpenError: error => Alert.alert(t('files.openFailed'), String(error)),
  });
  const { request: remoteFilesRequest, close: closeRemoteFiles } = remoteFiles;
  useEffect(() => {
    const request = remoteFilesRequest;
    if (
      request &&
      !sessions.state.sessions.some(
        session => session.id === request.hostSessionId,
      )
    ) {
      closeRemoteFiles(request.id);
    }
  }, [closeRemoteFiles, remoteFilesRequest, sessions.state.sessions]);

  if (!appReady || navigation.mountedTabs.size === 0) {
    return <AppLoadingScreen />;
  }

  return (
    <AppFontScaleContext.Provider value={preferences.value.appFontSizePercent / DEFAULT_APP_FONT_SIZE_PERCENT}>
      <View className="flex-1" onLayout={() => {
        hideLaunchScreen();
        setFirstScreenLaidOut(true);
      }}>
        <AppShell
          preferences={preferences}
          entitlements={entitlements}
          hosts={hosts}
          sessions={sessions}
          navigation={navigation}
          remoteFiles={remoteFiles}
          security={security}
          terminals={terminals}
          telemetry={telemetry}
          history={history}
        />
      </View>
      <PortalHost />
      <PhonePhotoCapture />
    </AppFontScaleContext.Provider>
  );
}

export default App;

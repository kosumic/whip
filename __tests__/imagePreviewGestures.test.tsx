import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ZoomableImagePreview } from '../src/components/ZoomableImagePreview';

jest.mock('react-native-css-interop/jsx-runtime', () => jest.requireActual('react/jsx-runtime'));
jest.mock('react-native', () => ({
  View: 'View',
  PanResponder: { create: (handlers: unknown) => ({ panHandlers: handlers }) },
}));
jest.mock('react-native-reanimated', () => ({
  __esModule: true, default: { Image: 'Image' }, cancelAnimation: jest.fn(),
  useSharedValue: (value: number) => require('react').useRef({ value }).current,
  useAnimatedStyle: (callback: () => unknown) => callback(),
  withSpring: (value: number) => value,
}));

const event = (touches = [{ locationX: 100, locationY: 100 }]) => ({ nativeEvent: { touches, locationX: 100, locationY: 100 } });
let renderer: ReactTestRenderer;
const onSwipe = jest.fn();
const surface = () => renderer.root.findByType('View' as never).props;

beforeEach(() => {
  onSwipe.mockClear();
  act(() => { renderer = create(<ZoomableImagePreview uri="https://example.com/one.png" accessibilityLabel="Image" onSwipe={onSwipe} />); });
});
afterEach(() => { act(() => renderer.unmount()); });

function drag(dx: number, dy = 0) {
  act(() => {
    surface().onPanResponderGrant(event());
    surface().onPanResponderMove(event(), { dx, dy });
    surface().onPanResponderRelease(event([]), { dx, dy });
  });
}

test('horizontal swipes request next and previous images, while short and vertical drags do not', () => {
  drag(-100);
  drag(100);
  drag(10);
  drag(60, 100);
  expect(onSwipe.mock.calls).toEqual([['next'], ['previous']]);
});

test('zoomed drags and pinch gestures do not change images; changing the image resets zoom', () => {
  act(() => {
    for (let tap = 0; tap < 2; tap++) {
      surface().onPanResponderGrant(event());
      surface().onPanResponderRelease(event([]), { dx: 0, dy: 0 });
    }
  });
  drag(-100);
  expect(onSwipe).not.toHaveBeenCalled();
  act(() => { renderer.update(<ZoomableImagePreview uri="https://example.com/two.png" accessibilityLabel="Image" onSwipe={onSwipe} />); });
  drag(-100);
  expect(onSwipe).toHaveBeenCalledWith('next');
  onSwipe.mockClear();
  act(() => {
    surface().onPanResponderGrant(event([{ locationX: 0, locationY: 0 }, { locationX: 100, locationY: 0 }]));
    surface().onPanResponderMove(event(), { dx: -100, dy: 0 });
    surface().onPanResponderRelease(event([]), { dx: -100, dy: 0 });
  });
  expect(onSwipe).not.toHaveBeenCalled();
});

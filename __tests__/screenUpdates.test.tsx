import { useState } from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { ScreenUpdates, WarmScreenReveal } from '../src/components/ScreenUpdates';
import { useScreenVisible } from '../src/lib/screenVisibility';

jest.mock('react-native-css-interop/jsx-runtime', () =>
  jest.requireActual('react/jsx-runtime'),
);

test('hidden screens commit deactivation, skip parent updates, and reopen with current data and callbacks', () => {
  let renderer: ReactTestRenderer;
  const render = jest.fn();
  const selected = jest.fn();
  function Screen({ value }: { value: number }) {
    const [draft, setDraft] = useState('');
    return <input value={draft} onChange={() => setDraft('saved draft')} onClick={() => selected(value)} />;
  }
  const screen = (active: boolean, value: number) => (
    <ScreenUpdates active={active}>{() => {
      render(active, value);
      return <Screen value={value} />;
    }}</ScreenUpdates>
  );
  act(() => { renderer = create(screen(true, 1)); });
  const input = renderer!.root.findByType('input');
  act(() => { input.props.onChange(); });
  act(() => { renderer.update(screen(false, 2)); });
  expect(render).toHaveBeenLastCalledWith(false, 2);
  render.mockClear();
  act(() => { renderer.update(screen(false, 3)); });
  act(() => { renderer.update(screen(false, 4)); });
  expect(render).not.toHaveBeenCalled();
  act(() => { renderer.update(screen(true, 5)); });
  expect(render).toHaveBeenCalledWith(true, 5);
  expect(renderer!.root.findByType('input')).toBe(input);
  expect(input.props.value).toBe('saved draft');
  input.props.onClick();
  expect(selected).toHaveBeenCalledWith(5);
  act(() => { renderer.unmount(); });
});

test('retained screens prepare new data once and skip unrelated parent renders', () => {
  const render = jest.fn();
  const first = { revision: 1 };
  const second = { revision: 2 };
  let renderer!: ReactTestRenderer;
  const screen = (updateKey: unknown) => (
    <ScreenUpdates active={false} updateKey={updateKey}>{() => {
      render(updateKey);
      return null;
    }}</ScreenUpdates>
  );
  act(() => { renderer = create(screen(first)); });
  render.mockClear();
  act(() => { renderer.update(screen(first)); });
  expect(render).not.toHaveBeenCalled();
  act(() => { renderer.update(screen(second)); });
  expect(render).toHaveBeenCalledTimes(1);
  expect(render).toHaveBeenLastCalledWith(second);
  act(() => { renderer.update(screen(second)); });
  expect(render).toHaveBeenCalledTimes(1);
  act(() => { renderer.unmount(); });
});

test('warm navigation exposes the retained contents first and refreshes the latest data for the current destination', () => {
  const frames = new Map<number, FrameRequestCallback>();
  let frameId = 0;
  const request = jest.spyOn(global, 'requestAnimationFrame').mockImplementation(callback => {
    frames.set(++frameId, callback);
    return frameId;
  });
  const cancel = jest.spyOn(global, 'cancelAnimationFrame').mockImplementation(id => {
    if (id != null) frames.delete(id);
  });
  const draw = () => {
    const pending = [...frames.values()];
    frames.clear();
    act(() => { pending.forEach(callback => callback(0)); });
  };
  function Content({ value }: { value: string }) {
    return <input value={value} disabled={!useScreenVisible()} />;
  }
  const screen = (active: boolean, key: string, value: string) => (
    <WarmScreenReveal active={active} contentKey={key}>{hold =>
      <ScreenUpdates active={active} holdContent={hold}>{() => <Content value={value} />}</ScreenUpdates>
    }</WarmScreenReveal>
  );
  let renderer!: ReactTestRenderer;
  try {
    act(() => { renderer = create(screen(true, 'one', 'first')); });
    const input = renderer.root.findByType('input');
    act(() => { renderer.update(screen(false, 'one', 'first')); });
    expect(input.props.disabled).toBe(true);
    act(() => { renderer.update(screen(true, 'one', 'second')); });
    expect(input.props).toMatchObject({ value: 'first', disabled: false });
    act(() => { renderer.update(screen(true, 'one', 'newest')); });
    draw();
    expect(input.props.value).toBe('first');
    draw();
    expect(input.props.value).toBe('newest');
    act(() => { renderer.update(screen(false, 'one', 'newest')); });
    act(() => { renderer.update(screen(true, 'one', 'pending')); });
    act(() => { renderer.update(screen(true, 'two', 'different pane')); });
    expect(input.props.value).toBe('different pane');
    draw();
    expect(input.props.value).toBe('different pane');
  } finally {
    act(() => renderer?.unmount());
    cancel.mockRestore();
    request.mockRestore();
  }
});

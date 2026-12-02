import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { useChatViewportRetention } from '../src/hooks/useChatViewportRetention';

test('keeps three recently visited views, preserves evicted UI state, and discards closed identities', () => {
  let retention: ReturnType<typeof useChatViewportRetention>;
  let renderer: ReactTestRenderer;
  function Harness({ active, keys }: { active: string | null; keys: string[] }) {
    retention = useChatViewportRetention(keys, active);
    return null;
  }
  const update = (active: string | null, keys = ['a', 'b', 'c', 'd']) => {
    act(() => { renderer.update(<Harness active={active} keys={keys} />); });
  };
  act(() => { renderer = create(<Harness active={null} keys={['a', 'b', 'c']} />); });
  expect([...retention!.retained]).toEqual([]);
  update('a');
  update('b');
  update('a');
  const saved = { offset: 123, followEnd: false, expandedBlocks: new Set(['tool-1']) };
  retention!.snapshots.set('b', saved);
  update('c');
  expect([...retention!.retained]).toEqual(['b', 'a', 'c']);
  update('d');
  expect([...retention!.retained]).toEqual(['a', 'c', 'd']);
  expect(retention!.snapshots.get('b')).toBe(saved);
  update(null);
  expect([...retention!.retained]).toEqual(['a', 'c', 'd']);
  update('b');
  expect([...retention!.retained]).toEqual(['c', 'd', 'b']);
  expect(retention!.snapshots.get('b')).toBe(saved);
  update('a', ['a', 'c']);
  expect(retention!.snapshots.has('b')).toBe(false);
  expect([...retention!.retained]).toEqual(['c', 'a']);
  act(() => { renderer.unmount(); });
});

test('only visits and new attention events refresh recency, with the active chat protected', () => {
  let retention: ReturnType<typeof useChatViewportRetention>;
  let renderer: ReactTestRenderer;
  type Attention = { key: string; sequence: number }[];
  function Harness({ active, keys, attention }: { active: string | null; keys: string[]; attention?: Attention }) {
    retention = useChatViewportRetention(keys, active, attention);
    return null;
  }
  const update = (active: string | null, keys: string[], attention?: Attention) => {
    act(() => { renderer.update(<Harness active={active} keys={keys} attention={attention} />); });
  };
  act(() => { renderer = create(<Harness active="a" keys={['a', 'b']} />); });
  update('b', ['a', 'b']);
  update(null, ['a', 'b', 'c', 'd', 'e']);
  expect([...retention!.retained]).toEqual(['a', 'b']);
  update('c', ['a', 'b', 'c', 'd', 'e']);
  expect([...retention!.retained]).toEqual(['a', 'b', 'c']);
  const keys = ['a', 'b', 'c', 'd', 'e'];
  update('c', keys, [{ key: 'a', sequence: 1 }, { key: 'd', sequence: 2 }]);
  expect([...retention!.retained]).toEqual(['c', 'a', 'd']);
  update('c', keys, [{ key: 'e', sequence: 3 }]);
  expect([...retention!.retained]).toEqual(['c', 'd', 'e']);
  update('a', keys, [{ key: 'e', sequence: 3 }]);
  expect([...retention!.retained]).toEqual(['d', 'e', 'a']);
  act(() => { renderer.unmount(); });
});

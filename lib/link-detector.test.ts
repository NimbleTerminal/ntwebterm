import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import type { LinkDetector } from './link-detector';
import type { Terminal } from './terminal';
import { createIsolatedTerminal } from './test-helpers';

const osc = (name: string) => `\x1b]8;;https://${name}.example\x07label\x1b]8;;\x07`;

describe('link activation', () => {
  let term: Terminal;
  let detector: LinkDetector;
  let open: ReturnType<typeof spyOn>;
  beforeEach(async () => {
    term = await createIsolatedTerminal({ cols: 40, rows: 8, renderer: 'canvas2d' });
    await term.open(document.createElement('div'));
    detector = (term as any).linkDetector;
    open = spyOn(window, 'open').mockImplementation(() => null);
  });
  afterEach(() => {
    open.mockRestore();
    term.dispose();
  });
  function event(x: number, y: number) {
    const m = term.renderer!.getMetrics();
    return new MouseEvent('click', {
      ctrlKey: true,
      clientX: (x + 0.5) * m.width,
      clientY: (y + 0.5) * m.height,
    });
  }
  function click(x: number, y: number): Promise<void> {
    return (term as any).handleClick(event(x, y));
  }

  test('a scan invalidated by output cannot activate or recache an obsolete URL', async () => {
    term.write(osc('old'));
    const pending = click(0, 0);
    term.write('\r' + osc('new'));
    await pending;
    expect(open).not.toHaveBeenCalled();
    await click(0, 0);
    expect(open.mock.calls[0]?.[0]).toBe('https://new.example');
    const cached = click(0, 0);
    term.reset();
    await cached;
    expect(open).toHaveBeenCalledTimes(1);
  });

  test('reflow invalidates both empty and linked positions', async () => {
    term.write('a'.repeat(22) + osc('resize'));
    await click(2, 1);
    expect(open).not.toHaveBeenCalled();
    term.resize(20, 8);
    await click(2, 1);
    expect(open.mock.calls[0]?.[0]).toBe('https://resize.example');
    term.resize(40, 8);
    await click(2, 1);
    expect(open).toHaveBeenCalledTimes(1);
    await click(22, 0);
    expect(open).toHaveBeenCalledTimes(2);
  });

  test('a click during hover shares the pending scan', async () => {
    term.write(osc('shared'));
    const hover = detector.getLinkAt(0, 0);
    await click(1, 0);
    expect((await hover)?.text).toBe('https://shared.example');
    expect(open.mock.calls[0]?.[0]).toBe('https://shared.example');
  });

  test('a late provider cannot overwrite a newer scan of the same row', async () => {
    term.write(osc('old'));
    let release!: () => void;
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    let first = true;
    term.registerLinkProvider({
      provideLinks(_row, callback) {
        if (!first) return callback(undefined);
        first = false;
        release = () => callback(undefined);
        started();
      },
    });
    const stale = detector.getLinkAt(0, 0);
    await pending;
    term.write('\r' + osc('new'));
    expect((await detector.getLinkAt(0, 0))?.text).toBe('https://new.example');
    release();
    expect(await stale).toBeUndefined();
    await click(0, 0);
    expect(open.mock.calls[0]?.[0]).toBe('https://new.example');
  });

  test('streaming output on another row preserves delayed hover and click', async () => {
    term.write('issue');
    let activated = 0;
    let scans = 0;
    term.registerLinkProvider({
      provideLinks(y, done) {
        scans++;
        setTimeout(
          () =>
            done([
              {
                text: 'issue',
                range: { start: { x: 0, y }, end: { x: 4, y } },
                activate() {
                  activated++;
                },
              },
            ]),
          50
        );
      },
    });
    const timer = setInterval(() => term.write('\x1b[3;1Houtput'), 5);
    try {
      (term as any).processMouseMove(event(0, 0));
      await click(0, 0);
      expect(activated).toBe(1);
      expect(scans).toBe(1);
      expect(term.renderer!.canvas.style.cursor).toBe('pointer');
    } finally {
      clearInterval(timer);
    }
  });

  test('provider errors and timeouts preserve other links and do not retry on every move', async () => {
    term.write(osc('valid'));
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    let hangs = 0;
    term.registerLinkProvider({
      provideLinks() {
        throw new Error('failed provider');
      },
    });
    term.registerLinkProvider({
      provideLinks() {
        hangs++;
      },
    });
    try {
      await Promise.all([click(0, 0), click(1, 0)]);
      await detector.getLinkAt(7, 0);
      expect(open).toHaveBeenCalledTimes(2);
      expect(hangs).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('unrelated output and repeated misses do not eagerly run providers', async () => {
    let scans = 0;
    term.registerLinkProvider({
      provideLinks(_row, done) {
        scans++;
        done(undefined);
      },
    });
    term.write('plain text');
    expect(scans).toBe(0);
    await detector.getLinkAt(0, 0);
    await detector.getLinkAt(1, 0);
    expect(scans).toBe(1);
    term.write(' more');
    expect(scans).toBe(1);
    await detector.getLinkAt(0, 0);
    expect(scans).toBe(2);
  });

  test('leaving during a lookup prevents a late hover', async () => {
    term.write(osc('hover'));
    const lookup = spyOn(detector, 'getLinkAt');
    (term as any).processMouseMove(event(0, 0));
    (term as any).handleMouseLeave();
    await lookup.mock.results[0]!.value;
    expect(term.renderer!.canvas.style.cursor).not.toBe('pointer');
  });
});

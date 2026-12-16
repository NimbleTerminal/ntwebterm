import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Ghostty, type GhosttyTerminal } from './ghostty';
import { createIsolatedTerminal } from './test-helpers';
import { PointTag } from './types';

describe('single-row reads', () => {
  let term: GhosttyTerminal;
  beforeEach(async () => {
    term = (await Ghostty.load()).createTerminal(20, 4);
  });
  afterEach(() => term.free());

  test('matches the viewport and leaves metadata for other rows intact', () => {
    term.write(
      'x'.repeat(21) +
        '\r\n界e\u0301\x1b[1;31;44m\x1b]8;;https://example.org\x07ש\x1b]8;;\x07\x1b[0m\u{10eeee}\u0305\u0305'
    );
    term.setSelection({
      start: term.gridRef(PointTag.ACTIVE, 0, 1)!,
      end: term.gridRef(PointTag.ACTIVE, 3, 2)!,
      rectangle: false,
    });
    const line = term.getLine(2)!;
    expect(line[0]!.width).toBe(2);
    expect(line[1]!.width).toBe(0);
    expect(line[3]!.hyperlink_id).toBeGreaterThan(0);
    expect(line[3]!.flags).toBeGreaterThan(0);
    expect(line[4]!.grapheme).toEqual([0x305, 0x305]);
    expect(term.isRowWrapped(1)).toBe(true);
    expect(term.isRowDirty(1)).toBe(true);
    expect(term.getRowSelection(1)).toEqual({ startCol: 0, endCol: 19 });
    expect(term.getRowSelection(2)).toEqual({ startCol: 0, endCol: 3 });
    const frame = term.getViewport();
    expect(line).toEqual(frame.slice(40, 60));
    line[0]!.width = 1;
    line[4]!.grapheme![0] = 0;
    const retained = term.getLine(2)!;
    expect(retained).toEqual(frame.slice(40, 60));
    term.write('\x1b[3;1HZ');
    expect(term.getLine(2)![0]!.codepoint).toBe(90);
    expect(frame[40]!.width).toBe(2);
    term.getViewport();
    expect(retained[0]!.width).toBe(2);
  });

  test('reuses only the last row and refreshes after screen and render changes', () => {
    const decode = spyOn(term as any, 'readCells');
    term.write('A');
    term.getLine(0);
    term.getLine(0);
    expect(decode).toHaveBeenCalledTimes(1);
    term.getLine(1);
    term.getLine(0);
    expect(decode).toHaveBeenCalledTimes(3);
    const check = (change: () => void) => {
      change();
      decode.mockClear();
      const row = term.getLine(0);
      expect(decode).toHaveBeenCalledTimes(1);
      expect(row).toEqual(term.getViewport().slice(0, term.cols));
    };
    check(() => term.write('\x1b[H\x1b[31mB'));
    check(() => term.write('\x1b]4;1;rgb:00/ff/00\x07'));
    check(() => term.write('\x1b]10;rgb:ff/ff/00\x07'));
    check(() => term.write('\x1b[?1049hAlt'));
    check(() => term.write('\x1b[?1049l'));
    check(() => term.write('\r\n1\r\n2\r\n3\r\n4'));
    check(() => term.setSelection(term.selectAll()));
    check(() => term.setSelection(null));
    check(() => term.markClean());
    check(() => term.setCellPixelSize(9, 16));
    check(() => term.resize(24, 5));
    check(() => term.reset());
  });

  test('a synchronized frame never survives release as a cached row', () => {
    term.write('A');
    term.getLine(0);
    term.write('\x1b[?2026h\x1b[HB');
    expect(term.getLine(0)![0]!.codepoint).toBe(65);
    term.releaseRenderHold();
    expect(term.getLine(0)![0]!.codepoint).toBe(66);
  });
});

test('mouse reporting and link hover share one row without walking the viewport', async () => {
  const term = await createIsolatedTerminal({ renderer: 'canvas2d' });
  try {
    await term.open(document.createElement('div'));
    const wasm = term.wasmTerm!;
    const viewport = spyOn(wasm, 'getViewport');
    const lookup = spyOn((term as any).linkDetector, 'getLinkAt');
    const decode = spyOn(wasm as any, 'readCells');
    const reports: string[] = [];
    term.onData((data) => reports.push(data));
    const canvas = (term as any).canvas as HTMLCanvasElement;
    const { width, height } = (term as any).renderer.getMetrics();
    const move = async (col: number) => {
      // Run each event through both listeners without waiting for the hover timer.
      window.clearTimeout((term as any).mouseMoveThrottleTimeout);
      (term as any).mouseMoveThrottleTimeout = undefined;
      // Output following a mouse report can trigger a synchronous echo paint.
      viewport.mockClear();
      decode.mockClear();
      lookup.mockClear();
      canvas.dispatchEvent(
        new MouseEvent('mousemove', {
          bubbles: true,
          clientX: (col + 0.5) * width,
          clientY: height / 2,
        })
      );
      expect(lookup).toHaveBeenCalledTimes(1);
      const link = await lookup.mock.results[0]!.value;
      expect(link).toBeDefined();
      expect(viewport).not.toHaveBeenCalled();
      expect(canvas.style.cursor).toBe('pointer');
    };
    term.write('\x1b[?1003h\x1b[?1006ha\x1b]8;;https://example.org\x07שלו\x1b]8;;\x07b');
    await move(3);
    expect(decode).toHaveBeenCalledTimes(1);
    await move(2);
    expect(decode).not.toHaveBeenCalled();
    term.write('\x1b[Hhttps://example.net');
    await move(4);
    expect(decode).toHaveBeenCalledTimes(1);
    expect(reports).toEqual(['\x1b[<35;2;1M', '\x1b[<35;3;1M', '\x1b[<35;5;1M']);
  } finally {
    term.dispose();
  }
});

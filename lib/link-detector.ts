/**
 * Link detection and caching system
 *
 * The LinkDetector coordinates between multiple link providers and caches
 * results for performance. Links are cached by position range, and earlier
 * providers (e.g. OSC8) take precedence over later ones (e.g. regex).
 */

import type { IBufferLine } from './interfaces';
import type { ILink, ILinkProvider } from './types';

const PROVIDER_TIMEOUT_MS = 1000;

interface Scan {
  line: IBufferLine;
  revision: number;
  done?: Promise<void>;
}

// Buffer lines own copies of their cells. Only compare them when output
// arrived during a lookup, never on each incoming write.
function sameRow(a: IBufferLine, b: IBufferLine | undefined): boolean {
  if (!b || a.length !== b.length || a.isWrapped !== b.isWrapped) return false;
  for (let x = 0; x < a.length; x++) {
    const left = a.getCell(x);
    const right = b.getCell(x);
    if (
      left?.getChars() !== right?.getChars() ||
      left?.getWidth() !== right?.getWidth() ||
      left?.getHyperlinkId() !== right?.getHyperlinkId()
    )
      return false;
  }
  return true;
}

// A broken extension must not prevent other providers from supplying links.
function queryProvider(provider: ILinkProvider, row: number): Promise<ILink[] | undefined> {
  return new Promise((resolve) => {
    let finished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (links?: ILink[]) => {
      if (finished) return;
      finished = true;
      if (timer !== undefined) clearTimeout(timer);
      resolve(links);
    };
    const fail = (error: unknown) => {
      if (!finished) console.warn('Link provider failed:', error);
      finish();
    };
    try {
      // The callback API also accepts async implementations that can reject.
      const result: unknown = provider.provideLinks(row, finish);
      if (result instanceof Promise) result.catch(fail);
      if (!finished) timer = setTimeout(finish, PROVIDER_TIMEOUT_MS);
    } catch (error) {
      fail(error);
    }
  });
}

/**
 * Manages link detection across multiple providers with intelligent caching
 */
export class LinkDetector {
  private providers: ILinkProvider[] = [];

  // Cache links by position range: `r${row}:${startX}-${endX}`
  private linkCache = new Map<string, ILink>();

  // Track which rows have been scanned to avoid redundant provider calls
  private scannedRows = new Set<number>();

  private pendingScans = new Map<number, Scan>();
  private generation = 0;

  /** Callers must also check this after awaiting a cached result. */
  get revision(): number {
    return this.generation;
  }

  // Terminal instance for buffer access
  constructor(private terminal: ITerminalForLinkDetector) {}

  /**
   * Register a link provider
   */
  registerProvider(provider: ILinkProvider): void {
    this.providers.push(provider);
    this.invalidateCache(); // New provider may detect different links
  }

  /**
   * Get link at the specified buffer position
   * @param col Column (0-based)
   * @param row Absolute row in buffer (0-based)
   * @returns Link at position, or undefined if none
   */
  async getLinkAt(col: number, row: number): Promise<ILink | undefined> {
    const line = this.terminal.buffer.active.getLine(row);
    if (!line || col < 0 || col >= line.length) {
      return undefined;
    }

    const cell = line.getCell(col);
    if (!cell) {
      return undefined;
    }

    // Check if any cached link contains this position (fast path)
    for (const link of this.linkCache.values()) {
      if (this.isPositionInLink(col, row, link)) {
        return link;
      }
    }

    // Slow path: scan this row if not already scanned
    if (!this.scannedRows.has(row)) {
      let scan = this.pendingScans.get(row);
      if (!scan || (scan.revision !== this.generation && !sameRow(scan.line, line))) {
        scan = { line, revision: this.generation };
        this.pendingScans.set(row, scan);
        scan.done = this.scanRow(row, scan);
      }
      await scan.done;
      if (scan.revision !== this.generation) return undefined;
    }

    // Check cache again after scanning
    for (const link of this.linkCache.values()) {
      if (this.isPositionInLink(col, row, link)) {
        return link;
      }
    }

    return undefined;
  }

  /**
   * Scan a row for links using all registered providers
   */
  private async scanRow(row: number, scan: Scan): Promise<void> {
    try {
      const allLinks: ILink[] = [];
      for (const provider of this.providers) {
        const links = await queryProvider(provider, row);
        if (this.pendingScans.get(row) !== scan) return;
        if (links) allLinks.push(...links);
      }
      if (scan.revision !== this.generation) {
        // A multi-row match cannot be validated against just this row.
        if (!sameRow(scan.line, this.terminal.buffer.active.getLine(row))) return;
        scan.revision = this.generation;
        if (allLinks.some((link) => link.range.start.y !== row || link.range.end.y !== row)) {
          for (const link of allLinks) {
            if (link.range.start.y === row && link.range.end.y === row) this.cacheLink(link);
          }
          return;
        }
      }
      this.scannedRows.add(row);
      for (const link of allLinks) this.cacheLink(link);
    } finally {
      if (this.pendingScans.get(row) === scan) this.pendingScans.delete(row);
    }
  }

  isCurrent(link: ILink): boolean {
    const { start, end } = link.range;
    return this.linkCache.get(`r${start.y}:${start.x}-${end.x}`) === link;
  }

  /** Cache by range so provider precedence applies to overlapping matches. */
  private cacheLink(link: ILink): void {
    // Cache by position range - this uniquely identifies links even when
    // multiple OSC 8 links exist on the same line
    const { start: s, end: e } = link.range;
    const cacheKey = `r${s.y}:${s.x}-${e.x}`;
    // Don't overwrite existing entries - earlier providers (OSC8) take
    // precedence over later ones (regex) for the same range
    if (!this.linkCache.has(cacheKey)) {
      this.linkCache.set(cacheKey, link);
    }
  }

  /**
   * Check if a position is within a link's range
   */
  private isPositionInLink(col: number, row: number, link: ILink): boolean {
    const { start, end } = link.range;

    // Check if row is in range
    if (row < start.y || row > end.y) {
      return false;
    }

    // Single-line link
    if (start.y === end.y) {
      return col >= start.x && col <= end.x;
    }

    // Multi-line link
    if (row === start.y) {
      return col >= start.x; // First line: from start.x to end of line
    } else if (row === end.y) {
      return col <= end.x; // Last line: from start of line to end.x
    } else {
      return true; // Middle line: entire line is part of link
    }
  }

  /**
   * Invalidate cache when terminal content changes
   * Should be called on terminal write, resize, or clear
   */
  invalidateCache(preservePending = false): void {
    this.generation++;
    if (!preservePending) this.pendingScans.clear();
    this.linkCache.clear();
    this.scannedRows.clear();
  }

  /**
   * Invalidate cache for specific rows
   * Used when only part of the terminal changed
   */
  invalidateRows(startRow: number, endRow: number): void {
    this.generation++;
    this.pendingScans.clear();
    // Remove scanned markers
    for (let row = startRow; row <= endRow; row++) {
      this.scannedRows.delete(row);
    }

    // Remove cached links in this range
    // This is conservative - we remove any link that touches these rows
    const toDelete: string[] = [];
    for (const [key, link] of this.linkCache.entries()) {
      const { start, end } = link.range;
      if (
        (start.y >= startRow && start.y <= endRow) ||
        (end.y >= startRow && end.y <= endRow) ||
        (start.y < startRow && end.y > endRow)
      ) {
        toDelete.push(key);
      }
    }

    for (const key of toDelete) {
      this.linkCache.delete(key);
    }
  }

  /**
   * Dispose and cleanup
   */
  dispose(): void {
    this.invalidateCache();

    // Dispose all providers
    for (const provider of this.providers) {
      provider.dispose?.();
    }
    this.providers = [];
  }
}

/**
 * Minimal terminal interface required by LinkDetector
 * Keeps coupling low and testing easy
 */
export interface ITerminalForLinkDetector {
  buffer: {
    active: {
      getLine(y: number): IBufferLine | undefined;
    };
  };
}

const VERBOSE_TRACE_PATTERNS: readonly RegExp[] = [
  /^\[SSD1677\]/i,
  /^\[MOFEI-SIM\]/i,
  /^\[QEMU-DBG\]/i,
  /^\[DECODE-DIAG\]/i,
  /^E2E:/i,
  /^\[SPI-(?:CMD|BUF|TX|RX)\]/i,
  /^\[MURPHY\]\s+simulator\s+/i,
  /^\[(?:FT6336U|GT911|CHSC6440|CST816S|GSLX680)\]\s+button\s+/i,
  /^\s*(?:[0-9a-f]{2}\s+){4,}[0-9a-f]{2}\s*$/i,
  /^WARNING:\s*symbol not found/i,
  /^unresolved symbol\b/i,
  /^\[browser-qemu\]\s+(?:clock profile=|kernel artifact=|symbols artifact=|flash image mounted=|rom artifact=)/i,
];

export function isVerboseHardwareTraceLine(line: string): boolean {
  return VERBOSE_TRACE_PATTERNS.some((pattern) => pattern.test(line));
}

export function normalizeSerialChunk(payload: string): string[] {
  const normalized = payload.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmed = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed.split("\n");
}

export type FilteredSerialLog = {
  visibleLines: string[];
  hiddenCount: number;
};

export function filterSerialLogLines(lines: readonly string[], verbose: boolean): FilteredSerialLog {
  if (verbose) {
    return {
      visibleLines: [...lines],
      hiddenCount: 0,
    };
  }

  const visibleLines: string[] = [];
  let hiddenCount = 0;
  let lastWasFiltered = false;

  for (const line of lines) {
    if (isVerboseHardwareTraceLine(line)) {
      hiddenCount += 1;
      lastWasFiltered = true;
      continue;
    }
    if (lastWasFiltered && line.trim() === "") {
      continue;
    }
    lastWasFiltered = false;
    visibleLines.push(line);
  }

  return { visibleLines, hiddenCount };
}

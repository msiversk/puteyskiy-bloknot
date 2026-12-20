export interface CursorDeleteResult {
  text: string;
  cursor: number;
  changed: boolean;
}

/**
 * Smart cursor-aware word/selection deletion for the 100% offline dictation box:
 * 1. If a range is selected (start < end) -> removes the selected fragment and places cursor at the spot.
 * 2. If cursor is at the end -> removes the last word (and trailing punctuation/space).
 * 3. If cursor is in the middle -> removes the word immediately to the LEFT of the cursor
 *    and keeps the cursor at that exact spot so the inspector can immediately dictate a replacement.
 */
export function deleteWordAtCursor(
  text: string,
  selectionStart: number,
  selectionEnd: number
): CursorDeleteResult {
  const len = text.length;
  if (len === 0) {
    return { text, cursor: 0, changed: false };
  }

  const start = Math.max(0, Math.min(len, selectionStart));
  const end = Math.max(start, Math.min(len, selectionEnd));

  // Scenario 1: Selected range -> remove selected text cleanly
  if (end > start) {
    const before = text.slice(0, start);
    const after = text.slice(end);
    return joinCleanlyAtCursor(before, after);
  }

  // Scenario 2 & 3: Collapsed cursor -> delete word immediately to the left
  if (start === 0) {
    return { text, cursor: 0, changed: false };
  }

  const before = text.slice(0, start);
  const after = text.slice(start);

  // Strip trailing whitespace/punctuation before cursor, then strip the preceding word token
  let cutIdx = before.length;
  // First step over any spaces right before the cursor
  while (cutIdx > 0 && /[ \t]/.test(before[cutIdx - 1])) {
    cutIdx -= 1;
  }
  // If cursor was right after a newline and nothing else before it on this line, remove the newline
  if (cutIdx > 0 && before[cutIdx - 1] === '\n') {
    cutIdx -= 1;
  } else {
    // Step over trailing punctuation attached to the word (e.g. "просадка,")
    while (cutIdx > 0 && /[,.;:!?()«»"—–-]/.test(before[cutIdx - 1])) {
      cutIdx -= 1;
    }
    // Step over spaces between punctuation and word if any
    while (cutIdx > 0 && /[ \t]/.test(before[cutIdx - 1])) {
      cutIdx -= 1;
    }
    // Now delete the word itself
    const wordEnd = cutIdx;
    while (cutIdx > 0 && !/[\s,.;:!?()«»"—–-]/.test(before[cutIdx - 1])) {
      cutIdx -= 1;
    }
    // If no word characters were found (e.g. only punctuation/spaces), we already advanced cutIdx
    if (cutIdx === wordEnd && cutIdx > 0) {
      cutIdx -= 1;
    }
  }

  const newBefore = before.slice(0, cutIdx);
  return joinCleanlyAtCursor(newBefore, after);
}

function joinCleanlyAtCursor(before: string, after: string): CursorDeleteResult {
  // If nothing remains after the cursor (end-of-text deletion), trim trailing spaces/punctuation cleanly
  if (!after) {
    const clean = before.replace(/[\s,;:—–-]+$/, '');
    return { text: clean, cursor: clean.length, changed: true };
  }

  // Middle-of-text deletion: preserve a single clean space between left and right if both sides have words
  const leftTrimmed = before.replace(/[ \t]+$/, '');
  const rightTrimmed = after.replace(/^[ \t]+/, '');

  if (!leftTrimmed) {
    return { text: rightTrimmed, cursor: 0, changed: true };
  }
  if (!rightTrimmed) {
    return { text: leftTrimmed, cursor: leftTrimmed.length, changed: true };
  }

  // Keep space after leftTrimmed so cursor sits right where the replacement word belongs
  const startsWithPunct = /^[,.;:!?)]/.test(rightTrimmed);
  if (startsWithPunct) {
    return {
      text: `${leftTrimmed}${rightTrimmed}`,
      cursor: leftTrimmed.length,
      changed: true,
    };
  }

  return {
    text: `${leftTrimmed} ${rightTrimmed}`,
    cursor: leftTrimmed.length + 1,
    changed: true,
  };
}

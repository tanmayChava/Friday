/**
 * Detects if the given text ends inside an unclosed markdown code fence (``` or ~~~).
 * If inside, returns `{ marker, lang }` for the active code fence; otherwise null.
 */
interface OpenFenceInfo {
  marker: string;
  lang: string;
}

function getOpenCodeFenceInfo(text: string): OpenFenceInfo | null {
  const fenceRegex = /^[ \t]*(`{3,}|~{3,})([a-zA-Z0-9_+-]*)[ \t]*$/gm;
  let match: RegExpExecArray | null;
  let active: OpenFenceInfo | null = null;

  while ((match = fenceRegex.exec(text)) !== null) {
    const marker = match[1];
    const lang = match[2] || "";
    if (!active) {
      active = { marker, lang };
    } else if (marker[0] === active.marker[0] && marker.length >= active.marker.length && lang === "") {
      active = null;
    }
  }

  return active;
}

export function getOpenCodeFence(text: string): string | null {
  const info = getOpenCodeFenceInfo(text);
  return info ? info.lang : null;
}

const DEFAULT_FENCE_CLOSE = "\n```";

interface SplitPoint {
  cutIndex: number;
  skipCount: number;
  boundaryType: "paragraph" | "line" | "space" | "hard";
}

function findSplitPoint(candidate: string, allowNewlineSplits = true): SplitPoint {
  if (allowNewlineSplits) {
    const lastDoubleNewline = candidate.lastIndexOf("\n\n");
    if (lastDoubleNewline > 0) {
      return { cutIndex: lastDoubleNewline, skipCount: 2, boundaryType: "paragraph" };
    }
    const lastNewline = candidate.lastIndexOf("\n");
    if (lastNewline > 0) {
      return { cutIndex: lastNewline, skipCount: 1, boundaryType: "line" };
    }
  }
  const lastSpace = candidate.lastIndexOf(" ");
  if (lastSpace > 0) {
    return { cutIndex: lastSpace, skipCount: 1, boundaryType: "space" };
  }
  return { cutIndex: candidate.length, skipCount: 0, boundaryType: "hard" };
}

function applySplit(
  remaining: string,
  limit: number,
  allowNewlineSplits = true
): { chunk: string; nextRemaining: string } {
  const split = findSplitPoint(remaining.slice(0, limit), allowNewlineSplits);
  const chunk = remaining.slice(0, split.cutIndex);
  let nextRemaining = remaining.slice(split.cutIndex + split.skipCount);
  // Preserve leading indentation inside open code blocks
  if (
    (split.boundaryType === "paragraph" || split.boundaryType === "line") &&
    getOpenCodeFenceInfo(chunk) === null
  ) {
    nextRemaining = nextRemaining.trimStart();
  }
  return { chunk, nextRemaining };
}

/**
 * Splits a long text message into chunks of up to `maxLength` characters,
 * preferring boundaries in order:
 * 1. Double newlines (paragraphs)
 * 2. Single newlines (lines)
 * 3. Spaces (words)
 * 4. Hard character limit (fallback)
 *
 * Ensures that if a chunk boundary falls inside a markdown code block,
 * the code block is cleanly closed at the end of the chunk and reopened
 * at the beginning of the next chunk without exceeding `maxLength`, while
 * preserving code indentation.
 */
export function chunkMessage(text: string, maxLength = 4000): string[] {
  if (!text || text.length === 0) {
    return [];
  }
  if (text.length <= maxLength) {
    return [text];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }

    let { chunk, nextRemaining } = applySplit(remaining, maxLength);

    // Check if chunk ends inside an open code fence
    let openFence = getOpenCodeFenceInfo(chunk);
    if (openFence !== null) {
      let fenceClose = `\n${openFence.marker}`;
      if (maxLength > fenceClose.length) {
        const fenceBudget = maxLength - fenceClose.length;
        // Reserve space for the closing fence so the final chunk never exceeds maxLength
        if (chunk.length > fenceBudget) {
          ({ chunk, nextRemaining } = applySplit(remaining, fenceBudget));
          openFence = getOpenCodeFenceInfo(chunk);
          fenceClose = openFence ? `\n${openFence.marker}` : DEFAULT_FENCE_CLOSE;
        }

        if (openFence !== null) {
          let reopenPrefix = `${openFence.marker}${openFence.lang}\n`;
          // Avoid splitting right after the opening fence line with zero content consumed
          if (reopenPrefix.length + nextRemaining.length >= remaining.length) {
            ({ chunk, nextRemaining } = applySplit(remaining, Math.max(1, maxLength - fenceClose.length), false));
            openFence = getOpenCodeFenceInfo(chunk);
            fenceClose = openFence ? `\n${openFence.marker}` : DEFAULT_FENCE_CLOSE;
            reopenPrefix = openFence ? `${openFence.marker}${openFence.lang}\n` : "";
          }

          if (openFence !== null && chunk.length + fenceClose.length <= maxLength) {
            chunk = chunk + fenceClose;
            if (reopenPrefix.length + nextRemaining.length < remaining.length) {
              nextRemaining = reopenPrefix + nextRemaining;
            }
          }
        }
      }
    }

    chunks.push(chunk);
    remaining = nextRemaining;
  }

  return chunks;
}

/** Longest line a splitter hands on; the rest of a longer line is dropped. */
export const MAX_LINE_LENGTH = 64 * 1024;

/** Appended to a line that was cut at the maximum length. */
export const TRUNCATED_MARK = ' [truncated]';

/**
 * Splits the output of a child process into lines. A line can arrive in several chunks, and
 * "\r\n" can be split between two of them. Blank lines are skipped.
 *
 * A line longer than maxLength is handed on cut to that length, marked with TRUNCATED_MARK, and
 * the rest of it up to the next line break is dropped, so a process that writes without line
 * breaks cannot grow the buffer without limit.
 *
 * @param onLine Receives every complete, non-blank line
 * @param maxLength Longest line handed on
 * @returns push() for each chunk, flush() once the output has ended, for a last line without
 *     line break
 */
export const createLineSplitter = (
    onLine: (line: string) => void,
    maxLength = MAX_LINE_LENGTH,
): { push: (chunk: string) => void; flush: () => void } => {
    let pending = '';
    // The start of the current line was already handed on cut, the rest is dropped.
    let dropping = false;
    const emit = (line: string): void => {
        if (line.trim() !== '') {
            onLine(line.length > maxLength ? `${line.slice(0, maxLength)}${TRUNCATED_MARK}` : line);
        }
    };
    return {
        push: chunk => {
            const lines = (pending + chunk).split(/\r?\n/);
            pending = lines.pop() ?? '';
            for (const line of lines) {
                if (dropping) {
                    dropping = false;
                } else {
                    emit(line);
                }
            }
            // One more character than the limit, so a "\r" of a line of exactly maxLength waits for its "\n".
            if (pending.length > maxLength + 1) {
                if (!dropping) {
                    emit(pending);
                }
                pending = '';
                dropping = true;
            }
        },
        flush: () => {
            const line = pending.replace(/\r$/, '');
            pending = '';
            if (!dropping) {
                emit(line);
            }
            dropping = false;
        },
    };
};

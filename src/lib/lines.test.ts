import { expect } from 'chai';

import { createLineSplitter, TRUNCATED_MARK } from './lines';

const split = (chunks: string[], maxLength?: number, flush = true): string[] => {
    const lines: string[] = [];
    const splitter = createLineSplitter(line => lines.push(line), maxLength);
    for (const chunk of chunks) {
        splitter.push(chunk);
    }
    if (flush) {
        splitter.flush();
    }
    return lines;
};

describe('lines => createLineSplitter', () => {
    it('should hand on complete lines and skip blank ones', () => {
        expect(split(['first\n\n  \nsecond\n'])).to.deep.equal(['first', 'second']);
    });

    it('should ignore an empty chunk', () => {
        expect(split(['', 'one\n', ''])).to.deep.equal(['one']);
    });

    it('should keep a chunk without line break until the line is complete', () => {
        expect(split(['par'], undefined, false)).to.deep.equal([]);
        expect(split(['par', 'tial\n'])).to.deep.equal(['partial']);
    });

    it('should split on \\r\\n, also when it arrives in two chunks', () => {
        expect(split(['a\r\nb\r', '\nc\r\n'])).to.deep.equal(['a', 'b', 'c']);
    });

    it('should hand on the last line without line break on flush, once', () => {
        const lines: string[] = [];
        const splitter = createLineSplitter(line => lines.push(line));
        splitter.push('panic: runtime error\r');
        splitter.flush();
        splitter.flush();
        expect(lines).to.deep.equal(['panic: runtime error']);
    });

    it('should hand on nothing on flush without pending output', () => {
        expect(split([])).to.deep.equal([]);
        expect(split(['done\n'])).to.deep.equal(['done']);
    });

    it('should hand on a line of exactly the maximum length unchanged', () => {
        expect(split(['abcd\n'], 4)).to.deep.equal(['abcd']);
        expect(split(['ab', 'cd', '\r', '\n'], 4)).to.deep.equal(['abcd']);
    });

    it('should cut a line one character over the maximum length', () => {
        expect(split(['abcde\n'], 4)).to.deep.equal([`abcd${TRUNCATED_MARK}`]);
    });

    it('should cut an endless line once and drop its rest up to the next line break', () => {
        expect(split(['abc', 'def', 'ghi', 'jkl\nnext\n'], 4)).to.deep.equal([`abcd${TRUNCATED_MARK}`, 'next']);
    });

    it('should drop the rest of a cut line that is still pending on flush', () => {
        expect(split(['abcdefgh', 'ij'], 4)).to.deep.equal([`abcd${TRUNCATED_MARK}`]);
    });

    it('should hand on a line without line break only once, however many chunks it spans', () => {
        const lines: string[] = [];
        const splitter = createLineSplitter(line => lines.push(line), 4);
        for (let i = 0; i < 1000; i++) {
            splitter.push('xxxxxxxx');
        }
        splitter.push('\nnext\n');
        expect(lines).to.deep.equal([`xxxx${TRUNCATED_MARK}`, 'next']);
    });
});

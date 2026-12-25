/** What the tests multiply a limit on reading time by: 5 for an x64 Node on a Mac, else 1. CI's Intel Mac was at times
 * 7 or more times slower than the Linux machine that most limits were set on. */
export const SLOW = process.platform === "darwin" && process.arch === "x64" ? 5 : 1;

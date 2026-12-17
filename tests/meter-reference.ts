/** Test-authored template controls, independent of Shutter's message converter.
 * controlsEnd lets a fixture distinguish a literal spelling in its source text.
 */
export function referenceInput(text: string, controlsEnd = text.length) {
  const matches = [...text.matchAll(/<｜(?:begin▁of▁sentence|end▁of▁sentence|System|User|Assistant|image|latest_reminder)｜>|<\/?think>|｜DSML｜/gu)]
  return { text, special_ranges: matches.filter(match => match.index < controlsEnd).map(match => ({
    start: Buffer.byteLength(text.slice(0, match.index)),
    end: Buffer.byteLength(text.slice(0, match.index + match[0].length)),
  })) }
}

//! Literal summary source windows. No conversation template or special tokens.
use super::{MeterError, PromptTokenizer, TokenizerEncoder};
use std::ops::Range;

const TARGET: usize = 384;
const MIN: usize = 256;
const MAX: usize = 512;
const EDGE: usize = 8;

/// Prefer paragraphs, lines, sentence ends, then spaces near the middle of
/// the eligible interval. Overlapping byte ranges cannot split a code point.
fn cut(text: &str, ranges: &[Range<usize>], start: usize) -> Result<usize, MeterError> {
    let remaining = ranges.len() - start;
    let hi = MAX.min(remaining - MIN);
    let mid = TARGET.min((MIN + hi) / 2);
    let from = if start == 0 { 0 } else { ranges[start - 1].end };
    let safe = |&n: &usize| {
        let end = ranges[start + n - 1].end;
        end <= ranges[start + n].start && text.is_char_boundary(end)
    };
    (MIN..=hi)
        .filter(safe)
        .min_by_key(|&n| {
            // Both sides of the cut share the absolute UTF-8 boundary checked above.
            let end = ranges[start + n - 1].end;
            let prefix = &text[from..end];
            let rank = if prefix.ends_with("\n\n") || prefix.ends_with("\r\n\r\n") {
                0
            } else if prefix.ends_with('\n') {
                1
            } else if prefix
                .trim_end()
                .ends_with(['.', '!', '?', '。', '！', '？', ';', '；'])
            {
                2
            } else if prefix.ends_with(char::is_whitespace)
                || text[end..].starts_with(char::is_whitespace)
            {
                3
            } else {
                4
            };
            (rank, n.abs_diff(mid))
        })
        .or_else(|| (1..MIN).rev().find(safe))
        .ok_or_else(|| "No valid Unicode source boundary".into())
}

/// Cutting an encoded token sequence can change its boundary merges. Recheck
/// the literal excerpt on its own and shrink only at Unicode boundaries.
fn edge<'a>(
    s: &'a str,
    tokenizer: &PromptTokenizer,
    ranges: &[Range<usize>],
    tail: bool,
) -> Result<&'a str, MeterError> {
    let mut offset = if tail {
        ranges[ranges.len() - EDGE].start
    } else {
        ranges[EDGE - 1].end
    };
    loop {
        if s.is_char_boundary(offset) {
            let window = if tail { &s[offset..] } else { &s[..offset] };
            if tokenizer.encode_ids(window, &[])?.len() <= EDGE {
                return Ok(window);
            }
        }
        if tail {
            offset += 1
        } else {
            offset -= 1
        }
    }
}

/// Return UTF-16 lengths for the JS caller and literal excerpts of each piece.
/// The full partition is transient and belongs to this one immutable source.
pub(super) fn read(
    input: &serde_json::Value,
    tokenizer: &PromptTokenizer,
) -> Result<String, MeterError> {
    super::content::fields(input, &["op", "text", "split"])?;
    let text = input["text"].as_str().ok_or("source requires text")?;
    let split = input["split"].as_bool().ok_or("source requires split")?;
    let ranges = tokenizer.encode_with_offsets(text, &[])?.byte_ranges;
    let mut start = 0;
    let mut byte = 0;
    let mut units = Vec::new();
    loop {
        let next = if split && ranges.len() - start > MAX {
            start + cut(text, &ranges, start)?
        } else {
            ranges.len()
        };
        let end = if next == ranges.len() {
            text.len()
        } else {
            ranges[next - 1].end
        };
        let piece = &text[byte..end];
        // Match JavaScript String.trim at the JSONL boundary, including BOM but not NEL.
        let body =
            piece.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'));
        let spans = tokenizer.encode_with_offsets(body, &[])?.byte_ranges;
        let windows = if spans.len() <= EDGE * 2 {
            vec![body]
        } else {
            vec![
                edge(body, tokenizer, &spans, false)?,
                edge(body, tokenizer, &spans, true)?,
            ]
        };
        units.push((piece.encode_utf16().count(), windows));
        if next == ranges.len() {
            break;
        }
        start = next;
        byte = end;
    }
    Ok(serde_json::json!({"units": units}).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stronger_separators_win_even_farther_from_the_target() {
        // Assign one token per character so the expected cuts are known
        // independently of the tokenizer. Byte widths change across cuts.
        let header = "前文🙂".repeat(139);
        let start = header.chars().count();
        let mut body = vec!['x'; 800];
        body[384] = '字';
        for (mark, at, expected) in [
            ("\u{3000}", 390, 390),
            ("。", 410, 411),
            ("\n", 430, 431),
            ("\n\n", 450, 452),
        ] {
            for (offset, ch) in mark.chars().enumerate() {
                body[at + offset] = ch;
            }
            let text = format!("{header}{}", body.iter().collect::<String>());
            let ranges: Vec<_> = text
                .char_indices()
                .map(|(i, c)| i..i + c.len_utf8())
                .collect();
            assert_eq!(cut(&text, &ranges, start).unwrap(), expected, "{mark:?}");
        }
    }

    #[test]
    fn later_cut_uses_the_whitespace_in_its_own_unit() {
        // One byte per token. The first unit has a space exactly at the target,
        // but the second must prefer the boundary just before its own space.
        let start = TARGET + 1;
        let mut bytes = vec![b'x'; start + MAX + MIN];
        bytes[TARGET] = b' ';
        bytes[start + 400] = b' ';
        let text = String::from_utf8(bytes).unwrap();
        let ranges: Vec<_> = (0..text.len()).map(|i| i..i + 1).collect();
        assert_eq!(cut(&text, &ranges, start).unwrap(), 400);
    }
}

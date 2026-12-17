use std::collections::hash_map::Entry;
use std::collections::{HashMap, HashSet, VecDeque};
use std::ops::Range;
use std::rc::Rc;

use deepseek_recipe_encoding::{
    dsv41::DeepseekV41Encoding, PromptTokenEncoding, PromptTokenizer, RenderedMessagePart,
    TracedRenderedPrompt,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::content::{self, ImageOrigin, MessageOrigins};
use crate::MeterError;

/// The actual tokenizer boundary used by both complete counts and inspection.
/// It preserves the library's result verbatim; implementations do not select a
/// metric or supply precomputed business facts. Generic dispatch adds no second
/// encoding path, and tests can count real forwarded encodings at this boundary.
pub(crate) trait FullPromptEncoder {
    fn encode_with_offsets(
        &self,
        text: &str,
        special_ranges: &[Range<usize>],
    ) -> Result<PromptTokenEncoding, String>;
}

impl FullPromptEncoder for PromptTokenizer {
    fn encode_with_offsets(
        &self,
        text: &str,
        special_ranges: &[Range<usize>],
    ) -> Result<PromptTokenEncoding, String> {
        PromptTokenizer::encode_with_offsets(self, text, special_ranges)
    }
}

/// One transient batch, never an input-measurement activity or a durable cache.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Inspection {
    op: String,
    inputs: Vec<FixedInput>,
    comparisons: Vec<Comparison>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FixedInput {
    id: String,
    context: Value,
    /// Parallel to context.input, referencing original DSH array positions;
    /// filtered messages keep holes, duplicate objects keep distinct positions.
    message_indices: Vec<usize>,
    message_count: usize,
    blocks: Vec<Block>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Block {
    id: String,
    message_indices: Vec<usize>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Comparison {
    id: String,
    left: String,
    right: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct InspectionResult {
    inputs: Vec<InputResult>,
    comparisons: Vec<ComparisonResult>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InputResult {
    id: String,
    input_hash: String,
    input_tokens: usize,
    blocks: Vec<BlockResult>,
}

#[derive(Serialize)]
struct TokenRange {
    start: usize,
    end: usize,
}

#[derive(Serialize)]
struct BlockResult {
    id: String,
    ranges: Vec<TokenRange>,
    start: Option<usize>,
    end: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ComparisonResult {
    id: String,
    shared_prefix_tokens: usize,
    left_is_prefix: bool,
    right_is_prefix: bool,
    first_difference_tokens: usize,
}

#[derive(Clone, PartialEq, Eq)]
enum Atom {
    Text(u32),
    Image(String),
}

/// Images are compressed runs of (identity, within-image ordinal), so all
/// geometry uses the same visual axis without allocating one object per slot.
struct TokenRun {
    atom: Atom,
    bytes: Range<usize>,
    start: usize,
    length: usize,
}

struct EncodedInput {
    runs: Vec<TokenRun>,
    tokens: usize,
}

#[derive(Debug)]
struct SourceSpan {
    message_index: usize,
    bytes: Range<usize>,
}

fn identity(value: &str) -> Result<(), MeterError> {
    if value.is_empty() {
        Err("inspection identities must not be empty".into())
    } else {
        Ok(())
    }
}

fn safe(value: usize) -> Result<(), MeterError> {
    if value > 9_007_199_254_740_991 {
        Err("inspection position exceeds a JavaScript safe integer".into())
    } else {
        Ok(())
    }
}

/// The hash intentionally omits original message segmentation and block
/// selectors: identical rendered model inputs share billing identity, while
/// every FixedInput still computes its OWN provenance and block geometry.
fn canonical_input(
    traced: &TracedRenderedPrompt,
    images: &[&ImageOrigin],
) -> Result<Vec<u8>, MeterError> {
    Ok(serde_json::to_vec(&serde_json::json!([
        "deepseek-v41:93b0fd229cc9ffa6b1a8c63d42b0bf741bbec170:ideal-prefix-v1:visual-slots-v1",
        traced.rendered.prompt,
        traced
            .rendered
            .special_ranges
            .iter()
            .map(|r| (r.start, r.end))
            .collect::<Vec<_>>(),
        images
            .iter()
            .map(|image| (&image.identity, image.width, image.height, image.tokens))
            .collect::<Vec<_>>()
    ]))?)
}

/// This native process retains at most two complete encodings, bounded by the
/// two retained inputs' lengths, never by session history. It contains NO
/// provenance or business identities. A batch separately holds its own inputs
/// until all requested comparisons finish; eviction cannot retokenize a
/// duplicate within that same batch. Process exit drops all transient values.
#[derive(Default)]
pub(crate) struct EncodingCache {
    recent: VecDeque<(String, Vec<u8>, Rc<EncodedInput>)>,
}

impl EncodingCache {
    /// Mutates only transient memoization. Canonical equality proves pure reuse;
    /// the real computation must succeed before insertion, not a business fact.
    fn encoded(
        &mut self,
        hash: &str,
        canonical: Vec<u8>,
        compute: impl FnOnce() -> Result<EncodedInput, MeterError>,
    ) -> Result<Rc<EncodedInput>, MeterError> {
        if let Some(index) = self.recent.iter().position(|entry| entry.0 == hash) {
            let entry = self.recent.remove(index).expect("found cache entry");
            if entry.1 != canonical {
                return Err("canonical input hash collision".into());
            }
            let result = Rc::clone(&entry.2);
            self.recent.push_back(entry);
            return Ok(result);
        }
        let result = Rc::new(compute()?);
        self.recent
            .push_back((hash.to_owned(), canonical, Rc::clone(&result)));
        if self.recent.len() > 2 {
            self.recent.pop_front();
        }
        Ok(result)
    }
}

fn images_for<'a>(
    traced: &TracedRenderedPrompt,
    origins: &'a [MessageOrigins],
) -> Result<Vec<&'a ImageOrigin>, MeterError> {
    let images: Vec<_> = traced
        .image_spans
        .iter()
        .map(|span| {
            origins
                .get(span.message_index)
                .and_then(|origin| origin.images.get(span.image_ordinal))
                .ok_or("image lost its immutable source identity")
        })
        .collect::<Result<_, _>>()?;
    if images.len()
        != origins
            .iter()
            .map(|origin| origin.images.len())
            .sum::<usize>()
    {
        return Err("structured image count differs from provenance".into());
    }
    let mut geometries = HashMap::new();
    for image in &images {
        if geometries
            .insert(&image.identity, (image.width, image.height))
            .is_some_and(|old| old != (image.width, image.height))
        {
            return Err("one immutable image identity has conflicting geometry".into());
        }
    }
    Ok(images)
}

/// A complete count shares the same canonical rendering/encoding with inspect,
/// but never fabricates source positions or a measurement/call completion.
pub(crate) fn count_request(
    input: &Value,
    encoding: &DeepseekV41Encoding,
    tokenizer: &impl FullPromptEncoder,
    cache: &mut EncodingCache,
) -> Result<usize, MeterError> {
    count_complete(
        input,
        encoding,
        tokenizer,
        cache,
        content::ConversationScope::Context,
    )
}

/// Independent full-prefix reading. Empty messages still render the real BOS, tools and generation
/// tail; this is not a cache coordinate, an actual empty request, or stripped content-only counting.
pub(crate) fn count_prefix(
    input: &Value,
    encoding: &DeepseekV41Encoding,
    tokenizer: &impl FullPromptEncoder,
    cache: &mut EncodingCache,
) -> Result<usize, MeterError> {
    count_complete(
        input,
        encoding,
        tokenizer,
        cache,
        content::ConversationScope::Prefix,
    )
}

fn count_complete(
    input: &Value,
    encoding: &DeepseekV41Encoding,
    tokenizer: &impl FullPromptEncoder,
    cache: &mut EncodingCache,
    scope: content::ConversationScope,
) -> Result<usize, MeterError> {
    if input
        .get("scope")
        .is_some_and(|scope| scope.as_str() != Some("context"))
    {
        return Err("scope must be context or content".into());
    }
    let (conversation, origins) = content::conversation(input, scope, None)?;
    let traced = encoding.render_conversation_with_origins(&conversation);
    let images = images_for(&traced, &origins)?;
    let canonical = canonical_input(&traced, &images)?;
    let hash = blake3::hash(&canonical).to_hex().to_string();
    Ok(cache
        .encoded(&hash, canonical, || encode(&traced, &images, tokenizer))?
        .tokens)
}

/// Only identical canonical rendered input shares this pure encoding; source
/// spans are deliberately absent from the cached value and recomputed per view.
fn encode(
    traced: &TracedRenderedPrompt,
    images: &[&ImageOrigin],
    tokenizer: &impl FullPromptEncoder,
) -> Result<EncodedInput, MeterError> {
    let encoded =
        tokenizer.encode_with_offsets(&traced.rendered.prompt, &traced.rendered.special_ranges)?;
    if encoded.ids.len() != encoded.byte_ranges.len() {
        return Err("full token IDs and byte coverage differ".into());
    }
    let mut runs = Vec::with_capacity(encoded.ids.len());
    let mut image_index = 0;
    let mut start = 0usize;
    let mut previous_byte_start = 0;
    for (id, bytes) in encoded.ids.into_iter().zip(encoded.byte_ranges) {
        if bytes.start < previous_byte_start
            || bytes.end < bytes.start
            || bytes.end > traced.rendered.prompt.len()
        {
            return Err("tokenizer returned invalid or unordered byte coverage".into());
        }
        previous_byte_start = bytes.start;
        let (atom, length) = if traced
            .image_spans
            .get(image_index)
            .is_some_and(|image| image.byte_range == bytes)
        {
            let image = images[image_index];
            image_index += 1;
            (Atom::Image(image.identity.clone()), image.tokens)
        } else {
            (Atom::Text(id), 1)
        };
        runs.push(TokenRun {
            atom,
            bytes,
            start,
            length,
        });
        start = start
            .checked_add(length)
            .ok_or("expanded token length overflow")?;
        safe(start)?;
    }
    if image_index != images.len() {
        return Err("encoded image slots disagree with rendering".into());
    }
    Ok(EncodedInput {
        runs,
        tokens: start,
    })
}

/// Native field ranges refer to already-converted recipe fields. Their
/// intersection maps copied bytes exactly; transformed tool calls are assigned
/// at generation by their real call's original source, never text search.
fn source_spans(
    traced: &TracedRenderedPrompt,
    origins: &[MessageOrigins],
) -> Result<Vec<SourceSpan>, MeterError> {
    let mut result = Vec::new();
    for span in &traced.message_spans {
        let origin = origins
            .get(span.message_index)
            .ok_or("renderer lost converted message provenance")?;
        match span.part {
            RenderedMessagePart::Template => {
                if let Some(message_index) = origin.template_owner {
                    result.push(SourceSpan {
                        message_index,
                        bytes: span.byte_range.clone(),
                    });
                }
            }
            RenderedMessagePart::ToolCall(index) => {
                let &message_index = origin
                    .calls
                    .get(index)
                    .ok_or("renderer tool call lost its original identity")?;
                result.push(SourceSpan {
                    message_index,
                    bytes: span.byte_range.clone(),
                });
            }
            RenderedMessagePart::Content | RenderedMessagePart::Reasoning => {
                let source = span
                    .source_byte_range
                    .as_ref()
                    .ok_or("copied renderer field has no source range")?;
                if source.end - source.start != span.byte_range.end - span.byte_range.start {
                    return Err("renderer field is not an isometric copy".into());
                }
                let pieces = if span.part == RenderedMessagePart::Content {
                    &origin.content
                } else {
                    &origin.reasoning
                };
                let mut covered = source.start;
                for piece in pieces {
                    let a = source.start.max(piece.byte_range.start);
                    let b = source.end.min(piece.byte_range.end);
                    if a < b {
                        if a != covered {
                            return Err(
                                "copied recipe field has missing or overlapping native provenance"
                                    .into(),
                            );
                        }
                        covered = b;
                        result.push(SourceSpan {
                            message_index: piece.message_index,
                            bytes: span.byte_range.start + a - source.start
                                ..span.byte_range.start + b - source.start,
                        });
                    }
                }
                if origin.template_owner.is_some() && covered != source.end {
                    return Err("copied recipe field lost native provenance".into());
                }
            }
        }
    }
    let mut end = 0;
    for source in &result {
        if source.bytes.start < end || source.bytes.end > traced.rendered.prompt.len() {
            return Err("converted sources overlap or escape the full prompt".into());
        }
        end = source.bytes.end;
    }
    Ok(result)
}

/// Coverage is not occupancy: one cross-boundary BPE token can belong to both
/// adjacent blocks' covers. Cost is runs+source spans+actual intersections;
/// it does not scan the full token stream once per requested block.
fn blocks(
    input: &FixedInput,
    sources: &[SourceSpan],
    encoded: &EncodedInput,
) -> Result<Vec<BlockResult>, MeterError> {
    let mut ids = HashSet::new();
    let mut membership = HashMap::new();
    let mut result = Vec::with_capacity(input.blocks.len());
    for (index, block) in input.blocks.iter().enumerate() {
        identity(&block.id)?;
        if !ids.insert(&block.id) {
            return Err("repeated block identity".into());
        }
        for &message_index in &block.message_indices {
            if message_index >= input.message_count
                || membership.insert(message_index, index).is_some()
            {
                return Err("block message members are invalid or repeated".into());
            }
        }
        result.push(BlockResult {
            id: block.id.clone(),
            ranges: vec![],
            start: None,
            end: None,
        });
    }
    let mut first = 0;
    for source in sources {
        if source.message_index >= input.message_count {
            return Err("source exceeds original message positions".into());
        }
        let Some(&block) = membership.get(&source.message_index) else {
            continue;
        };
        while first < encoded.runs.len() && encoded.runs[first].bytes.end <= source.bytes.start {
            first += 1;
        }
        for token in &encoded.runs[first..] {
            if token.bytes.start >= source.bytes.end {
                break;
            }
            if token.bytes.end <= source.bytes.start {
                continue;
            }
            let ranges = &mut result[block].ranges;
            let end = token.start + token.length;
            if let Some(last) = ranges.last_mut().filter(|range| token.start <= range.end) {
                last.end = last.end.max(end);
            } else {
                ranges.push(TokenRange {
                    start: token.start,
                    end,
                });
            }
        }
    }
    for block in &mut result {
        block.start = block.ranges.first().map(|r| r.start);
        block.end = block.ranges.last().map(|r| r.end);
    }
    Ok(result)
}

fn prefix(left: &EncodedInput, right: &EncodedInput) -> usize {
    let (mut a, mut b, mut a_offset, mut b_offset, mut shared) = (0, 0, 0, 0, 0);
    while let (Some(x), Some(y)) = (left.runs.get(a), right.runs.get(b)) {
        if x.atom != y.atom || a_offset != b_offset {
            break;
        }
        let length = (x.length - a_offset).min(y.length - b_offset);
        shared += length;
        a_offset += length;
        b_offset += length;
        if a_offset == x.length {
            a += 1;
            a_offset = 0;
        }
        if b_offset == y.length {
            b += 1;
            b_offset = 0;
        }
    }
    shared
}

/// One all-or-error pure batch. Source/provenance and batch dedup caches die at
/// return; EncodingCache separately retains at most two recent pure encodings
/// for this native process. The active JSONL slot owns the operation, and no
/// business fact or external IO is changed.
pub(crate) fn inspect(
    value: Value,
    encoding: &DeepseekV41Encoding,
    tokenizer: &impl FullPromptEncoder,
    encoding_cache: &mut EncodingCache,
) -> Result<InspectionResult, MeterError> {
    // Closed context/prefix input union. Normalize only the explicit field name before the
    // existing strict wire decoder; neither null nor both fields is a missing/empty fallback.
    let mut value = value;
    let wire_inputs = value
        .get_mut("inputs")
        .and_then(Value::as_array_mut)
        .ok_or("inspection inputs must be an array")?;
    let mut scopes = Vec::with_capacity(wire_inputs.len());
    for input in wire_inputs {
        let fields = input
            .as_object_mut()
            .ok_or("inspection input must be an object")?;
        let prefix = fields.remove("prefix");
        let scope = match (prefix, fields.contains_key("context")) {
            (Some(prefix), false) => {
                fields.insert("context".into(), prefix);
                content::ConversationScope::Prefix
            }
            (None, true) => content::ConversationScope::Context,
            _ => return Err("inspection input requires exactly one context or prefix".into()),
        };
        scopes.push(scope);
    }
    let request: Inspection = serde_json::from_value(value)?;
    if request.op != "inspect" || request.inputs.is_empty() {
        return Err("inspection needs op=inspect and nonempty inputs".into());
    }
    let mut input_names = HashSet::new();
    for input in &request.inputs {
        identity(&input.id)?;
        safe(input.message_count)?;
        if !input_names.insert(&input.id) {
            return Err("repeated input identity".into());
        }
        if input
            .message_indices
            .iter()
            .any(|&index| index >= input.message_count)
        {
            return Err("input message source is out of range".into());
        }
    }
    let mut names = HashSet::new();
    for comparison in &request.comparisons {
        identity(&comparison.id)?;
        if !names.insert(&comparison.id)
            || !input_names.contains(&comparison.left)
            || !input_names.contains(&comparison.right)
        {
            return Err("invalid or repeated comparison identity".into());
        }
    }
    let mut cache = HashMap::<String, (Vec<u8>, Rc<EncodedInput>)>::new();
    let mut source_cache = HashMap::<Vec<u8>, (String, Vec<SourceSpan>, Rc<EncodedInput>)>::new();
    let mut rendered = HashMap::new();
    let mut image_geometries = HashMap::new();
    let mut inputs = Vec::new();
    for (input, scope) in request.inputs.into_iter().zip(scopes) {
        if input.context.get("scope").is_some()
            || !input.context.get("input").is_some_and(Value::is_array)
        {
            return Err("inspection requires complete context item arrays".into());
        }
        // This exact source key includes original segmentation/mapping. Block
        // selectors and input names are consumers, not source identity. Only an
        // equal source key can reuse rendering/provenance; equal billing hashes
        // below reuse token encoding while still computing their own sources.
        let source_key = serde_json::to_vec(&(
            scope == content::ConversationScope::Prefix,
            &input.context,
            &input.message_indices,
            input.message_count,
        ))?;
        let prepared = match source_cache.entry(source_key) {
            Entry::Occupied(entry) => entry.into_mut(),
            Entry::Vacant(entry) => {
                let (conversation, origins) =
                    content::conversation(&input.context, scope, Some(&input.message_indices))?;
                let traced = encoding.render_conversation_with_origins(&conversation);
                let images = images_for(&traced, &origins)?;
                for image in &images {
                    let dimensions = (image.width, image.height);
                    if image_geometries
                        .insert(image.identity.clone(), dimensions)
                        .is_some_and(|prior| prior != dimensions)
                    {
                        return Err("one immutable image identity has conflicting geometry".into());
                    }
                }
                let canonical = canonical_input(&traced, &images)?;
                let hash = blake3::hash(&canonical).to_hex().to_string();
                let encoded = if let Some((old, encoded)) = cache.get(&hash) {
                    if old != &canonical {
                        return Err("canonical input hash collision".into());
                    }
                    Rc::clone(encoded)
                } else {
                    let value = encoding_cache.encoded(&hash, canonical.clone(), || {
                        encode(&traced, &images, tokenizer)
                    })?;
                    cache.insert(hash.clone(), (canonical, Rc::clone(&value)));
                    value
                };
                let sources = source_spans(&traced, &origins)?;
                entry.insert((hash, sources, encoded))
            }
        };
        let block_ranges = blocks(&input, &prepared.1, &prepared.2)?;
        inputs.push(InputResult {
            id: input.id.clone(),
            input_hash: prepared.0.clone(),
            input_tokens: prepared.2.tokens,
            blocks: block_ranges,
        });
        rendered.insert(input.id, Rc::clone(&prepared.2));
    }
    let comparisons = request
        .comparisons
        .into_iter()
        .map(|comparison| {
            let left = &rendered[&comparison.left];
            let right = &rendered[&comparison.right];
            let shared = prefix(left, right);
            ComparisonResult {
                id: comparison.id,
                shared_prefix_tokens: shared,
                left_is_prefix: shared == left.tokens,
                right_is_prefix: shared == right.tokens,
                first_difference_tokens: shared,
            }
        })
        .collect();
    Ok(InspectionResult {
        inputs,
        comparisons,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    use tokenizers::Tokenizer;

    fn engine() -> (DeepseekV41Encoding, PromptTokenizer) {
        let tokenizer = PromptTokenizer::new(
            &Tokenizer::from_bytes(include_bytes!("../data/deepseek-v41-tokenizer.json")).unwrap(),
        );
        (DeepseekV41Encoding::new(), tokenizer)
    }

    fn input(id: &str, texts: &[&str], blocks: Value) -> Value {
        serde_json::json!({"id":id,"context":{"input":texts.iter().map(|text|serde_json::json!({"type":"message","role":"user","content":[{"type":"input_text","text":text}]})).collect::<Vec<_>>(),"tools":[]},"messageIndices":(0..texts.len()).collect::<Vec<_>>(),"messageCount":texts.len(),"blocks":blocks})
    }

    fn inspect_json(request: Value) -> Value {
        let (encoding, tokenizer) = engine();
        serde_json::to_value(
            inspect(
                request,
                &encoding,
                &tokenizer,
                &mut EncodingCache::default(),
            )
            .unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn empty_independent_prefix_matches_pinned_recipe_without_stripping_its_scaffold() {
        use deepseek_recipe_core::conversation::{Conversation, ReasoningEffort};
        use deepseek_recipe_core::tools::ToolDefinition;
        use std::sync::Arc;
        let raw =
            Tokenizer::from_bytes(include_bytes!("../data/deepseek-v41-tokenizer.json")).unwrap();
        let original = upstream_recipe_encoding::dsv41::DeepseekV41Encoding::new().with_tokenizer(
            Arc::new(upstream_recipe_encoding::PromptTokenizer::new(&raw)),
        );
        let (encoding, tokenizer) = engine();
        for with_tools in [false, true] {
            for effort in [None, Some("none"), Some("high"), Some("max")] {
                let mut input = serde_json::json!({"input":[],"tools":[]});
                let mut expected = Conversation::default();
                if with_tools {
                    input["tools"] = serde_json::json!([{"type":"function","name":"read","parameters":{"type":"object"}}]);
                    expected.tools = vec![ToolDefinition {
                        name: "read".into(),
                        description: None,
                        parameters: serde_json::json!({"type":"object"}),
                        strict: None,
                        defer_loading: false,
                    }];
                }
                if let Some(effort) = effort {
                    input["reasoning"] = serde_json::json!({"effort":effort});
                    expected.reasoning_effort = Some(match effort {
                        "none" => {
                            expected.thinking_mode = false;
                            ReasoningEffort::High
                        }
                        "high" => ReasoningEffort::High,
                        "max" => ReasoningEffort::Max,
                        _ => unreachable!(),
                    });
                }
                let oracle =
                    upstream_recipe_encoding::PromptEncoding::encode(&original, &expected).unwrap();
                assert!(!oracle.is_empty());
                assert_eq!(
                    count_prefix(&input, &encoding, &tokenizer, &mut EncodingCache::default())
                        .unwrap(),
                    oracle.len()
                );
                assert!(count_request(
                    &input,
                    &encoding,
                    &tokenizer,
                    &mut EncodingCache::default()
                )
                .is_err());
            }
        }
        assert_eq!(
            content::count_range(
                &serde_json::json!({"input":[],"scope":"content"}),
                &encoding,
                &tokenizer
            )
            .unwrap(),
            0
        );
        assert!(inspect(serde_json::json!({"op":"inspect","inputs":[input("empty", &[], serde_json::json!([]))],"comparisons":[]}),
            &encoding, &tokenizer, &mut EncodingCache::default()).is_err());
    }

    #[test]
    fn complete_prefix_inputs_compare_empty_plans_without_inventing_a_zero_position() {
        let (encoding, tokenizer) = engine();
        for tools in [false, true] {
            let mut complete = input("I", &["actual user input"], serde_json::json!([]));
            complete["context"]["reasoning"] = serde_json::json!({"effort":"high"});
            if tools {
                complete["context"]["tools"] = serde_json::json!([{"type":"function","name":"read","description":"Read","parameters":{"type":"object"}}]);
            }
            let mut empty = input("plan", &[], serde_json::json!([]));
            let mut context = complete["context"].clone();
            context["input"] = serde_json::json!([]);
            empty.as_object_mut().unwrap().remove("context");
            empty["prefix"] = context.clone();
            let got = inspect(
                serde_json::json!({"op":"inspect","inputs":[complete,empty.clone()],"comparisons":[{"id":"p","left":"I","right":"plan"}]}),
                &encoding, &tokenizer, &mut EncodingCache::default(),
            ).unwrap();
            assert_eq!(
                got.inputs[1].input_tokens,
                count_prefix(
                    &context,
                    &encoding,
                    &tokenizer,
                    &mut EncodingCache::default()
                )
                .unwrap()
            );
            let p = got.comparisons[0].first_difference_tokens;
            assert!(p > 0 && p < got.inputs[0].input_tokens.min(got.inputs[1].input_tokens));
            // The earlier empty prefix must not let a later illegal empty context reuse its sources.
            assert!(inspect(serde_json::json!({"op":"inspect","inputs":[empty,input("bad",&[],serde_json::json!([]))],"comparisons":[]}),
                &encoding, &tokenizer, &mut EncodingCache::default()).is_err());
        }
    }

    #[test]
    fn inspection_context_prefix_union_rejects_mixed_missing_and_invalid_sources() {
        let (encoding, tokenizer) = engine();
        let valid = input("I", &["q"], serde_json::json!([]));
        let mut mixed = valid.clone();
        mixed["prefix"] = valid["context"].clone();
        let mut mixed_null = mixed.clone();
        mixed_null["context"] = Value::Null;
        let mut missing = valid.clone();
        missing.as_object_mut().unwrap().remove("context");
        let mut null_prefix = missing.clone();
        null_prefix["prefix"] = Value::Null;
        let mut invalid_blocks = input(
            "empty",
            &[],
            serde_json::json!([{"id":"bad","messageIndices":[0]}]),
        );
        let context = invalid_blocks
            .as_object_mut()
            .unwrap()
            .remove("context")
            .unwrap();
        invalid_blocks["prefix"] = context;
        for bad in [mixed, mixed_null, missing, null_prefix, invalid_blocks] {
            assert!(inspect(
                serde_json::json!({"op":"inspect","inputs":[bad],"comparisons":[]}),
                &encoding,
                &tokenizer,
                &mut EncodingCache::default()
            )
            .is_err());
        }
    }

    #[test]
    fn identical_tokens_with_different_message_segmentation_keep_distinct_block_geometry() {
        let a = "你好😀<｜User｜>\n";
        let b = "é";
        let joined = format!("{a}\n\n{b}");
        let result = inspect_json(serde_json::json!({"op":"inspect","inputs":[
            input("split",&[a,b],serde_json::json!([{"id":"first","messageIndices":[0]},{"id":"second","messageIndices":[1]},{"id":"hidden","messageIndices":[]}])),
            input("whole",&[&joined],serde_json::json!([{"id":"all","messageIndices":[0]}])),
            input("same-split",&[a,b],serde_json::json!([{"id":"all","messageIndices":[0,1]}])),
        ],"comparisons":[{"id":"same","left":"split","right":"whole"}]}));
        let split = &result["inputs"][0];
        let whole = &result["inputs"][1];
        assert_eq!(split["inputHash"], whole["inputHash"]);
        assert_eq!(split["inputTokens"], whole["inputTokens"]);
        assert!(
            split["blocks"][0]["end"].as_u64().unwrap()
                > split["blocks"][1]["start"].as_u64().unwrap()
        );
        assert_eq!(
            split["blocks"][2],
            serde_json::json!({"id":"hidden","ranges":[],"start":null,"end":null})
        );
        assert_eq!(whole["blocks"][0]["start"], split["blocks"][0]["start"]);
        assert_eq!(whole["blocks"][0]["end"], split["blocks"][1]["end"]);
        assert_eq!(
            result["comparisons"][0]["firstDifferenceTokens"],
            split["inputTokens"]
        );
        assert_eq!(result["comparisons"][0]["leftIsPrefix"], true);
        assert_eq!(result["comparisons"][0]["rightIsPrefix"], true);
    }

    #[test]
    fn native_call_group_sort_carries_images_and_result_source_positions() {
        let image = |identity: &str| serde_json::json!({"type":"input_image","width":320,"height":240,"identity":identity});
        let call = |id: &str| serde_json::json!({"type":"function_call","call_id":id,"name":"read","arguments":"{}"});
        let output = |id: &str| serde_json::json!({"type":"function_call_output","call_id":id,"output":[image(id)]});
        let context = serde_json::json!({"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"q"}]},call("b"),call("a"),output("b"),output("a")],"tools":[]});
        let result = inspect_json(
            serde_json::json!({"op":"inspect","inputs":[{"id":"actual","context":context,"messageCount":5,"messageIndices":[0,1,2,3,4],"blocks":[{"id":"b","messageIndices":[3]},{"id":"a","messageIndices":[4]}]}],"comparisons":[]}),
        );
        assert!(
            result["inputs"][0]["blocks"][1]["start"].as_u64().unwrap()
                < result["inputs"][0]["blocks"][0]["start"].as_u64().unwrap()
        );
        let (encoding, tokenizer) = engine();
        let (conversation, origins) = content::conversation(
            &context,
            content::ConversationScope::Context,
            Some(&[0, 1, 2, 3, 4]),
        )
        .unwrap();
        let traced = encoding.render_conversation_with_origins(&conversation);
        let images = images_for(&traced, &origins).unwrap();
        assert_eq!(
            images
                .iter()
                .map(|image| image.identity.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        let mut cache = EncodingCache::default();
        assert_eq!(
            count_request(&context, &encoding, &tokenizer, &mut cache).unwrap() as u64,
            result["inputs"][0]["inputTokens"].as_u64().unwrap()
        );
    }

    #[test]
    fn different_same_size_images_diverge_at_the_first_visual_slot_on_the_full_axis() {
        let mut left = input(
            "I",
            &["prefix"],
            serde_json::json!([{"id":"block","messageIndices":[0]}]),
        );
        left["context"]["input"][0]["content"].as_array_mut().unwrap().push(serde_json::json!({"type":"input_image","width":320,"height":240,"identity":"image-A"}));
        let mut right = left.clone();
        right["id"] = "plan".into();
        right["context"]["input"][0]["content"][1]["identity"] = "image-B".into();
        let (encoding, tokenizer) = engine();
        let (conversation, origins) = content::conversation(
            &left["context"],
            content::ConversationScope::Context,
            Some(&[0]),
        )
        .unwrap();
        let traced = encoding.render_conversation_with_origins(&conversation);
        let images = images_for(&traced, &origins).unwrap();
        let encoded = encode(&traced, &images, &tokenizer).unwrap();
        let first_image = encoded
            .runs
            .iter()
            .find(|run| matches!(run.atom, Atom::Image(_)))
            .unwrap()
            .start;
        let result = inspect_json(
            serde_json::json!({"op":"inspect","inputs":[left,right],"comparisons":[{"id":"p","left":"I","right":"plan"}]}),
        );
        assert_eq!(
            result["inputs"][0]["inputTokens"],
            result["inputs"][1]["inputTokens"]
        );
        assert_ne!(
            result["inputs"][0]["inputHash"],
            result["inputs"][1]["inputHash"]
        );
        assert_eq!(result["comparisons"][0]["sharedPrefixTokens"], first_image);
        assert_eq!(
            result["comparisons"][0]["firstDifferenceTokens"],
            first_image
        );
    }

    #[test]
    fn full_operation_encodes_once_across_aliases_provenance_changes_and_many_comparisons() {
        struct Counted<'a> {
            inner: &'a PromptTokenizer,
            calls: Cell<usize>,
        }
        impl FullPromptEncoder for Counted<'_> {
            fn encode_with_offsets(
                &self,
                text: &str,
                special_ranges: &[Range<usize>],
            ) -> Result<PromptTokenEncoding, String> {
                self.calls.set(self.calls.get() + 1);
                self.inner.encode_with_offsets(text, special_ranges)
            }
        }
        let (encoding, tokenizer) = engine();
        let counted = Counted {
            inner: &tokenizer,
            calls: Cell::new(0),
        };
        let mut cache = EncodingCache::default();
        let split = input(
            "I",
            &["first\n", "second"],
            serde_json::json!([{"id":"a","messageIndices":[0]},{"id":"b","messageIndices":[1]}]),
        );
        let mut alias = split.clone();
        alias["id"] = "alias".into();
        alias["blocks"] = serde_json::json!([{"id":"both","messageIndices":[0,1]}]);
        let whole = input(
            "whole",
            &["first\n\n\nsecond"],
            serde_json::json!([{"id":"all","messageIndices":[0]}]),
        );
        let mut prefix_alias = split.clone();
        let context = prefix_alias
            .as_object_mut()
            .unwrap()
            .remove("context")
            .unwrap();
        prefix_alias["prefix"] = context;
        prefix_alias["id"] = "prefix-alias".into();
        let result=inspect(serde_json::json!({"op":"inspect","inputs":[split.clone(),alias,whole,prefix_alias],"comparisons":[
            {"id":"one","left":"I","right":"alias"},{"id":"two","left":"I","right":"whole"},{"id":"three","left":"I","right":"I"},
            {"id":"four","left":"I","right":"prefix-alias"}
        ]}),&encoding,&counted,&mut cache).unwrap();
        assert_eq!(counted.calls.get(), 1);
        assert_eq!(result.inputs[0].input_hash, result.inputs[2].input_hash);
        assert_eq!(result.inputs[0].input_hash, result.inputs[3].input_hash);
        assert_eq!(result.inputs[0].blocks.len(), 2);
        assert_eq!(result.inputs[2].blocks.len(), 1);
        assert_eq!(
            count_request(&split["context"], &encoding, &counted, &mut cache).unwrap(),
            result.inputs[0].input_tokens
        );
        assert_eq!(counted.calls.get(), 1);
        assert_eq!(
            count_prefix(&split["context"], &encoding, &counted, &mut cache).unwrap(),
            result.inputs[0].input_tokens
        );
        assert_eq!(counted.calls.get(), 1);
        let mut changed = split["context"].clone();
        changed["reasoning"] = serde_json::json!({"effort":"none"});
        count_request(&changed, &encoding, &counted, &mut cache).unwrap();
        assert_eq!(counted.calls.get(), 2);
        changed["input"][0]["content"][0]["text"] = "different actual input".into();
        count_request(&changed, &encoding, &counted, &mut cache).unwrap();
        assert_eq!(counted.calls.get(), 3);
        changed["input"][0]["content"].as_array_mut().unwrap().push(
            serde_json::json!({"type":"input_image","identity":"image-A","width":320,"height":240}),
        );
        count_request(&changed, &encoding, &counted, &mut cache).unwrap();
        assert_eq!(counted.calls.get(), 4);
        changed["input"][0]["content"][1]["identity"] = "image-B".into();
        count_request(&changed, &encoding, &counted, &mut cache).unwrap();
        assert_eq!(counted.calls.get(), 5);
    }

    #[test]
    fn cache_uses_one_computation_for_the_same_canonical_input_and_has_finite_lifetime() {
        let mut cache = EncodingCache::default();
        let computations = Cell::new(0);
        for _ in 0..3 {
            cache
                .encoded("same", vec![1], || {
                    computations.set(computations.get() + 1);
                    Ok(EncodedInput {
                        runs: vec![],
                        tokens: 0,
                    })
                })
                .unwrap();
        }
        assert_eq!(computations.get(), 1);
        assert!(cache
            .encoded("same", vec![2], || unreachable!(
                "a collision is not a cache miss"
            ))
            .is_err());
        for id in ["b", "c"] {
            cache
                .encoded(id, vec![], || {
                    Ok(EncodedInput {
                        runs: vec![],
                        tokens: 0,
                    })
                })
                .unwrap();
        }
        assert_eq!(cache.recent.len(), 2);
        cache
            .encoded("same", vec![1], || {
                computations.set(computations.get() + 1);
                Ok(EncodedInput {
                    runs: vec![],
                    tokens: 0,
                })
            })
            .unwrap();
        assert_eq!(computations.get(), 2);
    }

    #[test]
    fn corrupted_field_provenance_is_an_error_not_an_empty_block_cover() {
        let (encoding, _) = engine();
        let fixed = input("I", &["owned body"], serde_json::json!([]));
        let (conversation, mut origins) = content::conversation(
            &fixed["context"],
            content::ConversationScope::Context,
            Some(&[0]),
        )
        .unwrap();
        let traced = encoding.render_conversation_with_origins(&conversation);
        origins[0].content.clear();
        assert!(source_spans(&traced, &origins)
            .unwrap_err()
            .to_string()
            .contains("lost native provenance"));
    }

    #[test]
    fn invalid_members_or_missing_image_identity_fail_the_entire_batch() {
        let (encoding, tokenizer) = engine();
        let valid = input("valid", &["good"], serde_json::json!([]));
        let bad = input(
            "bad",
            &["bad"],
            serde_json::json!([{"id":"a","messageIndices":[0]},{"id":"b","messageIndices":[0]}]),
        );
        assert!(inspect(
            serde_json::json!({"op":"inspect","inputs":[valid.clone(),bad],"comparisons":[]}),
            &encoding,
            &tokenizer,
            &mut EncodingCache::default()
        )
        .is_err());
        let mut image = valid;
        image["context"]["input"][0]["content"] =
            serde_json::json!([{"type":"input_image","width":320,"height":240}]);
        assert!(inspect(
            serde_json::json!({"op":"inspect","inputs":[image],"comparisons":[]}),
            &encoding,
            &tokenizer,
            &mut EncodingCache::default()
        )
        .is_err());
    }
}

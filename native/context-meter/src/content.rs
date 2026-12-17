use std::collections::{HashMap, HashSet};
use std::ops::Range;

use deepseek_recipe_core::conversation::{Conversation, ReasoningEffort, ResponseFormat};
use deepseek_recipe_core::messages::{InputMessage, ToolCall};
use deepseek_recipe_core::multimodal::ImageTokenSpec;
use deepseek_recipe_core::prompt::Prompt;
use deepseek_recipe_core::special_tokens::SpecialToken;
use deepseek_recipe_core::tools::{ToolChoice, ToolDefinition};
use deepseek_recipe_encoding::{
    dsv41::DeepseekV41Encoding, PromptEncoding, PromptTokenizer, TokenizerEncoder,
};
use serde_json::Value;

use crate::{InputError, MeterError};

const IMAGE_SPECIAL_TOKEN: &str = SpecialToken::Image.default_str();

/// Validate public JSON objects; never let unsupported fields disappear.
pub(crate) fn fields(value: &Value, allowed: &[&str]) -> Result<(), MeterError> {
    for key in value.as_object().ok_or("expected a JSON object")?.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unsupported field: {key}").into());
        }
    }
    Ok(())
}

/// Text is literal content, not an implicit image placeholder.
pub(crate) fn text(value: &Value) -> Result<&str, MeterError> {
    Ok(value.as_str().ok_or("expected a string")?)
}

/// One immutable attachment occurrence. Geometry determines local slot count;
/// identity determines prefix equality. No attachment bytes or paths are read.
#[derive(Clone, Debug)]
pub(crate) struct ImageOrigin {
    pub identity: String,
    pub width: usize,
    pub height: usize,
    pub tokens: usize,
}

/// A range in one converted recipe field, not DSH JSON bytes. Native-created
/// joiners belong to the following source message and are retained here too.
#[derive(Clone, Debug)]
pub(crate) struct FieldOrigin {
    pub message_index: usize,
    pub byte_range: Range<usize>,
}

/// Pure conversion provenance. The first source that created an InputMessage
/// owns its template head/tail; subsequent copied fields/calls keep their own
/// sources. Synthetic instruction/scaffold messages have no template owner.
#[derive(Clone, Debug, Default)]
pub(crate) struct MessageOrigins {
    pub template_owner: Option<usize>,
    pub content: Vec<FieldOrigin>,
    pub reasoning: Vec<FieldOrigin>,
    pub calls: Vec<usize>,
    pub images: Vec<ImageOrigin>,
}

struct ConvertedMessage {
    message: InputMessage,
    origins: MessageOrigins,
}

struct ConvertedContent {
    prompt: Prompt,
    images: Vec<ImageOrigin>,
}

fn image(block: &Value) -> Result<ImageOrigin, MeterError> {
    fields(block, &["type", "width", "height", "identity"])?;
    let dimension = |name| -> Result<usize, MeterError> {
        Ok(block
            .get(name)
            .and_then(Value::as_u64)
            .filter(|value| *value > 0 && *value <= u32::MAX as u64)
            .ok_or("image dimensions must be positive u32 integers")? as usize)
    };
    let identity = text(
        block
            .get("identity")
            .ok_or("image requires immutable content identity")?,
    )?;
    if identity.is_empty() {
        return Err("image identity must not be empty".into());
    }
    let width = dimension("width")?;
    let height = dimension("height")?;
    Ok(ImageOrigin {
        identity: identity.to_owned(),
        width,
        height,
        tokens: ImageTokenSpec::v41().calc_token_count(width, height)?,
    })
}

/// Pure conversion of one source field; text spelling never becomes an image.
fn content(value: &Value, kinds: &[&str], separator: &str) -> Result<ConvertedContent, MeterError> {
    if value.is_string() && separator != "\n" {
        return Ok(ConvertedContent {
            prompt: Prompt::plain(text(value)?),
            images: vec![],
        });
    }
    let mut texts = Vec::new();
    let mut images = Vec::new();
    for block in value
        .as_array()
        .ok_or("content must be a text block array")?
    {
        let kind = block.get("type").and_then(Value::as_str);
        if kind == Some("input_image") && kinds.contains(&"input_image") {
            images.push(image(block)?);
            texts.push(Prompt::special(IMAGE_SPECIAL_TOKEN));
            continue;
        }
        fields(block, &["type", "text"])?;
        let supported = kind.is_some_and(|kind| kinds.contains(&kind))
            || (separator == "\n" && block.get("type").is_none());
        if !supported {
            return Err("unsupported content block".into());
        }
        texts.push(Prompt::plain(text(
            block.get("text").ok_or("text block requires text")?,
        )?));
    }
    Ok(ConvertedContent {
        prompt: Prompt::join(&texts, separator),
        images,
    })
}

fn source_field(message_index: usize, end: usize) -> Vec<FieldOrigin> {
    if end == 0 {
        vec![]
    } else {
        vec![FieldOrigin {
            message_index,
            byte_range: 0..end,
        }]
    }
}

fn plain_message(
    message: InputMessage,
    body: ConvertedContent,
    source: Option<usize>,
) -> ConvertedMessage {
    ConvertedMessage {
        origins: MessageOrigins {
            template_owner: source,
            content: source
                .map(|index| source_field(index, body.prompt.as_str().len()))
                .unwrap_or_default(),
            images: body.images,
            ..MessageOrigins::default()
        },
        message,
    }
}

/// Consecutive call/result normalization is the existing semantics. Source
/// identities and image metadata move WITH each call/result, never by an
/// assumed original/sorted array position. This is only local pure state.
#[derive(Default)]
struct CallGroup {
    calls: Vec<(ToolCall, usize)>,
    outputs: HashMap<String, (ConvertedContent, usize)>,
}

impl CallGroup {
    fn append(self, messages: &mut Vec<ConvertedMessage>) {
        let mut calls = self.calls;
        calls.sort_by(|a, b| a.0.id.cmp(&b.0.id));
        let mut outputs = self.outputs;
        let mut results = Vec::new();
        for (call, _) in &calls {
            if let Some((body, source)) = outputs.remove(&call.id) {
                results.push(plain_message(
                    InputMessage::Tool {
                        content: body.prompt.clone(),
                        image_sources: vec![],
                        tool_call_id: Some(call.id.clone()),
                    },
                    body,
                    Some(source),
                ));
            }
        }
        if !matches!(
            messages.last().map(|item| &item.message),
            Some(InputMessage::Assistant { .. })
        ) {
            messages.push(ConvertedMessage {
                message: InputMessage::Assistant {
                    content: String::new(),
                    reasoning_content: None,
                    tool_calls: None,
                    prefix: false,
                },
                origins: MessageOrigins {
                    template_owner: Some(calls.first().expect("call groups have calls").1),
                    ..MessageOrigins::default()
                },
            });
        }
        let target = messages.last_mut().expect("assistant exists");
        let InputMessage::Assistant { tool_calls, .. } = &mut target.message else {
            unreachable!("call group must attach to assistant")
        };
        let existing = tool_calls.get_or_insert_with(Vec::new);
        for (call, source) in calls {
            existing.push(call);
            target.origins.calls.push(source);
        }
        messages.extend(results);
    }
}

/// Pure conversion preserves the original source position of every copied
/// field and generated call fragment while retaining the established merges.
fn messages(
    value: &Value,
    target: &mut Vec<ConvertedMessage>,
    source_indices: Option<&[usize]>,
) -> Result<(), MeterError> {
    if value.is_string() {
        let body = content(value, &["input_text"], "\n\n")?;
        target.push(plain_message(
            InputMessage::User {
                content: body.prompt.clone(),
                image_sources: vec![],
            },
            body,
            Some(0),
        ));
        return Ok(());
    }
    let items = value
        .as_array()
        .ok_or("input must be a string or an item array")?;
    if source_indices.is_some_and(|indices| indices.len() != items.len()) {
        return Err("item sources must match converted items".into());
    }
    let mut group: Option<CallGroup> = None;
    let mut calls = HashSet::new();
    let mut outputs = HashSet::new();
    for (index, item) in items.iter().enumerate() {
        let source = source_indices.map_or(index, |indices| indices[index]);
        let kind = match item.get("type") {
            None => "message",
            Some(value) => value.as_str().ok_or("input item type must be a string")?,
        };
        if matches!(kind, "message" | "reasoning") {
            if let Some(previous) = group.take() {
                previous.append(target);
            }
        }
        match kind {
            "message" => {
                fields(item, &["type", "role", "content", "tools"])?;
                let role = item.get("role").and_then(Value::as_str);
                if item.get("tools").is_some() && !matches!(role, Some("system" | "developer")) {
                    return Err("only system or developer messages may introduce tools".into());
                }
                let body = content(
                    item.get("content").ok_or("message requires content")?,
                    if role == Some("user") {
                        &["input_text", "output_text", "input_image"]
                    } else {
                        &["input_text", "output_text"]
                    },
                    "\n\n",
                )?;
                match role {
                    Some("system" | "developer") => {
                        let message = InputMessage::System {
                            content: body.prompt.clone(),
                            image_sources: vec![],
                            tools: item.get("tools").map(|v| tools(Some(v))).transpose()?,
                        };
                        target.push(plain_message(message, body, Some(source)));
                    }
                    Some("user") => target.push(plain_message(
                        InputMessage::User {
                            content: body.prompt.clone(),
                            image_sources: vec![],
                        },
                        body,
                        Some(source),
                    )),
                    Some("assistant") => {
                        if matches!(
                            target.last().map(|item| &item.message),
                            Some(InputMessage::Assistant {
                                tool_calls: None,
                                ..
                            })
                        ) {
                            let target = target.last_mut().expect("checked assistant");
                            let InputMessage::Assistant { content, .. } = &mut target.message
                            else {
                                unreachable!()
                            };
                            if !body.prompt.is_empty() {
                                let start = content.len();
                                if !content.is_empty() {
                                    content.push_str("\n\n");
                                }
                                content.push_str(body.prompt.as_str());
                                target.origins.content.push(FieldOrigin {
                                    message_index: source,
                                    byte_range: start..content.len(),
                                });
                            }
                        } else {
                            target.push(plain_message(
                                InputMessage::Assistant {
                                    content: body.prompt.as_str().to_owned(),
                                    reasoning_content: None,
                                    tool_calls: None,
                                    prefix: false,
                                },
                                body,
                                Some(source),
                            ));
                        }
                    }
                    _ => return Err("unsupported message role".into()),
                }
            }
            "reasoning" => {
                fields(item, &["type", "content"])?;
                let body = content(
                    item.get("content")
                        .ok_or("reasoning requires plaintext content")?,
                    &["reasoning_text"],
                    "\n",
                )?;
                if body.prompt.is_empty() {
                    continue;
                }
                if !matches!(target.last().map(|item|&item.message),Some(InputMessage::Assistant {content,..})if content.is_empty())
                {
                    target.push(ConvertedMessage {
                        message: InputMessage::Assistant {
                            content: String::new(),
                            reasoning_content: None,
                            tool_calls: None,
                            prefix: false,
                        },
                        origins: MessageOrigins {
                            template_owner: Some(source),
                            ..MessageOrigins::default()
                        },
                    });
                }
                let target = target.last_mut().expect("assistant exists");
                let InputMessage::Assistant {
                    reasoning_content, ..
                } = &mut target.message
                else {
                    unreachable!("reasoning attaches to assistant")
                };
                let start = reasoning_content.as_ref().map_or(0, String::len);
                match reasoning_content {
                    Some(previous) => {
                        previous.push('\n');
                        previous.push_str(body.prompt.as_str());
                    }
                    None => *reasoning_content = Some(body.prompt.as_str().to_owned()),
                }
                target.origins.reasoning.push(FieldOrigin {
                    message_index: source,
                    byte_range: start
                        ..reasoning_content
                            .as_ref()
                            .expect("reasoning assigned")
                            .len(),
                });
            }
            "function_call" => {
                fields(item, &["type", "call_id", "name", "arguments"])?;
                let id = item
                    .get("call_id")
                    .and_then(Value::as_str)
                    .ok_or("call requires a string call_id")?;
                if id.is_empty() || outputs.contains(id) || !calls.insert(id.to_owned()) {
                    return Err(InputError("empty or duplicate call_id").into());
                }
                let arguments = text(item.get("arguments").ok_or("call requires arguments")?)?;
                let name = text(item.get("name").ok_or("call requires name")?)?;
                if name.is_empty() {
                    return Err(InputError("empty tool name").into());
                }
                group.get_or_insert_with(CallGroup::default).calls.push((
                    ToolCall {
                        id: id.to_owned(),
                        name: name.to_owned(),
                        arguments: arguments.to_owned(),
                    },
                    source,
                ));
            }
            "function_call_output" => {
                fields(item, &["type", "call_id", "output"])?;
                let id = item
                    .get("call_id")
                    .and_then(Value::as_str)
                    .ok_or("result requires a string call_id")?;
                if id.is_empty() || !outputs.insert(id.to_owned()) {
                    return Err(InputError("empty or duplicate result call_id").into());
                }
                let body = content(
                    item.get("output").ok_or("result requires output")?,
                    &["input_text", "input_image"],
                    "\n\n",
                )?;
                if group
                    .as_ref()
                    .is_some_and(|group| group.calls.iter().any(|(call, _)| call.id == id))
                {
                    let pending = group.as_mut().expect("checked group");
                    pending.outputs.insert(id.to_owned(), (body, source));
                    if pending.outputs.len() == pending.calls.len() {
                        group.take().expect("checked group").append(target);
                    }
                } else {
                    if let Some(previous) = group.take() {
                        previous.append(target);
                    }
                    target.push(plain_message(
                        InputMessage::Tool {
                            content: body.prompt.clone(),
                            image_sources: vec![],
                            tool_call_id: Some(id.to_owned()),
                        },
                        body,
                        Some(source),
                    ));
                }
            }
            _ => return Err(format!("unsupported input item: {kind}").into()),
        }
    }
    if let Some(previous) = group {
        previous.append(target);
    }
    Ok(())
}

/// Render the declarations as supplied. Tool execution and schema interpretation belong to DSH.
fn tools(value: Option<&Value>) -> Result<Vec<ToolDefinition>, MeterError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let mut result = Vec::new();
    let mut names = HashSet::new();
    for tool in value.as_array().ok_or("tools must be an array")? {
        fields(
            tool,
            &[
                "type",
                "name",
                "description",
                "parameters",
                "strict",
                "defer_loading",
            ],
        )?;
        if tool.get("type").and_then(Value::as_str) != Some("function") {
            return Err("only function tool definitions are supported".into());
        }
        let name = text(tool.get("name").ok_or("tool requires name")?)?;
        if name.is_empty() {
            return Err(InputError("empty tool name").into());
        }
        let parameters = tool
            .get("parameters")
            .filter(|v| v.is_object())
            .ok_or("function tools require an explicit parameter schema")?;
        if !names.insert(name) {
            return Err(InputError("tool names must be unique").into());
        }
        let description = match tool.get("description") {
            None | Some(Value::Null) => None,
            Some(value) => Some(text(value)?.to_owned()),
        };
        let strict = match tool.get("strict") {
            None | Some(Value::Null) => None,
            Some(value) => Some(value.as_bool().ok_or("strict must be a boolean")?),
        };
        result.push(ToolDefinition {
            name: name.to_owned(),
            description,
            parameters: parameters.clone(),
            strict,
            defer_loading: match tool.get("defer_loading") {
                None => false,
                Some(value) => value.as_bool().ok_or("defer_loading must be a boolean")?,
            },
        });
    }
    Ok(result)
}

/// The independent prefix keeps the full recipe scaffold but permits zero source messages.
/// Content ranges instead remove their explicit fixed scaffold; actual contexts remain nonempty.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConversationScope {
    Context,
    Prefix,
    Content,
}

/// Parse one provider-neutral metering input into a complete or partial conversation.
pub(crate) fn conversation(
    input: &Value,
    scope: ConversationScope,
    source_indices: Option<&[usize]>,
) -> Result<(Conversation, Vec<MessageOrigins>), MeterError> {
    let content_only = scope == ConversationScope::Content;
    fields(
        input,
        &[
            "input",
            "instructions",
            "tools",
            "reasoning",
            "tool_choice",
            "text",
            "scope",
        ],
    )?;
    let mut result = Conversation::default();
    if let Some(reasoning) = input.get("reasoning") {
        fields(reasoning, &["effort"])?;
        result.reasoning_effort = Some(match reasoning.get("effort") {
            None | Some(Value::Null) => ReasoningEffort::High,
            Some(value) => match value.as_str().ok_or("reasoning effort must be a string")? {
                "none" => {
                    result.thinking_mode = false;
                    ReasoningEffort::High
                }
                "minimal" | "low" => ReasoningEffort::Low,
                "medium" | "high" => ReasoningEffort::High,
                "xhigh" => ReasoningEffort::Xhigh,
                "max" => ReasoningEffort::Max,
                _ => return Err("unsupported reasoning effort".into()),
            },
        });
    }
    if let Some(instructions) = input.get("instructions") {
        let body = text(instructions)?;
        if !body.is_empty() {
            result.messages.push(InputMessage::System {
                content: Prompt::plain(body),
                image_sources: Vec::new(),
                tools: None,
            });
        }
    }
    let source = input.get("input").ok_or("input is required")?;
    if scope == ConversationScope::Context && source.as_array().is_some_and(Vec::is_empty) {
        return Err("input item array must not be empty".into());
    }
    let mut converted = Vec::new();
    messages(source, &mut converted, source_indices)?;
    let mut origins = vec![MessageOrigins::default(); result.messages.len()];
    for entry in converted {
        result.messages.push(entry.message);
        origins.push(entry.origins);
    }
    result.tools = tools(input.get("tools"))?;
    let mut required = false;
    let mut selected_name = None;
    if let Some(choice) = input.get("tool_choice") {
        if let Some(mode) = choice.as_str() {
            match mode {
                "auto" => {}
                "none" => result.tool_choice = ToolChoice::None,
                "required" => required = true,
                _ => return Err("unsupported tool choice".into()),
            }
        } else {
            fields(choice, &["type", "name"])?;
            if choice.get("type").and_then(Value::as_str) != Some("function") {
                return Err("unsupported tool choice".into());
            }
            selected_name = Some(text(
                choice.get("name").ok_or("tool choice requires name")?,
            )?);
            required = true;
        }
    }
    if result.tool_choice == ToolChoice::None {
        result.tools.clear();
    } else if !result.tools.is_empty() {
        if let Some(name) = selected_name {
            if !result.tools.iter().any(|candidate| candidate.name == name) {
                return Err("tool choice names an undeclared tool".into());
            }
            result.tools.retain(|tool| tool.name == name);
        }
        if required {
            if result.thinking_mode {
                return Err("thinking mode does not support this tool choice".into());
            }
            result.tool_choice = ToolChoice::Required;
        }
    }
    if let Some(config) = input.get("text") {
        fields(config, &["format"])?;
        let format = config.get("format").ok_or("text requires a format")?;
        fields(format, &["type"])?;
        match format.get("type").and_then(Value::as_str) {
            Some("text") => {}
            Some("json_object") => {
                let has_instruction = result.messages.iter().any(|message| {
                    let body = match message {
                        InputMessage::System { content, .. }
                        | InputMessage::User { content, .. }
                        | InputMessage::Tool { content, .. } => content.as_str(),
                        InputMessage::Assistant { content, .. }
                        | InputMessage::LatestReminder { content } => content.as_str(),
                    };
                    body.as_bytes()
                        .windows(4)
                        .any(|part| part.eq_ignore_ascii_case(b"json"))
                });
                if !has_instruction {
                    return Err("JSON object output requires a JSON instruction".into());
                }
                result.response_format = ResponseFormat::JsonObject;
            }
            _ => return Err("unsupported response format".into()),
        }
    }
    if content_only
        && (input.get("instructions").is_some()
            || input.get("tool_choice").is_some()
            || input.get("text").is_some()
            || !result.tools.is_empty())
    {
        return Err("content scope cannot contain request prompts or tool declarations".into());
    }
    Ok((result, origins))
}

/// Independent raw-history range measurement. The official scaffold supplies
/// thinking/tool context and is removed exactly; its truncated count is NEVER
/// used as a coordinate in a complete request. Complete counts use inspection.
pub(crate) fn count_range(
    input: &Value,
    encoding: &DeepseekV41Encoding,
    tokenizer: &PromptTokenizer,
) -> Result<usize, MeterError> {
    let (mut source, origins) = conversation(input, ConversationScope::Content, None)?;
    let images: Vec<_> = origins.iter().flat_map(|origin| &origin.images).collect();
    source.tools = vec![ToolDefinition {
        name: "_content_scaffold".to_owned(),
        description: None,
        parameters: serde_json::json!({"type":"object"}),
        strict: None,
        defer_loading: true,
    }];
    let mut scaffold = source.clone();
    scaffold.messages = vec![InputMessage::System {
        content: Prompt::new(),
        image_sources: vec![],
        tools: None,
    }];
    let suffix = format!(
        "{}{}",
        SpecialToken::Assistant.default_str(),
        if source.thinking_mode {
            SpecialToken::ThinkingStart.default_str()
        } else {
            SpecialToken::ThinkingEnd.default_str()
        }
    );
    let rendered = encoding.render_conversation(&scaffold);
    let prefix = rendered
        .prompt
        .strip_suffix(&suffix)
        .ok_or("scaffold lacks the official generation prefix")?
        .to_owned();
    source.messages.insert(
        0,
        InputMessage::System {
            content: Prompt::new(),
            image_sources: vec![],
            tools: None,
        },
    );
    let rendered = encoding.render_conversation(&source);
    let measured = rendered
        .prompt
        .strip_prefix(&prefix)
        .and_then(|body| body.strip_suffix(&suffix))
        .ok_or("content rendering changed its fixed scaffold")?;
    let ranges: Vec<_> = rendered
        .special_ranges
        .iter()
        .filter(|range| range.start >= prefix.len() && range.end <= prefix.len() + measured.len())
        .map(|range| range.start - prefix.len()..range.end - prefix.len())
        .collect();
    if ranges
        .iter()
        .filter(|range| &measured[(*range).clone()] == IMAGE_SPECIAL_TOKEN)
        .count()
        != images.len()
    {
        return Err("rendered image placeholders disagree with structured images".into());
    }
    Ok(tokenizer.encode_ids(measured, &ranges)?.len()
        + images.iter().map(|image| image.tokens - 1).sum::<usize>())
}

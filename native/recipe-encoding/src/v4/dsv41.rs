//! The DeepSeek V4.1 prompt encoding, [`DeepseekV41Encoding`].

use deepseek_recipe_core::conversation::{Conversation, ReasoningEffort, ResponseFormat};
use deepseek_recipe_core::json::stringify_python_style;
use deepseek_recipe_core::messages::{InputMessage, ToolCall};
use deepseek_recipe_core::prompt;
use deepseek_recipe_core::prompt::Prompt;
use deepseek_recipe_core::special_tokens::{SpecialToken, SpecialTokens};
use deepseek_recipe_core::tools::{ToolChoice, ToolDefinition};

use super::{
    EncodingComponents, into_rendered_prompt, parse_tool_call_arguments, renders_tool_prompt,
    tool_call_instructions, tool_definition_json,
};
use crate::{
    EncodingError, PromptEncoding, RenderedImageSpan, RenderedMessagePart, RenderedMessageSpan,
    RenderedPrompt, TokenizerEncoder, TracedRenderedPrompt,
};
use std::collections::HashMap;
use std::ops::Range;

/// Pure rendering fragments: the prompt and provenance advance together. A
/// missing owner is genuinely generated scaffolding, never the first block.
#[derive(Default)]
struct MessagePrompt {
    prompt: Prompt,
    spans: Vec<RenderedMessageSpan>,
}

impl MessagePrompt {
    fn append(&mut self, prompt: Prompt, owner: Option<usize>, part: RenderedMessagePart) {
        let start = self.prompt.as_str().len();
        self.prompt += prompt;
        let end = self.prompt.as_str().len();
        if let Some(message_index) = owner.filter(|_| start != end) {
            self.spans.push(RenderedMessageSpan {
                message_index,
                byte_range: start..end,
                part,
                source_byte_range: matches!(
                    part,
                    RenderedMessagePart::Content | RenderedMessagePart::Reasoning
                )
                .then_some(0..end - start),
            });
        }
    }

    fn template(&mut self, prompt: Prompt, owner: Option<usize>) {
        self.append(prompt, owner, RenderedMessagePart::Template);
    }

    fn content(&mut self, prompt: Prompt, origins: &[ContentOrigin]) {
        let start = self.prompt.as_str().len();
        self.prompt += prompt;
        for origin in origins {
            if origin.rendered.is_empty() {
                continue;
            }
            self.spans.push(RenderedMessageSpan {
                message_index: origin.message_index,
                byte_range: start + origin.rendered.start..start + origin.rendered.end,
                part: if origin.source.is_some() {
                    RenderedMessagePart::Content
                } else {
                    RenderedMessagePart::Template
                },
                source_byte_range: origin.source.clone(),
            });
        }
    }

    fn extend(&mut self, mut other: Self) {
        let start = self.prompt.as_str().len();
        self.prompt += other.prompt;
        for span in &mut other.spans {
            span.byte_range.start += start;
            span.byte_range.end += start;
        }
        self.spans.extend(other.spans);
    }
}

#[derive(Clone)]
struct ContentOrigin {
    message_index: usize,
    rendered: Range<usize>,
    source: Option<Range<usize>>,
}

#[derive(Clone)]
struct NormalizedMessage {
    message: InputMessage,
    owner: Option<usize>,
    content_origins: Vec<ContentOrigin>,
}

const TOOL_CALLS_BLOCK_NAME: &str = " calls";
const TOOL_CALL_TAG_NAME: &str = " invoke";
const TOOL_PARAMETER_TAG_NAME: &str = " parameter";

fn reasoning_effort_template(effort: Option<ReasoningEffort>) -> Prompt {
    let effort_score = match effort {
        Some(ReasoningEffort::Low) => "50",
        None | Some(ReasoningEffort::High) | Some(ReasoningEffort::Xhigh) => "75",
        Some(ReasoningEffort::Max) => "100",
    };
    prompt!(
        "Reasoning Effort: {effort_score} (range 1-100, the higher the value, the more thorough the reasoning)\n\n"
    )
}

/// The DeepSeek V4.1 prompt encoding: prompt rendering and, with an attached
/// tokenizer, token encoding.
///
/// Rendering appends the tool prompt and the response format to the first
/// system message, after inserting an empty system message at the start when
/// the conversation does not start with one.
#[derive(Clone)]
pub struct DeepseekV41Encoding {
    components: EncodingComponents,
}

impl DeepseekV41Encoding {
    /// Create a prompt encoding with the default special tokens and no
    /// attached tokenizer.
    ///
    /// Token encoding requires a tokenizer, attached with
    /// [`Self::with_tokenizer`].
    pub fn new() -> Self {
        Self {
            components: EncodingComponents::new(),
        }
    }

    /// Attach the tokenizer that [`PromptEncoding::encode`] uses.
    pub fn with_tokenizer(self, tokenizer: impl TokenizerEncoder + 'static) -> Self {
        Self {
            components: self.components.with_tokenizer(tokenizer),
        }
    }

    /// Replace the special token mapping used by prompt rendering.
    pub fn with_special_tokens(self, tokens: impl SpecialTokens + 'static) -> Self {
        Self {
            components: self.components.with_special_tokens(tokens),
        }
    }

    /// Render the tool prompt. Tool schemas are plain text.
    fn render_tool_prompt(&self, tools: &[ToolDefinition]) -> Prompt {
        let tools_json = tools
            .iter()
            .filter(|tool| !tool.defer_loading)
            .map(|tool| stringify_python_style(&tool_definition_json(tool)))
            .collect::<Vec<_>>()
            .join("\n");
        let mut prompt = tool_call_instructions(
            self.components.special_tokens.as_ref(),
            TOOL_CALLS_BLOCK_NAME,
            TOOL_CALL_TAG_NAME,
            TOOL_PARAMETER_TAG_NAME,
        );
        prompt.push_plain(tools_json);
        prompt.push_plain(
            "\n\nYou MUST strictly follow the above defined tool name and parameter schemas to invoke tool calls.\n",
        );
        prompt
    }

    /// Render transformed parameters at their generation site. Each call keeps
    /// its original array index; wrappers belong to the message template owner.
    fn render_tool_calls(&self, tool_calls: &[ToolCall], owner: Option<usize>) -> MessagePrompt {
        let dsml = self.components.special(SpecialToken::Dsml);
        let mut result = MessagePrompt::default();
        result.template(prompt!("\n\n<{dsml}{TOOL_CALLS_BLOCK_NAME}>\n"), owner);
        for (index, tool_call) in tool_calls.iter().enumerate() {
            let mut invocation = Prompt::new();
            if index > 0 {
                invocation.push_plain("\n");
            }
            let mut arguments = Prompt::new();
            for (argument_index, (key, value)) in
                parse_tool_call_arguments(tool_call).iter().enumerate()
            {
                let (is_str, value) = match value.as_str() {
                    Some(value) => ("true", value.to_owned()),
                    None => ("false", stringify_python_style(value)),
                };
                if argument_index > 0 {
                    arguments.push_plain("\n");
                }
                arguments += prompt!(
                    "<{dsml}{TOOL_PARAMETER_TAG_NAME} name=\"{key}\" string=\"{is_str}\">{value}</{dsml}{TOOL_PARAMETER_TAG_NAME}>"
                );
            }
            let name = &tool_call.name;
            invocation += prompt!(
                "<{dsml}{TOOL_CALL_TAG_NAME} name=\"{name}\">\n{arguments}\n</{dsml}{TOOL_CALL_TAG_NAME}>"
            );
            result.append(invocation, owner, RenderedMessagePart::ToolCall(index));
        }
        result.template(prompt!("\n</{dsml}{TOOL_CALLS_BLOCK_NAME}>"), owner);
        result
    }

    /// One shared template for ordinary and traced rendering. Copied field
    /// ranges use converted recipe-field byte coordinates; generated wrappers
    /// have no fabricated source-byte coordinates. The first contributing
    /// original message owns a merged message's head/tail, and normalization
    /// gives every joiner to its following original user.
    fn render_message(
        &self,
        index: usize,
        messages: &[NormalizedMessage],
        thinking_mode: bool,
        reasoning_effort: Option<ReasoningEffort>,
        drop_thinking: bool,
    ) -> MessagePrompt {
        let normalized = &messages[index];
        let message = &normalized.message;
        let owner = normalized.owner;
        let previous = messages[..index].last().map(|item| &item.message);
        let reasoning_effort_prompt = if index == 0 && thinking_mode {
            reasoning_effort_template(reasoning_effort)
        } else {
            Prompt::new()
        };
        let mut result = MessagePrompt::default();
        if index == 0
            && (!reasoning_effort_prompt.is_empty()
                || matches!(message, InputMessage::System { .. }))
        {
            // A global thinking scaffold is not the first user's role marker.
            let system_owner = if matches!(message, InputMessage::System { .. }) {
                owner
            } else {
                None
            };
            result.template(
                prompt!("{}", self.components.special(SpecialToken::System)),
                system_owner,
            );
        }
        result.template(reasoning_effort_prompt, None);
        let user_or_separator = || {
            if matches!(
                previous,
                Some(InputMessage::User { .. } | InputMessage::Tool { .. })
            ) {
                Prompt::plain("\n\n")
            } else {
                prompt!("{}", self.components.special(SpecialToken::User))
            }
        };
        match message {
            InputMessage::System { content, tools, .. } => {
                if index > 0 {
                    result.template(
                        prompt!("{}", self.components.special(SpecialToken::System)),
                        owner,
                    );
                }
                result.content(content.clone(), &normalized.content_origins);
                if let Some(tools) = tools.as_ref().filter(|tools| !tools.is_empty()) {
                    let schemas = tools
                        .iter()
                        .map(|tool| stringify_python_style(&tool_definition_json(tool)))
                        .collect::<Vec<_>>()
                        .join("\n");
                    result.template(
                        Prompt::plain(format!("\n\n### Updated Tool Schemas\n\n{schemas}")),
                        owner,
                    );
                }
            }
            InputMessage::User { content, .. } => {
                result.template(user_or_separator(), owner);
                result.content(content.clone(), &normalized.content_origins);
            }
            InputMessage::LatestReminder { content } => {
                result.template(
                    prompt!("{}", self.components.special(SpecialToken::LatestReminder)),
                    owner,
                );
                result.content(Prompt::plain(content), &normalized.content_origins);
            }
            InputMessage::Tool { content, .. } => {
                result.template(user_or_separator(), owner);
                result.template(Prompt::plain("<tool_result>"), owner);
                result.content(content.clone(), &normalized.content_origins);
                result.template(Prompt::plain("</tool_result>"), owner);
            }
            InputMessage::Assistant {
                content,
                reasoning_content,
                tool_calls,
                prefix,
            } => {
                let tool_calls = match tool_calls {
                    Some(calls) if !calls.is_empty() => self.render_tool_calls(calls, owner),
                    _ => MessagePrompt::default(),
                };
                let renders_reasoning = thinking_mode && index > 0 && (!drop_thinking || *prefix);
                let mut reasoning = MessagePrompt::default();
                if renders_reasoning {
                    if let Some(content) = reasoning_content {
                        let mut rendered = Prompt::new();
                        self.components
                            .push_assistant_content(&mut rendered, content);
                        reasoning.append(rendered, owner, RenderedMessagePart::Reasoning);
                    }
                    if !(*prefix && content.is_empty() && tool_calls.prompt.is_empty()) {
                        reasoning.template(
                            prompt!("{}", self.components.special(SpecialToken::ThinkingEnd)),
                            owner,
                        );
                    }
                }
                let marker = if !reasoning.prompt.is_empty() || (renders_reasoning && *prefix) {
                    SpecialToken::ThinkingStart
                } else {
                    SpecialToken::ThinkingEnd
                };
                result.template(
                    prompt!(
                        "{}{}",
                        self.components.special(SpecialToken::Assistant),
                        self.components.special(marker)
                    ),
                    owner,
                );
                result.extend(reasoning);
                let mut rendered = Prompt::new();
                self.components
                    .push_assistant_content(&mut rendered, content);
                result.append(rendered, owner, RenderedMessagePart::Content);
                result.extend(tool_calls);
                if !*prefix {
                    result.template(
                        prompt!("{}", self.components.special(SpecialToken::Eos)),
                        owner,
                    );
                }
            }
        }
        result
    }

    /// Pure provenance from the official normalization and rendering path. No
    /// substring search is used to rediscover source messages or image slots.
    pub fn render_conversation_with_origins(
        &self,
        conversation: &Conversation,
    ) -> TracedRenderedPrompt {
        let mut messages = normalize_messages(&conversation.messages);
        let renders_tool_prompt = renders_tool_prompt(conversation);
        let response_format = match &conversation.response_format {
            ResponseFormat::Text | ResponseFormat::Regex(_) => None,
            ResponseFormat::JsonObject => Some(serde_json::json!({"type": "json_object"})),
            ResponseFormat::JsonSchema(schema) => Some(schema.clone()),
        };
        if renders_tool_prompt || response_format.is_some() {
            if !matches!(
                messages.first().map(|item| &item.message),
                Some(InputMessage::System { .. })
            ) {
                messages.insert(
                    0,
                    NormalizedMessage {
                        message: InputMessage::System {
                            content: Prompt::new(),
                            image_sources: Vec::new(),
                            tools: None,
                        },
                        owner: None,
                        content_origins: Vec::new(),
                    },
                );
            }
            let Some(InputMessage::System { content, .. }) =
                messages.first_mut().map(|item| &mut item.message)
            else {
                unreachable!("a system message was inserted first")
            };
            // These global additions have no ContentOrigin even when they are
            // appended to an original first system message's content field.
            if renders_tool_prompt {
                let tool_prompt = self.render_tool_prompt(&conversation.tools);
                *content += prompt!("\n\n{tool_prompt}");
            }
            if let Some(schema) = response_format {
                let schema = stringify_python_style(&schema);
                *content += prompt!(
                    "\n\n## Response Format:\n\nYou MUST strictly adhere to the following schema to reply:\n{schema}"
                );
            }
        }
        let mut result = MessagePrompt::default();
        result.template(
            prompt!("{}", self.components.special(SpecialToken::Bos)),
            None,
        );
        for index in 0..messages.len() {
            result.extend(self.render_message(
                index,
                &messages,
                conversation.thinking_mode,
                conversation.reasoning_effort,
                !renders_tool_prompt,
            ));
        }
        if !matches!(
            messages.last().map(|item| &item.message),
            Some(InputMessage::Assistant { prefix: true, .. })
        ) {
            let marker = if conversation.thinking_mode {
                SpecialToken::ThinkingStart
            } else {
                SpecialToken::ThinkingEnd
            };
            result.template(
                prompt!(
                    "{}{}",
                    self.components.special(SpecialToken::Assistant),
                    self.components.special(marker)
                ),
                None,
            );
        }
        if conversation.tool_choice == ToolChoice::Required && renders_tool_prompt {
            let dsml = self.components.special(SpecialToken::Dsml);
            result.template(prompt!("\n\n<{dsml}{TOOL_CALLS_BLOCK_NAME}>\n"), None);
        }
        let normalized: Vec<_> = messages.into_iter().map(|item| item.message).collect();
        let rendered = into_rendered_prompt(result.prompt, &normalized);
        let mut image_ordinals = HashMap::<usize, usize>::new();
        let mut image_spans = Vec::new();
        let image = self.components.special_tokens.token(SpecialToken::Image);
        let mut span_index = 0;
        for range in &rendered.special_ranges {
            if &rendered.prompt[range.clone()] != image {
                continue;
            }
            while result
                .spans
                .get(span_index)
                .is_some_and(|span| span.byte_range.end <= range.start)
            {
                span_index += 1;
            }
            let owner = result
                .spans
                .get(span_index)
                .filter(|span| {
                    span.part == RenderedMessagePart::Content
                        && span.byte_range.start <= range.start
                        && range.end <= span.byte_range.end
                })
                .expect("every explicit image is from a message content field");
            let ordinal = image_ordinals.entry(owner.message_index).or_default();
            image_spans.push(RenderedImageSpan {
                message_index: owner.message_index,
                image_ordinal: *ordinal,
                byte_range: range.clone(),
            });
            *ordinal += 1;
        }
        let mut last_end = 0;
        for span in &result.spans {
            assert!(
                last_end <= span.byte_range.start && span.byte_range.end <= rendered.prompt.len()
            );
            assert!(
                rendered.prompt.is_char_boundary(span.byte_range.start)
                    && rendered.prompt.is_char_boundary(span.byte_range.end)
            );
            last_end = span.byte_range.end;
        }
        TracedRenderedPrompt {
            rendered,
            message_spans: result.spans,
            image_spans,
        }
    }
}

impl Default for DeepseekV41Encoding {
    fn default() -> Self {
        Self::new()
    }
}

impl PromptEncoding for DeepseekV41Encoding {
    fn encode(&self, conversation: &Conversation) -> Result<Vec<u32>, EncodingError> {
        self.components
            .encode(&self.render_conversation(conversation))
    }

    fn render_conversation(&self, conversation: &Conversation) -> RenderedPrompt {
        self.render_conversation_with_origins(conversation).rendered
    }
}

/// Merge messages into the shape the template renders.
///
/// Consecutive user messages are joined with a blank line, and a latest
/// reminder that directly follows another latest reminder is dropped. Tool
/// results with an ID that follow an assistant message with tool calls are
/// sorted by the order of its calls.
fn normalize_messages(messages: &[InputMessage]) -> Vec<NormalizedMessage> {
    let mut normalized: Vec<NormalizedMessage> = Vec::new();
    for (message_index, message) in messages.iter().cloned().enumerate() {
        let length = match &message {
            InputMessage::System { content, .. }
            | InputMessage::User { content, .. }
            | InputMessage::Tool { content, .. } => content.as_str().len(),
            InputMessage::Assistant { content, .. } | InputMessage::LatestReminder { content } => {
                content.len()
            }
        };
        let origin = ContentOrigin {
            message_index,
            rendered: 0..length,
            source: Some(0..length),
        };
        match (normalized.last_mut(), message) {
            (
                Some(NormalizedMessage {
                    message:
                        InputMessage::User {
                            content: previous,
                            image_sources: previous_images,
                        },
                    content_origins,
                    ..
                }),
                InputMessage::User {
                    content,
                    image_sources,
                },
            ) => {
                let start = previous.as_str().len();
                *previous += prompt!("\n\n{content}");
                previous_images.extend(image_sources);
                content_origins.push(ContentOrigin {
                    message_index,
                    rendered: start..start + 2,
                    source: None,
                });
                content_origins.push(ContentOrigin {
                    rendered: start + 2..start + 2 + length,
                    ..origin
                });
            }
            (
                Some(NormalizedMessage {
                    message: InputMessage::LatestReminder { .. },
                    ..
                }),
                InputMessage::LatestReminder { .. },
            ) => {}
            (_, message) => normalized.push(NormalizedMessage {
                message,
                owner: Some(message_index),
                content_origins: vec![origin],
            }),
        }
    }
    sort_tool_results_by_call_order(&mut normalized);
    normalized
}

/// The same stable ordering as upstream, carrying provenance with each moved
/// message. Non-tool positions do not move; sorting never guesses image order.
fn sort_tool_results_by_call_order(messages: &mut [NormalizedMessage]) {
    let mut call_ids_in_order: Vec<String> = Vec::new();
    let mut index = 0;
    while index < messages.len() {
        match &messages[index].message {
            InputMessage::Assistant {
                tool_calls: Some(tool_calls),
                ..
            } if !tool_calls.is_empty() => {
                call_ids_in_order = tool_calls.iter().map(|call| call.id.clone()).collect();
                index += 1;
            }
            InputMessage::User { .. } | InputMessage::Tool { .. } => {
                let start = index;
                while index < messages.len()
                    && matches!(
                        messages[index].message,
                        InputMessage::User { .. } | InputMessage::Tool { .. }
                    )
                {
                    index += 1;
                }
                let indices: Vec<_> = (start..index)
                    .filter(|&i| {
                        matches!(
                            messages[i].message,
                            InputMessage::Tool {
                                tool_call_id: Some(_),
                                ..
                            }
                        )
                    })
                    .collect();
                if indices.len() > 1 && !call_ids_in_order.is_empty() {
                    let mut tools: Vec<_> = indices
                        .iter()
                        .map(|&i| {
                            std::mem::replace(
                                &mut messages[i],
                                NormalizedMessage {
                                    message: InputMessage::LatestReminder {
                                        content: String::new(),
                                    },
                                    owner: None,
                                    content_origins: Vec::new(),
                                },
                            )
                        })
                        .collect();
                    tools.sort_by_key(|item| match &item.message {
                        InputMessage::Tool { tool_call_id, .. } => call_ids_in_order
                            .iter()
                            .position(|id| Some(id) == tool_call_id.as_ref())
                            .unwrap_or(0),
                        _ => 0,
                    });
                    for (&i, tool) in indices.iter().zip(tools) {
                        messages[i] = tool;
                    }
                }
            }
            _ => index += 1,
        }
    }
}

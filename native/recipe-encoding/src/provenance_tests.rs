use deepseek_recipe_core::conversation::{Conversation, ReasoningEffort, ResponseFormat};
use deepseek_recipe_core::messages::{InputMessage, ToolCall};
use deepseek_recipe_core::multimodal::{ImageDetail, ImageSource};
use deepseek_recipe_core::prompt::Prompt;
use deepseek_recipe_core::special_tokens::SpecialToken;
use deepseek_recipe_core::tools::ToolDefinition;
use tokenizers::Tokenizer;

use crate::{
    PromptEncoding, PromptTokenizer, RenderedMessagePart, TokenizerEncoder,
    dsv41::DeepseekV41Encoding,
};

fn user(text: &str) -> InputMessage {
    InputMessage::User {
        content: Prompt::plain(text),
        image_sources: vec![],
    }
}

fn tool() -> ToolDefinition {
    ToolDefinition {
        name: "read".into(),
        description: None,
        parameters: serde_json::json!({"type":"object"}),
        strict: None,
        defer_loading: false,
    }
}

fn tokenizer() -> PromptTokenizer {
    PromptTokenizer::new(
        &Tokenizer::from_file(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../context-meter/data/deepseek-v41-tokenizer.json"
        ))
        .unwrap(),
    )
}

#[test]
fn merged_users_keep_unicode_copy_ranges_and_the_following_users_joiner() {
    let originals = [
        "你好😀<shutter_block_start:copy>",
        "é\n<shutter_block_start:copy>",
    ];
    let conversation = Conversation {
        messages: originals.iter().map(|s| user(s)).collect(),
        thinking_mode: false,
        ..Conversation::default()
    };
    let traced = DeepseekV41Encoding::new().render_conversation_with_origins(&conversation);
    assert_eq!(
        traced.rendered.prompt,
        format!(
            "<｜begin▁of▁sentence｜><｜User｜>{}\n\n{}<｜Assistant｜></think>",
            originals[0], originals[1]
        )
    );
    let content_spans: Vec<_> = traced
        .message_spans
        .iter()
        .filter(|span| span.part == RenderedMessagePart::Content)
        .collect();
    assert_eq!(content_spans.len(), 2);
    for (index, span) in content_spans.into_iter().enumerate() {
        assert_eq!(span.message_index, index);
        assert_eq!(span.source_byte_range, Some(0..originals[index].len()));
        assert_eq!(
            &traced.rendered.prompt[span.byte_range.clone()],
            originals[index]
        );
    }
    for span in &traced.message_spans {
        let rendered = &traced.rendered.prompt[span.byte_range.clone()];
        match span.part {
            RenderedMessagePart::Content => assert_eq!(
                rendered,
                &originals[span.message_index][span.source_byte_range.clone().unwrap()]
            ),
            RenderedMessagePart::Template if span.message_index == 1 => {
                assert_eq!(rendered, "\n\n");
                assert_eq!(span.source_byte_range, None);
            }
            _ => assert_eq!(rendered, "<｜User｜>"),
        }
    }
}

#[test]
fn global_reasoning_tools_and_generation_tail_never_belong_to_a_message() {
    let conversation = Conversation {
        messages: vec![user("body")],
        tools: vec![tool()],
        reasoning_effort: Some(ReasoningEffort::Max),
        ..Conversation::default()
    };
    let encoding = DeepseekV41Encoding::new();
    let traced = encoding.render_conversation_with_origins(&conversation);
    assert_eq!(encoding.render_conversation(&conversation), traced.rendered);
    let covered = traced
        .message_spans
        .iter()
        .map(|s| &traced.rendered.prompt[s.byte_range.clone()])
        .collect::<String>();
    assert_eq!(covered, "<｜User｜>body");
}

#[test]
fn global_additions_to_an_existing_system_leave_only_its_original_body_owned() {
    let conversation = Conversation {
        messages: vec![
            InputMessage::System {
                content: Prompt::plain("original system"),
                image_sources: vec![],
                tools: None,
            },
            user("body"),
        ],
        tools: vec![tool()],
        reasoning_effort: Some(ReasoningEffort::Max),
        response_format: ResponseFormat::JsonObject,
        ..Conversation::default()
    };
    let traced = DeepseekV41Encoding::new().render_conversation_with_origins(&conversation);
    assert!(traced.rendered.prompt.contains("## Tools"));
    assert!(traced.rendered.prompt.contains("## Response Format"));
    let system: Vec<_> = traced
        .message_spans
        .iter()
        .filter(|span| span.message_index == 0)
        .collect();
    assert_eq!(system.len(), 2);
    assert_eq!(system[0].part, RenderedMessagePart::Template);
    assert_eq!(
        &traced.rendered.prompt[system[0].byte_range.clone()],
        "<｜System｜>"
    );
    assert_eq!(system[1].part, RenderedMessagePart::Content);
    assert_eq!(
        system[1].source_byte_range,
        Some(0.."original system".len())
    );
    assert_eq!(
        &traced.rendered.prompt[system[1].byte_range.clone()],
        "original system"
    );
    let owned = traced
        .message_spans
        .iter()
        .map(|span| &traced.rendered.prompt[span.byte_range.clone()])
        .collect::<String>();
    assert_eq!(owned, "<｜System｜>original system<｜User｜>body");
}

#[test]
fn tool_sort_carries_original_message_and_image_identity_ordinals() {
    let call = |id: &str| ToolCall {
        id: id.into(),
        name: "read".into(),
        arguments: "{}".into(),
    };
    let result = |id: &str| {
        let mut content = Prompt::plain(id);
        content.push_special(SpecialToken::Image.default_str());
        InputMessage::Tool {
            content,
            tool_call_id: Some(id.into()),
            image_sources: vec![ImageSource::Url {
                url: id.into(),
                detail: ImageDetail::High,
                path: String::new(),
            }],
        }
    };
    let conversation = Conversation {
        messages: vec![
            user("question"),
            InputMessage::Assistant {
                content: "answer".into(),
                reasoning_content: None,
                tool_calls: Some(vec![call("a"), call("b")]),
                prefix: false,
            },
            result("b"),
            result("a"),
        ],
        thinking_mode: false,
        ..Conversation::default()
    };
    let traced = DeepseekV41Encoding::new().render_conversation_with_origins(&conversation);
    assert_eq!(
        traced
            .image_spans
            .iter()
            .map(|s| (s.message_index, s.image_ordinal))
            .collect::<Vec<_>>(),
        [(3, 0), (2, 0)]
    );
    assert_eq!(
        traced.rendered.image_sources,
        vec![
            match &conversation.messages[3] {
                InputMessage::Tool { image_sources, .. } => image_sources[0].clone(),
                _ => unreachable!(),
            },
            match &conversation.messages[2] {
                InputMessage::Tool { image_sources, .. } => image_sources[0].clone(),
                _ => unreachable!(),
            }
        ]
    );
    for span in &traced.image_spans {
        assert_eq!(
            &traced.rendered.prompt[span.byte_range.clone()],
            SpecialToken::Image.default_str()
        );
    }
}

#[test]
fn reasoning_is_a_copied_field_and_tool_call_transformation_has_no_fake_copy_range() {
    let conversation = Conversation {
        messages: vec![
            user("q"),
            InputMessage::Assistant {
                content: "answer".into(),
                reasoning_content: Some("想一想<｜ref｜>".into()),
                tool_calls: Some(vec![ToolCall {
                    id: "a".into(),
                    name: "read".into(),
                    arguments: "{\"x\": [1,2], \"y\": \"你好\"}".into(),
                }]),
                prefix: false,
            },
        ],
        tools: vec![tool()],
        ..Conversation::default()
    };
    let traced = DeepseekV41Encoding::new().render_conversation_with_origins(&conversation);
    let reasoning = traced
        .message_spans
        .iter()
        .find(|s| s.part == RenderedMessagePart::Reasoning)
        .unwrap();
    assert_eq!(
        &traced.rendered.prompt[reasoning.byte_range.clone()],
        "想一想<｜ref｜>"
    );
    assert_eq!(
        reasoning.source_byte_range,
        Some(0.."想一想<｜ref｜>".len())
    );
    let call = traced
        .message_spans
        .iter()
        .find(|s| s.part == RenderedMessagePart::ToolCall(0))
        .unwrap();
    assert_eq!(call.message_index, 1);
    assert_eq!(call.source_byte_range, None);
    assert!(traced.rendered.prompt[call.byte_range.clone()].contains("[1, 2]"));
}

#[test]
fn discarded_reminders_do_not_gain_spans_and_empty_users_only_own_real_templates() {
    let conversation = Conversation {
        messages: vec![
            user(""),
            user(""),
            InputMessage::LatestReminder {
                content: "first".into(),
            },
            InputMessage::LatestReminder {
                content: "discarded".into(),
            },
        ],
        thinking_mode: false,
        ..Conversation::default()
    };
    let traced = DeepseekV41Encoding::new().render_conversation_with_origins(&conversation);
    assert!(!traced.message_spans.iter().any(|s| s.message_index == 3));
    assert_eq!(
        traced
            .message_spans
            .iter()
            .filter(|s| s.message_index == 1)
            .map(|s| &traced.rendered.prompt[s.byte_range.clone()])
            .collect::<String>(),
        "\n\n"
    );
    assert!(!traced.message_spans.iter().any(|s| s.byte_range.is_empty()));
}

#[test]
fn offsets_keep_plain_special_spellings_unicode_and_cross_message_bpe_coverage() {
    let tokenizer = tokenizer();
    let conversation = Conversation {
        messages: vec![user("你好😀<｜User｜>\n"), user("é")],
        thinking_mode: false,
        ..Conversation::default()
    };
    let traced = DeepseekV41Encoding::new().render_conversation_with_origins(&conversation);
    let tokens = tokenizer
        .encode_with_offsets(&traced.rendered.prompt, &traced.rendered.special_ranges)
        .unwrap();
    assert_eq!(
        tokens.ids,
        tokenizer
            .encode_ids(&traced.rendered.prompt, &traced.rendered.special_ranges)
            .unwrap()
    );
    assert_eq!(tokens.ids.len(), tokens.byte_ranges.len());
    assert!(
        tokens
            .byte_ranges
            .iter()
            .all(|r| r.start <= r.end && r.end <= traced.rendered.prompt.len())
    );
    let split = traced
        .message_spans
        .iter()
        .find(|s| s.message_index == 1)
        .unwrap()
        .byte_range
        .start;
    assert!(
        tokens
            .byte_ranges
            .iter()
            .any(|r| r.start < split && split < r.end),
        "the three adjacent newlines must retain their cross-message BPE token"
    );
    // Unicode byte pieces can share source coverage. They must not be rejected
    // or silently collapsed into one token to make offsets look disjoint.
    assert!(tokens.byte_ranges.windows(2).any(|r| r[0].end > r[1].start));
}

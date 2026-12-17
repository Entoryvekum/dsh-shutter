use std::sync::Arc;

use deepseek_recipe_core::conversation::{Conversation, ReasoningEffort, ResponseFormat};
use deepseek_recipe_core::messages::{InputMessage, ToolCall};
use deepseek_recipe_core::multimodal::{ImageDetail, ImageSource};
use deepseek_recipe_core::prompt::Prompt;
use deepseek_recipe_core::special_tokens::SpecialToken;
use deepseek_recipe_core::tools::{ToolChoice, ToolDefinition};
use deepseek_recipe_encoding::{
    dsv4::DeepseekV4Encoding, dsv41::DeepseekV41Encoding, PromptEncoding, PromptTokenizer,
};
use tokenizers::Tokenizer;
use upstream_recipe_encoding::{
    PromptEncoding as OriginalEncoding, PromptTokenizer as OriginalTokenizer,
};

fn user(text: &str) -> InputMessage {
    InputMessage::User {
        content: Prompt::plain(text),
        image_sources: vec![],
    }
}
fn system(text: &str) -> InputMessage {
    InputMessage::System {
        content: Prompt::plain(text),
        image_sources: vec![],
        tools: None,
    }
}
fn assistant(prefix: bool) -> InputMessage {
    InputMessage::Assistant {
        content: "answer<｜ref｜> <｜User｜>".into(),
        reasoning_content: Some("思考😀</think>".into()),
        tool_calls: None,
        prefix,
    }
}
fn tool() -> ToolDefinition {
    ToolDefinition {
        name: "read".into(),
        description: Some("Read 你好".into()),
        parameters: serde_json::json!({"type":"object","properties":{"x":{"type":"string"}}}),
        strict: None,
        defer_loading: false,
    }
}
fn call(id: &str) -> ToolCall {
    ToolCall {
        id: id.into(),
        name: "read".into(),
        arguments: "{\"n\": [1,2], \"s\": \"é\\n你好\"}".into(),
    }
}
fn result(id: &str) -> InputMessage {
    let mut content = Prompt::plain(format!("result {id} <｜image｜>"));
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
}

#[test]
fn path_renderer_and_offsets_equal_the_independent_pinned_upstream_ids() {
    let tokenizer =
        Tokenizer::from_bytes(include_bytes!("../data/deepseek-v41-tokenizer.json")).unwrap();
    let local_tokens = Arc::new(PromptTokenizer::new(&tokenizer));
    let original_tokens = Arc::new(OriginalTokenizer::new(&tokenizer));
    let local = DeepseekV41Encoding::new().with_tokenizer(local_tokens.clone());
    let original = upstream_recipe_encoding::dsv41::DeepseekV41Encoding::new()
        .with_tokenizer(original_tokens.clone());
    let local_v4 = DeepseekV4Encoding::new().with_tokenizer(local_tokens.clone());
    let original_v4 =
        upstream_recipe_encoding::dsv4::DeepseekV4Encoding::new().with_tokenizer(original_tokens);
    let fixtures = vec![
        vec![],
        vec![user("")],
        vec![
            user("你好😀é<｜User｜>\n"),
            user("<shutter_block_start:copied>"),
            user(""),
        ],
        vec![
            system("system"),
            user("question"),
            assistant(false),
            user("next"),
        ],
        vec![
            system(""),
            system("later"),
            user("question"),
            assistant(true),
        ],
        vec![
            user("question"),
            InputMessage::Assistant {
                content: String::new(),
                reasoning_content: Some("reason".into()),
                tool_calls: Some(vec![call("b"), call("a")]),
                prefix: false,
            },
            result("a"),
            user("interleaved"),
            result("b"),
        ],
        vec![
            user("q"),
            InputMessage::LatestReminder {
                content: "first".into(),
            },
            InputMessage::LatestReminder {
                content: "discarded".into(),
            },
        ],
        vec![
            user("q"),
            InputMessage::Assistant {
                content: String::new(),
                reasoning_content: Some("prefix reasoning".into()),
                tool_calls: None,
                prefix: true,
            },
        ],
    ];
    let mut cases = 0;
    for messages in fixtures {
        for thinking_mode in [false, true] {
            for reasoning_effort in [None, Some(ReasoningEffort::Low), Some(ReasoningEffort::Max)] {
                for mode in 0..4 {
                    for response_format in [
                        ResponseFormat::Text,
                        ResponseFormat::JsonObject,
                        ResponseFormat::JsonSchema(serde_json::json!({"type":"object"})),
                    ] {
                        let mut tools = vec![tool()];
                        if mode == 0 {
                            tools.clear();
                        }
                        if mode == 3 {
                            tools[0].defer_loading = true;
                        }
                        let conversation = Conversation {
                            messages: messages.clone(),
                            tools,
                            thinking_mode,
                            reasoning_effort,
                            tool_choice: if mode == 2 {
                                ToolChoice::Required
                            } else {
                                ToolChoice::Auto
                            },
                            response_format,
                        };
                        let expected = original.render_conversation(&conversation);
                        let got = local.render_conversation_with_origins(&conversation);
                        assert_eq!(got.rendered.prompt, expected.prompt, "render case {cases}");
                        assert_eq!(
                            got.rendered.special_ranges, expected.special_ranges,
                            "specials case {cases}"
                        );
                        assert_eq!(
                            got.rendered.image_sources, expected.image_sources,
                            "images case {cases}"
                        );
                        let expected_ids = original.encode(&conversation).unwrap();
                        let with_offsets = local_tokens
                            .encode_with_offsets(&got.rendered.prompt, &got.rendered.special_ranges)
                            .unwrap();
                        assert_eq!(with_offsets.ids, expected_ids, "offset IDs case {cases}");
                        assert_eq!(
                            local.encode(&conversation).unwrap(),
                            expected_ids,
                            "ordinary IDs case {cases}"
                        );
                        assert_eq!(
                            local_v4.encode(&conversation).unwrap(),
                            original_v4.encode(&conversation).unwrap(),
                            "V4 IDs case {cases}"
                        );
                        cases += 1;
                    }
                }
            }
        }
    }
    assert_eq!(cases, 576);
}

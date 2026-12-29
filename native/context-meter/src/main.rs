use std::env;
use std::error::Error;
use std::ffi::OsString;
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;

use deepseek_recipe_encoding::dsv41::DeepseekV41Encoding;
use deepseek_recipe_encoding::{PromptTokenizer, TokenizerEncoder};
use tokenizers::Tokenizer;

mod content;
mod hash;
mod inspection;
mod units;

type MeterError = Box<dyn Error + Send + Sync>;
const TOKENIZER_BYTES: &[u8] = include_bytes!("../data/deepseek-v41-tokenizer.json");

/// Startup configuration: version inspection or one explicitly supplied local file.
enum MeterOptions {
    Version,
    Count { tokenizer: PathBuf },
}

/// Validate the complete CLI at entry; never infer a model or tokenizer path.
fn parse_options(arguments: Vec<OsString>) -> Result<MeterOptions, MeterError> {
    match arguments.as_slice() {
        [version] if version == "--version" => Ok(MeterOptions::Version),
        [option, path] if option == "--tokenizer" && !path.is_empty() => {
            Ok(MeterOptions::Count { tokenizer: path.into() })
        }
        _ => Err("usage: shutter-context-meter --version | --tokenizer PATH (token metering requires the pinned DeepSeek file)".into()),
    }
}

/// Only a recognized conflict in external content can reject a single JSONL request.
#[derive(Debug)]
struct InputError(&'static str);

impl std::fmt::Display for InputError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl Error for InputError {}

/// The cache owns only derived encodings. A batch publishes one complete reply or none.
fn reply(
    input: serde_json::Value,
    encoding: &DeepseekV41Encoding,
    tokenizer: &PromptTokenizer,
    cache: &mut inspection::EncodingCache,
) -> Result<String, MeterError> {
    let tokens = match input.get("op").and_then(serde_json::Value::as_str) {
        Some("inspect") => {
            let result = inspection::inspect(input, encoding, tokenizer, cache)?;
            return Ok(serde_json::to_string(&result)?);
        }
        Some("source") => return units::read(&input, tokenizer),
        Some("output") => {
            content::fields(&input, &["op", "text"])?;
            let text = input["text"].as_str().ok_or("output requires text")?;
            // Received text has no template or privileged control-token spans.
            tokenizer.encode_ids(text, &[])?.len()
        }
        Some("prefix") => {
            content::fields(&input, &["op", "context"])?;
            inspection::count_prefix(
                input.get("context").ok_or("prefix requires context")?,
                encoding,
                tokenizer,
                cache,
            )?
        }
        _ if input.get("op").is_some() => {
            let hash = hash::hash_parts(&input)?;
            return Ok(format!("{{\"hash\":\"{hash}\"}}"));
        }
        _ if input.get("scope").and_then(serde_json::Value::as_str) == Some("content") => {
            content::count_range(&input, encoding, tokenizer)?
        }
        _ => inspection::count_request(&input, encoding, tokenizer, cache)?,
    };
    Ok(format!("{{\"tokens\":{tokens}}}"))
}

/// Load once. Protocol, encoding and IO failures remain fatal.
fn main() -> ExitCode {
    let result = (|| -> Result<(), MeterError> {
        match parse_options(env::args_os().skip(1).collect())? {
            MeterOptions::Version => {
                println!("shutter-context-meter {}", env!("CARGO_PKG_VERSION"))
            }
            MeterOptions::Count { tokenizer } => {
                let bytes = fs::read(tokenizer)?;
                if bytes != TOKENIZER_BYTES {
                    return Err("tokenizer does not match the pinned DeepSeek V4.1 baseline".into());
                }
                let tokenizer = Arc::new(PromptTokenizer::new(&Tokenizer::from_bytes(bytes)?));
                let encoding = DeepseekV41Encoding::new().with_tokenizer(tokenizer.clone());
                let mut output = io::stdout().lock();
                let mut encoding_cache = inspection::EncodingCache::default();
                for line in io::stdin().lock().lines() {
                    let line = line?;
                    let input: serde_json::Value = serde_json::from_str(&line)?;
                    let line = match reply(input, &encoding, &tokenizer, &mut encoding_cache) {
                        Ok(line) => line,
                        Err(error) => {
                            let conflict = error.downcast::<InputError>()?;
                            serde_json::json!({ "inputError": conflict.0 }).to_string()
                        }
                    };
                    writeln!(output, "{line}")?;
                    output.flush()?;
                }
            }
        }
        Ok(())
    })();
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::from(2)
        }
    }
}

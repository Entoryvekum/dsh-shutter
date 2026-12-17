//! Test-only tokenizer oracle. Tests supply the rendered text and explicit
//! control-token byte ranges independently of the production renderer.
use std::error::Error;
use std::io::{self, BufRead};

use deepseek_recipe_encoding::{PromptTokenizer, TokenizerEncoder};
use serde::Deserialize;
use tokenizers::Tokenizer;

#[derive(Deserialize)]
struct Input {
    text: String,
    special_ranges: Vec<std::ops::Range<usize>>,
}

fn main() -> Result<(), Box<dyn Error + Send + Sync>> {
    let path = std::env::args()
        .nth(1)
        .ok_or("tokenizer path is required")?;
    let tokenizer = PromptTokenizer::new(&Tokenizer::from_file(path)?);
    for line in io::stdin().lock().lines() {
        let input: Input = serde_json::from_str(&line?)?;
        let ids = tokenizer.encode_ids(&input.text, &input.special_ranges)?;
        println!("{}", serde_json::json!({ "tokens": ids.len(), "ids": ids }));
    }
    Ok(())
}
